"""The largest accepted requests, alone and at the same time, against the service with the memory that its manifest declares."""
import base64
from concurrent.futures import ThreadPoolExecutor
import json
import ssl
import sys
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import uuid4

from content import workbook
from settings import actor, other, ready, root, token, url, write

PART = 512 * 1024
LARGEST = 24 * 1024 * 1024
CELLS = 450_000


def send(path, body=None, method="GET", who=actor, revision=None):
    tls = ssl.create_default_context(cafile=root/"ca.crt")
    tls.load_cert_chain(root/"tls.crt", root/"tls.key")
    headers = {"Authorization": "Bearer " + token("org-first", who), "Content-Type": "application/json", "Idempotency-Key": str(uuid4())}
    if revision is not None:
        headers["If-Match"] = f'"{revision}"'
    try:
        answer = urlopen(Request(url.rsplit("/", 1)[0] + "/" + path, method=method, headers=headers, data=body), context=tls, timeout=120)
    except HTTPError as error:
        answer = error
    with answer:
        return answer.status, json.load(answer)


def together(count, call):
    """Every call ends with an answer: either the result or a refusal that asks to try again."""
    with ThreadPoolExecutor(count) as pool:
        def timed(number):
            started = time.monotonic()
            return call(number), round(time.monotonic() - started, 1)
        ended = list(pool.map(timed, range(count)))
    # The time tells who refused: Authorization after about 1.3 seconds, the memory after 2, the limit for a request after 60.
    print("  ", " ".join(f"{answer[0]}:{seconds}s" for answer, seconds in ended), flush=True)
    answers = [answer for answer, _ in ended]
    statuses = [status for status, _ in answers]
    assert set(statuses) <= {200, 201, 400, 412, 413, 503}, statuses
    return answers


