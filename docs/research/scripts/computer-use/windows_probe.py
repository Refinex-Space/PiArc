"""Probe the released SDK/worker on a local interactive Windows test desktop."""
import argparse
import asyncio
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile
import uuid
import zipfile

DIGESTS = {
    "AMD64": "5445d66033204bb244e68ed8cdb569d8df7c51f65160dddcdae34600f3891358",
    "ARM64": "7bf9d14ea0ed390b830cd148f173f5403158fb9b69e800acf0d92ce7bf22a9f9",
}


async def run_probe(root, sdk):
    # Only our child supplies the window handle; only its exact button or field is addressable.
    marker = str(uuid.uuid4())
    name = "PiArcFixture-" + marker
    powershell = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    fixture = await asyncio.create_subprocess_exec(
        powershell, "-NoProfile", "-NonInteractive", "-STA", "-File",
        Path(__file__).with_name("windows-fixture.ps1"), marker,
        stdout=asyncio.subprocess.PIPE,
    )
    driver = session = None
    try:
        ready = json.loads(await asyncio.wait_for(fixture.stdout.readline(), 15))
        wid = ready["window"]
        standard = sdk.SessionPermissionMode.STANDARD
        opts = sdk.RuntimeAuthorizationOptions(
            allowed_modes=[standard], compatibility_mode=standard,
            compatibility_bounded_manifest_path=None, unrestricted_acknowledged=False,
            max_session_ttl_seconds=60, max_idle_ttl_seconds=30)
        environment = [sdk.EmbeddedEnvironmentVariable(name=k, value=v) for k, v in {
            "LOCALAPPDATA": str(root), "APPDATA": str(root), "CUA_DRIVER_RS_HOME": str(root),
            "CUA_TELEMETRY_ENABLED": "false", "CUA_DRIVER_RS_TELEMETRY_ENABLED": "0",
            "CUA_DRIVER_RS_UPDATE_CHECK": "0",
        }.items()]
        driver = sdk.CuaDriver.create_private_worker(sdk.PrivateWorkerOptions(
            binary_path=str(root / "cua_driver/bin/cua-driver.exe"),
            host_bundle_id="cn.piarc.spike.computer",
            startup_timeout_ms=10000, shutdown_timeout_ms=2000, environment=environment,
            configured_driver=sdk.ConfiguredDriverOptions(claude_code_compatibility=False,
                                                          authorization=opts),
            inherit_stderr=False))
        meta = await driver.metadata()
        if meta.driver_version != "0.68.0" or driver.socket_path() or meta.pid == os.getpid():
            raise RuntimeError("Unexpected worker identity")
        session = sdk.create_trusted_session(driver, sdk.TrustedSessionOptions(
            public_session="fixture", mode=standard, ttl_seconds=60, idle_ttl_seconds=30,
            bounded_manifest_path=None))
        windows = await session.list_windows(sdk.ListWindowsInput(pid=fixture.pid, on_screen_only=None))
        owned = {w.window_id for w in windows.windows if w.pid == fixture.pid}
        if wid == ready["decoy"] or not {wid, ready["decoy"]} <= owned:
            raise RuntimeError("The driver could not resolve both fixture windows")
        result = {"driver": meta.driver_version, "architecture": platform.machine(),
                  "windowsFound": len(owned), "clicks": 0, "textMatched": False,
                  "decoyClicks": 0, "receipts": {}}
        target = {"kind": "window", "pid": fixture.pid, "window_id": wid}
        for op, role, label in [("click", "Button", name), ("type_text", "Edit", name + "-field")]:
            observation = await session.call_tool("get_window_state", json.dumps({
                "pid": fixture.pid, "window_id": wid, "tree_format": "elements",
                "full_output": True, "include_accessibility_tree": True, "include_screenshot": True}))
            state = json.loads(observation.structured_json or "{}")
            if observation.is_error or (state.get("pid"), state.get("window_id")) != (fixture.pid, wid):
                raise RuntimeError("Missing exact-window observation")
            result["imageReceived"] = bool(observation.images)
            elements = [e for e in state.get("elements", [])
                        if e.get("role") == role and e.get("label") == label]
            if len(elements) != 1 or not elements[0].get("element_token"):
                raise RuntimeError("Fixture element could not be identified uniquely")
            args = {"target": target, "element_token": elements[0]["element_token"],
                    "delivery_mode": "background"}
            if op == "type_text":
                args["text"] = "原生窗口"
            receipt = await session.call_tool(op, json.dumps(args))
            result["receipts"][op] = {"isError": receipt.is_error, "code": receipt.error_code}
            # Never repeat an action. Wait for the independent WinForms callback.
            try:
                event = json.loads(await asyncio.wait_for(fixture.stdout.readline(), 2))
            except TimeoutError:
                break
            result["clicks"] += int(event.get("clicked") is True)
            result["decoyClicks"] += int(event.get("decoyClicked") is True)
            result["textMatched"] |= event.get("textMatched") is True
        # Drain late/duplicate callbacks before deciding the result.
        while True:
            try:
                line = await asyncio.wait_for(fixture.stdout.readline(), 0.3)
            except TimeoutError:
                break
            if not line:
                break
            event = json.loads(line)
            result["clicks"] += int(event.get("clicked") is True)
            result["decoyClicks"] += int(event.get("decoyClicked") is True)
            result["textMatched"] |= event.get("textMatched") is True
        return result
    finally:
        try:
            if session is not None:
                session.close()
            if driver is not None:
                await driver.shutdown()
        finally:
            if fixture.returncode is None:
                fixture.terminate()
            await fixture.wait()


