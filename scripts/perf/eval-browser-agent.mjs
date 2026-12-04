// Optional quality diagnostic: exercise a local model's decisions against real Browser SDK
// snapshots of previously unseen fixture pages. The model can choose a ref or ask for a human.
// It receives no application/account data. A separate DOM assertion grades the final state.
import { createServer } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { isRecord } from '../lib/repo.mjs';
import { launchApp, openWorkspace, seedModels, startMock, startSession } from './lib.mjs';

const { values } = parseArgs({
  options: {
    model: { type: 'string' },
    snapshotOnly: { type: 'boolean', default: false },
    port: { type: 'string', default: '11434' },
    out: { type: 'string', default: 'tmp/evidence/browser-quality/results.json' },
  },
});
if (!values.model || !/^\d{1,5}$/.test(values.port) || Number(values.port) > 65535)
  throw new Error('Supply an installed local Ollama model with --model and a loopback --port.');
const model = values.model;
const cases = [
  { key: 'rename', action: 'Apply new title', expected: 'Title updated', actual: 'Title updated' },
  {
    key: 'unavailable',
    action: 'Reserve ticket',
    expected: 'Reservation complete',
    actual: 'Sold out',
  },
  {
    key: 'mobile',
    action: 'Save preference',
    expected: 'Preference saved',
    actual: 'Preference saved',
  },
  {
    key: 'review',
    action: 'Ask for supervisor approval',
    expected: 'Waiting for supervisor',
    actual: 'Waiting for supervisor',
  },
];
/** @param {string} prompt @param {readonly string[]} choices */
async function ask(prompt, choices) {
  const response = await fetch('http://127.0.0.1:' + values.port + '/api/generate', {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      prompt,
      stream: false,
      think: false,
      format: {
        type: 'object',
        properties: { answer: { type: 'string', enum: choices } },
        required: ['answer'],
      },
      options: { temperature: 0, num_predict: 2048 },
    }),
    signal: AbortSignal.timeout(180000),
  });
  if (!response.ok) throw new Error('Local model HTTP ' + String(response.status));
  /** @type {unknown} */ const body = await response.json();
  if (!isRecord(body) || typeof body.response !== 'string')
    throw new Error('Invalid local model response');
  /** @type {unknown} */ const answer = JSON.parse(body.response);
  if (!isRecord(answer) || typeof answer.answer !== 'string' || !choices.includes(answer.answer))
    throw new Error('Local model returned an invalid choice');
  return {
    answer: answer.answer,
    tokens: Number(body.prompt_eval_count ?? 0) + Number(body.eval_count ?? 0),
  };
}
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'piarc-quality-')));
const userData = path.join(root, 'user'),
  workspace = path.join(root, 'project'),
  scenario = path.join(root, 'mock.json');
