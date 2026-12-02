"""Stage or exercise the code-pinned two-application spike, without touching previously granted apps."""
import argparse
import hashlib
import json
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile


HERE = Path(__file__).resolve().parent
HOST = "PiArc Computer Control Spike.app"
CORE = "PiArc Paired Controller.app"
SELF_BUILT_HOST = "PiArc Self-Built Computer.app"
SELF_BUILT_CORE = "PiArc Self-Built Controller.app"


def signature(app):
    subprocess.run(["codesign", "--verify", "--deep", "--strict", app], check=True)
    details = subprocess.run(["codesign", "-dvvv", app], check=True, capture_output=True,
                             text=True).stderr
    return next(line.split("=")[1] for line in details.splitlines() if line.startswith("CDHash="))


def build_app(target, executable, identifier, extra, payload=None):
    contents = target / "Contents"
    (contents / "MacOS").mkdir(parents=True)
    shutil.copy2(executable, contents / "MacOS/peer")
    if payload:
        resources = contents / "Resources"
        resources.mkdir()
        for name in ["cua-driver", "piarc_probe"]:
            shutil.copy2(payload / name, resources / name)
        shutil.copytree(payload / "Fixture.app", resources / "Fixture.app", symlinks=True)
    (contents / "Info.plist").write_bytes(plistlib.dumps({
        "CFBundleIdentifier": identifier, "CFBundleName": target.stem,
        "CFBundleExecutable": "peer", "CFBundlePackageType": "APPL", "CFBundleVersion": "1",
        "CFBundleShortVersionString": "1.0.0", "LSUIElement": True, **extra}))
    subprocess.run(["codesign", "--sign", "-", "--force", "--options", "runtime", target],
                   check=True, capture_output=True)
    return signature(target)


def stage(original):
    signature(original)
    info = plistlib.loads((original / "Contents/Info.plist").read_bytes())
    if (info["CFBundleIdentifier"], info["CFBundleShortVersionString"]) != ("cn.piarc.spike.computer", "1.1.0"):
        raise ValueError("Expected the known extended fixture bundle")
    payload = original / "Contents/Resources/spike"
    with (payload / "cua-driver").open("rb") as binary:
        if hashlib.file_digest(binary, "sha256").hexdigest() != "bdbebbb8161f02327af5583ecf3bab8e19e8590f2461058d816d64b4162804da":
            raise ValueError("Unexpected arm64 driver")
    stage_pair(payload, False)


def stage_pair(payload, self_built):
    directory = Path(tempfile.mkdtemp(prefix="paired-", dir=HERE.parents[3] / "tmp/computer-use-spike"))
    obj, executable = directory / "peer.o", directory / "peer"
    subprocess.run(["xcrun", "clang", "-std=c17", "-Wall", "-Wextra", "-Werror", "-DPIARC_PEER_LIBRARY",
                    "-c", HERE / "peer-auth.c", "-o", obj], check=True)
    subprocess.run(["xcrun", "swiftc", "-import-objc-header", HERE / "peer-channel.h",
                    HERE / "paired-host.swift", obj, "-framework", "Security", "-o", executable], check=True)
    prefix = "cn.piarc.spike.selfbuilt-" if self_built else "cn.piarc.spike.paired-"
    host, core = (SELF_BUILT_HOST, SELF_BUILT_CORE) if self_built else (HOST, CORE)
    pin = build_app(directory / core, executable, prefix + "controller",
                    {"PiArcFixtureBrokerID": prefix + "computer"})
    build_app(directory / host, executable, prefix + "computer",
              {"PiArcFixtureControllerCDHash": pin}, payload)
    print(directory)


