// Model harness policy (ADR-0147): which interaction strategy a model gets, decided once per
// model from four owners with a fixed precedence, each decision carrying where it came from.
//
//   user        the user's per-model setting (`ModelOverride`), always wins
//   endpoint    what Core knows about the endpoint (keyless local servers: low tool reliability)
//   dependency  another decision or a missing PiArc capability forces the value
//   rule        a rule in `HARNESS_RULES`, matched on the model's identity (`identity.ts`)
//   catalog     a fact the model catalog declares (Pi's metadata, PiArc's catalog overrides)
//   default     nothing applied: the conservative value for an unknown model
//
// Rules only hold model-behavior strategy (how a model is best asked to work); facts about the
// model (window, modalities, prices) stay in the catalog and protocol differences stay in the
// provider adapters (pi-ai's `compat`, `providers/*.ts`). Every rule states its evidence and how
// far that evidence was validated, so a rule taken from another project is never mistaken for
// a measured one: `measured` (PiArc's own benchmark, `docs/research/model-harness.md`),
// `documented` (the vendor's documentation), `reference` (another harness's routing, not
// measured here), `inferred` (reasoned from other facts). The settings window and the session
// log show this per decision.
import type { EditFormat, ToolProfileKind, ToolReliability } from '@piarc/protocol';

import { compareVersions, type ModelHost, type ModelIdentity } from './identity.js';

/** How far a rule's evidence was validated. */
export type Validation = 'measured' | 'documented' | 'reference' | 'inferred';

/** Where a decision came from, by precedence. */
export type DecisionSource = 'user' | 'endpoint' | 'dependency' | 'rule' | 'catalog' | 'default';

/** The strategy dimensions and their values. */
export interface Dimensions {
  /** The `Edit` tool's input format (ADR-0146). */
  readonly editFormat: EditFormat;
}

export type Dimension = keyof Dimensions;

/** Which models a rule covers; every given field must match. */
export interface ModelMatch {
  readonly family?: readonly string[];
  /** Every one of these words is in the name. */
  readonly variants?: readonly string[];
  /** Inclusive lower bound of the release. */
  readonly minVersion?: readonly number[];
  /** Exclusive upper bound of the release. */
  readonly belowVersion?: readonly number[];
  /** The release, compared on the parts given (`[3, 8]` matches 3.8 and 3.8.1). */
  readonly version?: readonly number[];
  /** Where it is served; absent: anywhere, custom endpoints included (the id is a claim). */
  readonly hosts?: readonly ModelHost[];
}

export interface Evidence {
  readonly validation: Validation;
  /** Where the rule comes from: a commit, a document, a measurement report. */
  readonly source: string;
}

export interface HarnessRule<D extends Dimension = Dimension> {
  /** Stable id: logs, branch records and measurement reports refer to it. */
  readonly id: string;
  readonly dimension: D;
  readonly value: Dimensions[D];
  readonly match: ModelMatch;
  readonly evidence: Evidence;
}

/** One resolved decision. */
export interface Decision<T> {
  readonly value: T;
  readonly source: DecisionSource;
  /** The rule, when `source` is `rule`. */
  readonly rule?: string;
  /** The rule's validation, when `source` is `rule`. */
  readonly validation?: Validation;
}

const OMP = 'oh-my-pi, docs/research/2026-12-adaptive-edit.md section 2.3';

/**
 * The rules, first match per dimension wins: exceptions before the families they belong to.
 *
 * Edit format (ADR-0146): oh-my-pi's routing, matched on identity. Its line-anchor default
 * holds for the strong tool users it names; the families it saw miscount anchors or misread its
 * grammar go back to exact replacement. PiArc has not measured any of these on real models
 * (`edit-bench --mode live` and section 6.2 of the research note say how to change an entry),
 * so all of them are `reference`. Families no rule names keep replacement.
 */
export const HARNESS_RULES: readonly HarnessRule[] = [
  edit(
    'edit.replace.codex-spark',
    'replace',
    { family: ['gpt', 'codex'], variants: ['spark'] },
    `${OMP}: 4e33153 (2026-09-15)`,
  ),
  edit('edit.replace.kimi', 'replace', { family: ['kimi'] }, `${OMP}: ac904fc (2026-06-26)`),
  edit(
    'edit.replace.mimo',
    'replace',
    { family: ['mimo'] },
    `${OMP}: 9ec3d16, issue 3772 (2026-06-29)`,
  ),
  edit('edit.replace.minimax', 'replace', { family: ['minimax'] }, `${OMP}: 5cf1ed3 (2026-09-15)`),
  edit(
    'edit.replace.deepseek',
    'replace',
    { family: ['deepseek'] },
    `${OMP}: 972ddb4, issue 6671 (2026-07-27); a4335ae (2026-09-03)`,
  ),
  edit(
    'edit.replace.step',
    'replace',
    { family: ['step'] },
    `${OMP}: 972ddb4, issue 6671; 858c3a9 (2026-08-20)`,
  ),
  edit(
    'edit.replace.glm-5.3-flash',
    'replace',
    { family: ['glm'], version: [5, 3], variants: ['flash'] },
    `${OMP}: 5cf1ed3 (2026-09-15)`,
  ),
  edit(
    'edit.replace.qwen-3.8',
    'replace',
    { family: ['qwen'], version: [3, 8] },
    `${OMP}: 85ad739 (2026-10-26)`,
  ),
  edit(
    'edit.anchored.claude',
    'anchored',
    { family: ['claude'] },
    `${OMP}: default since 2264165 (2026-05-02)`,
  ),
  edit(
    'edit.anchored.gpt-5',
    'anchored',
    { family: ['gpt'], minVersion: [5], belowVersion: [6] },
    `${OMP}: default`,
  ),
  edit('edit.anchored.gemini', 'anchored', { family: ['gemini'] }, `${OMP}: default`),
  edit('edit.anchored.grok', 'anchored', { family: ['grok'] }, `${OMP}: default`),
  edit(
    'edit.anchored.glm-4-5',
    'anchored',
    { family: ['glm'], minVersion: [4], belowVersion: [6] },
    `${OMP}: default`,
  ),
  edit(
    'edit.anchored.qwen-3.6-3.7',
    'anchored',
    { family: ['qwen'], minVersion: [3, 6], belowVersion: [3, 8] },
    `${OMP}: default`,
  ),
];

