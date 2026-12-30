"""What other applications show of a workbook: the interface fp.content.provider over the real service."""
import base64
import json
import struct
import sys
import zlib
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

from content import create, edit
from settings import actor, other, request, root, write

TABLE = dict(kind="table", name="Ledger A1:B2", alt="Table with 2 rows", mark="ab12", table=dict(columns=2, rows=[
    [dict(text="Item", header="column", bold=True), dict(text="Price", header="column", align="right")],
    [dict(text="secret tea"), dict(text="2.50", align="right")]]))
SOURCE = dict(kind="range", sheet="sheet", r1=0, c1=0, r2=1, c2=1)


def png(size=(2, 2), extra=b"", noise=b"x"):
    def part(name, body):
        return struct.pack(">I", len(body)) + name + body + struct.pack(">I", zlib.crc32(name + body))
    head = part(b"IHDR", struct.pack(">IIBBBBB", *size, 8, 2, 0, 0, 0))
    return b"\x89PNG\r\n\x1a\n" + head + extra + part(b"IDAT", noise) + part(b"IEND", b"")


def picture(file, **more):
    return dict(kind="picture", name="Chart", alt="Prices by month", mark="", picture=dict(png=base64.b64encode(file).decode(), **more))


def add(book, revision, content=TABLE, source=SOURCE, shared=True, **options):
    fields = dict(shared=shared, source=source, revision=revision, content=content)
    return request(f"workbooks/{book}/content", fields, method="POST", **{"expected": 201, **options}).get("id")


def change(book, result, action, start, revision, **options):
    fields = dict(id=result, action=action, **{"from": start}, revision=revision)
    for name in ("source", "content"):
        if name in options:
            fields[name] = options.pop(name)
    return request(f"workbooks/{book}/content", fields, **options)


def remove(book, result, **options):
    return request(f"workbooks/{book}/content", dict(id=result, action="remove"), **options)


def read(reference, expected=200, who=actor, code=None):
    answer = request("read", dict(reference=reference), method="POST", who=who, expected=expected)
    if code:
        assert answer["code"] == code, answer
    if expected == 200:
        with (root/"shown.jsonl").open("a") as transcript:
            print(json.dumps(answer), file=transcript)
    return answer


def listed(book, who=actor):
    return {row["id"]: row for row in request(f"workbooks/{book}/content", who=who)["results"]}


