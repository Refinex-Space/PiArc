"""Create a small pure-wheel fixture entirely inside a temporary test checkout."""
import base64
import hashlib
import pathlib
import sys
import zipfile

project = pathlib.Path(sys.argv[1])
variant = sys.argv[2] if len(sys.argv) > 2 else "good"
name, version = "project_probe", "1.0.0"
info = f"{name}-{version}.dist-info"
files = {
    f"{name}/__init__.py": b"def answer():\n    return 42\n",
    f"{info}/METADATA": f"Metadata-Version: 2.1\nName: {name}\nVersion: {version}\n".encode(),
    f"{info}/WHEEL": b"Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
}
if variant == "startup":
    files["startup.pth"] = b"import project_probe\n"
rows = []
for path, data in files.items():
    digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
    rows.append(f"{path},sha256={digest},{len(data)}")
if variant == "record":
    rows.append("../outside.py,,")
rows.append(f"{info}/RECORD,,")
files[f"{info}/RECORD"] = ("\n".join(rows) + "\n").encode()
wheelhouse = project / "wheelhouse"
wheelhouse.mkdir(exist_ok=True)
archive = wheelhouse / f"{name}-{version}-py3-none-any.whl"
with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as wheel:
    for path, data in files.items():
        wheel.writestr(path, data)
digest = hashlib.sha256(archive.read_bytes()).hexdigest()
(project / "requirements.lock").write_text(f"{name}=={version} --hash=sha256:{digest}\n")
