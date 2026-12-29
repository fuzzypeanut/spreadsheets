"""The version history over the real service: which states it keeps, and what limits it. run-settings.sh changes ages and sizes."""
import base64
import os
import sys

from content import SHEET, workbook
from settings import actor, other, request, root, write

STORAGE = "org.fuzzypeanut.spreadsheets.member-storage"


def new(title="History", **options):
    return request("workbooks", dict(title=title, content=workbook([[0, 0, dict(v=1)]], title)), method="POST", **{"expected": 201, **options})


def book():
    return "workbooks?id=" + (root/"history").read_text()


def edit(value=None, who=actor, entries=None, **options):
    """Stores the next revision, with its number in the first cell."""
    revision = request(book())["revision"]
    entries = entries or [[0, 0, dict(v=value or revision + 1)]]
    request(book() + "&operation=edit", dict(cells=[dict(sheet="sheet", entries=entries)]), who=who, revision=revision, **options)


def history(before=None):
    return request(book() + "&history=true" + (f"&before={before}" if before else ""))


def versions():
    found, before = [], None
    while True:
        page = history(before)
        found += [item["revision"] for item in page["items"]]
        before = page["before"]
        if not before:
            return found


def first(version):
    return request(f"{book()}&version={version}")["content"]["sheets"][0]["cells"][0][2]["v"]


def span(last, start):
    return list(range(last, start - 1, -1))


def begin():
    write("losses", new("Losses")["id"])
    write("history", new()["id"])
    for _ in range(40):
        edit()
    # Revisions 17 and 33 hold the whole workbook. Only the first one was copied, with the edits after it.
    assert versions() == span(41, 33) + span(17, 1), versions()
    for version in versions():
        assert first(version) == version
    for version in (18, 32):
        request(f"{book()}&version={version}", expected=404)
        request(f"{book()}&operation=restore&version={version}", method="PUT", revision=41, expected=404)
    assert [item["actor"] for item in history()["items"]] == [actor] * 26 and not history()["paused"]
    # An editor that was away still gets the edits that the history leaves out.
    synced = request(book() + "&operation=sync&since=17")
    assert not synced["reset"] and [item["revision"] for item in synced["edits"]] == [18, 19, 20]
    # A restore replaces the whole workbook. What it replaces stays.
    request(book() + "&operation=restore&version=5", method="PUT", revision=41)
    assert versions() == [42] + span(41, 33) + span(17, 1) and first(42) == 5 and first(41) == 41
    # A small edit soon after it adds nothing, an edit that replaces many cells does.
    edit(entries=[[row, 1, dict(v=row)] for row in range(1000)])
    assert versions() == [43, 42] + span(41, 33) + span(17, 1)
    edit(entries=[[row, 1, dict(v=0)] for row in range(1000)])
    revision = request(book())["revision"]
    request(book(), dict(title="History", content=workbook([[0, 0, dict(v=revision + 1)]], "History")), revision=revision)
    assert versions() == [45, 44, 43, 42] + span(41, 33) + span(17, 1)
    assert len(request(f"{book()}&version=43")["content"]["sheets"][0]["cells"]) == 1001
    print("PASS the history keeps what a large change replaces, and no copy for every edit")


def joined():
    """The other member may edit now, and the copies are two minutes old."""
    before = versions()
    edit(who=other)
    # The state that they changed has work of the owner.
    assert versions() == [46] + before
    for _ in range(3):
        edit(who=other)
    assert versions() == [49, 48, 47, 46] + before
    print("PASS the work of another member is kept before small changes too")


def losses():
    """The other member may edit now. Several small removals within a minute take new work of the owner away."""
    book = "workbooks?id=" + (root/"losses").read_text()
    def change(revision, rows, data, who=actor):
        request(book + "&operation=edit", dict(cells=[dict(sheet="sheet", entries=[[row, 1, data] for row in rows])]), who=who, revision=revision)
    # Revision 17 holds the whole workbook, and the history has no copy of it.
    for revision in range(1, 18):
        change(revision, [0], dict(v=revision))
    change(18, range(1, 601), dict(v="owner"))
    change(19, range(601, 1201), dict(v="owner"))
    change(20, range(1, 601), None, who=other)
    change(21, range(601, 1201), None, who=other)
    for revision in range(22, 50):
        change(revision, [0], dict(v=revision), who=other)
    listed = [item["revision"] for item in request(book + "&history=true")["items"]]
    assert span(33, 17) == [version for version in listed if 17 <= version <= 33] and 34 not in listed, listed
    assert len(request(book + "&version=20")["content"]["sheets"][0]["cells"]) == 1202
    print("PASS the history keeps new work that another member removes at once")


