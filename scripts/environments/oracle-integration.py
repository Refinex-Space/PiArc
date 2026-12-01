"""Run the shipped Thin worker against an isolated Oracle Database Free instance."""
import hashlib
import json
import os
import secrets
import subprocess
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
IMAGE = "gvenzl/oracle-free@sha256:48a3d9db7fa7c2a2fdbdf5fff7502c93e807349a2d625718fe61668cc3daa844"


def command(*args, **kwargs):
    return subprocess.run(args, cwd=ROOT, check=True, capture_output=True, text=True, **kwargs)


def main():
    command("node", "scripts/dev/build-environment-driver.mjs")
    bundle = ROOT / "packages/environment-driver/dist/bundle"
    digest = (bundle / "sha256").read_text().strip()
    entry = bundle / (digest + ".mjs")
    if hashlib.sha256(entry.read_bytes()).hexdigest() != digest:
        raise RuntimeError("Driver integrity check failed")
    # Secrets reach the container's tmpfs over inherited stdin.
    startup = ("while [ ! -f /run/fixture/ready ]; do sleep 1; done; "
               "export ORACLE_PASSWORD_FILE=/run/fixture/admin APP_USER=PIARC_FIXTURE "
               "APP_USER_PASSWORD_FILE=/run/fixture/login; exec container-entrypoint.sh")
    container = command("docker", "run", "--rm", "-d", "--label", "piarc.test=environments",
                        "--memory=3g", "--shm-size=1g", "-p", "127.0.0.1::1521",
                        "--tmpfs", "/run/fixture:mode=1777", "--entrypoint", "sh", IMAGE, "-c", startup).stdout.strip()
    try:
        login = "P" + secrets.token_hex(13)
        command("docker", "exec", "-i", container, "sh", "-c",
                'umask 077; read -r a; read -r b; printf %s "$a" > /run/fixture/admin; '
                'printf %s "$b" > /run/fixture/login; touch /run/fixture/ready',
                input="P" + secrets.token_hex(13) + "\n" + login + "\n")
        deadline = time.monotonic() + 420
        while time.monotonic() < deadline:
            if subprocess.run(["docker", "exec", container, "healthcheck.sh"],
                              capture_output=True, timeout=20).returncode == 0:
                break
            time.sleep(3)
        else:
            raise RuntimeError("Disposable Oracle service did not become healthy")
        port = int(command("docker", "port", container, "1521/tcp").stdout.strip().rsplit(":", 1)[1])
        target = dict(engine="oracle", host="127.0.0.1", ip="127.0.0.1", port=port, user="PIARC_FIXTURE",
                      database="FREEPDB1", transport="developmentPlaintext")
        def worker(operation):
            payload = json.dumps(dict(version=1, target=target, operation=operation, password=login))
            # The environment contains no connection data. Release uses the app's bundled Node.
            node = command("node", "-p", "process.execPath").stdout.strip()
            minimal = {"SystemRoot":os.environ["SystemRoot"]} if os.name == "nt" else {}
            result = subprocess.run([node, "--permission", "--no-addons", "--no-warnings",
                       "--disallow-code-generation-from-strings", "--allow-fs-read=" + str(entry), str(entry)],
                       env=minimal, cwd=entry.parent, input=payload, capture_output=True, text=True, timeout=25)
            reply = json.loads(result.stdout or "{}")
            if result.returncode or reply.get("status") != "success":
                raise RuntimeError("Oracle worker failed: " + str(reply.get("code", "processFailure"))+" "+str(reply.get("driverCode","")))
            return reply["data"]
        result = worker({"kind":"check"})
        assert result["authenticated"]
        print("Oracle Thin authenticated:", result["version"], flush=True)
        # Administrative fixture setup acts only inside this new container.
        sql = ("WHENEVER SQLERROR EXIT FAILURE\nALTER SESSION SET CONTAINER=FREEPDB1;\n"
               "CREATE TABLE PIARC_FIXTURE.ENV_CHECKS (ID NUMBER PRIMARY KEY, V NUMBER NOT NULL);\nEXIT\n")
        command("docker","exec","-i",container,"sqlplus","-s","/","as","sysdba",input=sql)
        assert worker(dict(kind="columns", table="ENV_CHECKS"))["rows"]
        assert worker(dict(kind="insert", table="ENV_CHECKS", fields=["ID","V"], values=[1,7]))["affectedRows"] == 1
        assert worker(dict(kind="select", table="ENV_CHECKS", fields=["V"]))["rows"] == [[7]]
        assert worker(dict(kind="delete", table="ENV_CHECKS", matchColumn="ID",matchValue=1))["affectedRows"] == 1
        assert worker(dict(kind="count",table="ENV_CHECKS"))["rows"] == [[0]]
        print("Oracle metadata, bound DML, commit and read-back passed.")
    finally:
        command("docker", "rm", "-f", container)


if __name__ == "__main__":
    main()