def check_selfbuilt(build):
    repo = Path(__file__).resolve().parents[4]
    spec = json.loads((repo / "third-party/cua-driver/source.json").read_text())
    receipt = json.loads((build / "build.json").read_text())
    audit = json.loads((build / "rustsec.json").read_text())
    target = {"AMD64": "win32-x64", "ARM64": "win32-arm64"}[platform.machine().upper()]
    if (receipt["target"] != target or receipt["upstreamCommit"] != spec["commit"]
            or receipt["patchSha256"] != spec["patchSha256"] or receipt["cargoLockSha256"] != spec["cargoLockSha256"]
            or audit["lockSha256"] != spec["cargoLockSha256"] or audit["fullLockVulnerabilities"] or audit["findings"]):
        raise ValueError("Expected the admitted self-built worker for the current Windows architecture")
    worker = build / "cua-driver.exe"
    with worker.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != receipt["sha256"]:
            raise ValueError("Worker differs from the signed-off build receipt")
    if receipt.get("windowsWorker") != spec["windowsWorker"]:
        raise ValueError("Expected the restricted Windows worker entry point")
    return worker


def refused(program, args):
    # Keep stdin OPEN during the probe. A worker that accepts input and then exits on EOF
    # must fail this check. Exit code 2 is the distributor's pre-dispatch rejection.
    with subprocess.Popen([program,*args],stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
        try:
            code = child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
            raise RuntimeError(f"{program.name} accepted an unpaired launch")
        if code != 2:
            raise RuntimeError(f"{program.name} returned {code}, expected the pre-dispatch refusal")


def check_package(build):
    if (build / "resources/computer").is_dir():
        build = build / "resources/computer"
    worker = check_selfbuilt(build)
    repo = Path(__file__).resolve().parents[4]
    sys.path.insert(0, str(repo / "scripts/dev"))
    from computer_driver_pe import check_manifest
    check_manifest(worker)
    refused(worker, ["--version"])
    refused(worker, ["__private-worker","--generation",str(uuid.uuid4())])
    service = build / "piarc-computer-service.exe"
    if service.exists():
        receipt = json.loads((build / "service.json").read_text())
        with service.open("rb") as f:
            if hashlib.file_digest(f,"sha256").hexdigest() != receipt["service"]:
                raise ValueError("Service differs from the packaged receipt")
        check_manifest(service)
        refused(service, [])
    print(json.dumps({"workerPrivateEntry":True,"servicePrivateEntry":True if service.exists() else None,
                      "interactiveGui":"notRun"},indent=2))
    return 0


def main():
    if sys.platform != "win32":
        sys.exit("This probe requires an interactive Windows test desktop.")
    if len(sys.argv) == 3 and sys.argv[1] == "--worker":
        root = Path(sys.argv[2])
        sys.path.insert(0, str(root))
        import cua_driver
        report = asyncio.run(asyncio.wait_for(run_probe(root, cua_driver), 50))
        print(json.dumps(report, indent=2), flush=True)
        ok = (report["imageReceived"] and report["clicks"] == 1 and report["textMatched"]
              and report["decoyClicks"] == 0)
        return 0 if ok else 1
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("wheel", nargs="?", type=Path, help="Pinned 0.68.0 wheel for the Python binding sources")
    cli.add_argument("--build","--package", type=Path, help="Check the exact shipped worker and service refuse an unrelated caller")
    args = cli.parse_args()
    if args.build is not None:
        return check_package(args.build.resolve())
    if not args.wheel:
        cli.error("provide a pinned upstream wheel for the isolated GUI baseline, or --package for the private build")
    wheel = args.wheel
    with wheel.open("rb") as source:
        digest = hashlib.file_digest(source, "sha256").hexdigest()
    if digest != DIGESTS.get(platform.machine().upper()):
        sys.exit("Unexpected wheel hash or architecture.")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        with zipfile.ZipFile(wheel) as archive:
            for name in archive.namelist():
                if not name.startswith("cua_driver/") or name.endswith("cua-driver-uia.exe"):
                    continue
                archive.extract(name, root)
        # Windows keeps the SDK DLL mapped until the child interpreter exits.
        return subprocess.run([sys.executable, "-I", __file__, "--worker", str(root)],
                              timeout=60).returncode


if __name__ == "__main__":
    raise SystemExit(main())