def filled(size):
    """A body of this size with as many small values as fit."""
    start, item, end = b'{"title":"Dense","content":[', b'{"a":1},', b'0]}'
    return start + item * ((size - len(start) - len(end)) // len(item)) + end


def largest():
    cells = [[row, column, dict(v=row, s=dict(b=1))] for row in range(CELLS // 10) for column in range(10)]
    return json.dumps(workbook(cells, "Largest"), separators=(",", ":")).encode()


def upload(data, who=actor):
    identifier = str(uuid4())
    path = f"workbooks?operation=import&id={identifier}&offset="
    for offset in range(0, len(data), PART):
        part = json.dumps(dict(data=base64.urlsafe_b64encode(data[offset:offset+PART]).decode().rstrip("="))).encode()
        status, answer = send(path + str(offset), part, "PUT", who)
        assert status == 200, answer
    return path + str(len(data)), identifier


def numbers():
    """The database writes numbers out, so a short one can become long."""
    def text(value, count=1):
        cells = ",".join('[%d,0,{"v":%s}]' % (row, value) for row in range(count))
        return json.dumps(workbook([]), separators=(",", ":")).replace('"cells":[]', '"cells":[%s]' % cells)
    def save(value, count=1):
        return send("workbooks", ('{"title":"Shared","content":%s}' % text(value, count)).encode(), "POST")
    assert save("0e-16000")[0] == save("1e999")[0] == 400
    status, book = save("1e-300")
    assert status == 201, book
    path = "workbooks?id=" + book["id"]
    assert send(path)[1]["content"]["sheets"][0]["cells"] == [[0, 0, dict(v=1e-300)]]
    assert save("1e300", 90_000)[0] == 413
    edit = lambda value, count: ('{"cells":[{"sheet":"sheet","entries":[%s]}]}' % ",".join('[%d,1,{"v":%s}]' % (row, value) for row in range(count))).encode()
    assert send(path + "&operation=edit", edit("0e-16000", 1), "PUT", revision=1)[0] == 400
    assert send(path + "&operation=edit", edit("1e300", 9_000), "PUT", revision=1)[0] == 413
    assert send(path + "&operation=edit", edit("1e300", 100), "PUT", revision=1)[0] == 200
    assert send(path)[0] == 200
    print("PASS stored numbers keep a bounded length", flush=True)


def dense():
    for count in (1, 4):
        for operation in ("", "?operation=validate"):
            answers = together(count, lambda number: send("workbooks" + operation, filled(LARGEST), "POST", (actor, other)[number % 2]))
            # There is memory to read all of them, so none is refused for now.
            assert {status for status, _ in answers} == {400}
    ready()
    print("PASS bodies with very many small values are refused and the service stays available", flush=True)


def dense_import():
    path, _ = upload(filled(LARGEST))
    assert send(path, method="POST")[0] == 400
    ready()
    print("PASS an uploaded file with very many small values is refused and the service stays available", flush=True)


def imported():
    path, identifier = upload(largest())
    status, answer = send(path, method="POST")
    assert status == 200, answer
    write("largest", identifier)
    ready()
    print("PASS the largest workbook can be imported", flush=True)


def opened():
    path = "workbooks?id=" + (root/"largest").read_text()
    assert send(path + "&operation=chunk")[0] == 200
    answers = together(8, lambda number: send(path + "&operation=chunk"))
    assert 200 in {status for status, _ in answers}
    ready()
    print("PASS the largest workbook can be opened, also by several requests at the same time", flush=True)


def edited():
    path = "workbooks?id=" + (root/"largest").read_text()
    entries = [[row, 5, dict(v=row, s=dict(b=2))] for row in range(45_000)]
    delta = json.dumps(dict(cells=[dict(sheet="sheet", entries=entries)]), separators=(",", ":")).encode()
    status, answer = send(path + "&operation=edit", delta, "PUT", revision=1)
    assert status == 200, answer
    together(6, lambda number: send(path + "&operation=edit", delta, "PUT", revision=2))
    together(6, lambda number: send(path + "&operation=sync&since=1") if number % 2 else send(path + "&operation=chunk"))
    ready()
    print("PASS the largest workbook can be edited, also while others open it", flush=True)


def mixed():
    """Many members at once, on a service that has already handled large requests."""
    path = "workbooks?id=" + (root/"largest").read_text()
    book = json.loads(largest())
    book["title"] = "Mixed"
    body = json.dumps(dict(title="Mixed", content=book), separators=(",", ":")).encode()
    calls = [lambda who: send("workbooks", body, "POST", who), lambda who: send(path + "&operation=chunk"),
             lambda who: send("workbooks?operation=validate", body, "POST", who), lambda who: send("workbooks", filled(LARGEST), "POST", who)]
    for _ in range(2):
        answers = together(20, lambda number: calls[number % 4]((actor, other)[number // 4 % 2]))
        assert {200, 201} & {status for status, _ in answers}
    ready()
    print("PASS many large requests at the same time leave the service available", flush=True)


def refused(path, method, body=None, revision=None):
    status, answer = send(path, body, method, revision=revision)
    assert (status, answer["code"]) == (413, "WORKBOOK_DENSE"), (status, answer)


def heavy(objects):
    """A workbook of a few MiB for which the database needs very much memory."""
    text = json.dumps(workbook([[0, 0, dict(v=1, s=dict(x=[]))]], "Dense"), separators=(",", ":"))
    return text.replace('"x":[]', '"x":[%s0]' % ('{"a":1},' * objects)).encode()


def crowded():
    path, _ = upload(heavy(1_990_000))
    refused(path, "POST")
    status, book = send("workbooks", b'{"title":"Dense","content":%s}' % heavy(1), "POST")
    assert status == 201, book
    write("dense", book["id"])
    print("PASS a workbook that takes too much memory in the database is refused", flush=True)


def outgrown():
    """The caller made the stored workbook larger than the limit, as one from an earlier release can be."""
    path = "workbooks?id=" + (root/"dense").read_text()
    edit = lambda column, cell: json.dumps(dict(cells=[dict(sheet="sheet", entries=[[0, column, cell]])])).encode()
    assert send(path + "&operation=chunk")[0] == 200
    refused(path + "&operation=edit", "PUT", edit(1, dict(v=1)), 1)
    refused(path + "&operation=duplicate", "POST", revision=1)
    status, answer = send(path + "&operation=edit", edit(0, dict(v=2)), "PUT", revision=1)
    assert status == 200, answer
    assert send(path)[1]["content"]["sheets"][0]["cells"] == [[0, 0, dict(v=2)]]
    ready()
    print("PASS a stored workbook above the limit opens and can become smaller, but not larger", flush=True)


STEPS = dict(numbers=numbers, dense=dense, dense_import=dense_import, imported=imported, opened=opened, edited=edited, mixed=mixed, crowded=crowded)
if __name__ == "__main__":
    for step in sys.argv[1:] or STEPS:
        {**STEPS, "outgrown": outgrown}[step]()
