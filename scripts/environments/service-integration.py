"""Exercise scoped drivers on disposable loopback services. All credentials are synthetic."""

import argparse
import base64
import hashlib
import io
import ssl
import tarfile
import tempfile
import json
import secrets
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
NACOS = "nacos/nacos-server@sha256:8987908cb94ed5f9d30522a64493d35732a6c05f216d667a7addb022f3d92e80"
LIMIT = 256 * 1024


def command(args, data=None):
    return subprocess.run(
        args, input=data, cwd=ROOT, capture_output=True, text=True, check=True
    ).stdout.strip()


@contextmanager
def container(port, args):
    cid = command(
        [
            "docker",
            "run",
            "-d",
            "--rm",
            "-p",
            f"127.0.0.1::{port}",
            "--label",
            "piarc.test=environments",
            *args,
        ]
    )
    try:
        mapped = command(["docker", "port", cid, f"{port}/tcp"])
        yield cid, int(mapped.splitlines()[0].rsplit(":", 1)[1])
    finally:
        subprocess.run(["docker", "rm", "-f", cid], capture_output=True, check=True)


def worker(target, password, operation):
    frame = json.dumps(
        dict(version=1, target=target, operation=operation, password=password)
    )
    reply = json.loads(
        command(
            [
                "node",
                "--permission",
                "--no-addons",
                "--no-warnings",
                "--disallow-code-generation-from-strings",
                f"--allow-fs-read={ENTRY}",
                str(ENTRY),
            ],
            frame,
        )
    )
    if reply["status"] != "success":
        raise RuntimeError(reply["code"])
    return reply["data"]


def wait_ready(check):
    deadline = time.monotonic() + 150
    while True:
        try:
            return check()
        except (RuntimeError, OSError, subprocess.CalledProcessError):
            if time.monotonic() >= deadline:
                raise
            time.sleep(1)


def cycle(kind, port, user, password, database, obj, readback, content="fixture-value"):
    target = dict(
        engine=kind,
        host="127.0.0.1",
        ip="127.0.0.1",
        port=port,
        user=user,
        database=database,
        transport="developmentPlaintext",
    )
    assert wait_ready(lambda: worker(target, password, dict(kind="check")))[
        "reachable" if kind == "http" else "authenticated"
    ]
    try:
        worker(target, "synthetic-invalid", dict(kind="check"))
    except RuntimeError:
        pass
    else:
        raise AssertionError("Incorrect credential accepted")

    def op(name, **kwargs):
        scope = (
            dict(
                object=f"{dict(putObject='PUT', readObject='GET', removeObject='DELETE')[name]} {obj}"
            )
            if kind == "http"
            else dict(object=obj)
        )
        if kind == "elasticsearch":
            scope["document"] = "sample"
        return worker(target, password, dict(kind=name, **scope, **kwargs))

    assert op("putObject", content=content)["acknowledged"]

    def verified_content():
        if readback() != content:
            raise RuntimeError("Waiting for the written value")
        return True

    wait_ready(verified_content)
    if kind == "redis":
        info = worker(target, password, dict(kind="keyInfo", object=obj))
        assert info["type"] == "string" and info["ttl"] == -1
    if kind == "elasticsearch":

        def verified_search():
            reply = worker(
                target,
                password,
                dict(
                    kind="searchIndex", object=obj, field="fixture", term="7", limit=1
                ),
            )
            if reply["matched"] != 1:
                raise RuntimeError("Waiting for index refresh")
            return True

        wait_ready(verified_search)
    read = op("readObject")
    assert (
        read["found"] and 0 < read["bytes"] <= LIMIT and read["localValue"] is not None
    )
    assert op("removeObject")["acknowledged"]

    def verified_removal():
        if op("readObject")["found"]:
            raise RuntimeError("Waiting for the deletion")
        return True

    wait_ready(verified_removal)
    if CORE:
        verbs = ["GET", "PUT", "DELETE"]
        fixture = dict(
            kind=kind,
            password=password,
            content=content,
            object=obj,
            config=dict(
                host=target["host"],
                port=port,
                user=user,
                database=database,
                developmentPlaintext=True,
                allowWrites=True,
                objects=[v + " " + obj for v in verbs] if kind == "http" else [obj],
            ),
        )
        subprocess.run(
            [
                "cargo",
                "--config",
                f'env.PIARC_ENV_DRIVER_SHA256="{DIGEST}"',
                "test",
                "-p",
                "piarc-testkit",
                "--test",
                "sessions",
                "--",
                "--ignored",
                "--exact",
                "environments::object_service_approves_one_write_and_withholds_read_content",
            ],
            cwd=ROOT,
            input=json.dumps(fixture),
            text=True,
            check=True,
        )
        wait_ready(verified_content)
    print(
        f"{kind}: authenticated, rejected wrong credential, wrote, verified exact content, read summary, deleted",
        flush=True,
    )


