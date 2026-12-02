// Entry point of the disposable Electron test bundle only.
const { app, nativeImage, systemPreferences } = require('electron');
const { execFile, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const run = promisify(execFile);

const state = app.commandLine.getSwitchValue('user-data-dir');
if (!state || !fs.statSync(state).isDirectory()) app.exit(2);
app.setPath('userData', state);
const binaries = path.join(process.resourcesPath, 'spike');
const reportPath = path.join(state, 'spike-result.json');
const env = { HOME: state, PATH: '/usr/bin:/bin', TMPDIR: state, LANG: 'en_US.UTF-8' };

async function gone(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Invalid worker identity');
  for (let i = 0; i < 60; i++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return true;
      throw error;
    }
    await delay(50);
  }
  return false;
}

async function probe() {
  const marker = 'PiArcFixture-' + randomUUID();
  const fixture = spawn(path.join(binaries, 'Fixture.app/Contents/MacOS/Fixture'), [marker], {
    env, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const lines = readline.createInterface(fixture.stdout);
  const fixtureExit = once(fixture, 'close');
  const timer = setTimeout(() => fixture.kill(), 10000);
  const witnesses = {clicks: 0, textMatched: false, scrollChanged: false, dragChanged: false,
    decoyChanged: false, pointerChanged: false, frontChanged: false, fixtureActivated: false};
  const driver = path.join(binaries, 'cua-driver');
  const client = path.join(binaries, 'piarc_probe');
  try {
    const opened = await Promise.race([
      once(lines, 'line').then(([line]) => JSON.parse(line)),
      fixtureExit.then(() => { throw new Error('Fixture exited before opening its window'); }),
    ]);
    clearTimeout(timer);
    if (!Number.isSafeInteger(opened.windowId) || opened.windowId <= 0) throw new Error('No fixture window');
    lines.on('line', (line) => {
      const event = JSON.parse(line);
      for (const key of Object.keys(witnesses)) {
        if (Object.hasOwn(event, key)) witnesses[key] = event[key];
      }
    });
    const options = { env, timeout: 25000, maxBuffer: 1024 * 1024 };
    const { stdout } = await run(client, [
      driver, state, String(fixture.pid), String(opened.windowId), marker, JSON.stringify(opened),
    ], options);
    const result = JSON.parse(stdout);
    if (result.fixturePng) {
      const image = nativeImage.createFromBuffer(Buffer.from(result.fixturePng, 'base64'));
      delete result.fixturePng;
      const size = image.getSize();
      const scale = result.frame.fixtureScale;
      const pixel = image.toBitmap();
      const index = 4 * ((size.height - Math.round(45 * scale)) * size.width + Math.round(80 * scale));
      const [blue, green, red] = pixel.subarray(index, index + 3);
      result.fixturePixelsMatch = size.width === result.frame.width && size.height === result.frame.height
        && green > 95 && green > 1.4 * blue && green > 2 * red;
    }
    result.workerExited = await gone(result.privateWorkerPid);
    delete result.privateWorkerPid;
    if (result.buttonReceipt) await delay(250);
    result.fixture = witnesses;
    result.initiallyBackground = opened.probeStartedInBackground;
    result.electronAccessibility = systemPreferences.isTrustedAccessibilityClient(false);
    result.electronScreenRecording = systemPreferences.getMediaAccessStatus('screen');
    try {
      await run(client, ['--owner-loss', driver, state], options);
      throw new Error('Owner-loss probe exited normally');
    } catch (error) {
      if (error.code !== 42) throw error;
      result.workerExitedOnOwnerLoss = await gone(Number(error.stdout.trim()));
    }
    return result;
  } finally {
    clearTimeout(timer);
    lines.close();
    if (fixture.exitCode === null && fixture.signalCode === null) fixture.kill();
    await fixtureExit;
  }
}

app.whenReady().then(async () => {
  try {
    const result = await probe();
    fs.writeFileSync(reportPath, JSON.stringify(result, null, 2), { mode: 0o600, flag: 'wx' });
    app.exit(0);
  } catch (error) {
    // Only the fixed SDK client can write stderr. It never logs a tree or a screenshot.
    fs.writeFileSync(reportPath, JSON.stringify({ error: error.stderr?.trim() || error.code || error.message }), { mode: 0o600, flag: 'wx' });
    app.exit(1);
  }
});
