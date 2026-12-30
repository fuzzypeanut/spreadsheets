#!/usr/bin/env bash
# Check the actual editor bundle with a disposable key and a synthetic OCI descriptor.
set -euo pipefail
cd "$(dirname "$0")/.."
platform=$(cd "${FP_PLATFORM_DIR:?Set FP_PLATFORM_DIR to the platform checkout}" && pwd)
dist=${FP_TEST_DIST:?Set FP_TEST_DIST to the native distribution}
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
docker run --rm -i -v "$PWD:/app:ro" -v "$platform/contracts:/contracts:ro" -v "$dist:/dist:ro" "$python" sh -se <<'SH'
pip install -q --disable-pip-version-check --no-cache-dir --require-hashes -r /app/tests/manifest-requirements.lock
cd "$(mktemp -d)"
mkdir blobs
openssl genpkey -algorithm ED25519 -out test.key
printf fixture >image
digest=$(sha256sum image | cut -d" " -f1)
cp image "blobs/$digest"
package() { python -B /app/package.py blobs "localhost/fuzzypeanut-spreadsheets@sha256:$digest" /dist/main.js test.key "$1"; }
package manifest.json
openssl pkey -in test.key -pubout -out test.pub
python - <<'PYTEST'
import base64, hashlib, json, subprocess
from pathlib import Path
from jsonschema import Draft202012Validator
manifest = json.loads(Path("manifest.json").read_text())
Draft202012Validator(json.loads(Path("/contracts/plugin-manifest.schema.json").read_text()),
                    format_checker=Draft202012Validator.FORMAT_CHECKER).validate(manifest)
assert manifest["id"] == "org.fuzzypeanut.spreadsheets"
files = "org.fuzzypeanut.files"
assert manifest["dependencies"] == [{"id": files, "range": ">=1.0.0-dev.16 <2.0.0", "optional": False}]
registrations = manifest["registrations"]
assert registrations["navigation"]["parent"] == files
[contribution] = registrations["contributions"]
assert contribution == {"id": "open-editor", "point": files + ".office-editors", "version": "1.0.0",
                        "handler": "open-editor", "label": "Open in Spreadsheets", "order": 200,
                        "permission": manifest["id"] + ".personal", "context": []}
assert any(route["id"] == "personal" and route["permission"] == contribution["permission"]
           for route in registrations["routes"])
print("PASS Spreadsheets requires Files and contributes its editor under the personal route permission")
fields = {field["id"]: field for field in manifest["settings"]}
assert set(fields) == set(['org.fuzzypeanut.spreadsheets.member-storage', 'org.fuzzypeanut.spreadsheets.theme'])
for key, row in fields.items():
    expected = ["server"] if key.endswith(".member-storage") else ["server", "organization", "personal"] if key.endswith(".page-setup") else ["personal"]
    assert row["levels"] == expected
    if len(expected) > 1: assert row["rule"] == "override"
assert fields['org.fuzzypeanut.spreadsheets.theme']["title"] == "Editor theme"
assert fields['org.fuzzypeanut.spreadsheets.theme']["choices"] == ["system", "light", "dark"]
signature = manifest["integrity"].pop("signature")
Path("signature").write_bytes(base64.urlsafe_b64decode(signature + "=="))
Path("payload").write_text(json.dumps(manifest, sort_keys=True, separators=(",", ":")))
subprocess.run(["openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-inkey", "test.pub",
                "-in", "payload", "-sigfile", "signature"], check=True)
for path in Path("blobs").iterdir():
    assert hashlib.sha256(path.read_bytes()).hexdigest() == path.name
asset = manifest["frontend"]["assets"][0]
assert asset["digest"] == "sha256:" + hashlib.sha256(Path("/dist/main.js").read_bytes()).hexdigest()
contract = Path("/contracts/capabilities/office-resources.openapi.json").read_bytes()
assert contract == Path("/app/office-resources.openapi.json").read_bytes()
assert manifest["capabilities"]["provided"][0]["contract"]["digest"] == "sha256:" + hashlib.sha256(contract).hexdigest()
[shown] = [one for one in manifest["capabilities"]["provided"] if one.get("interface")]
content = Path("/contracts/services/fp.content.provider-1.0.0.openapi.json").read_bytes()
assert content == Path("/app/fp.content.provider-1.0.0.openapi.json").read_bytes()
assert (shown["interface"], shown["version"], shown["route"]) == ("fp.content.provider", "1.0.0", "personal")
assert shown["contract"]["digest"] == "sha256:" + hashlib.sha256(content).hexdigest()
assert manifest["services"][0]["migration"]["targetRevision"] == max(p.name.split("_")[0] for p in Path("/app/migrations").glob("*.sql"))
print("PASS signed spreadsheets manifest, native module, Office contract and migration target")
PYTEST
# Reusing intact staged assets works. A corrupt descriptor or any corrupt
# staged asset must fail before a new signed manifest is created.
package second.json
for blob in blobs/*; do
    mv "$blob" saved
    printf corrupt >"$blob"
    if package rejected.json 2>error; then echo "Signed a corrupt blob" >&2; exit 1; fi
    grep -q "missing or invalid content-addressed blob" error
    test ! -e rejected.json
    mv saved "$blob"
done
echo "PASS rejected every corrupted staged blob before signing"
SH
