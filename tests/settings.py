"""Use a disposable real Authorization service and PostgreSQL with synthetic actor proofs."""
import base64
import json
from pathlib import Path
import ssl
import subprocess
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4

root = Path("/fixture")
action = "org.fuzzypeanut.spreadsheets.personal"
workload = "fp.workload." + "0" * 64
actor = "bffffa2f-48e8-4113-9d7c-d0c24c34b64e"
other = "46de3c9a-04d8-41ce-a54e-dde67e4dcbac"
url = "https://client:8080/api/v1/plugins/org.fuzzypeanut.spreadsheets/spreadsheets"

def resource(org):
    return dict(organizationId=org, owner="org.fuzzypeanut.spreadsheets", type="platform.route", id="personal",
                capabilityVersion="1.0.0")

def write(name, value):
    (root/name).write_text(value if isinstance(value, str) else json.dumps(value))

def run(*args):
    return subprocess.check_output(args, cwd=root)

# The application's roles are named as the deployment controller names a plugin's: <database>_m and <database>_r.
def role_name(service, role):
    return {"migration": "m", "runtime": "r"}[role] if service == "spreadsheets" else role


def prepare():
    for service, position in (("authorization","first"), ("spreadsheets","second")):
        for role in ("migration", "runtime"):
            password = (root/f"{position}-{role}").read_text().strip()
            write(f"{service}-{role}", f"postgresql://fp_{service}_{role_name(service, role)}:{password}@postgres/fp_{service}?sslrootcert=/fixture/ca.crt")
    run("openssl", "genpkey", "-algorithm", "ED25519", "-out", "issuer.pem")
    run("openssl", "pkey", "-in", "issuer.pem", "-pubout", "-out", "issuer.pub")
    run("openssl", "genpkey", "-algorithm", "ED25519", "-outform", "DER", "-out", "readiness.pk8")
    run("openssl", "pkey", "-inform", "DER", "-in", "readiness.pk8", "-pubout", "-out", "readiness.pub")
    write("trust", {"fixture-issuer": {"public_key_file":"/run/fp/issuer.pub","scopes":["authorization:check"]}})
    grants = ["platform.settings." + name for name in ("server.manage","organization.manage","diagnose")]
    write("ceiling", {"allow":[action, *grants]})
    # The same actor has the same route permission in both organizations.
    for org in ("org-first", "org-second"):
        place = dict(organizationId=org, owner="fp.authorization", type="platform.organization", id=org, capabilityVersion="1.0.0")
        write(f"policy-{org}", dict(organization={"allow":[action, *grants]}, groups={},
            members={who:{"scopes":{"allow":[action, *grants] if who == actor else [action]}} for who in (actor, other)},
            sharing_directory={"visibleAccounts":[actor, other]},
            entitlements=[dict(actorId=who, action=action, effect="allow", resource=resource(org)) for who in (actor, other)]
            + [dict(actorId=actor, action=a, effect="allow", resource=place) for a in grants]))
    write("gateway-ca.crt", (root/"ca.crt").read_text())
    write("application.json", dict(databaseUrl=(root/"spreadsheets-runtime").read_text(),
            authorizationOrigin="https://fp-client:8443", workloadIdentity=workload, organization="org-first",
            services={"origin":"https://gateway-services:8445"},
            audit=dict(issuer=workload,origin="https://fp-client:8443",key=encoded((root/"readiness.pk8").read_bytes()))))
    write("application-second.json", {**json.loads((root/"application.json").read_text()), "organization":"org-second"})
    return

def encoded(value):
    return base64.urlsafe_b64encode(value).decode().rstrip("=")

def token(org, who, **extra):
    now = int(time.time())
    header = encoded(b'{"alg":"EdDSA","typ":"JWT"}')
    claims = encoded(json.dumps(dict(iss="fixture-issuer", aud="fp.authorization", sub=who, scope="authorization:check",
        jti=str(uuid4()), organization_id=org, action=action,
        resource_owner="org.fuzzypeanut.spreadsheets",resource_type="platform.route",resource_id="personal",
        capability_version="1.0.0", **{**dict(iat=now, nbf=now, exp=now+5), **extra})).encode())
    payload = f"{header}.{claims}"
    from tempfile import NamedTemporaryFile
    with NamedTemporaryFile(dir=root) as message:
        message.write(payload.encode())
        message.flush()
        signed = run("openssl","pkeyutl","-sign","-rawin","-inkey","issuer.pem","-in",message.name)
    return payload + "." + encoded(signed)

def request(path="settings/personal", fields=None, who=actor, expected=200, admin=False, org="org-first", method=None, revision=None, key=None, timeout=60, proof={}):
    method = method or ("GET" if fields is None else "PUT")
    tls = ssl.create_default_context(cafile=root/"ca.crt")
    tls.load_cert_chain(root/"tls.crt",root/"tls.key")
    headers = {"Authorization":"Bearer "+token(org, who, **({"delegated_by":"admin-gateway"} if admin else {}), **proof),"Content-Type":"application/json"}
    if method != "GET":
        headers["Idempotency-Key"] = key or str(uuid4())
    if revision is not None:
        headers["If-Match"] = f'"{revision}"'
    target = url.rsplit("/",1)[0] + "/" + path
    try:
        answer = urlopen(Request(target, method=method, headers=headers,
                                 data=json.dumps(fields,separators=(",",":")).encode() if fields else None), context=tls, timeout=timeout)
    except HTTPError as error:
        answer = error
    with answer:
        assert answer.status == expected, (method, answer.status, expected)
        result = json.load(answer)
        if path.startswith("settings/") and expected in (200, 409):
            schema = "Conflict" if expected == 409 else "Diagnosis" if "/diagnosis/" in path else (
                "Effective" if path.endswith("/effective") else "Snapshot")
            with (root/"settings.jsonl").open("a") as transcript:
                if method == "PUT":
                    print(json.dumps(["Write", fields]), file=transcript)
                print(json.dumps([schema, result]), file=transcript)
        return result