def redis():
    pw = secrets.token_urlsafe(28)
    with container(
        6379,
        [
            "--tmpfs",
            "/fixture",
            "redis:7.4.11-alpine",
            "sh",
            "-c",
            "while [ ! -f /fixture/ready ]; do sleep 0.2; done; exec redis-server /fixture/resource.conf",
        ],
    ) as (cid, port):
        command(
            [
                "docker",
                "exec",
                "-i",
                cid,
                "sh",
                "-c",
                "cat > /fixture/resource.conf && touch /fixture/ready",
            ],
            'save ""\nrequirepass ' + pw + "\n",
        )

        def readback():
            return command(
                ["docker", "exec", "-i", cid, "redis-cli", "--raw"],
                f"AUTH {pw}\nGET fixture:key\n",
            ).splitlines()[-1]

        cycle("redis", port, "default", pw, "0", "fixture:key", readback)


def elasticsearch():
    with container(
        9200,
        [
            "-e",
            "discovery.type=single-node",
            "-e",
            "ES_JAVA_OPTS=-Xms512m -Xmx512m",
            "-e",
            "xpack.security.enabled=true",
            "-e",
            "xpack.security.http.ssl.enabled=false",
            "docker.elastic.co/elasticsearch/elasticsearch:8.19.10",
        ],
    ) as (cid, port):
        pw = wait_ready(
            lambda: command(
                [
                    "docker",
                    "exec",
                    cid,
                    "bin/elasticsearch-reset-password",
                    "-b",
                    "-s",
                    "-u",
                    "elastic",
                ]
            )
        )
        auth = "Basic " + base64.b64encode(("elastic:" + pw).encode()).decode()

        def readback():
            req = urllib.request.Request(
                f"http://127.0.0.1:{port}/fixture/_doc/sample",
                headers={"Authorization": auth},
            )
            with urllib.request.urlopen(req, timeout=10) as response:
                return json.dumps(json.load(response)["_source"], separators=(",", ":"))

        cycle(
            "elasticsearch",
            port,
            "elastic",
            pw,
            "",
            "fixture",
            readback,
            '{"fixture":7}',
        )


def nacos():
    pw = secrets.token_hex(24)
    with container(
        8848,
        [
            "--entrypoint",
            "bash",
            "-e",
            "MODE=standalone",
            "-e",
            "NACOS_AUTH_ENABLE=true",
            "-e",
            "JVM_XMS=256m",
            "-e",
            "JVM_XMX=384m",
            NACOS,
            "-c",
            "export NACOS_AUTH_TOKEN=$(head -c 48 /dev/urandom | base64) NACOS_AUTH_IDENTITY_KEY=fixture NACOS_AUTH_IDENTITY_VALUE=isolated; exec sh bin/docker-startup.sh",
        ],
    ) as (_, port):
        origin = f"http://127.0.0.1:{port}/nacos"

        def post(path, form):
            with urllib.request.urlopen(
                origin + path, urllib.parse.urlencode(form).encode(), timeout=8
            ) as response:
                return response.read()

        wait_ready(lambda: post("/v1/auth/users/admin", {"password": pw}))

        def readback():
            token = json.loads(
                post("/v1/auth/login", {"username": "nacos", "password": pw})
            )["accessToken"]
            query = urllib.parse.urlencode(
                dict(group="DEFAULT_GROUP", dataId="fixture.json", accessToken=token)
            )
            with urllib.request.urlopen(
                origin + "/v1/cs/configs?" + query, timeout=8
            ) as response:
                return response.read().decode()

        cycle("nacos", port, "nacos", pw, "", "DEFAULT_GROUP/fixture.json", readback)


def http():
    pw = secrets.token_hex(24)
    store = {}

    class Handler(BaseHTTPRequestHandler):
        def respond(self):
            if self.headers.get("Authorization") != "Bearer " + pw:
                status = 401
            elif self.command == "HEAD" and self.path == "/health":
                status = 204
            elif self.path != "/item":
                status = 404
            elif self.command == "PUT":
                store["item"] = self.rfile.read(
                    int(self.headers["Content-Length"])
                ).decode()
                status = 204
            elif self.command == "DELETE":
                store.pop("item", None)
                status = 204
            else:
                status = 200 if "item" in store else 404
            self.send_response(status)
            self.end_headers()
            if status == 200:
                self.wfile.write(store["item"].encode())

        do_HEAD = do_GET = do_PUT = do_DELETE = respond

        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            cycle(
                "http",
                server.server_port,
                "",
                pw,
                "/health",
                "/item",
                lambda: store["item"],
                '{"fixture":7}',
            )
        finally:
            server.shutdown()
            thread.join()


