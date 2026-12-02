"""Compare TCC identities without relaunching, re-signing or granting access to the controller's caller."""
import json
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile


def main():
    helper = Path(sys.argv[1]).resolve()
    base = Path(__file__).resolve().parent
    with tempfile.TemporaryDirectory(prefix="piarc-controller-") as tmp:
        state = Path(tmp)
        controller = state / "PiArc TCC Controller.app"
        contents = controller / "Contents"
        (contents / "MacOS").mkdir(parents=True)
        (contents / "Info.plist").write_bytes(plistlib.dumps({
            "CFBundleIdentifier": "cn.piarc.spike.unprivileged-controller",
            "CFBundleExecutable": "controller", "CFBundleName": "PiArc TCC Controller",
            "CFBundlePackageType": "APPL", "CFBundleVersion": "1", "LSUIElement": True,
        }))
        subprocess.run(["swiftc", base / "tcc-isolation.swift", "-o",
                        contents / "MacOS/controller"], check=True)
        subprocess.run(["codesign", "--force", "--sign", "-", "--options", "runtime",
                        controller], check=True, capture_output=True)
        for app in [controller, helper]:
            subprocess.run(["codesign", "--verify", "--deep", "--strict", app], check=True)
        subprocess.run(["open", "-n", "-g", "-W", controller, "--args", helper, state],
                       timeout=60, check=True)
        result = json.loads((state / "isolation.json").read_text())
    denied = {"accessibility": False, "screenRecording": False}
    host = result["computerHost"]
    checks = {
        "controlHostDeniedBeforeAndAfter": result["controllerBefore"] == result["controllerAfter"] == denied,
        "ordinaryChildDenied": result["ordinaryChild"] == denied,
        "independentHostGranted": (host.get("electronAccessibility") is True
                                   and host.get("electronScreenRecording") == "granted"),
        "workerGranted": host.get("accessibility") is True and host.get("screenRecording") is True,
        "ownedWindowChanged": host.get("fixture", {}).get("clicks") == 1,
        "ownedPixelsMatch": host.get("fixturePixelsMatch") is True,
    }
    print(json.dumps({"checks": checks, "measurements": result}, indent=2))
    return 0 if all(checks.values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
