"""Workbook content over the real service: who may read what, and in which amounts."""
import base64
import json
import sys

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


def prepare():
    path, small = create([[0, 0, dict(v="removed before sharing")], [1, 0, dict(v="public")]])
    edit(path, 1, [[0, 0, dict(v="also removed")]])
    edit(path, 2, [[0, 0, None]])
    # More than one part of 512 KiB.
    _, large = create([[row, 0, dict(v="x" * 1000)] for row in range(1200)])
    write("shared", dict(small=small, large=large))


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


if __name__ == "__main__":
    {"prepare": prepare, "readers": lambda: readers(sys.argv[2])}[sys.argv[1]]()