def aged():
    """The copies are older than the shortest interval."""
    for _ in range(34):
        edit()
    known = versions()
    assert known[0] == 83
    for version in known:
        if version > 45:
            assert first(version) == version
    print("PASS the history gets another copy after some time")


def crowded():
    """The copies from before large changes fill their share, and all are new."""
    before = versions()
    assert history()["paused"]
    revision = before[0]
    request(book(), dict(title="History", content=workbook([[0, 0, dict(v=revision + 1)]], "History")), revision=revision)
    after = versions()
    assert [version for version in after if version < 45] == [version for version in before if version < 45], (before, after)
    print("PASS new large changes do not push out the versions from before earlier ones, and the history says so")


def freed():
    """The oldest copy from before a large change is older than 30 days."""
    assert not history()["paused"]
    before = versions()
    revision = before[0]
    edit()
    request(book(), dict(title="History", content=workbook([[0, 0, dict(v=revision + 2)]], "History")), revision=revision + 1)
    after = versions()
    assert revision in after and revision + 1 in after and 41 not in after and 17 in after, (before, after)
    print("PASS after 30 days the oldest such version gives way, and those of the other kinds stay")


def heavy():
    """Many large edits, which the history leaves out."""
    book = new("Heavy")["id"]
    texts = [base64.b64encode(os.urandom(1500)).decode() for _ in range(900)]
    for revision in range(1, 25):
        # The same characters in another order count as one cell each.
        entries = [[row, 0, dict(v=text[revision * 70:] + text[:revision * 70])] for row, text in enumerate(texts)]
        request(f"workbooks?id={book}&operation=edit", dict(cells=[dict(sheet="sheet", entries=entries)]), revision=revision)
    listed = [item["revision"] for item in request(f"workbooks?id={book}&history=true")["items"]]
    assert listed[0] == 25 and listed[-1] == 1 and len(listed) < 12, listed
    # An editor that was away for some of them catches up. One that was away for all reads the workbook again.
    assert not request(f"workbooks?id={book}&operation=sync&since=20")["reset"]
    assert request(f"workbooks?id={book}&operation=sync&since=6")["reset"]


def full():
    """The member has no space left."""
    revision = request(book())["revision"]
    content = workbook([], "More")
    assert new(expected=413)["code"] == "STORAGE_LIMIT"
    assert request(book() + "&operation=duplicate", method="POST", revision=revision, expected=413)["code"] == "STORAGE_LIMIT"
    edit()
    request(book(), dict(title="History", content=workbook([[0, 0, dict(v=1)]], "History")), revision=revision + 1)
    assert versions()[:2] == [revision + 2, revision + 1]
    print("PASS a member at the storage limit can still read and edit, and gets no new workbooks")


def room():
    """The copies of the member are as large as they can be."""
    request("workbooks?id=" + new("Spare")["id"], method="DELETE", revision=1)
    revision = request("settings/server", admin=True)["revision"]
    from uuid import uuid4
    change = lambda value: dict(requestId=str(uuid4()), revision=revision, values={STORAGE: value})
    for value in (0, 10_001, "20", 1.5):
        request("settings/server", change(value), admin=True, expected=400)
    request("settings/server", change(20), expected=403)
    request("settings/personal", {**change(20), "revision": request()["revision"]}, expected=400)
    request("settings/server", change(20), admin=True)
    assert request("settings/effective")["values"][STORAGE] == dict(value=20, source="server")
    print("PASS copies never use up the space for workbooks, and only a server administrator sets it")


if __name__ == "__main__":
    globals()[sys.argv[1]]()