function edit(id: string, value: EditFormat, match: ModelMatch, source: string): HarnessRule {
  return {
    id,
    dimension: 'editFormat',
    value,
    match,
    evidence: { validation: 'reference', source },
  };
}

function versionPrefix(actual: readonly number[], wanted: readonly number[]): boolean {
  return wanted.every((part, i) => actual[i] === part);
}

/** Whether `identity` is covered by `match`. */
export function matches(identity: ModelIdentity, match: ModelMatch): boolean {
  if (match.family !== undefined && !match.family.includes(identity.family ?? '')) return false;
  if (match.hosts !== undefined && !match.hosts.includes(identity.host)) return false;
  if (match.variants !== undefined && !match.variants.every((w) => identity.variants.includes(w)))
    return false;
  const { version } = identity;
  if (match.version !== undefined && !versionPrefix(version, match.version)) return false;
  if (
    match.minVersion !== undefined &&
    (version.length === 0 || compareVersions(version, match.minVersion) < 0)
  )
    return false;
  if (
    match.belowVersion !== undefined &&
    (version.length === 0 || compareVersions(version, match.belowVersion) >= 0)
  )
    return false;
  return true;
}

/** The first rule of `dimension` covering `identity`. */
export function ruleFor<D extends Dimension>(
  identity: ModelIdentity,
  dimension: D,
  rules: readonly HarnessRule[] = HARNESS_RULES,
): HarnessRule<D> | undefined {
  return rules.find(
    (rule): rule is HarnessRule<D> =>
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- one dimension has rules today; the table is built for more
      rule.dimension === dimension && matches(identity, rule.match),
  );
}

/** The inputs of one model's harness. */
export interface HarnessInput {
  readonly identity: ModelIdentity;
  /** The catalog's tool reliability. */
  readonly catalogReliability: ToolReliability;
  /** Core's assessment of the endpoint (`ModelOverride.toolReliability`, not a user setting). */
  readonly endpointReliability?: ToolReliability | undefined;
  /** The user's per-model settings. */
  readonly userProfile?: ToolProfileKind | undefined;
  readonly userEditFormat?: EditFormat | undefined;
  /** Core applies the line-anchor and patch formats (capability `editEngine`). */
  readonly editEngine: boolean;
}

/** The resolved harness of one model. */
export interface ModelHarness {
  readonly identity: ModelIdentity;
  readonly toolReliability: Decision<ToolReliability>;
  readonly toolProfile: Decision<ToolProfileKind>;
  readonly editFormat: Decision<EditFormat>;
}

/** Resolves every dimension of one model, `rules` first match per dimension. */
export function resolveHarness(
  input: HarnessInput,
  rules: readonly HarnessRule[] = HARNESS_RULES,
): ModelHarness {
  const toolReliability: Decision<ToolReliability> =
    input.endpointReliability === undefined
      ? { value: input.catalogReliability, source: 'catalog' }
      : { value: input.endpointReliability, source: 'endpoint' };
  const toolProfile: Decision<ToolProfileKind> =
    input.userProfile !== undefined
      ? { value: input.userProfile, source: 'user' }
      : toolReliability.value === 'low'
        ? { value: 'conservative', source: toolReliability.source }
        : { value: 'default', source: 'default' };
  return {
    identity: input.identity,
    toolReliability,
    toolProfile,
    editFormat: resolveEditFormat(input, toolProfile.value, rules),
  };
}

function resolveEditFormat(
  input: HarnessInput,
  profile: ToolProfileKind,
  rules: readonly HarnessRule[],
): Decision<EditFormat> {
  // The line-anchor and patch formats run in Core's edit engine; without it, only replacement.
  if (!input.editEngine) return { value: 'replace', source: 'dependency' };
  if (input.userEditFormat !== undefined) return { value: input.userEditFormat, source: 'user' };
  // A model on the conservative profile calls tools unreliably: the simplest format.
  if (profile === 'conservative') return { value: 'replace', source: 'dependency' };
  return fromRule(input.identity, 'editFormat', 'replace', rules);
}

function fromRule<D extends Dimension>(
  identity: ModelIdentity,
  dimension: D,
  fallback: Dimensions[D],
  rules: readonly HarnessRule[],
): Decision<Dimensions[D]> {
  const rule = ruleFor(identity, dimension, rules);
  return rule === undefined
    ? { value: fallback, source: 'default' }
    : { value: rule.value, source: 'rule', rule: rule.id, validation: rule.evidence.validation };
}
