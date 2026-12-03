// Evaluator-owned PreToolUse hook. One registered foreground Read-only checker is permitted
// in a trial. A changed model, nested or background work needs a different experiment.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function main() {
  const data = /** @type {unknown} */ (JSON.parse(readFileSync(0, 'utf8')));
  if (
    typeof data !== 'object' ||
    data === null ||
    !('tool_name' in data) ||
    data.tool_name !== 'Agent' ||
    !('tool_input' in data) ||
    typeof data.tool_input !== 'object' ||
    !data.tool_input
  )
    return false;
  const input = data.tool_input;
  if (
    !('subagent_type' in input) ||
    input.subagent_type !== 'contract-check' ||
    !('prompt' in input) ||
    typeof input.prompt !== 'string' ||
    !input.prompt.trim() ||
    !('description' in input) ||
    typeof input.description !== 'string' ||
    ('run_in_background' in input && input.run_in_background !== false) ||
    Object.keys(input).some(
      (k) => !['subagent_type', 'description', 'prompt', 'run_in_background'].includes(k),
    )
  )
    return false;
  writeFileSync(path.join(import.meta.dirname, 'checker-used'), '1\n', { flag: 'wx', mode: 0o600 });
  return true;
}
let allow = false;
try {
  allow = main();
} catch {
  /* A failed or duplicate claim cannot authorize delegation. */
}
if (!allow) {
  console.error(
    'This trial permits one foreground contract-check with its declared model and Read capability.',
  );
  process.exitCode = 2;
}
