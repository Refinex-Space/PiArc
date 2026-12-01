"""Run the shipped Thin worker against an isolated Oracle Database Free instance."""

import argparse
import hashlib
import io
import tarfile
import json
import os
import secrets
import subprocess
import socket
import ssl
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
IMAGE = "gvenzl/oracle-free@sha256:48a3d9db7fa7c2a2fdbdf5fff7502c93e807349a2d625718fe61668cc3daa844"


def command(*args, **kwargs):
    return subprocess.run(
        args, cwd=ROOT, check=True, capture_output=True, text=True, **kwargs
    )


def tls_wallet(container, jar):
    tool = ["orapki"]
    if jar:
        jar = Path(jar).resolve()
        if (
            hashlib.sha256(jar.read_bytes()).hexdigest()
            != "d84b0dbb6880b1eef71f9271ce245b76e4d1df36baa72daf10f1bf1d490c8ae4"
        ):
            raise RuntimeError("Expected Oracle PKI 23.26.4.0.0")
        tool = ["java", "-cp", str(jar), "oracle.security.pki.textui.OraclePKITextUI"]
    with tempfile.TemporaryDirectory() as folder:
        wallet = Path(folder) / "wallet"
        cert = Path(folder) / "ca.pem"
        command(*tool, "wallet", "create", "-wallet", str(wallet), "-auto_login_only")
        name = "CN=localhost"
        csr = Path(folder) / "server.csr"
        leaf = Path(folder) / "server.pem"
        command(
            *tool,
            "wallet",
            "add",
            "-wallet",
            str(wallet),
            "-dn",
            name,
            "-keysize",
            "2048",
            "-auto_login_only",
        )
        command(
            *tool,
            "wallet",
            "export",
            "-wallet",
            str(wallet),
            "-dn",
            name,
            "-request",
            str(csr),
        )
        sign = """
set -eu
cd /certs
cat > server.csr
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=PiArc-Oracle-Fixture-CA -keyout ca.key -out ca.pem -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign
printf '%s\n' 'basicConstraints=critical,CA:FALSE' 'keyUsage=critical,digitalSignature,keyEncipherment' 'extendedKeyUsage=serverAuth' 'subjectAltName=DNS:localhost' 'subjectKeyIdentifier=hash' 'authorityKeyIdentifier=keyid,issuer' > extensions
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 1 -extfile extensions -out server.pem
tar -cf - ca.pem server.pem
"""
        signed = subprocess.run(
            [
                "docker",
                "run",
                "--rm",
                "-i",
                "--network",
                "none",
                "--tmpfs",
                "/certs",
                "--entrypoint",
                "sh",
                "mysql:8.4.11",
                "-c",
                sign,
            ],
            input=csr.read_bytes(),
            check=True,
            capture_output=True,
        ).stdout
        with tarfile.open(fileobj=io.BytesIO(signed)) as archive:
            for public in [cert, leaf]:
                public.write_bytes(archive.extractfile(public.name).read())
        command(
            *tool,
            "wallet",
            "add",
            "-wallet",
            str(wallet),
            "-trusted_cert",
            "-cert",
            str(cert),
            "-auto_login_only",
        )
        command(
            *tool,
            "wallet",
            "add",
            "-wallet",
            str(wallet),
            "-user_cert",
            "-cert",
            str(leaf),
            "-auto_login_only",
        )
        subprocess.run(
            [
                "docker",
                "exec",
                "-i",
                container,
                "sh",
                "-c",
                "umask 077; mkdir -p /run/fixture/wallet && cat > /run/fixture/wallet/cwallet.sso",
            ],
            input=(wallet / "cwallet.sso").read_bytes(),
            check=True,
            capture_output=True,
        )
        return cert.read_text()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--core", action="store_true")
    parser.add_argument("--tls", action="store_true")
    parser.add_argument(
        "--orapki-jar",
        help="Use Oracle PKI 23.26.4.0.0 from Maven Central instead of orapki on PATH",
    )
    options = parser.parse_args()
    core = options.core
    command("node", "scripts/dev/build-environment-driver.mjs")
    bundle = ROOT / "packages/environment-driver/dist/bundle"
    digest = (bundle / "sha256").read_text().strip()
    entry = bundle / (digest + ".mjs")
    if hashlib.sha256(entry.read_bytes()).hexdigest() != digest:
        raise RuntimeError("Driver integrity check failed")
    # Secrets reach the container's tmpfs over inherited stdin.
    startup = (
        "while [ ! -f /run/fixture/ready ]; do sleep 1; done; "
        "export ORACLE_PASSWORD_FILE=/run/fixture/admin APP_USER=PIARC_FIXTURE "
        "APP_USER_PASSWORD_FILE=/run/fixture/login; exec container-entrypoint.sh"
    )
    container = command(
        "docker",
        "run",
        "--rm",
        "-d",
        "--label",
        "piarc.test=environments",
        "--memory=3g",
        "--shm-size=1g",
        "-p",
        "127.0.0.1::1521",
        *(["-p", "127.0.0.1::2484"] if options.tls else []),
        "--tmpfs",
        "/run/fixture:mode=1777",
        "--entrypoint",
        "sh",
        IMAGE,
        "-c",
        startup,
    ).stdout.strip()
    try:
        login = "P" + secrets.token_hex(13)
        command(
            "docker",
            "exec",
            "-i",
            container,
            "sh",
            "-c",
            'umask 077; read -r a; read -r b; printf %s "$a" > /run/fixture/admin; '
            'printf %s "$b" > /run/fixture/login; touch /run/fixture/ready',
            input="P" + secrets.token_hex(13) + "\n" + login + "\n",
        )
        deadline = time.monotonic() + 420
        while time.monotonic() < deadline:
            if (
                subprocess.run(
                    ["docker", "exec", container, "healthcheck.sh"],
                    capture_output=True,
                    timeout=20,
                ).returncode
                == 0
            ):
                break
            time.sleep(3)
        else:
            raise RuntimeError("Disposable Oracle service did not become healthy")
        port = int(
            command("docker", "port", container, "1521/tcp")
            .stdout.strip()
            .rsplit(":", 1)[1]
        )
        target = dict(
            engine="oracle",
            host="127.0.0.1",
            ip="127.0.0.1",
            port=port,
            user="PIARC_FIXTURE",
            database="FREEPDB1",
            transport="developmentPlaintext",
        )

        if options.tls:
            ca = tls_wallet(container, options.orapki_jar)
            setup = r"""
set -eu
cd "$ORACLE_HOME/network/admin"
echo 'WALLET_LOCATION=(SOURCE=(METHOD=FILE)(METHOD_DATA=(DIRECTORY=/run/fixture/wallet)))' >> sqlnet.ora
echo 'SSL_CLIENT_AUTHENTICATION=FALSE' >> sqlnet.ora
sed -i '/(ADDRESS = (PROTOCOL = TCP)/a\      (ADDRESS = (PROTOCOL = TCPS)(HOST=)(PORT=2484))' listener.ora
cat sqlnet.ora >> listener.ora
lsnrctl stop
lsnrctl start
echo 'ALTER SYSTEM REGISTER;' | sqlplus -s / as sysdba
"""
            command("docker", "exec", "-i", container, "sh", "-s", input=setup)
            target.update(
                transport="verified",
                host="localhost",
                port=int(
                    command("docker", "port", container, "2484/tcp")
                    .stdout.strip()
                    .rsplit(":", 1)[1]
                ),
                ca=ca,
            )

        if options.tls:
            probe = ssl.create_default_context(cadata=ca)
            with socket.create_connection(
                (target["ip"], target["port"]), timeout=5
            ) as raw:
                with probe.wrap_socket(raw, server_hostname=target["host"]) as secured:
                    print("Oracle listener TLS:", secured.version(), flush=True)

        def worker(operation):
            payload = json.dumps(
                dict(version=1, target=target, operation=operation, password=login)
            )
            # The environment contains no connection data. Release uses the app's bundled Node.
            node = command("node", "-p", "process.execPath").stdout.strip()
            minimal = (
                {"SystemRoot": os.environ["SystemRoot"]} if os.name == "nt" else {}
            )
            result = subprocess.run(
                [
                    node,
                    "--permission",
                    "--no-addons",
                    "--no-warnings",
                    "--disallow-code-generation-from-strings",
                    "--allow-fs-read=" + str(entry),
                    str(entry),
                ],
                env=minimal,
                cwd=entry.parent,
                input=payload,
                capture_output=True,
                text=True,
                timeout=25,
            )
            reply = json.loads(result.stdout or "{}")
            if result.returncode or reply.get("status") != "success":
                raise RuntimeError(
                    "Oracle worker failed: "
                    + str(reply.get("code", "processFailure"))
                    + " "
                    + str(reply.get("driverCode", ""))
                )
            return reply["data"]

        result = worker({"kind": "check"})
        assert result["authenticated"]
        print("Oracle Thin authenticated:", result["version"], flush=True)
        if options.tls:
            original = target.copy()
            for change in [dict(host="other.invalid"), dict(ca="")]:
                target.update(change)
                try:
                    worker({"kind": "check"})
                except RuntimeError as error:
                    if "TlsFailed" not in str(error):
                        raise
                else:
                    raise AssertionError("Oracle accepted an unapproved TLS identity")
                finally:
                    target.clear()
                    target.update(original)
            print(
                "Oracle TCPS rejected a mismatched hostname and untrusted certificate.",
                flush=True,
            )
        # Administrative fixture setup acts only inside this new container.
        sql = (
            "WHENEVER SQLERROR EXIT FAILURE\nALTER SESSION SET CONTAINER=FREEPDB1;\n"
            "CREATE TABLE PIARC_FIXTURE.ENV_CHECKS (ID NUMBER PRIMARY KEY, V NUMBER NOT NULL);\nEXIT\n"
        )
        command(
            "docker",
            "exec",
            "-i",
            container,
            "sqlplus",
            "-s",
            "/",
            "as",
            "sysdba",
            input=sql,
        )
        assert worker(dict(kind="columns", table="ENV_CHECKS"))["rows"]
        assert (
            worker(
                dict(
                    kind="insert", table="ENV_CHECKS", fields=["ID", "V"], values=[1, 7]
                )
            )["affectedRows"]
            == 1
        )
        assert worker(dict(kind="select", table="ENV_CHECKS", fields=["V"]))[
            "rows"
        ] == [[7]]
        assert (
            worker(
                dict(kind="delete", table="ENV_CHECKS", matchColumn="ID", matchValue=1)
            )["affectedRows"]
            == 1
        )
        assert worker(dict(kind="count", table="ENV_CHECKS"))["rows"] == [[0]]
        print("Oracle metadata, bound DML, commit and read-back passed.")
        if core:
            stage = ROOT / "agent-host/dist/bundle/environment-driver"
            stage.mkdir(parents=True, exist_ok=True)
            (stage / entry.name).write_bytes(entry.read_bytes())
            subprocess.run(
                [
                    "cargo",
                    "--config",
                    f'env.PIARC_ENV_DRIVER_SHA256="{digest}"',
                    "test",
                    "-p",
                    "piarc-testkit",
                    "--test",
                    "sessions",
                    "--",
                    "--ignored",
                    "--exact",
                    "environments::oracle_uses_native_core_approval_and_scoped_metadata",
                ],
                cwd=ROOT,
                input=json.dumps(
                    dict(
                        password=login,
                        port=target["port"],
                        host=target["host"],
                        ca=target.get("ca"),
                    )
                ),
                text=True,
                check=True,
            )
    finally:
        command("docker", "rm", "-f", container)


if __name__ == "__main__":
    main()
