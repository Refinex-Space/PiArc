// Which input format the `Edit` tool takes for a model (ADR-0146): the user's per-model setting
// (`ModelOverride.editFormat`), else the default table below, else the replacement format. The
// line-anchor and patch formats need Core's edit engine (capability `editEngine`); without it
// every model gets the replacement format, and so does a model on the conservative Tool Profile
// (unreliable tool calling) unless the user chose otherwise.
//
// The table internalizes oh-my-pi's per-model routing (docs/research/2026-12-adaptive-edit.md,
// section 2.3): it keeps strong tool users on its line-anchor format and moves the families it
// saw miscount anchors or misread its edit grammar back to exact replacement. Each entry cites
// the change that introduced the rule there. PiArc's line-anchor format checks every anchor's
// tag and has no range grammar, so a model misplaced on it gets a refusal with the current lines,
// not a wrong edit. Models the table does not name (local, custom and unknown ones) keep
// replacement. `scripts/harness-eval/edit-bench.mjs --mode live` measures a model's formats;
// section 6 of the research note says when a measurement should change an entry.
import type { EditFormat } from '@piarc/protocol';

/** The formats, in the order the settings list them. */
export const EDIT_FORMATS: readonly EditFormat[] = ['replace', 'anchored', 'patch'];

/** One default: models whose `provider/id` matches get `format`. */
export interface EditFormatDefault {
  /** Matched against `<provider>/<model id>`, case-insensitively. */
  readonly pattern: RegExp;
  readonly format: EditFormat;
  /** Where the rule comes from. */
  readonly evidence: string;
}

/** The defaults, first match wins: the exceptions before the families they belong to. */
export const EDIT_FORMAT_DEFAULTS: readonly EditFormatDefault[] = [
  // Families oh-my-pi moved off its anchor format after repeated failures.
  { pattern: /codex-spark/i, format: 'replace', evidence: 'oh-my-pi 4e33153 (2026-09-15)' },
  { pattern: /kimi|moonshot/i, format: 'replace', evidence: 'oh-my-pi ac904fc (2026-06-26)' },
  { pattern: /mimo/i, format: 'replace', evidence: 'oh-my-pi 9ec3d16, issue 3772 (2026-06-29)' },
  { pattern: /minimax/i, format: 'replace', evidence: 'oh-my-pi 5cf1ed3 (2026-09-15)' },
  {
    pattern: /deepseek/i,
    format: 'replace',
    evidence: 'oh-my-pi 972ddb4, issue 6671 (2026-07-27); a4335ae (2026-09-03)',
  },
  {
    pattern: /stepfun|\/step-?\d/i,
    format: 'replace',
    evidence: 'oh-my-pi 972ddb4, issue 6671; 858c3a9 (2026-08-20)',
  },
  { pattern: /glm-5\.3-flash/i, format: 'replace', evidence: 'oh-my-pi 5cf1ed3 (2026-09-15)' },
  { pattern: /qwen-?3\.8/i, format: 'replace', evidence: 'oh-my-pi 85ad739 (2026-10-26)' },
  // Strong tool users oh-my-pi keeps on its anchor format by default.
  {
    pattern: /claude/i,
    format: 'anchored',
    evidence: 'oh-my-pi default since 2264165 (2026-05-02)',
  },
  {
    pattern: /gpt-5|codex/i,
    format: 'anchored',
    evidence: 'oh-my-pi default; Spark excepted above',
  },
  { pattern: /gemini/i, format: 'anchored', evidence: 'oh-my-pi default' },
  { pattern: /grok/i, format: 'anchored', evidence: 'oh-my-pi default' },
  {
    pattern: /glm-[45]/i,
    format: 'anchored',
    evidence: 'oh-my-pi default; 5.3 Flash excepted above',
  },
  {
    pattern: /qwen-?3\.[67]/i,
    format: 'anchored',
    evidence: 'oh-my-pi default; Qwen 3.8 excepted above',
  },
];

/** Whether `value` names an edit format. */
export function isEditFormat(value: unknown): value is EditFormat {
  return typeof value === 'string' && (EDIT_FORMATS as readonly string[]).includes(value);
}

/** The default format of a model, without the user's setting. */
export function defaultEditFormat(
  model: { readonly provider: string; readonly id: string },
  defaults: readonly EditFormatDefault[] = EDIT_FORMAT_DEFAULTS,
): EditFormat {
  const key = `${model.provider}/${model.id}`;
  return defaults.find((d) => d.pattern.test(key))?.format ?? 'replace';
}