def stage_selfbuilt(build):
    # Use the same patched and locked Rust source for the SDK client and worker.
    root = HERE.parents[3]
    spec = json.loads((root / "third-party/cua-driver/source.json").read_text())
    receipt = json.loads((build / "build.json").read_text())
    audit = json.loads((build / "rustsec.json").read_text())
    if (receipt["target"] != "darwin-arm64" or receipt["upstreamCommit"] != spec["commit"]
            or receipt["patchSha256"] != spec["patchSha256"] or receipt["cargoLockSha256"] != spec["cargoLockSha256"]
            or audit["lockSha256"] != spec["cargoLockSha256"] or audit["fullLockVulnerabilities"]
            or audit["findings"]):
        raise ValueError("Expected an admitted build of the current recipe")
    with (build / "cua-driver").open("rb") as worker:
        if hashlib.file_digest(worker, "sha256").hexdigest() != receipt["sha256"]:
            raise ValueError("Self-built worker does not match the build receipt")
    with tempfile.TemporaryDirectory(prefix="piarc-sdk-probe-") as name:
        state = Path(name)
        manifest = Path(subprocess.check_output([sys.executable, root / "scripts/dev/build-computer-driver.py",
                                                 "--prepare", state / "source"], text=True).strip())
        examples = manifest.parent / "crates/cua-driver-sdk/examples"
        examples.mkdir(exist_ok=True)
        shutil.copyfile(HERE / "probe.rs", examples / "piarc_probe.rs")
        target = root / "target/computer-driver/fixture-cargo"
        subprocess.run(["cargo", "+" + receipt["toolchain"], "build", "--locked", "--target-dir", target,
                        "--manifest-path", manifest, "-p", "cua-driver-sdk", "--example", "piarc_probe"],
                       check=True, cwd=root)
        shutil.copy2(target / "debug/examples/piarc_probe", state / "piarc_probe")
        subprocess.run(["strip", "-S", state / "piarc_probe"], check=True)
        subprocess.run(["codesign", "--force", "--sign", "-", state / "piarc_probe"], check=True)
        fixture = state / "Fixture.app/Contents"
        (fixture / "MacOS").mkdir(parents=True)
        (fixture / "Info.plist").write_bytes(plistlib.dumps({"CFBundleIdentifier": "cn.piarc.spike.fixture",
            "CFBundleName": "PiArc Spike Fixture", "CFBundleExecutable": "Fixture", "CFBundlePackageType": "APPL",
            "CFBundleVersion": "1"}))
        subprocess.run(["swiftc", HERE / "fixture.swift", "-o", fixture / "MacOS/Fixture"], check=True)
        subprocess.run(["codesign", "--force", "--sign", "-", fixture.parent], check=True)
        shutil.copy2(build / "cua-driver", state / "cua-driver")
        stage_pair(state, True)


def run(directory):
    names = (SELF_BUILT_HOST, SELF_BUILT_CORE) if (directory / SELF_BUILT_HOST).exists() else (HOST, CORE)
    host, core = (directory / n for n in names)
    pin = signature(host)
    if signature(core) != plistlib.loads((host / "Contents/Info.plist").read_bytes())["PiArcFixtureControllerCDHash"]:
        raise ValueError("Controller no longer matches the sealed pin")
    with tempfile.TemporaryDirectory(prefix="piarc-cu-", dir="/tmp") as name:
        state = Path(name)
        subprocess.run(["open", "-n", "-g", "-W", core, "--args", host, pin, state],
                       timeout=55, check=True)
        result = json.loads((state / "paired.json").read_text())
    obs = result["result"]
    fixture = obs["fixture"]
    ok = (not result["controllerAX"] and not result["controllerScreen"] and result["peerAuthenticated"]
          and obs["hostAX"] and obs["hostScreen"] and obs["accessibility"] and obs["screenRecording"]
          and obs.get("pixelMatches") is True and fixture["clicks"] == 1 and fixture["textMatched"]
          and fixture["scrollChanged"] and fixture["dragChanged"] and not fixture["decoyChanged"]
          and obs["initiallyBackground"] and not fixture["frontChanged"] and not fixture["fixtureActivated"]
          and not fixture["pointerChanged"])
    print(json.dumps({"verified": ok, **result}, indent=2))
    return 0 if ok else 1


def series(directory):
    """Run a fixed five-trial series, preserving every exit code and activation trace."""
    results = []
    with tempfile.TemporaryDirectory(prefix="piarc-focus-") as name:
        scratch = Path(name)
        watcher = scratch / "observer"
        subprocess.run(["xcrun", "swiftc", HERE / "focus-observer.swift", "-o", watcher], check=True)
        for index in range(5):
            evidence = scratch / f"fixture-{index}.json"
            trace = scratch / f"front-{index}.json"
            child = subprocess.run([watcher, sys.executable, Path(__file__).resolve(), "run",
                                    directory, evidence, trace], timeout=65)
            results.append({"exit": child.returncode, "report": json.loads(evidence.read_text()),
                            **json.loads(trace.read_text())})
    print(json.dumps(results, indent=2))
    return 0 if all(x["exit"] == 0 and all(event["role"] == "initial" for event in x["frontmost"])
                    for x in results) else 1


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("mode", choices=["stage", "stage-selfbuilt", "run", "series"])
    cli.add_argument("target", type=Path)
    args = cli.parse_args()
    mode, target = args.mode, args.target
    if mode == "stage":
        stage(Path(target).resolve())
    elif mode == "stage-selfbuilt":
        stage_selfbuilt(target.resolve())
    elif mode == "run":
        sys.exit(run(Path(target).resolve()))
    elif mode == "series":
        sys.exit(series(Path(target).resolve()))
    else:
        sys.exit("Expected stage <extended Electron fixture bundle> or run/series <paired bundle directory>")
