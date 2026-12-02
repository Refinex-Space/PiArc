"""Exercise public SDK shutdown and restart against a real owned macOS worker; no desktop I/O."""
import asyncio
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import zipfile


def create(sdk, root):
    standard = sdk.SessionPermissionMode.STANDARD
    env = [sdk.EmbeddedEnvironmentVariable(name=key, value=value) for key, value in {
        "HOME": str(root), "CUA_DRIVER_RS_HOME": str(root), "CUA_DRIVER_RS_UPDATE_CHECK": "0",
        "CUA_DRIVER_RS_TELEMETRY_ENABLED": "0", "CUA_TELEMETRY_ENABLED": "false",
    }.items()]
    return sdk.CuaDriver.create_private_worker(sdk.PrivateWorkerOptions(
        binary_path=str(root / "cua_driver/bin/cua-driver"),
        host_bundle_id="cn.piarc.spike.faults", startup_timeout_ms=10000, shutdown_timeout_ms=500,
        configured_driver=sdk.ConfiguredDriverOptions(claude_code_compatibility=False,
            authorization=sdk.RuntimeAuthorizationOptions(
                allowed_modes=[standard], compatibility_mode=standard,
                compatibility_bounded_manifest_path=None, unrestricted_acknowledged=False,
                max_session_ttl_seconds=30, max_idle_ttl_seconds=30)),
        environment=env, inherit_stderr=False))


def signal_owned(pid, sig):
    # waitpid rejects every process that is not our own unreaped child.
    if os.waitpid(pid, os.WNOHANG) != (0, 0):
        raise RuntimeError("Worker already exited")
    os.kill(pid, sig)


async def outcome(awaitable, sdk):
    try:
        await awaitable
        return "completed"
    except sdk.DriverError.ActionInterrupted as error:
        return "interrupted:" + error.completion.name
    except sdk.DriverError as error:
        return type(error).__name__


async def reaped(pid):
    for _ in range(100):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        await asyncio.sleep(.02)
    return False


async def exercise(root, sdk):
    report = {}
    for mode in ["exit", "stalled"]:
        driver = create(sdk, root)
        pid = (await driver.metadata()).pid
        if driver.socket_path() or pid == os.getpid():
            raise RuntimeError("Expected private worker")
        try:
            signal_owned(pid, signal.SIGSTOP)
            stopped, status = os.waitpid(pid, os.WUNTRACED)
            if stopped != pid or not os.WIFSTOPPED(status):
                raise RuntimeError("Failed to pause the owned worker")
            pending = asyncio.create_task(outcome(driver.metadata(), sdk))
            # Only read metadata. The action path is never exercised on the user's desktop.
            await asyncio.sleep(.15)
            if pending.done():
                raise RuntimeError("Request did not remain in flight")
            t0 = time.monotonic()
            if mode == "exit":
                signal_owned(pid, signal.SIGKILL)
                interrupted = await asyncio.wait_for(pending, 4)
                shutdown = await asyncio.wait_for(outcome(driver.shutdown(), sdk), 4)
            else:
                shutdown = await asyncio.wait_for(outcome(driver.shutdown(), sdk), 4)
                interrupted = await asyncio.wait_for(pending, 4)
            report[mode] = {"request": interrupted, "shutdown": shutdown,
                            "elapsedMs": round(1000 * (time.monotonic() - t0)),
                            "lateRequest": await outcome(driver.metadata(), sdk),
                            "reaped": await reaped(pid)}
        finally:
            if driver.is_available():
                await outcome(driver.shutdown(), sdk)
    new = create(sdk, root)
    try:
        report["newWorkerVersion"] = (await new.metadata()).driver_version
    finally:
        await new.shutdown()
    return report


def main():
    if sys.platform != "darwin":
        sys.exit("Requires macOS and its child-process signals")
    wheel = Path(sys.argv[1])
    with wheel.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != "1f143eca75eebb93f2509aa18e872a41aa1e5d623f7bf833f5f3c14b1fbdc1c1":
            sys.exit("Unexpected macOS wheel")
    with tempfile.TemporaryDirectory(prefix="piarc-worker-") as tmp:
        root = Path(tmp).resolve()
        with zipfile.ZipFile(wheel) as archive:
            archive.extractall(root)
        binary = root / "cua_driver/bin/cua-driver"
        binary.chmod(0o755)
        subprocess.run(["codesign", "--verify", "--strict", binary], check=True)
        sys.path.insert(0, str(root))
        import cua_driver
        report = asyncio.run(asyncio.wait_for(exercise(root, cua_driver), 25))
        print(json.dumps(report, indent=2))
        ok = (report["newWorkerVersion"] == "0.68.0"
              and all(report[key]["request"] == "interrupted:UNKNOWN"
                      and report[key]["lateRequest"] != "completed" and report[key]["reaped"]
                      for key in ("exit", "stalled")))
        return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
