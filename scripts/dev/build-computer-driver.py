"""Build PiArc's pinned Cua private worker. Python and Cargo are build-time tools only."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tarfile
import tempfile
import tomllib
import urllib.request

from computer_driver_notices import notices
from computer_driver_pe import check_manifest

ROOT = Path(__file__).resolve().parents[2]
RECIPE = ROOT / "third-party/cua-driver"
SPEC = json.loads((RECIPE / "source.json").read_text())
CACHE = ROOT / ".tools/cache/computer-driver"
OUTPUT = ROOT / "target/computer-driver"
TOOLCHAIN = tomllib.loads((ROOT / "rust-toolchain.toml").read_text())["toolchain"]["channel"]


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def check(path, sha):
    if digest(path) != sha:
        raise ValueError(f"Unexpected SHA-256 for {path.name}")


def upstream():
    revision = SPEC["commit"]
    for repo in [ROOT / "reference/cua", CACHE / revision]:
        if repo.is_dir() and subprocess.run(["git", "-C", repo, "cat-file", "-e", revision + "^{commit}"],
                                             capture_output=True).returncode == 0:
            return repo
    CACHE.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=CACHE) as scratch:
        repo = Path(scratch) / "upstream"
        subprocess.run(["git", "init", "--bare", "-q", repo], check=True)
        subprocess.run(["git", "-C", repo, "fetch", "--no-tags", "--depth=1", SPEC["upstream"], revision], check=True)
        fetched = subprocess.check_output(["git", "-C", repo, "rev-parse", "FETCH_HEAD"], text=True).strip()
        if fetched != revision:
            raise ValueError("Git returned a different revision")
        destination = CACHE / revision
        try:
            repo.rename(destination)
        except OSError:
            if not destination.is_dir():
                raise
        return destination


def parser_archive():
    record = SPEC["templateParser"]
    name = record["url"].rsplit("/", 1)[1]
    cargo = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo"))
    cached = [CACHE / name, *(cargo / "registry/cache").glob("*/" + name)]
    for path in cached:
        if path.is_file():
            check(path, record["sha256"])
            return path
    CACHE.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=CACHE) as scratch:
        path = Path(scratch) / name
        with urllib.request.urlopen(record["url"], timeout=60) as response, path.open("wb") as stream:
            shutil.copyfileobj(response, stream)
        check(path, record["sha256"])
        path.replace(CACHE / name)
    return CACHE / name


def tree_digest(source, omit=None):
    files = []
    for directory, subdirs, names in os.walk(source):
        subdirs[:] = [d for d in subdirs if d != ".git" and (Path(directory)/d).relative_to(source) != omit]
        for name in (*subdirs, *names):
            if (Path(directory) / name).is_symlink():
                raise ValueError("Unexpected symlink in the pinned source tree")
        files.extend(Path(directory) / name for name in names)
    result = hashlib.sha256()
    for path in sorted(files, key=lambda f: f.relative_to(source).as_posix()):
        result.update(path.relative_to(source).as_posix().encode() + b"\x00")
        result.update(bytes.fromhex(digest(path)))
    return result.hexdigest()


# The pinned tree digest is byte-exact. Git for Windows sets core.autocrlf=true system-wide and
# defaults core.eol to native, which would rewrite the archived and patched files to CRLF.
GIT = ["git", "-c", "core.autocrlf=false", "-c", "core.eol=lf"]


def export_tree(repo, revision, paths, destination):
    with tempfile.TemporaryFile() as archive:
        subprocess.run([*GIT, "-C", repo, "archive", "--format=tar", revision, *paths],
                       stdout=archive, check=True)
        archive.seek(0)
        with tarfile.open(fileobj=archive) as tar:
            tar.extractall(destination, filter="data")


def apply_patch(directory, patch):
    # An independent repository keeps git apply relative to the extracted root.
    subprocess.run([*GIT, "-C", directory, "init", "--quiet"], check=True)
    subprocess.run([*GIT, "-C", directory, "apply", "--whitespace=error-all", patch], check=True)


def prepare(source):
    check(RECIPE / "driver.patch", SPEC["patchSha256"])
    check(RECIPE / "Cargo.lock", SPEC["cargoLockSha256"])
    source.mkdir(parents=True, exist_ok=True)
    if any(source.iterdir()):
        raise ValueError("Source destination must be empty")
    export_tree(upstream(), SPEC["commit"], SPEC["paths"], source)
    ws = source / SPEC["workspace"]
    with tarfile.open(parser_archive()) as tar:
        tar.extractall(ws / "vendor", filter="data")
    apply_patch(source, RECIPE / "driver.patch")
    shutil.copyfile(RECIPE / "Cargo.lock", ws / "Cargo.lock")
    if tree_digest(source) != SPEC["sourceTreeSha256"]:
        raise ValueError("Prepared sources do not match the pinned tree")
    return ws / "Cargo.toml"


def cached_source():
    parent = OUTPUT / "sources"
    parent.mkdir(parents=True, exist_ok=True)
    destination = parent / SPEC["sourceTreeSha256"]
    if not destination.exists():
        with tempfile.TemporaryDirectory(dir=parent) as name:
            staged = Path(name) / "checkout"
            prepare(staged)
            try:
                staged.rename(destination)
            except OSError:
                if not destination.is_dir():
                    raise
    if tree_digest(destination) != SPEC["sourceTreeSha256"]:
        raise ValueError(f"Changed build cache: {destination}")
    return destination


def binary_architecture(binary, target):
    with binary.open("rb") as stream:
        header = stream.read(64)
        if target.startswith("darwin-"):
            magic, cpu = struct.unpack_from("<II", header)
            return magic == 0xfeedfacf and cpu == {"darwin-arm64": 0x100000c, "darwin-x64": 0x1000007}[target]
        if header[:2] != b"MZ":
            return False
        stream.seek(struct.unpack_from("<I", header, 0x3c)[0])
        signature, machine = struct.unpack("<4sH", stream.read(6))
        return signature == b"PE\0\0" and machine == {"win32-arm64": 0xaa64, "win32-x64": 0x8664}[target]


def audit(manifest, directory):
    report = directory / "rustsec.json"
    with report.open("w", encoding="utf-8") as stream:
        result = subprocess.run([sys.executable, ROOT / "scripts/ci/audit-computer-driver.py", manifest],
                                stdout=stream)
    if result.returncode:
        if report.stat().st_size:
            print(report.read_text(), file=sys.stderr)
        raise RuntimeError("Cua Driver failed the dependency audit")
    deny = ROOT / ".tools/bin" / ("cargo-deny.exe" if sys.platform == "win32" else "cargo-deny")
    driver_manifest = manifest.parent / "crates/cua-driver/Cargo.toml"
    subprocess.run([deny, "--manifest-path", driver_manifest, "--config", ROOT / "deny.toml",
                    "--locked", "check", "advisories", "licenses", "bans", "sources"], check=True, stdout=sys.stderr)
    return report


def windows_worker_source(baseline, destination):
    """Use the private SDK worker entry point only, with kernel-bound parent stdio."""
    pin = SPEC["windowsWorker"]
    patch = RECIPE / "windows-worker.patch"
    peer = ROOT / "apps/desktop/native/computer-use/service/windows_peer.rs"
    check(patch, pin["patchSha256"])
    check(peer, pin["peerSha256"])
    shutil.copytree(baseline, destination, ignore=shutil.ignore_patterns(".git"))
    apply_patch(destination, patch)
    shutil.copyfile(peer, destination / SPEC["workspace"] / "crates/cua-driver/src/piarc_windows_peer.rs")
    return destination


def build(target):
    if target.split("-")[0] != sys.platform:
        raise ValueError("Build macOS targets on macOS and Windows targets on Windows with its SDK.")
    OUTPUT.mkdir(parents=True, exist_ok=True)
    triple = SPEC["targets"][target]
    with tempfile.TemporaryDirectory(prefix="build-", dir=OUTPUT) as tmp:
        scratch = Path(tmp)
        source = cached_source()
        if target.startswith("win32-"):
            source = windows_worker_source(source, scratch / "windows-worker")
        manifest = source / SPEC["workspace"] / "Cargo.toml"
        stage = scratch / "payload"
        stage.mkdir()
        audit(manifest, stage)
        build_dir = OUTPUT / "cargo"
        env = {**os.environ, "CARGO_TARGET_DIR": str(build_dir)}
        # Source locations from this disposable tree must not enter the shipped executable.
        flags = env.get("CARGO_ENCODED_RUSTFLAGS", "")
        env["CARGO_ENCODED_RUSTFLAGS"] = "\x1f".join(filter(None, [
            flags, f"--remap-path-prefix={source}=/piarc-build/cua",
            f"--remap-path-prefix={Path.home()}=/piarc-build/home",
        ]))
        subprocess.run(["cargo", "+" + TOOLCHAIN, "build", "--release", "--locked", "--target", triple,
                        "--manifest-path", manifest, "-p", "cua-driver", "--bin", "cua-driver"],
                       check=True, cwd=ROOT, env=env)
        name = "cua-driver.exe" if sys.platform == "win32" else "cua-driver"
        binary = stage / name
        shutil.copy2(build_dir / triple / "release" / name, binary)
        if not binary_architecture(binary, target):
            raise ValueError("Driver architecture does not match its destination")
        if sys.platform == "darwin":
            subprocess.run(["codesign", "--force", "--sign", "-", "--options", "runtime",
                            "--identifier", "cn.piarc.cua-driver", binary], check=True)
            subprocess.run(["codesign", "--verify", "--strict", binary], check=True)
        else:
            check_manifest(binary)
        for relative in ["LICENSE.md", SPEC["workspace"] + "/THIRD_PARTY_NOTICES.md"]:
            shutil.copyfile(source / relative, stage / Path(relative).name)
        notices(manifest, triple, stage, RECIPE)
        sha = digest(binary)
        receipt = {"version": SPEC["version"], "upstreamCommit": SPEC["commit"],
                   "patchSha256": SPEC["patchSha256"], "cargoLockSha256": SPEC["cargoLockSha256"],
                   "toolchain": TOOLCHAIN, "target": target, "triple": triple, "file": name,
                   "bytes": binary.stat().st_size, "sha256": sha}
        if target.startswith("win32-"):
            receipt["windowsWorker"] = SPEC["windowsWorker"]
        receipt["payload"] = {f.name: digest(f) for f in sorted(stage.iterdir())}
        (stage / "build.json").write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
        parent = OUTPUT / target
        parent.mkdir(exist_ok=True)
        destination = parent / digest(stage / "build.json")
        try:
            stage.rename(destination)
        except OSError:
            if not destination.is_dir():
                raise
            for filename, expected in receipt["payload"].items():
                check(destination / filename, expected)
            if json.loads((destination / "build.json").read_text()) != receipt:
                raise ValueError("Existing output belongs to a different build")
        return destination


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    options = cli.add_mutually_exclusive_group(required=True)
    options.add_argument("--prepare", type=Path, help="Prepare a new source tree for inspection and tests")
    options.add_argument("--target", choices=SPEC["targets"], help="Build a single distribution target")
    args = cli.parse_args()
    print(prepare(args.prepare.resolve()) if args.prepare else build(args.target))
