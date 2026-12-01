"""Exercise Core's real MySQL credential path against a fresh, loopback-only Docker fixture."""
import json
import secrets
import subprocess
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
IMAGE = "mysql:8.4.11"


def command(*args, **kwargs):
    return subprocess.run(args, cwd=ROOT, check=True, capture_output=True, text=True, **kwargs)


def main():
    subprocess.run(["node", "scripts/dev/build-environment-driver.mjs"], cwd=ROOT, check=True)
    bundle = ROOT / "packages" / "environment-driver" / "dist" / "bundle"
    digest = (bundle / "sha256").read_text().strip()
    if len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
        raise RuntimeError("Invalid driver digest")
    staging = ROOT / "agent-host" / "dist" / "bundle" / "environment-driver"
    staging.mkdir(parents=True, exist_ok=True)
    (staging / (digest + ".mjs")).write_bytes((bundle / (digest + ".mjs")).read_bytes())
    password = secrets.token_hex(24)
    # The DB gets credentials via its documented *_FILE interface. Only the container's
    # tmpfs contains the short-lived fixture inputs. No passwords appear in the command line.
    start = (
        "while [ ! -f /run/fixture/ready ]; do sleep 1; done; "
        "export MYSQL_ROOT_PASSWORD_FILE=/run/fixture/root MYSQL_PASSWORD_FILE=/run/fixture/login "
        "MYSQL_USER=piarc_fixture MYSQL_DATABASE=fixture; exec docker-entrypoint.sh mysqld "
        "--general-log=OFF --skip-log-bin --ssl-ca=/run/fixture/ca.pem "
        "--ssl-cert=/run/fixture/server.pem --ssl-key=/run/fixture/server.key"
    )
    container = command("docker", "run", "-d", "--rm", "-p", "127.0.0.1::3306",
                        "--label", "piarc.test=environments", "--tmpfs", "/var/lib/mysql",
                        "--tmpfs", "/run/fixture", "--tmpfs", "/docker-entrypoint-initdb.d", "--entrypoint", "sh", IMAGE, "-c", start).stdout.strip()
    try:
        init = """
set -eu
umask 077
cd /run/fixture
read -r root; read -r login
printf %s "$root" > root; printf %s "$login" > login
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=PiArc-Fixture -keyout ca.key -out ca.pem
openssl req -newkey rsa:2048 -nodes -subj /CN=localhost -keyout server.key -out server.csr
echo subjectAltName=IP:127.0.0.1 > san
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 1 -extfile san -out server.pem
printf '%s\n' 'CREATE TABLE fixture.env_checks (id INT PRIMARY KEY);' > /docker-entrypoint-initdb.d/01-fixture.sql
chmod 644 /docker-entrypoint-initdb.d/01-fixture.sql
chown mysql:mysql server.key
chmod 644 ca.pem server.pem
touch ready
"""
        command("docker", "exec", "-i", container, "sh", "-c", init,
                input=secrets.token_hex(32) + "\n" + password + "\n")
        port = int(command("docker", "port", container, "3306/tcp").stdout.strip().rsplit(":", 1)[1])
        for _ in range(120):
            ping = subprocess.run(["docker", "exec", container, "mysqladmin", "--protocol=tcp",
                                   "-h127.0.0.1", "ping"], capture_output=True)
            if ping.returncode == 0:
                break
            time.sleep(1)
        else:
            raise RuntimeError("Isolated MySQL did not start")
        ca = command("docker", "exec", container, "cat", "/run/fixture/ca.pem").stdout
        fixture = json.dumps({"port": port, "password": password, "ca": ca})
        subprocess.run(["cargo", "--config", f'env.PIARC_ENV_DRIVER_SHA256="{digest}"',
                        "test", "-p", "piarc-testkit", "--test", "sessions", "--", "--ignored", "--exact",
                        "environments::real_mysql_authenticates_over_verified_tls_only_after_target_confirmation"],
                       cwd=ROOT, check=True, input=fixture, text=True)
    finally:
        command("docker", "rm", "-f", container)


if __name__ == "__main__":
    main()
