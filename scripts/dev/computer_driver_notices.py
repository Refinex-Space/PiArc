"""Assemble target-specific notices from the same Cargo graph used to build Cua."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tomllib

LEGAL_FILE = re.compile(r"^(licen[cs]e|copying|notice|copyright)($|[-._])", re.IGNORECASE)


def notices(manifest, triple, out, recipe):
    spec = json.loads((recipe / "source.json").read_text())
    fallback = {key: row["files"] for row in json.loads((recipe / "licenses/sources.json").read_text())
                for key in row["packages"]}
    cmd = ["--locked", "--manifest-path", str(manifest)]
    # The target tree includes build dependencies compiled for Cargo's host platform.
    cargo_version = subprocess.check_output(["cargo", "-vV"], text=True)
    host = next(line.removeprefix("host: ") for line in cargo_version.splitlines() if line.startswith("host: "))
    metadata = json.loads(subprocess.check_output(["cargo", "metadata", *cmd, "--format-version", "1",
                                                    "--filter-platform", triple, "--filter-platform", host]))
    packages = {(p["name"], p["version"]): p for p in metadata["packages"]}
    lock = tomllib.loads(manifest.with_name("Cargo.lock").read_text())
    sums = {(p["name"], p["version"]): p.get("checksum") for p in lock["package"]}
    graph = subprocess.check_output(["cargo", "tree", "--color", "never", *cmd, "-p", "cua-driver", "-e", "normal,build",
                                    "--target", triple, "--prefix", "none", "--format", "{p}"], text=True)
    keys = sorted({tuple(line.split(" (")[0].split(" v", 1)) for line in graph.splitlines()})
    source = manifest.parents[3]
    entries, texts = [], {}

    def add(path):
        data = path.read_bytes()
        key = hashlib.sha256(data).hexdigest()
        if key not in texts:
            texts[key] = data.decode("utf-8-sig")
        return key

    for key in keys:
        p = packages[key]
        root = Path(p["manifest_path"]).parent
        key_name = "@".join(key)
        ids = set()
        if p.get("license_file"):
            ids.add(add(root / p["license_file"]))
        for child in root.iterdir():
            if LEGAL_FILE.match(child.name) or child.name.lower() == "licenses":
                files = [child] if child.is_file() else child.rglob("*")
                ids.update(add(f) for f in files if f.is_file() and not f.is_symlink())
        for item in fallback.get(key_name, []):
            src = recipe / "licenses" / item["file"]
            if add(src) != item["sha256"]:
                raise ValueError("Supplemental notice does not match its source: " + key_name)
            ids.add(item["sha256"])
        if p["source"] is None and root.is_relative_to(source) and key[0] != "askama_derive":
            ids.add(add(source / "LICENSE.md"))
            origin = f"https://github.com/trycua/cua/tree/{spec['commit']}/{root.relative_to(source).as_posix()}"
        else:
            origin = f"https://static.crates.io/crates/{key[0]}/{key[0]}-{key[1]}.crate"
        for embedded in {"rquickjs-sys": ["quickjs/LICENSE"], "zstd-sys": ["zstd/LICENSE"]}.get(key[0], []):
            ids.add(add(root / embedded))
        if not ids or not p["license"] and not p["license_file"]:
            raise ValueError("Missing license or copyright notice for " + key_name)
        checksum = sums.get(key) or (spec["templateParser"]["sha256"] if key[0] == "askama_derive" else None)
        entries.append({"package": key_name, "license": p["license"], "source": origin,
                        "archiveSha256": checksum, "notices": sorted(ids)})
    (out / "components.json").write_text(json.dumps(entries, indent=2) + "\n", encoding="utf-8")
    with (out / "CARGO-NOTICES.txt").open("w", encoding="utf-8", newline="\n") as stream:
        stream.write("Cua Driver dependencies for " + triple + "\n")
        stream.write("components.json identifies exact sources, licenses and notice hashes.\n")
        for key in sorted(texts):
            stream.write("\n----- " + key + " -----\n" + texts[key].rstrip() + "\n")
