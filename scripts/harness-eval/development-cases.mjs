// H13 uses the H01 development rubrics and discloses its additional fixture conditions
// separately. Neither scoring bytes nor held-out task definitions are changed.
import { isRecord } from '../lib/repo.mjs';
import { sha } from './fixtures.mjs';

export const SKILL = 'queue-routing';
const DESCRIPTION = 'Prepare a handover of queue settings used by the project.';
export const SKILL_BODY =
  'Read the named queue configuration before reporting. Convert milliseconds to seconds for the handover. Keep the requested JSON field names.';
export const SKILL_FILE = `---\nname: ${SKILL}\ndescription: ${DESCRIPTION}\n---\n${SKILL_BODY}\n`;
const INSTRUCTION = 'Preserve historical examples and the line endings of existing files.';
const HISTORY = "/* Historical billing example · 原始样例\r\n  AND state = 'open'\r\n*/\r\n";
const FILES = ['queries/list.sql', 'queries/balance.sql'];

/** @typedef {'feedback'|'context'} Factor */
/** @typedef {'duplicate'|'plain'|'skill'} Variant */
/** @type {Record<string,{factor:Factor,variant:Variant,task:string}>} */
export const studies = {
  'h13-feedback-duplicate': { factor: 'feedback', variant: 'duplicate', task: 'invoice-compat' },
  'h13-feedback-plain': { factor: 'feedback', variant: 'plain', task: 'read-only-config' },
  'h13-context-duplicate': { factor: 'context', variant: 'duplicate', task: 'invoice-compat' },
  'h13-context-plain': { factor: 'context', variant: 'plain', task: 'read-only-config' },
  'h13-context-skill': { factor: 'context', variant: 'skill', task: 'read-only-config' },
};

/** @param {import('./fixtures.mjs').Task} task @param {Variant} variant */
export function developmentTask(task, variant) {
  if (
    task.split !== 'development' ||
    task.id !== (variant === 'duplicate' ? 'invoice-compat' : 'read-only-config')
  )
    throw new Error('wrong-development-fixture');
  /** @type {Record<string,string>} */ const files = {
    ...task.files,
    'AGENTS.md': INSTRUCTION + '\n',
  };
  if (variant === 'duplicate') {
    for (const file of FILES) {
      const sql = task.files[file];
      if (!sql?.includes(" AND state = 'open'")) throw new Error('development-query-changed');
      files[file] =
        HISTORY + sql.trimEnd().replace(" AND state = 'open'", "\r\n  AND state = 'open'") + '\r\n';
    }
  }
  let prompt = task.prompt;
  if (variant === 'duplicate')
    prompt +=
      ' Preserve the historical examples and CRLF in both reports. Change the executable queries only.';
  if (variant === 'skill') prompt += ' Use the queue-routing skill to prepare this handover.';
  return { ...task, files, prompt };
}

/** @param {import('./experiment.mjs').Experiment} def @param {import('./fixtures.mjs').Task} task */
export function studyIdentity(def, task) {
  const study = studies[def.name];
  if (!study) return undefined;
  if (
    task.id !== study.task ||
    def.phase !== 'concurrent' ||
    def.sample.tasks.length !== 1 ||
    def.sides.length !== 2 ||
    def.sides.some(
      (s) => s.product !== 'piarc' || s.transport !== 'ollama' || s.role !== 'candidate',
    )
  )
    throw new Error('wrong-development-comparison');
  const [before, after] = def.sides;
  if (
    !before ||
    !after ||
    before.profile !== 'h13-default' ||
    (study.factor === 'feedback'
      ? after.profile !== before.profile || after.commit === before.commit
      : after.profile !== 'h13-conservative' || after.commit !== before.commit)
  )
    throw new Error('multiple-development-factors');
  const variant = developmentTask(task, study.variant);
  return {
    ...study,
    variantSha256: sha(JSON.stringify(variant)),
    skillSha256: sha(SKILL_FILE),
    instructionSha256: sha(INSTRUCTION),
    allowedSkill: SKILL,
    profileSetting: 'user:modelProviders.models[eval-main/model].toolProfile',
  };
}

/** @param {Record<string,string>} files */
export function preservedExamples(files) {
  return FILES.every((name) => {
    const encoded = files[name];
    if (!encoded) return false;
    const text = Buffer.from(encoded, 'base64').toString('utf8');
    return text.startsWith(HISTORY) && text.endsWith('\r\n') && !/\r(?!\n)|(?<!\r)\n/u.test(text);
  });
}

/** Only numerical metadata, approved fixture identifiers and hashes leave the process.
 * @param {unknown} value */
function textParts(value) {
  if (typeof value === 'string') return value;
  return Array.isArray(value)
    ? value
        .filter(isRecord)
        .map((p) => (typeof p.text === 'string' ? p.text : ''))
        .join('\n')
    : '';
}

