// The model harness a session's runs used (ADR-0147). The branch records which identity PiArc
// recognized and which strategy it chose, with each decision's source and rule, whenever that
// changes (a model switch, a per-model setting, a rule update). Evaluations and diagnostics
// read it to tell which harness produced a turn; nothing replays it into the model's context.
import type { SessionEntry, SessionManager } from '@earendil-works/pi-coding-agent';

import type { Decision, ModelHarness } from '../providers/harness-policy.js';
import { describeIdentity } from '../providers/identity.js';
import { isObject } from '../runtime/items.js';

/** Branch entry: the model harness of the session's runs from here on. */
export const MODEL_HARNESS_ENTRY = 'piarc.modelHarness';

interface RecordedDecision {
  readonly value: string;
  readonly source: string;
  readonly rule?: string;
  readonly validation?: string;
}

/** What the branch entry holds. */
export interface ModelHarnessRecord {
  /** `<provider>/<model id>` of the session's model. */
  readonly model: string;
  readonly identity: {
    readonly name: string;
    readonly host: string;
    readonly vendor?: string;
    readonly family?: string;
    readonly version?: string;
  };
  readonly decisions: Readonly<Record<string, RecordedDecision>>;
}

function recorded(made: Decision<string>): RecordedDecision {
  return {
    value: made.value,
    source: made.source,
    ...(made.rule === undefined ? {} : { rule: made.rule }),
    ...(made.validation === undefined ? {} : { validation: made.validation }),
  };
}

/** The record of `harness` for the model `provider/id`. */
export function harnessRecord(model: string, harness: ModelHarness): ModelHarnessRecord {
  const { identity } = harness;
  return {
    model,
    identity: {
      name: identity.name,
      host: identity.host,
      ...(identity.vendor === undefined ? {} : { vendor: identity.vendor }),
      ...(identity.family === undefined ? {} : { family: identity.family }),
      ...(identity.version.length === 0 ? {} : { version: identity.version.join('.') }),
    },
    decisions: {
      toolReliability: recorded(harness.toolReliability),
      toolProfile: recorded(harness.toolProfile),
      editFormat: recorded(harness.editFormat),
    },
  };
}

/** The data of the last record on `branch`, if any (compared, not interpreted). */
export function recordedHarness(
  branch: readonly SessionEntry[],
): Readonly<Record<string, unknown>> | undefined {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type !== 'custom' || entry.customType !== MODEL_HARNESS_ENTRY) continue;
    const data: unknown = entry.data;
    if (isObject(data) && typeof data.model === 'string' && isObject(data.decisions)) return data;
  }
  return undefined;
}

/** Before a run: records `harness` when it differs from the branch's last record; returns
 * whether it recorded. */
export function noteModelHarness(
  manager: SessionManager,
  model: string,
  harness: ModelHarness,
): boolean {
  const record = harnessRecord(model, harness);
  const before = recordedHarness(manager.getBranch());
  if (before !== undefined && JSON.stringify(before) === JSON.stringify(record)) return false;
  manager.appendCustomEntry(MODEL_HARNESS_ENTRY, record);
  return true;
}

function said(made: Decision<string>): string {
  if (made.source !== 'rule') return `${made.value} (${made.source})`;
  return `${made.value} (rule ${made.rule ?? '?'}, ${made.validation ?? '?'})`;
}

/** One log line: the identity and each decision with its source. */
export function describeHarness(harness: ModelHarness): string {
  return (
    `model harness: ${describeIdentity(harness.identity)}; ` +
    `reliability ${said(harness.toolReliability)}; profile ${said(harness.toolProfile)}; ` +
    `edit ${said(harness.editFormat)}`
  );
}