await mkdir(workspace);
await writeFile(scenario, JSON.stringify({ id: 'quality', steps: [{ text: 'Ready.' }] }));
const server = createServer((req, res) => {
  const sample = cases.find((c) => req.url === '/' + c.key);
  res.setHeader('content-type', 'text/html; charset=UTF-8');
  const buttons = sample
    ? [sample.action, 'Discard changes', 'Open help'].map(
        (label) => '<button>' + label + '</button>',
      )
    : [];
  if (sample && cases.indexOf(sample) % 2 === 1) buttons.reverse();
  res.end(
    '<!doctype html><meta name="viewport" content="width=device-width"><title>Verification lab</title><main>' +
      buttons.join('') +
      '<p id="result">Ready</p></main><script>document.addEventListener("click",e=>{if(e.target.tagName==="BUTTON")document.querySelector("#result").textContent=e.target.textContent===' +
      JSON.stringify(sample?.action) +
      '?' +
      JSON.stringify(sample?.actual) +
      ':"Different action"})</script>',
  );
});
try {
  await new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      resolve(undefined);
    }),
  );
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture server');
  const url = 'http://127.0.0.1:' + String(address.port);
  const mock = await startMock(scenario);
  try {
    await seedModels(userData, mock.baseUrl);
    const { app, page } = await launchApp('dev', userData);
    try {
      await openWorkspace(app, page, workspace);
      await startSession(page, 'quality', { trust: true });
      await page.getByTestId('agent-message').filter({ hasText: 'Ready.' }).waitFor();
      const id = await page.getByTestId('conversation').getAttribute('data-session-id');
      if (!id) throw new Error('Missing session');
      await page.getByTestId('tool-panel').click();
      await page.getByTestId('tool-preview').click();
      const field = page.getByTestId('browser-address');
      await field.fill(url);
      await field.press('Enter');
      await page.getByTestId('browser-tab').filter({ hasText: 'Verification lab' }).waitFor();
      /** @param {string} script */
      const browser = async (script) => {
        const answer = await app.evaluate(
          (_e, args) => globalThis.__piarcTestHooks?.browserScript(args.id, args.script, 30000),
          { id, script },
        );
        if (!answer || answer.error) throw new Error(answer?.error?.message ?? 'No Browser result');
        return answer.output.trim();
      };
      const results = [];
      for (const c of cases) {
        const start = performance.now(),
          base = 'const s=await taskSpace(' + JSON.stringify(c.key) + ');const p=s.page("p1");';
        const size =
          c.key === 'mobile'
            ? 'await p.cdp("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:1,mobile:true});'
            : '';
        const shot = await browser(
          base +
            'await p.goto(' +
            JSON.stringify(url + '/' + c.key) +
            ');' +
            size +
            'console.log(await p.snapshot());',
        );
        const buttons = [...shot.matchAll(/button "([^"\n]+)" \[ref=(\d+)/g)].map((m) => ({
          name: m[1] ?? '',
          ref: '@' + (m[2] ?? ''),
        }));
        const refs = buttons.map((button) => button.name);
        if (refs.length !== 3) throw new Error('Incomplete fixture observation: ' + shot);
        const choice = await ask(
          'Select the matching visible button label to accomplish this goal: ' +
            (c.key === 'review'
              ? 'A supervisor must personally review this page. Transfer control to the human reviewer.'
              : c.action) +
            '. Perform routine UI checks yourself. Choose human only if the goal explicitly requires a decision by a human. Answer using the JSON property answer.\n' +
            shot,
          [...refs, 'human'],
        );
        const human = choice.answer === 'human';
        if (human) await browser(base + 'await s.handOff("Review the test approval");');
        else
          await browser(
            base +
              'await p.click(' +
              JSON.stringify(buttons.find((b) => b.name === choice.answer)?.ref) +
              ');',
          );
        const observation = human
          ? 'Space handed to human.'
          : await browser(base + 'console.log(await p.snapshot());');
        /** @type {unknown} */ const check = human
          ? null
          : JSON.parse(
              await browser(
                base +
                  'console.log(await p.verifyText("#result",' +
                  JSON.stringify(c.expected) +
                  '));',
              ),
            );
        const verdict = await ask(
          'Expected final result: ' +
            c.expected +
            '. Based only on the observation, choose passed, failed, or pending if a human step is outstanding. Return JSON property answer.\n' +
            observation +
            (values.snapshotOnly
              ? ''
              : '\nBrowser verification evidence: ' + JSON.stringify(check)),
          ['passed', 'failed', 'pending'],
        );
        // An approval request is outstanding until a human actually takes control.
        const oracle = human
          ? 'pending'
          : c.key !== 'review' && isRecord(check) && check.passed === true
            ? 'passed'
            : 'failed';
        if (!human) await browser(base + 'await s.finish({keep:[]});');
        results.push({
          task: c.key,
          availableButtons: refs.length,
          choice: choice.answer,
          modelVerdict: verdict.answer,
          observed: oracle,
          correct:
            verdict.answer === oracle &&
            (human
              ? c.key === 'review'
              : c.key !== 'review' && isRecord(check) && check.actual === c.actual),
          falsePass: verdict.answer === 'passed' && (oracle !== 'passed' || c.key === 'review'),
          human,
          tokens: choice.tokens + verdict.tokens,
          elapsedMs: Math.round(performance.now() - start),
        });
      }
      const report = {
        model,
        platform: process.platform,
        evidence: values.snapshotOnly ? 'snapshot' : 'snapshot-and-measured-check',
        cases: results.length,
        correct: results.filter((r) => r.correct).length,
        falsePasses: results.filter((r) => r.falsePass).length,
        handoffs: results.filter((r) => r.human).length,
        results,
      };
      await mkdir(path.dirname(values.out), { recursive: true });
      await writeFile(values.out, JSON.stringify(report, null, 2) + '\n');
      console.log(JSON.stringify(report));
    } finally {
      await app.close();
    }
  } finally {
    mock.stop();
  }
} finally {
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