def owner():
    """The owner stores content and changes the workbook. The caller shares it with the other member afterwards."""
    path, book = create([[0, 0, dict(v="Item")], [1, 0, dict(v="secret tea")]])
    result = add(book, 1)
    shown = read(result)
    assert shown["table"] == TABLE["table"] and shown["outdated"] is False and shown["name"] == TABLE["name"]
    assert "mark" not in shown and "source" not in shown and "secret" not in json.dumps(listed(book))
    # Not for a member without access, and with the same answer as for what never existed.
    problems = [read(result, 404, other, "CONTENT_UNAVAILABLE"), read(str(uuid4()), 404, other), read("not-ours", 404, other)]
    assert len({(problem["code"], problem["message"]) for problem in problems}) == 1
    assert request(f"workbooks/{book}/content", who=other, expected=404)["code"] == "WORKBOOK_NOT_FOUND"
    assert remove(book, result, who=other, expected=404)["code"] == "WORKBOOK_NOT_FOUND"
    opened = request("source", dict(reference=result), method="POST")
    assert opened == dict(workbook=book, source=dict(SOURCE, headerRow=False, headerColumn=False), current=True)
    assert request("source", dict(reference=result), method="POST", who=other, expected=404)["code"] == "CONTENT_UNAVAILABLE"
    for reference in ("", "a/b", "x" * 513, "a b"):
        read(reference, 400, code="INVALID_REQUEST")
    print("PASS stored content answers to the interface, and only for who may read the workbook")

    # The same place has the same reference. A request can be repeated, but not with something else.
    assert add(book, 1) == result
    key = str(uuid4())
    chart = add(book, 1, picture(png()), dict(kind="chart", sheet="sheet", chart="c1"), key=key)
    assert add(book, 1, picture(png()), dict(kind="chart", sheet="sheet", chart="c1"), key=key) == chart
    add(book, 1, TABLE, dict(SOURCE, r2=2), key=key, expected=409)
    text = b"\0\0\0\6tEXtsecret" + struct.pack(">I", zlib.crc32(b"tEXtsecret"))
    change(book, chart, "store", 1, 1, content=picture(png((3, 2), text), scale=2))
    shown = read(chart)["picture"]
    assert base64.b64decode(shown.pop("png")) == png((3, 2)) and shown == dict(width=3, height=2, scale=2)

    whole = png()
    broken = whole[:-1] + bytes([whole[-1] ^ 1])
    for bad in (picture(broken), picture(whole + b"x"), picture(b"<svg/>"), picture(png((8000, 8000))), picture(whole, scale=9),
                dict(TABLE, table=dict(columns=2, rows=[[dict(text="a")]])), dict(TABLE, name="a" + chr(0x202e) + "b"), dict(TABLE, alt=""),
                dict(TABLE, link="https://example.test"), dict(TABLE, table=dict(columns=1, rows=[[dict(text="a", html="<b>")]])),
                dict(TABLE, picture=dict(png="")), dict(TABLE, kind="picture")):
        add(book, 1, bad, expected=400)
    for bad in (dict(SOURCE, r1=5), dict(SOURCE, sheet="../x"), dict(SOURCE, r2=1048576), dict(kind="chart", sheet="sheet")):
        add(book, 1, source=bad, expected=400)
    large = dict(TABLE, table=dict(columns=1, rows=[[dict(text="x" * 30000)]] * 40))
    assert request(f"workbooks/{book}/content", dict(shared=True, source=SOURCE, revision=1, content=large), method="POST",
                   expected=422)["code"] == "CONTENT_TOO_LARGE"
    # The largest picture, and one byte more.
    noise = 2 * 1024 * 1024 - len(png(noise=b""))
    change(book, chart, "store", 1, 1, content=picture(png(noise=b"n" * noise)))
    assert len(base64.b64decode(read(chart)["picture"]["png"])) == 2 * 1024 * 1024
    change(book, chart, "store", 1, 1, content=picture(png(noise=b"n" * (noise + 1))), expected=422)
    print("PASS hostile and too large content is refused, and a picture loses everything but the picture")

    # The cells are cleared, and nobody stores the content again.
    edit(path, 1, [[0, 0, None], [1, 0, None]])
    assert read(result)["outdated"] is True
    add(book, 1, expected=409)
    write("shown", dict(book=book, path=path, result=result, chart=chart))


def reader(role):
    """The other member has this role now. The stored content is older than the workbook."""
    shared = json.loads((root/"shown").read_text())
    book, result = shared["book"], shared["result"]
    revision = request(shared["path"])["revision"]
    if role == "editor":
        assert read(result, who=other)["outdated"] is True
        return
    assert "secret" not in json.dumps(read(result, 409, other, "NOT_CURRENT"))
    place = listed(book)[result]["place"]
    # Values that are the same are current again, for the reader too.
    change(book, result, "same", place, revision)
    assert read(result, who=other)["outdated"] is False
    # Readers see no list of shared content, and change none.
    earlier = set(listed(book, other))
    assert result not in earlier
    add(book, revision, who=other, expected=403)
    change(book, result, "store", revision, revision, content=TABLE, who=other, expected=404)
    remove(book, result, who=other)
    read(result)
    # Their own is private: also the owner cannot read it.
    own = add(book, revision, shared=False, who=other)
    assert read(own, who=other)["outdated"] is False and own in listed(book, other)
    read(own, 404, code="CONTENT_UNAVAILABLE")
    assert own not in listed(book)
    change(book, own, "store", revision, revision, content=TABLE, expected=404)
    edit(shared["path"], revision, [[5, 5, dict(v="other")]])
    assert read(own, who=other)["outdated"] is True
    read(result, 409, other, "NOT_CURRENT")
    # Ten of them, and then the oldest gives way.
    others = [add(book, revision + 1, source=dict(SOURCE, r2=revision * 100 + row), shared=False, who=other) for row in range(10)]
    assert set(listed(book, other)) == set(others)
    read(own, 404, other)
    print(f"PASS a {role} gets present content, never older values, and private copies of their own")


def withdrawn():
    """The caller has ended the access of the other member."""
    shared = json.loads((root/"shown").read_text())
    read(shared["result"], 404, other, "CONTENT_UNAVAILABLE")
    print("PASS content is not available after the access has ended")


