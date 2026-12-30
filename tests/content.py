"""Workbook content over the real service: who may read what, and in which amounts."""
import base64
from concurrent.futures import ThreadPoolExecutor
import json
import sys
import time

from settings import actor, other, request, write, root

SHEET = dict(
    id="sheet", name="Ledger", cells=[],
    meta=dict({field: [] for field in ("merges","condFormats","validations","charts","comments","rowSizes","colSizes","hiddenRows","hiddenCols")},
              gridlines=True, dims=dict(rows=51000, cols=10), frozen=dict(rows=0, cols=0)))


def workbook(cells, title="Shared"):
    return dict(format="fuzzypeanut-sheets", version=1, title=title, sheets=[{**SHEET, "cells": cells}], names=[])


def create(cells):
    created = request("workbooks", dict(title="Shared", content=workbook(cells)), method="POST", expected=201)
    return "workbooks?id=" + created["id"], created["id"]


def edit(path, revision, entries):
    return request(path + "&operation=edit", dict(cells=[dict(sheet="sheet", entries=entries)]), revision=revision)


def discuss(book, change, **options):
    return request(f"workbooks?id={book}&operation=comment", change, method="POST", **options)


def prepare():
    path, small = create([[0, 0, dict(v="removed before sharing")], [1, 0, dict(v="public")]])
    edit(path, 1, [[0, 0, dict(v="also removed")]])
    edit(path, 2, [[0, 0, None]])
    # A sheet removed by an edit, and one removed by a saved copy.
    trimmed = []
    for replaced in (False, True):
        both = workbook([])
        both["sheets"].append({**SHEET, "id": "old", "name": "Old"})
        book = request("workbooks", dict(title="Shared", content=both), method="POST", expected=201)["id"]
        for sheet in ("sheet", "old"):
            discuss(book, dict(action="add", sheet=sheet, anchor=dict(r1=0, c1=0, r2=0, c2=0), text="about " + sheet))
        if replaced:
            request("workbooks?id=" + book, dict(title="Shared", content=workbook([])), revision=1)
        else:
            headers = [{field: SHEET[field] for field in ("id", "name", "meta")}]
            request(f"workbooks?id={book}&operation=edit", dict(sheets=headers, cells=[]), revision=1)
        trimmed.append(book)
    # More than one part of 512 KiB.
    _, large = create([[row, 0, dict(v="x" * 1000)] for row in range(1200)])
    write("shared", dict(small=small, large=large, trimmed=trimmed))


def readers(role):
    shared = json.loads((root/"shared").read_text())
    path = "workbooks?id=" + shared["small"]

    def reads(query="", **options):
        return request(path + query, who=other, **options)

    current = reads()
    assert current["role"] == role and current["revision"] == 3
    assert reads("&version=3")["content"] == current["content"]
    for query in ("&history=true", "&version=1", "&version=2", "&version=1&operation=chunk"):
        assert reads(query, expected=403)["code"] == "ACCESS_DENIED"
    # No kept part exists for this revision, and the workbook has changed since.
    reads("&version=1&operation=chunk&offset=1", expected=412)
    synced = reads("&operation=sync&since=1")
    assert synced["edits"] == [dict(revision=3, actor=actor, delta=dict(cells=[dict(sheet="sheet", entries=[[0, 0, None]])]))], synced
    assert "removed" not in json.dumps([current, synced])
    # The owner still has all of it.
    assert len(request(path + "&history=true")["items"]) == 3
    assert "removed before sharing" in json.dumps(request(path + "&version=1"))
    assert "also removed" in json.dumps(request(path + "&operation=sync&since=1"))
    print(f"PASS a {role} reads the present workbook and its changes, without earlier content")

    for book in shared["trimmed"]:
        route = f"workbooks?id={book}&operation=comment&sheet="
        assert [thread["text"] for thread in request(route + "sheet", who=other)["threads"]] == ["about sheet"]
        assert request(route + "old", who=other) == request(route + "unknown", who=other) == dict(threads=[])
        removed = request(route + "old")["threads"]
        assert [thread["text"] for thread in removed] == ["about old"]
        if role == "commenter":
            discuss(book, dict(action="reply", thread=removed[0]["id"], text="a reply"), who=other, expected=404)
    print(f"PASS a {role} does not get the discussions of a removed sheet")

    path = "workbooks?id=" + shared["large"]
    route = path + "&operation=chunk"
    first = request(route, who=other)
    revision, data = first["revision"], b""
    part = first
    changed = dict(v=f"changed while a {role} reads")
    edit(path, revision, [[0, 0, changed]])
    while True:
        data += base64.urlsafe_b64decode(part["contentChunk"] + "==")
        if part["nextOffset"] is None:
            break
        assert part["nextOffset"] == len(data)
        part = request(f"{route}&version={revision}&offset={len(data)}", who=other)
        assert part["revision"] == revision
    cells = json.loads(data)["sheets"][0]["cells"]
    assert len(cells) == 1200 and cells[0][2] != changed
    # A new start reads the new revision. The one before it cannot be opened.
    assert request(route, who=other)["revision"] == revision + 1
    request(f"{route}&version={revision}", who=other, expected=403)
    print(f"PASS a {role} finishes reading a large workbook that changes in between")


def abandoned():
    """The caller holds a lock on the table. Eight requests ask for the library, and leave before there is an answer."""
    def ask(_):
        try:
            request("workbooks", timeout=4)
        except (OSError, AssertionError):
            pass
    with ThreadPoolExecutor(8) as pool:
        list(pool.map(ask, range(8)))


def stopped():
    """The caller stops the database while this request waits in it."""
    started = time.monotonic()
    request("workbooks", expected=503, timeout=100)
    waited = time.monotonic() - started
    assert 50 < waited < 80, waited


def locked():
    """The caller holds a lock on the table for longer than the service waits."""
    started = time.monotonic()
    request("workbooks", expected=503)
    waited = time.monotonic() - started
    assert waited < 14, waited


def star():
    small = json.loads((root/"shared").read_text())["small"]
    request(f"workbooks?id={small}&operation=star", method="PUT")


def groups():
    """The caller shared content with more groups than Authorization is asked for at once."""
    for view in ("shared", "recent"):
        assert request("workbooks?view=" + view, who=other)["items"]
    print("PASS many shared groups do not end the lists of other members")


def audited():
    """The next start of the service delivers its audit records to the stub below."""
    config = json.loads((root/"application.json").read_text())
    write("application.json", {**config, "audit": {**config["audit"], "origin": "https://fp-client:8444"}})


def audit():
    """Platform Audit, which never takes the oldest record."""
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import ssl
    never = []

    class Stub(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_):
            pass

        def do_POST(self):
            event = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            never[:] = never or [event["id"]]
            outcome = "denied" if event["action"].endswith(".content-refused") else "success"
            self.send_response(409 if event["id"] in never or event["outcome"] != outcome else 201)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"{}")

    server = ThreadingHTTPServer(("", 8444), Stub)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(root/"tls.crt", root/"tls.key")
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    server.serve_forever()


if __name__ == "__main__":
    {"abandoned": abandoned, "audit": audit, "audited": audited, "groups": groups, "star": star, "stopped": stopped, "locked": locked, "prepare": prepare, "readers": lambda: readers(sys.argv[2])}[sys.argv[1]]()
