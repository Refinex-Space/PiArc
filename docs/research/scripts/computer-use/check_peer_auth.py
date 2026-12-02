"""Validate both directions of a local control connection using separately ad-hoc-signed binaries."""
import json
from pathlib import Path
import shutil
import subprocess
import tempfile


def sign(binary, identifier):
    subprocess.run(["codesign", "-f", "-s", "-", "-i", identifier, "--options", "runtime",
                    binary], capture_output=True, check=True)
    details = subprocess.run(["codesign", "-dvvv", binary], capture_output=True,
                             text=True, check=True).stderr
    return next(line.split("=")[1] for line in details.splitlines() if line.startswith("CDHash="))


def exchange(server, server_pin, client, client_pin, address):
    process = subprocess.Popen([server, "listen", address, server_pin], stdout=subprocess.PIPE,
                               text=True)
    try:
        if process.stdout.readline().strip() != "ready":
            raise RuntimeError(f"Listener failed to start ({process.poll()})")
        peer = subprocess.run([client, "connect", address, client_pin], capture_output=True,
                              text=True, timeout=7)
        reply = process.communicate(timeout=7)[0].strip()
        return {"listener": reply, "connector": peer.stdout.strip(),
                "listenerExit": process.returncode, "connectorExit": peer.returncode}
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()


def main():
    with tempfile.TemporaryDirectory(prefix="piarc-peer-", dir="/tmp") as tmp:
        base = Path(tmp)
        computer = base / "computer"
        core = base / "core"
        other = base / "other-build"
        subprocess.run(["xcrun", "clang", "-std=c17", "-Wall", "-Wextra", "-Werror",
                        Path(__file__).with_name("peer-auth.c"), "-framework", "Security",
                        "-framework", "CoreFoundation", "-o", computer], check=True)
        shutil.copy2(computer, core)
        host_pin = sign(computer, "cn.piarc.spike.computer-peer")
        core_pin = sign(core, "cn.piarc.spike.core-peer")
        # Two normal versions of the same signed application identity.
        version = base / "version.c"
        version.write_text('const char piarc_peer_build[] = "second-build";\n')
        subprocess.run(["xcrun", "clang", "-std=c17", "-Wall", "-Wextra", "-Werror",
                        Path(__file__).with_name("peer-auth.c"), version, "-framework", "Security",
                        "-framework", "CoreFoundation", "-o", other], check=True)
        other_pin = sign(other, "cn.piarc.spike.core-peer")
        if other_pin == core_pin:
            raise RuntimeError("Expected distinct code directories")
        valid = exchange(core, host_pin, computer, core_pin, base / "valid.sock")
        wrong_host = exchange(core, host_pin, other, core_pin, base / "host.sock")
        wrong_core = exchange(other, host_pin, computer, core_pin, base / "core.sock")
        result = {"paired": valid, "otherHost": wrong_host, "sameIdentifierOtherCore": wrong_core}
        print(json.dumps(result, indent=2))
        return 0 if (valid["listenerExit"] == valid["connectorExit"] == 0
                     and wrong_host["listener"] == wrong_core["connector"] == "peer_rejected"
                     and wrong_host["listenerExit"] == wrong_core["connectorExit"] == 4) else 1


if __name__ == "__main__":
    raise SystemExit(main())
