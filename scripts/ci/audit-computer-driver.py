"""Check the four target dependency graphs of a Cua Driver release candidate."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
TARGETS = ("aarch64-apple-darwin", "x86_64-apple-darwin",
           "aarch64-pc-windows-msvc", "x86_64-pc-windows-msvc")


def dependencies(manifest):
    result = {}
    for target in TARGETS:
        tree = subprocess.check_output([
            "cargo", "tree", "--locked", "--manifest-path", manifest, "--target", target,
            "-p", "cua-driver", "-e", "normal,build", "--prefix", "none", "--format", "{p}",
        ], text=True)
        packages = set()
        for line in tree.splitlines():
            match = re.fullmatch(r"([\w-]+) v([^ ]+)(?: .*)?", line)
            if not match:
                raise ValueError(f"Unexpected Cargo tree row for {target}")
            packages.add(match.groups())
        if not any(name == "cua-driver" for name, _ in packages):
            raise ValueError(f"Missing driver root for {target}")
        for key in packages:
            result.setdefault(key, []).append(target)
    return result


def scan(manifest):
    lock = manifest.with_name("Cargo.lock")
    tree = dependencies(manifest)
    audit = ROOT / ".tools/bin" / ("cargo-audit.exe" if sys.platform == "win32" else "cargo-audit")
    response = subprocess.run([audit, "audit", "--file", lock, "--json"],
                              stdout=subprocess.PIPE, text=True)
    if response.returncode not in (0, 1):
        raise RuntimeError(f"cargo-audit exited with {response.returncode}")
    document = json.loads(response.stdout)
    vulnerabilities = document["vulnerabilities"]
    if len(vulnerabilities["list"]) != vulnerabilities["count"]:
        raise ValueError("Incomplete cargo-audit vulnerability list")
    findings = []
    groups = {"vulnerability": vulnerabilities["list"], **document["warnings"]}
    for category, entries in groups.items():
        for item in entries:
            package = item["package"]
            targets = tree.get((package["name"], package["version"]))
            if targets:
                advisory = item.get("advisory") or {}
                findings.append({"kind": category, "crate": package["name"],
                                 "version": package["version"], "targets": targets,
                                 "advisory": advisory.get("id"), "affected": item.get("affected"),
                                 "patched": (item.get("versions") or {}).get("patched", [])})
    # Membership in the binary's dependency graph does not establish function reachability.
    # Preserve target restrictions and every match for review, including yanked versions.
    return {"edges": ["normal", "build"], "driverVersion": next(v for n, v in tree if n == "cua-driver"),
            "lockSha256": hashlib.sha256(lock.read_bytes()).hexdigest(),
            "advisoryDatabase": document["database"], "fullLockVulnerabilities": vulnerabilities["count"],
            "targetPackageCounts": {t: sum(t in values for values in tree.values()) for t in TARGETS},
            "findings": sorted(findings, key=lambda x: (x["kind"], x["crate"], x["advisory"] or ""))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path, help="Pinned upstream Rust workspace Cargo.toml")
    args = parser.parse_args()
    report = scan(args.manifest.resolve(strict=True))
    print(json.dumps(report, indent=2))
    return int(bool(report["findings"]) or report["fullLockVulnerabilities"] != 0)


if __name__ == "__main__":
    raise SystemExit(main())
