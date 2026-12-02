"""Stage the two private native executables for the Electron package."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
module = importlib.util.spec_from_file_location("piarc_driver_build", HERE / "build-computer-driver.py")
driver = importlib.util.module_from_spec(module)
module.loader.exec_module(driver)
NATIVE = ROOT / "apps/desktop/native/computer-use"
PEER = ROOT / "crates/piarc-core/src/computer/peer.m"


def service_source():
    identity = hashlib.sha256(driver.SPEC["sourceTreeSha256"].encode())
    inputs = sorted((NATIVE / "service").glob("*.rs"))
    for p in inputs:
        identity.update(p.name.encode() + b"\0" + p.read_bytes())
    root = driver.OUTPUT / "adapter-sources"
    root.mkdir(exist_ok=True)
    dest = root / identity.hexdigest()
    relative = Path(driver.SPEC["workspace"]) / "crates/cua-driver/src/bin/piarc-computer-service"
    # Check both the original and PiArc-owned inputs on cache hits before compiling.
    if not dest.exists():
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            work = Path(tmp) / "checkout"
            driver.prepare(work)
            shutil.copytree(NATIVE / "service", work / relative)
            try:
                work.rename(dest)
            except OSError:
                if not dest.is_dir():
                    raise
    for src in inputs:
        driver.check(dest / relative / src.name, driver.digest(src))
    baseline = driver.cached_source()
    # Git's --no-index comparison is unnecessary: compare a canonical tree digest after
    # excluding exactly the added binary's source directory.
    if driver.tree_digest(dest, omit=relative) != driver.tree_digest(baseline):
        raise ValueError("Altered adapter build source")
    if {p.name for p in (dest / relative).iterdir()} != {p.name for p in inputs}:
        raise ValueError("Unexpected adapter source")
    return dest / driver.SPEC["workspace"] / "Cargo.toml"


def stage(target, build, stage):
    receipt = json.loads((build / "build.json").read_text())
    if (receipt["target"] != target or receipt["patchSha256"] != driver.SPEC["patchSha256"]
            or receipt["cargoLockSha256"] != driver.SPEC["cargoLockSha256"]
            or receipt["upstreamCommit"] != driver.SPEC["commit"]):
        raise ValueError("Driver does not match the source recipe")
    if target.startswith("win32-") and receipt.get("windowsWorker") != driver.SPEC["windowsWorker"]:
        raise ValueError("Windows requires the restricted private-worker entry point")
    name = "cua-driver.exe" if target.startswith("win32-") else "cua-driver"
    notices = {"LICENSE.md","THIRD_PARTY_NOTICES.md","CARGO-NOTICES.txt","components.json","rustsec.json"}
    if (receipt.get("file") != name or set(receipt["payload"]) != notices | {name}
            or receipt["payload"][name] != receipt.get("sha256")):
        raise ValueError("Unexpected worker or incomplete distribution receipt")
    for member, expected in receipt["payload"].items():
        driver.check(build / member, expected)
    drv = build / name
    if not driver.binary_architecture(drv,target):
        raise ValueError("Wrong worker architecture")
    result = json.loads((build / "rustsec.json").read_text())
    if (result.get("lockSha256") != driver.SPEC["cargoLockSha256"]
            or result.get("fullLockVulnerabilities") != 0 or result.get("findings") != []
            or set(result.get("targetPackageCounts",{})) != set(driver.SPEC["targets"].values())):
        raise ValueError("The worker's four-target audit is missing or failed")
    if target.startswith("win32-"):
        driver.check_manifest(drv)
    triple = driver.SPEC["targets"][target]
    manifest = service_source()
    mac = target.startswith("darwin-")
    if mac != (sys.platform == "darwin") or not mac and sys.platform != "win32":
        raise ValueError("Use the native build platform")
    args = ["cargo", "+" + driver.TOOLCHAIN, "rustc", "--release", "--locked", "--manifest-path", manifest,
            "--target", triple, "-p", "cua-driver", "--bin", "piarc-computer-service"]
    build_dir = driver.OUTPUT / "adapter-cargo"
    env = {**os.environ,"CARGO_TARGET_DIR":str(build_dir),"PIARC_COMPUTER_DRIVER_SHA256":receipt["sha256"]}
    flags = env.get("CARGO_ENCODED_RUSTFLAGS", "")
    env["CARGO_ENCODED_RUSTFLAGS"] = "\x1f".join(filter(None, [flags, f"--remap-path-prefix={ROOT}=/piarc-build/project",
                                                           f"--remap-path-prefix={Path.home()}=/piarc-build/home"]))
    if mac:
        arch = "x86_64" if target.endswith("x64") else "arm64"
        native = build_dir / triple / "pair"
        native.mkdir(parents=True, exist_ok=True)
        objs = []
        for src in [NATIVE / "host.m", PEER]:
            obj = native / (src.stem+".o")
            subprocess.run(["xcrun","clang","-arch",arch,"-mmacosx-version-min=13.0","-fobjc-arc","-Wall","-Wextra",
                            "-Werror","-Wno-deprecated-declarations","-c",src,"-o",obj],check=True)
            objs.append(obj)
        subprocess.run(["xcrun","libtool","-static","-o",native / "libpiarc_pair.a",*objs],check=True)
        # The link input digest tracks Objective-C edits, including for incremental local builds.
        args += ["--", "-L", "native="+str(native), "-l", "static=piarc_pair",
                 "-l","framework=AppKit","-l","framework=ApplicationServices","-l","framework=Security",
                 "-l","framework=UniformTypeIdentifiers","-C","metadata="+driver.digest(native/"libpiarc_pair.a")[:16]]
    else:
        args += ["--features", "windows/Win32_Security_WinTrust,windows/Win32_Security_Cryptography,windows/Win32_Security_Cryptography_Catalog,windows/Win32_Security_Cryptography_Sip"]
    subprocess.run(args, env=env, cwd=ROOT, check=True)
    exe = build_dir / triple / "release" / ("piarc-computer-service" if mac else "piarc-computer-service.exe")
    if not driver.binary_architecture(exe,target):
        raise ValueError("Wrong adapter architecture")
    if mac:
        app = stage / "PiArc Computer.app"
        dest = app / "Contents/MacOS"
        dest.mkdir(parents=True)
        (app / "Contents/Info.plist").write_bytes(plistlib.dumps({
            "CFBundleExecutable":"PiArcComputer","CFBundleIdentifier":"cn.piarc.computer",
            "CFBundleName":"PiArc Computer","CFBundleDisplayName":"PiArc Computer",
            "CFBundlePackageType":"APPL","CFBundleVersion":"1","LSUIElement":True,
        }))
        program = dest / "PiArcComputer"
        shutil.copy2(exe,program)
        shutil.copy2(drv,dest/drv.name)
        subprocess.run(["codesign","--force","--sign","-","--options","runtime",app], check=True)
        subprocess.run(["codesign","--verify","--strict","--deep",app],check=True)
    else:
        driver.check_manifest(exe)
        program = stage / exe.name
        shutil.copy2(exe,program)
        shutil.copy2(drv,stage/drv.name)
    for name in ["LICENSE.md","THIRD_PARTY_NOTICES.md","CARGO-NOTICES.txt","components.json","rustsec.json","build.json"]:
        shutil.copy2(build/name,stage/name)
    return {"driver":receipt["sha256"],"service":driver.digest(program),"target":target}


def main():
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--target",required=True,choices=driver.SPEC["targets"])
    cli.add_argument("--driver-build",type=Path,help="Already admitted artifact directory from this build")
    args=cli.parse_args()
    build=args.driver_build.resolve() if args.driver_build else driver.build(args.target)
    root=ROOT/"target/computer-runtime"/args.target
    root.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        payload=Path(tmp)/"computer"
        payload.mkdir()
        receipt=stage(args.target,build,payload)
        (payload/"service.json").write_text(json.dumps(receipt,indent=2)+"\n")
        dest=root/driver.tree_digest(payload)
        try: payload.rename(dest)
        except OSError:
            if not dest.is_dir() or driver.tree_digest(dest)!=driver.tree_digest(payload): raise
        print(dest)


if __name__=="__main__":
    main()
