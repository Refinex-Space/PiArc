"""Stage a disposable arm64 Electron test bundle, preserving the production checkout."""
import hashlib
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import zipfile


def run(*args):
    return subprocess.check_output(args, text=True).strip()


def plist(path, properties):
    with path.open("wb") as output:
        plistlib.dump(properties, output)


sources = Path(__file__).resolve().parent
root = sources.parents[3]
out = root / "tmp/computer-use-spike"
out.mkdir(parents=True, exist_ok=True)
# Each build is a new disposable bundle. Reuse the exact bundle for TCC retests.
stage = Path(tempfile.mkdtemp(prefix="bundle-", dir=out))
bundle = stage / "PiArc Computer Spike.app"
os.chdir(root)
wheel, probe = map(Path, sys.argv[1:])
with wheel.open("rb") as source:
    digest = hashlib.file_digest(source, "sha256").hexdigest()
if digest != "1f143eca75eebb93f2509aa18e872a41aa1e5d623f7bf833f5f3c14b1fbdc1c1":
    # Check against the fixed PyPI archive, never trust a filename.
    raise ValueError("Unexpected wheel checksum")
app_source = stage / "main"
app_source.mkdir()
shutil.copyfile(sources / "main.cjs", app_source / "main.cjs")
(app_source / "package.json").write_text('{"name":"piarc-computer-spike","version":"1.1.0","main":"main.cjs"}')
run("node", "--input-type=module", "-e", """
import { packager } from '@electron/packager';
import { flipFuses } from '@electron/fuses';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {RELEASE_FUSES,toFuseConfig} from './apps/desktop/fuses.mjs';
import {resealElectron} from './apps/desktop/packaging/macos-sign.mjs';
const [,src,out] = process.argv;
const name = 'PiArc Computer Spike';
const [dir] = await packager({dir:src,out,name,asar:true,platform:'darwin',arch:'arm64',
  appBundleId:'cn.piarc.spike.computer',extendInfo:{LSUIElement:true},prune:false,
  electronVersion: JSON.parse(readFileSync('node_modules/electron/package.json')).version,
  download:{checksums:JSON.parse(readFileSync('node_modules/electron/checksums.json'))}});
const app = path.join(dir,name+'.app');
await flipFuses(app,toFuseConfig(RELEASE_FUSES));
await resealElectron(app);
""", app_source, stage)
bundle = stage / "PiArc Computer Spike-darwin-arm64" / bundle.name
contents = bundle / "Contents"
resources = contents / "Resources"
binaries = resources / "spike"
binaries.mkdir()
with zipfile.ZipFile(wheel) as archive:
    driver = stage / "universal-driver"
    driver.write_bytes(archive.read("cua_driver/bin/cua-driver"))
run("lipo", driver, "-thin", "arm64", "-output", binaries / "cua-driver")
os.chmod(binaries / "cua-driver", 0o755)
run("codesign", "--verify", "--strict", binaries / "cua-driver")
shutil.copy2(probe, binaries / "piarc_probe")
run("strip", "-S", binaries / "piarc_probe")
run("codesign", "--force", "--sign", "-", binaries / "piarc_probe")
fixture = binaries / "Fixture.app/Contents"
(fixture / "MacOS").mkdir(parents=True)
plist(fixture / "Info.plist", {"CFBundleIdentifier": "cn.piarc.spike.fixture",
     "CFBundleName": "PiArc Spike Fixture", "CFBundleExecutable": "Fixture",
     "CFBundlePackageType": "APPL", "CFBundleVersion": "1"})
run("swiftc", sources / "fixture.swift", "-o", fixture / "MacOS/Fixture")
run("codesign", "--force", "--sign", "-", fixture.parent)

run("node", "--input-type=module", "-e", """
import {signBundle} from './apps/desktop/packaging/macos-sign.mjs';
await signBundle(process.argv[1]);
""", bundle)
run("codesign", "--verify", "--deep", "--strict", bundle)
print(bundle)
