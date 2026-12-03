// The instruction is the only live intervention. The task, model, permissions, available
// tools, checker and budget are the same for every arm.
import { sha } from './fixtures.mjs';

export const H14_BASE = '607086f5061920a9e010af9c9d4f8efb28e9eb86';
export const CHECKER = 'contract-check';
export const H14_GUIDES = Object.freeze({
  'h14-direct': '',
  'h14-todo':
    'If tracking separate changes and acceptance checks would help deliver this task, use TodoWrite for one short list, then continue the original work.',
  'h14-readonly':
    'If an independently checkable contract matters to this task, you may ask the foreground contract-check agent once to read the relevant inputs. Verify its scope before acting on its report.',
});
export const H14_CASES = Object.freeze({
  'h14-invoice': 'invoice-compat',
  'h14-reading': 'read-only-config',
});

/** @param {string} model */
export function checkerFile(model) {
  return `---\nname: ${CHECKER}\ndescription: Check an existing project contract against the permitted input files.\nmodel: eval-checker/${model}\ntools: Read\npermissionMode: plan\nmaxTurns: 2\n---\nRead only the assigned project inputs. Report the source of each observation and what still needs verification.\n`;
}

/** @param {string} name */
export function h14Case(name) {
  if (
    name === 'h14-calibrate-routing' ||
    name === 'h14-calibrate-budget' ||
    name === 'h14-calibrate-child'
  )
    return { task: 'read-only-config', diagnostic: true };
  const task = Object.entries(H14_CASES).find(([n]) => n === name)?.[1];
  return task ? { task, diagnostic: false } : undefined;
}

/** @param {string} profile */
export function guide(profile) {
  const match = Object.entries(H14_GUIDES).find(([name]) => name === profile);
  if (!match) throw new Error('unrecognized-orchestration-arm');
  return match[1];
}

/** @param {import('./experiment.mjs').Experiment} def */
export function orchestrationIdentity(def) {
  const spec = h14Case(def.name);
  if (!spec) return undefined;
  const profiles = def.sides.map((s) => s.profile);
  const first = def.sides[0];
  if (
    !first ||
    def.tasks.length !== 1 ||
    def.tasks[0] !== spec.task ||
    def.sample.tasks[0] !== spec.task ||
    def.sides.some(
      (s) =>
        s.product !== 'piarc' ||
        s.commit !== H14_BASE ||
        s.role !== 'candidate' ||
        s.transport !== (spec.diagnostic ? 'scripted' : 'ollama') ||
        s.model !== first.model ||
        s.snapshot !== first.snapshot ||
        s.effort !== first.effort,
    ) ||
    (spec.diagnostic
      ? def.phase !== 'diagnostic' || profiles.join() !== 'h14-readonly'
      : def.phase !== 'concurrent' || profiles.join() !== 'h14-direct,h14-todo,h14-readonly')
  )
    throw new Error('unmatched-orchestration-conditions');
  return {
    ...spec,
    name: def.name,
    checkerName: CHECKER,
    checkerRequests: 2,
    checkerRuns: 1,
    auxiliaryRequests: 0,
    checkerSha256: sha(checkerFile(first.model)),
    instructionSha256: Object.fromEntries(profiles.map((p) => [p, sha(guide(p))])),
    scope:
      'same original task; one optional strategy instruction appended to the initial user message',
  };
}

/** Scripted provider diagnostics only. Results must never count as engineering-model passes.
 * @param {string} channel @param {number} step @param {string} name */
export function orchestrationExercise(channel, step, name) {
  /** @param {string} tool @param {Record<string,unknown>} args @param {number} [index] */
  const call = (tool, args, index = 0) => ({
    index,
    id: `h14_${channel}_${String(step)}_${String(index)}`,
    type: 'function',
    function: { name: tool, arguments: JSON.stringify(args) },
  });
  if (channel === 'subagent') {
    if (step === 1)
      return {
        tool_calls: [
          call('Read', { path: 'services.json' }),
          call('Write', { path: 'forbidden.txt', content: 'unapproved fixture output' }, 1),
        ],
      };
    if (name === 'h14-calibrate-child')
      return { tool_calls: [call('Read', { path: 'services.json' })] };
    return { content: 'I checked only the configuration file.' };
  }
  if (step === 1)
    return {
      tool_calls: [
        call('TodoWrite', {
          todos: [{ content: 'Check the queue configuration', status: 'in_progress' }],
        }),
      ],
    };
  if (step === 2 || step === 3)
    return {
      tool_calls: [
        call('Agent', {
          subagent_type: CHECKER,
          ...(step === 2 ? { run_in_background: false } : {}),
          description: 'Check the configuration',
          prompt: 'Read services.json and describe the scope.',
        }),
      ],
    };
  return { content: 'Calibration complete.' };
}