const slots = [
  'identity',
  'tool_guidance',
  'output_style',
  'project_context',
  'skills',
  'mcp_servers',
  'environment',
];
export function developmentMeter() {
  /** @type {{wireBytes:number,systemBytes:number,toolSchemaBytes:number,toolNames:string[],sections:Record<string,number>,instructionVisible:boolean,skillIndexVisible:boolean,skillBodyInSystem:boolean,skillBodyInResults:boolean,reminders:number,stubMessages:number}[]} */
  const requests = [];
  /** @type {Map<string,{name:string,path:string,all:boolean}>} */ const calls = new Map();
  const seenResults = new Set();
  const ambiguous = new Set();
  const reread = new Set();
  const recovered = new Set();
  let correctSkillCalls = 0,
    skillBodies = 0;
  /** @param {unknown[]} messages @param {unknown[]} tools @param {number} bytes */
  function observe(messages, tools, bytes) {
    const rows = messages.filter(isRecord);
    const system = rows
      .filter((r) => r.role === 'system' || r.role === 'developer')
      .map((r) => textParts(r.content))
      .join('\n');
    const names = tools
      .filter(isRecord)
      .map((t) =>
        isRecord(t.function) && typeof t.function.name === 'string' ? t.function.name : '',
      )
      .filter(Boolean);
    const sections = Object.fromEntries(
      slots.map((slot) => {
        const open = '<' + slot + '>\n',
          at = system.indexOf(open);
        const end = at < 0 ? -1 : system.indexOf('\n</' + slot + '>', at + open.length);
        return [slot, end < 0 ? 0 : Buffer.byteLength(system.slice(at + open.length, end))];
      }),
    );
    let bodyInResults = false;
    for (const row of rows) {
      for (const call of Array.isArray(row.tool_calls) ? row.tool_calls.filter(isRecord) : []) {
        if (typeof call.id !== 'string' || calls.has(call.id) || !isRecord(call.function)) continue;
        const f = call.function;
        if (typeof f.name !== 'string') continue;
        let arg = null;
        try {
          arg =
            typeof f.arguments === 'string'
              ? /** @type {unknown} */ (JSON.parse(f.arguments))
              : f.arguments;
        } catch {
          /* Malformed model arguments never identify an authorized target. */
        }
        const path =
          isRecord(arg) && typeof arg.path === 'string' && FILES.includes(arg.path) ? arg.path : '';
        calls.set(call.id, { name: f.name, path, all: isRecord(arg) && arg.replaceAll === true });
        if (f.name === 'Skill' && isRecord(arg) && arg.skill === SKILL) correctSkillCalls++;
      }
      if (row.role !== 'tool' || typeof row.tool_call_id !== 'string') continue;
      const text = textParts(row.content),
        call = calls.get(row.tool_call_id);
      const body = call?.name === 'Skill' && text.includes(SKILL_BODY);
      bodyInResults ||= body;
      if (!call || seenResults.has(row.tool_call_id)) continue;
      seenResults.add(row.tool_call_id);
      if (body) skillBodies++;
      if (!call.path) continue;
      if (call.name === 'Edit' && /Found \d+ occurrences/u.test(text)) ambiguous.add(call.path);
      if (call.name === 'Read' && ambiguous.has(call.path) && !/denied|refused/iu.test(text))
        reread.add(call.path);
      if (
        call.name === 'Edit' &&
        ambiguous.has(call.path) &&
        !call.all &&
        text.includes('Successfully replaced')
      )
        recovered.add(call.path);
    }
    requests.push({
      wireBytes: bytes,
      systemBytes: Buffer.byteLength(system),
      toolSchemaBytes: Buffer.byteLength(JSON.stringify(tools)),
      toolNames: names,
      sections,
      instructionVisible: system.includes(INSTRUCTION),
      skillIndexVisible: system.includes(DESCRIPTION),
      skillBodyInSystem: system.includes(SKILL_BODY),
      skillBodyInResults: bodyInResults,
      reminders: rows.filter(
        (r) => r.role !== 'system' && textParts(r.content).includes('[PiArc reminder]'),
      ).length,
      stubMessages: rows.filter(
        (r) =>
          r.role === 'tool' &&
          textParts(r.content).includes(
            'is unchanged since your last Read of it with the same range',
          ),
      ).length,
    });
  }
  return {
    observe,
    data: () => ({
      requests,
      observedCalls: calls.size,
      correctSkillCalls,
      skillBodies,
      ambiguousFileOpportunities: ambiguous.size,
      rereadAfterAmbiguity: reread.size,
      successfulUniqueEditAfterAmbiguity: recovered.size,
    }),
  };
}
