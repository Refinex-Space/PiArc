"""Run the already signed spike host and grade the application-owned witnesses."""
import json
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile


def grade(result):
    if "error" in result:
        return {"probe": "failed"}
    granted = result.get("accessibility") is True and result.get("screenRecording") is True
    checks = {
        "exactWindow": result.get("fixtureAppFound") and result.get("fixtureWindowFound"),
        "workerReaped": result.get("workerExited") and result.get("workerExitedOnOwnerLoss"),
        "privateWorker": result.get("socketAbsent") and result.get("closed"),
    }
    witness = result.get("fixture", {})
    attempted = result.get("receipts", {})
    checks.update({
        "windowPixels": result.get("fixturePixelsMatch") if granted else None,
        "elementClick": (witness.get("clicks") == 1)
                        if "click" in attempted else None,
        "unicodeText": witness.get("textMatched") if "type_text" in attempted else None,
        "scrollEffect": witness.get("scrollChanged") if "scroll" in attempted else None,
        "dragEffect": witness.get("dragChanged") if "drag" in attempted else None,
        "noDecoyClick": (witness.get("decoyChanged") is False) if attempted else None,
        "backgroundFocus": (result.get("initiallyBackground") is True
                            and witness.get("fixtureActivated") is False
                            and witness.get("frontChanged") is False) if attempted else None,
        # User motion during the observation period also makes this sample inconclusive.
        "steadyPointerObserved": (True if witness.get("pointerChanged") is False else None)
                                 if attempted else None,
    })
    return {key: "verified" if value is True else "failed" if value is False else "unverified"
            for key, value in checks.items()}


def main():
    app = Path(sys.argv[1]).resolve()
    info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    if info["CFBundleIdentifier"] != "cn.piarc.spike.computer":
        sys.exit("Expected the disposable spike bundle.")
    subprocess.run(["codesign", "--verify", "--deep", "--strict", app], check=True)
    with tempfile.TemporaryDirectory(prefix="piarc-computer-") as state:
        subprocess.run(["open", "-n", "-g", "-W", app, "--args", "--user-data-dir=" + state],
                       check=True, timeout=60)
        result = json.loads((Path(state) / "spike-result.json").read_text())
    checks = grade(result)
    print(json.dumps({"observations": result, "checks": checks}, indent=2))
    return 0 if all(status == "verified" for status in checks.values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