def tls():
    # Generate a disposable CA and a DNS-only certificate off-network. This deliberately
    # separates the certificate identity from the loopback IP used for the actual dial.
    script = """
set -eu
cd /keys
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=FixtureCA -keyout ca.key -out ca.pem
openssl req -newkey rsa:2048 -nodes -subj /CN=fixture.test -keyout server.key -out server.csr
echo 'subjectAltName=DNS:fixture.test' > extensions
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 1 -extfile extensions -out server.pem
tar -cf - ca.pem server.pem server.key
"""
    certs = subprocess.run(
        [
            "docker",
            "run",
            "--rm",
            "--network",
            "none",
            "--tmpfs",
            "/keys",
            "--entrypoint",
            "sh",
            "mysql:8.4.11",
            "-c",
            script,
        ],
        capture_output=True,
        check=True,
    ).stdout
    pw = secrets.token_hex(24)
    with tempfile.TemporaryDirectory() as folder:
        with tarfile.open(fileobj=io.BytesIO(certs)) as files:
            for name in ("ca.pem", "server.pem", "server.key"):
                (Path(folder) / name).write_bytes(files.extractfile(name).read())
        ca = (Path(folder) / "ca.pem").read_text()

        def check(kind, port, database, user):
            target = dict(
                engine=kind,
                host="fixture.test",
                ip="127.0.0.1",
                port=port,
                transport="verified",
                database=database,
                user=user,
                ca=ca,
            )
            receipt = wait_ready(lambda: worker(target, pw, {"kind": "check"}))
            assert receipt["reachable" if kind == "http" else "authenticated"]
            for changed in [dict(host="wrong.invalid"), dict(ca="")]:
                try:
                    worker({**target, **changed}, pw, {"kind": "check"})
                except RuntimeError as err:
                    assert str(err) == "TlsFailed", str(err)
                else:
                    raise AssertionError("Unexpected TLS identity acceptance")

        class Handler(BaseHTTPRequestHandler):
            def do_HEAD(self):
                self.send_response(
                    204 if self.headers.get("Authorization") == "Bearer " + pw else 401
                )
                self.end_headers()

            def log_message(self, *args):
                pass

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(
                str(Path(folder) / "server.pem"), str(Path(folder) / "server.key")
            )
            server.socket = context.wrap_socket(server.socket, server_side=True)
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                check("http", server.server_port, "/", "")
            finally:
                server.shutdown()
                thread.join()
        with container(
            6379,
            [
                "--tmpfs",
                "/fixture",
                "redis:7.4.11-alpine",
                "sh",
                "-c",
                "while [ ! -f /fixture/ready ]; do sleep 0.2; done; exec redis-server /fixture/server.conf",
            ],
        ) as (cid, port):
            subprocess.run(
                ["docker", "exec", "-i", cid, "tar", "-xf", "-", "-C", "/fixture"],
                input=certs,
                capture_output=True,
                check=True,
            )
            config = (
                'port 0\ntls-port 6379\ntls-cert-file /fixture/server.pem\ntls-key-file /fixture/server.key\ntls-ca-cert-file /fixture/ca.pem\ntls-auth-clients no\nsave ""\nrequirepass '
                + pw
                + "\n"
            )
            command(
                [
                    "docker",
                    "exec",
                    "-i",
                    cid,
                    "sh",
                    "-c",
                    "cat > /fixture/server.conf && touch /fixture/ready",
                ],
                config,
            )
            check("redis", port, "0", "default")
    print(
        "TLS: HTTP and Redis verified the CA and original DNS name on a pinned IP and rejected both wrong trust and wrong identity.",
        flush=True,
    )


if __name__ == "__main__":
    choices = dict(
        redis=redis, elasticsearch=elasticsearch, http=http, nacos=nacos, tls=tls
    )
    parser = argparse.ArgumentParser()
    parser.add_argument("--core", action="store_true")
    parser.add_argument("engines", nargs="*")
    args = parser.parse_args()
    CORE = args.core
    selected = args.engines
    if any(k not in choices for k in selected):
        parser.error("Unknown engine")
    command(["node", "scripts/dev/build-environment-driver.mjs"])
    bundle = ROOT / "packages/environment-driver/dist/bundle"
    digest = (bundle / "sha256").read_text().strip()
    DIGEST = digest
    ENTRY = bundle / (digest + ".mjs")
    assert hashlib.sha256(ENTRY.read_bytes()).hexdigest() == digest
    if CORE:
        stage = ROOT / "agent-host/dist/bundle/environment-driver"
        stage.mkdir(parents=True, exist_ok=True)
        (stage / ENTRY.name).write_bytes(ENTRY.read_bytes())
    for engine in selected or choices:
        choices[engine]()