def ready():
    for _ in range(30):
        try:
            return request()
        except (URLError, AssertionError):
            time.sleep(1)
    raise AssertionError("Settings did not become ready")

def settings():
    key = "org.fuzzypeanut.spreadsheets.theme"
    assert ready() == {"revision":0,"values":{}}
    update = dict(requestId=str(uuid4()),revision=0,values={key:"dark"})
    started = time.monotonic()
    saved = request(fields=update)
    assert request("settings/effective")["values"][key] == dict(value="dark",source="personal")
    assert time.monotonic() - started <= 5
    print("PASS a saved setting applies to the next request within five seconds")
    assert saved == {"revision":1,"values":{key:"dark"}}
    assert request(fields=update) == saved
    assert request(fields={**update,"requestId":str(uuid4())},expected=409)["code"] == "STALE_REVISION"
    assert request(fields={**update,"values":{key:"light"}},expected=409)["code"] == "REQUEST_ID_REUSED"
    request(fields=dict(requestId=str(uuid4()),revision=1,values={key:False}),expected=400)
    assert request(who=other)["values"] == {}
    request(org="org-second",expected=403)
    # A proof that is not valid for Authorization says nothing about the member.
    now = int(time.time())
    for proof in (dict(exp=now-1), dict(iat=now+30, nbf=now+30, exp=now+35)):
        assert request(proof=proof, expected=503)["code"] == "SPREADSHEETS_UNAVAILABLE"
    report = "settings/diagnosis/" + actor
    request(report,expected=403)
    request(report,admin=True,who=other,expected=403)
    diagnosis = request(report,admin=True)
    assert diagnosis == request("settings/effective")
    assert diagnosis["values"][key] == dict(value="dark",source="personal")
    exercise_edits()
    print("PASS settings validation, diagnosis, isolation and replay")

def exercise_edits():
    meta = {field:[] for field in ("merges","condFormats","validations","charts","comments","rowSizes","colSizes","hiddenRows","hiddenCols")}
    meta.update(gridlines=True,dims=dict(rows=51000,cols=10),frozen=dict(rows=0,cols=0))
    sheet = dict(id="sheet",name="Ledger",meta=meta,cells=[])
    content = dict(format="fuzzypeanut-sheets",version=1,title="Ledger",sheets=[sheet],names=[])
    created = request("workbooks",dict(title="Ledger",content=content),method="POST",expected=201)
    path = "workbooks?id="+created["id"]
    route = path+"&operation=edit"
    entries = [[row,0,dict(v=row)] for row in range(50000)]
    delta = dict(cells=[dict(sheet="sheet", entries=entries)])
    key = str(uuid4())
    saved = request(route,delta,revision=1,key=key)
    assert saved["revision"] == 2 and request(route,delta,revision=1,key=key) == saved
    entries.append([50000,0,dict(v=50000)])
    request(route,delta,revision=2,expected=400)
    loaded = request(path)
    assert loaded["revision"] == 2
    assert loaded["content"]["sheets"][0]["cells"] == entries[:-1]
    write("large-workbook",path)
    print("PASS one atomic 50,000-cell edit, replay and unchanged data after an oversized edit")

def persisted():
    assert len(request((root/"large-workbook").read_text())["content"]["sheets"][0]["cells"]) == 50000
    assert ready()["revision"] == 1
    assert request(fields=dict(revision=1,requestId=str(uuid4()),values={"org.fuzzypeanut.spreadsheets.theme":None}))["values"] == {}
    print("PASS settings persistence and reset")

def two_organizations(step):
    """PRD 0066 S-11: one account in two organizations, each served by its own deployment on the same database."""
    key = "org.fuzzypeanut.spreadsheets.theme"
    home, foreign = ("org-second", "org-first") if step == "second" else ("org-first", "org-second")
    for attempt in range(30):
        try:
            stored = request(org=home)
            break
        except URLError:
            if attempt == 29:
                raise
            time.sleep(1)
    def save(value):
        return request(org=home, fields=dict(requestId=str(uuid4()), revision=stored["revision"], values={key:value}))
    def effective():
        return request("settings/effective", org=home)["values"][key]
    # Each deployment refuses the other organization, whose policy grants this account the same permissions.
    request(org=foreign, expected=403)
    request("settings/diagnosis/" + actor, admin=True, org=foreign, expected=403)
    if step == "first":
        assert save("dark")["values"] == {key:"dark"}
    elif step == "second":
        assert stored == {"revision":0,"values":{}}
        assert save("light") == {"revision":1,"values":{key:"light"}}
        assert effective() == dict(value="light", source="personal")
        report = request("settings/diagnosis/" + actor, admin=True, org=home)
        assert report["values"][key] == dict(value="light", source="personal")
    else:
        assert stored["values"] == {key:"dark"} and effective() == dict(value="dark", source="personal")
        assert save(None)["values"] == {}
        print("PASS one account keeps separate settings and diagnoses in two organizations on one database")

if __name__ == "__main__":
    {"prepare":prepare,"crud":settings,"persisted":persisted,
     "two-organizations":lambda: two_organizations(sys.argv[2])}[sys.argv[1]]()
