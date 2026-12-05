// The `Edit` tool's input formats (ADR-0146). Which format a model gets is a decision of the
// model harness (ADR-0147): the user's per-model setting (`ModelOverride.editFormat`), else the
// identity-matched rules in `providers/harness-policy.ts` (each with its evidence and validation
// status), else the replacement format. The line-anchor and patch formats need Core's edit
// engine (capability `editEngine`); without it every model gets replacement, and so does a model
// on the conservative Tool Profile unless the user chose otherwise.
// `scripts/harness-eval/edit-bench.mjs --mode live` measures a model's formats; section 6 of
// docs/research/2026-12-adaptive-edit.md says when a measurement should change a rule.
import type { EditFormat } from '@piarc/protocol';

/** The formats, in the order the settings list them. */
export const EDIT_FORMATS: readonly EditFormat[] = ['replace', 'anchored', 'patch'];

/** Whether `value` names an edit format. */
export function isEditFormat(value: unknown): value is EditFormat {
  return typeof value === 'string' && (EDIT_FORMATS as readonly string[]).includes(value);
}
