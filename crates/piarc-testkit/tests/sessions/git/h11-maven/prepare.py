"""Prepare the public inputs for H11's opt-in, offline Maven session test."""
import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import zipfile

CENTRAL = "https://repo.maven.apache.org/maven2/org/apache/maven/"
WRAPPER = "wrapper/maven-wrapper-distribution/3.3.4/maven-wrapper-distribution-3.3.4-only-script.zip"
MAVEN = "apache-maven/3.9.12/apache-maven-3.9.12-bin.zip"
WRAPPER_SHA = "6cb584c2bc907b849a0b931d8266d3ff3214cdd3127115ed4f49fb7176413d36"
MAVEN_SHA = "305773a68d6ddfd413df58c82b3f8050e89778e777f3a745c8e5b8cbea4018ef"


def download(relative, digest, out):
    target = out / Path(relative).name
    subprocess.run(["curl", "-q", "--fail", "--silent", "--show-error",
                    "--proto", "=https", "--max-time", "120", "--output",
                    str(target), CENTRAL + relative], check=True)
    if hashlib.sha256(target.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Checksum mismatch for {target.name}")
    return target


def prepare(out, jdk):
    out.mkdir(parents=True, exist_ok=False)
    archive = download(WRAPPER, WRAPPER_SHA, out)
    download(MAVEN, MAVEN_SHA, out)
    with zipfile.ZipFile(archive) as package:
        for member in ("mvnw", "mvnw.cmd"):
            script = out / member
            script.write_bytes(package.read(member))
            script.chmod(0o755)
    settings = out / "public-settings.xml"
    settings.write_text(
        '<settings xmlns="http://maven.apache.org/SETTINGS/1.0.0"><mirrors>'
        '<mirror><id>public-central</id><mirrorOf>*</mirrorOf>'
        '<url>https://repo.maven.apache.org/maven2</url></mirror></mirrors></settings>\n',
        encoding="utf-8",
    )
    source = Path(__file__).resolve().parent
    with tempfile.TemporaryDirectory(prefix="h11-maven-") as scratch:
        work = Path(scratch)
        home = work / "home"
        home.mkdir()
        wrapper_dir = work / ".mvn" / "wrapper"
        wrapper_dir.mkdir(parents=True)
        (wrapper_dir / "maven-wrapper.properties").write_text(
            f"distributionUrl={CENTRAL}{MAVEN}\ndistributionSha256Sum={MAVEN_SHA}\n",
            encoding="utf-8",
        )
        wrapper = work / ("mvnw.cmd" if os.name == "nt" else "mvnw")
        shutil.copy2(out / wrapper.name, wrapper)
        shutil.copy2(source / "pom.xml", work / "pom.xml")
        shutil.copytree(source / "src", work / "src")
        (work / "units.txt").write_text("4\n", encoding="utf-8")
        env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "COMSPEC", "TMP", "TEMP", "LANG")
               if k in os.environ}
        env.update(JAVA_HOME=str(jdk), HOME=str(home), USERPROFILE=str(home),
                   MAVEN_USER_HOME=str(out / "wrapper-home"), MAVEN_SKIP_RC="1")
        args = [str(wrapper), "-B", "--no-transfer-progress", "-s", str(settings),
                "-gs", str(settings), "-Dmaven.repo.local=" + str(out / "repository"), "test"]
        subprocess.run(args, cwd=work, env=env, check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="new directory for the verified inputs")
    parser.add_argument("jdk17", type=Path, help="home of an installed JDK 17")
    args = parser.parse_args()
    prepare(args.output.resolve(), args.jdk17.resolve())