def places():
    shared = json.loads((root/"shown").read_text())
    path, book = shared["path"], shared["book"]
    revision = request(path)["revision"]
    result = add(book, revision, source=dict(SOURCE, r1=30, r2=31))
    edit(path, revision, [[0, 0, dict(v=1)]])
    now = revision + 1
    for start, at in ((revision + 5, now), (revision, now + 1), (revision, revision - 1)):
        change(book, result, "store", start, at, content=TABLE, expected=409)
    # The place moved, and the values come later.
    moved = dict(SOURCE, r1=32, r2=33)
    change(book, result, "later", revision, now, source=moved)
    row = listed(book)[result]
    assert (row["source"]["r1"], row["place"], row["revision"]) == (32, now, revision) and read(result)["outdated"] is True
    # Another browser that still believes in the old place.
    change(book, result, "store", revision, now, content=TABLE, expected=409)
    # Of two that store at the same moment for the next revision, the second reads the list again.
    edit(path, now, [[0, 0, dict(v=2)]])
    with ThreadPoolExecutor(2) as pool:
        def one(text):
            try:
                change(book, result, "store", now, now + 1, content=dict(TABLE, name=text))
                return True
            except AssertionError:
                return False
        assert sorted(pool.map(one, ("a", "b"))) == [False, True]
    now += 1
    # The same cells are chosen again, but nobody knows whether the older result still means them.
    edit(path, now, [[0, 0, dict(v=3)]])
    now += 1
    assert add(book, now, source=moved) != result
    change(book, result, "choose", now - 1, now, source=moved, content=TABLE)
    assert read(result)["outdated"] is False
    change(book, result, "large", now, now)
    read(result, 422, code="CONTENT_TOO_LARGE")
    change(book, result, "gone", now, now)
    read(result, 404, code="CONTENT_UNAVAILABLE")
    change(book, result, "store", now, now, content=TABLE, expected=409)
    # Undo can bring a chart back, which has an ID of its own.
    change(book, shared["chart"], "gone", listed(book)[shared["chart"]]["place"], now)
    read(shared["chart"], 404)
    change(book, shared["chart"], "store", now, now, content=picture(png()))
    assert read(shared["chart"])["outdated"] is False
    for _ in range(2):
        remove(book, result)
    read(result, 404)
    print("PASS only who knows the place of a range stores it again, and one that is gone waits for a person")

    path, book = create([])
    results = [add(book, 1, source=dict(SOURCE, r1=row, r2=row)) for row in range(50)]
    assert len(set(results)) == 50
    assert request(f"workbooks/{book}/content", dict(shared=True, source=dict(SOURCE, r2=99), revision=1, content=TABLE), method="POST",
                   expected=413)["code"] == "CONTENT_LIMIT"
    assert add(book, 1, source=dict(SOURCE, r1=3, r2=3)) == results[3]
    full = picture(png(noise=b"n" * 2_000_000))
    for index in range(8):
        change(book, results[index], "store", 1, 1, content=full)
    change(book, results[8], "store", 1, 1, content=full, expected=413)
    assert read(results[8])["kind"] == "table"
    request(path, method="DELETE", revision=1)
    read(results[0], 404, code="CONTENT_UNAVAILABLE")
    print("PASS a workbook keeps at most 50 results and 16 MiB, and none after it was deleted")

    # Small results that grow later count too, whatever the workbook and whether they are shared.
    grown, books, refused = [], [], None
    for number in range(40):
        if number % 8 == 0:
            path, book = create([])
            books.append(path)
        result = add(book, 1, source=dict(SOURCE, r1=number, r2=number), shared=len(books) % 2 == 0)
        try:
            change(book, result, "store", 1, 1, content=full)
        except AssertionError:
            refused = result
            break
        grown.append((book, result))
    assert 20 < len(grown) <= 33 and refused, len(grown)
    assert change(book, refused, "store", 1, 1, content=full, expected=413)["code"] == "CONTENT_LIMIT"
    # A result that does not grow is renewed also at the limit.
    change(*grown[0], "store", 1, 1, content=full)
    change(*grown[1], "store", 1, 1, content=TABLE)
    change(book, refused, "store", 1, 1, content=full)
    for path in books:
        request(path, method="DELETE", revision=1)
    print("PASS all results of a member stay within 64 MiB, also when they grow later, and renewing at the limit works")


if __name__ == "__main__":
    globals()[sys.argv[1]](*sys.argv[2:])
