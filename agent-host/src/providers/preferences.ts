// Model preferences from Core (T29): the user's per-model settings, which replace catalog values,
// and the auxiliary model for one-off calls. Core sends them in `core/welcome` and again with
// `models/reload` whenever they change.
//
// Where each setting takes effect: the display name in `models/list`; the context window in the
// compaction threshold and the usage ring (`SessionCompaction`); image input in `models/list`
// (the composer refuses images) and the request policy (providers/policy.ts); the default effort
// when the model is selected (session-models.ts); the Tool Profile when a session opens on the
// model (tools/profile.ts). The Tool Profile and the Edit format are decisions of the model
// harness (ADR-0147, `harness-policy.ts`): this store gives it the user's settings and Core's
// endpoint assessment, and `apply` reports every decision with its source in `models/list`.
import type { Api, Model } from '@earendil-works/pi-ai';
import { getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';
import type {
  CatalogModel,
  EditFormat,
  EffortLevel,
  HarnessDecision,
  ModelHarnessView,
  ModelOverride,
  ModelPreferences,
  ModelRef,
  ToolProfileKind,
  ToolReliability,
} from '@piarc/protocol';

import { AhpError } from '../protocol/errors.js';
import { isEditFormat } from '../tools/edit-format.js';
import { isObject } from '../runtime/items.js';
import { resolveHarness, type Decision, type ModelHarness } from './harness-policy.js';
import { identify } from './identity.js';
import { nativeSearchKnown } from './web-search.js';

const EFFORTS = new Set<string>(['off', 'low', 'medium', 'high', 'xhigh', 'max']);
const PROFILES = new Set<string>(['default', 'conservative']);
const RELIABILITY = new Set<string>(['verified', 'unknown', 'low']);

function fail(member: string): never {
  throw new AhpError('invalidParams', `Invalid model preferences: ${member}`, {
    details: { member },
  });
}

function parseOverride(key: string, value: unknown): ModelOverride {
  if (!isObject(value)) fail(`models.${key}`);
  const out: { -readonly [K in keyof ModelOverride]: ModelOverride[K] } = {};
  const { displayName, contextWindow, vision, defaultEffort, toolProfile, toolReliability } = value;
  const { nativeWebSearch, editFormat, reasoning, maxOutput } = value;
  if (reasoning != null) {
    if (typeof reasoning !== 'boolean') fail(`${key}.reasoning`);
    out.reasoning = reasoning;
  }
  if (maxOutput != null) {
    if (typeof maxOutput !== 'number' || !Number.isSafeInteger(maxOutput) || maxOutput < 1)
      fail(`${key}.maxOutput`);
    out.maxOutput = maxOutput;
  }
  if (editFormat != null) {
    if (!isEditFormat(editFormat)) fail(`${key}.editFormat`);
    out.editFormat = editFormat;
  }
  if (value.serverContextEdit != null) {
    if (value.serverContextEdit !== 'clearTools' && value.serverContextEdit !== 'compact')
      fail(`${key}.serverContextEdit`);
    out.serverContextEdit = value.serverContextEdit;
  }
  if (nativeWebSearch !== undefined) {
    if (typeof nativeWebSearch !== 'boolean') fail(`${key}.nativeWebSearch`);
    out.nativeWebSearch = nativeWebSearch;
  }
  if (displayName !== undefined) {
    if (typeof displayName !== 'string' || displayName.trim() === '') fail(`${key}.displayName`);
    out.displayName = displayName;
  }
  if (contextWindow !== undefined) {
    if (
      typeof contextWindow !== 'number' ||
      !Number.isSafeInteger(contextWindow) ||
      contextWindow < 1
    )
      fail(`${key}.contextWindow`);
    out.contextWindow = contextWindow;
  }
  if (vision !== undefined) {
    if (typeof vision !== 'boolean') fail(`${key}.vision`);
    out.vision = vision;
  }
  if (defaultEffort !== undefined) {
    if (typeof defaultEffort !== 'string' || !EFFORTS.has(defaultEffort))
      fail(`${key}.defaultEffort`);
    out.defaultEffort = defaultEffort as EffortLevel;
  }
  if (toolProfile !== undefined) {
    if (typeof toolProfile !== 'string' || !PROFILES.has(toolProfile)) fail(`${key}.toolProfile`);
    out.toolProfile = toolProfile as ToolProfileKind;
  }
  if (toolReliability !== undefined) {
    if (typeof toolReliability !== 'string' || !RELIABILITY.has(toolReliability))
      fail(`${key}.toolReliability`);
    out.toolReliability = toolReliability as ToolReliability;
  }
  return out;
}

/** The preferences in an AHP message (validated at the boundary). */
export function parsePreferences(value: unknown): ModelPreferences {
  if (!isObject(value)) fail('preferences');
  const models: Record<string, ModelOverride> = {};
  if (value.models !== undefined) {
    if (!isObject(value.models)) fail('models');
    for (const [key, entry] of Object.entries(value.models)) {
      models[key] = parseOverride(key, entry);
    }
  }
  let auxiliary: ModelRef | undefined;
  if (value.auxiliary !== undefined) {
    const aux = value.auxiliary;
    if (!isObject(aux) || typeof aux.provider !== 'string' || typeof aux.id !== 'string')
      fail('auxiliary');
    auxiliary = { provider: aux.provider, id: aux.id };
  }
  let vision: ModelRef | undefined;
  if (value.vision !== undefined && value.vision !== null) {
    const chosen = value.vision;
    if (!isObject(chosen) || typeof chosen.provider !== 'string' || typeof chosen.id !== 'string')
      fail('vision');
    vision = { provider: chosen.provider, id: chosen.id };
  }
  let disabledProviders: string[] | undefined;
  if (value.disabledProviders !== undefined) {
    const list = value.disabledProviders;
    if (!Array.isArray(list) || !list.every((id): id is string => typeof id === 'string'))
      fail('disabledProviders');
    disabledProviders = list;
  }
  return {
    models,
    ...(auxiliary === undefined ? {} : { auxiliary }),
    ...(disabledProviders === undefined ? {} : { disabledProviders }),
    ...(vision === undefined ? {} : { vision }),
  };
}

type ModelKey = Pick<Model<Api>, 'provider' | 'id'>;

/** A model as the harness identifies it: the endpoint's address tells local servers apart. */
export type HarnessRef = ModelKey & { readonly baseUrl?: string | undefined };

let builtinProviders: ReadonlySet<string> | undefined;

/** Whether `provider` is one of Pi's built-in providers (others are the user's endpoints). */
export function isBuiltinProvider(provider: string): boolean {
  builtinProviders ??= new Set(getBuiltinProviders());
  return builtinProviders.has(provider);
}

function decision(
  dimension: HarnessDecision['dimension'],
  made: Decision<string | number | boolean>,
): HarnessDecision {
  return {
    dimension,
    value: String(made.value),
    source: made.source,
    ...(made.rule === undefined ? {} : { rule: made.rule }),
    ...(made.validation === undefined ? {} : { validation: made.validation }),
  };
}

/** The `models/list` form of a resolved harness, with the window and image facts it used. */
export function harnessView(
  harness: ModelHarness,
  facts: { readonly contextWindow: Decision<number>; readonly imageInput: Decision<boolean> },
): ModelHarnessView {
  const { identity } = harness;
  return {
    identity: {
      ...(identity.vendor === undefined ? {} : { vendor: identity.vendor }),
      ...(identity.family === undefined ? {} : { family: identity.family }),
      ...(identity.version.length === 0 ? {} : { version: identity.version.join('.') }),
      name: identity.name,
      host: identity.host,
    },
    decisions: [
      decision('toolReliability', harness.toolReliability),
      decision('toolProfile', harness.toolProfile),
      decision('editFormat', harness.editFormat),
      decision('contextWindow', facts.contextWindow),
      decision('imageInput', facts.imageInput),
    ],
  };
}

/** The current preferences of one Agent Host. */
export class ModelPreferencesStore {
  #prefs: ModelPreferences = { models: {} };

  /** Core applies the line-anchor and patch formats (capability `editEngine`, ADR-0146). */
  editEngine = false;

  set(prefs: ModelPreferences): void {
    this.#prefs = prefs;
  }

  /** The auxiliary model the user chose, if any. */
  get auxiliary(): ModelRef | undefined {
    return this.#prefs.auxiliary ?? undefined;
  }

  /** The vision model the user chose (ADR-0147), if any: it describes images for models that
   * take none. */
  get visionModel(): ModelRef | undefined {
    return this.#prefs.vision ?? undefined;
  }

  override(model: ModelKey): ModelOverride | undefined {
    return this.#prefs.models?.[`${model.provider}/${model.id}`];
  }

  /** The context window the threshold and the usage ring measure against. */
  contextWindow(model: Model<Api>): number {
    return this.override(model)?.contextWindow ?? model.contextWindow;
  }

  /** Whether image attachments are accepted. */
  vision(model: Model<Api>): boolean {
    return this.override(model)?.vision ?? model.input.includes('image');
  }

  /** Whether `model`'s provider search serves WebSearch (T38): the user's per-model setting,
   * else the catalog (Anthropic's own models). */
  nativeWebSearch(model: Pick<Model<Api>, 'provider' | 'id' | 'api'>): boolean {
    return this.override(model)?.nativeWebSearch ?? nativeSearchKnown(model);
  }

  /** The effort applied when `model` is selected without one, if supported. */
  defaultEffort(model: ModelKey, supported: readonly string[]): EffortLevel | undefined {
    const effort = this.override(model)?.defaultEffort;
    return effort != null && supported.includes(effort) ? effort : undefined;
  }

  /**
   * The model harness of `model` (ADR-0147): its identity, and the Tool Profile and Edit format
   * decided from the user's settings, Core's endpoint assessment, the harness rules and the
   * catalog's tool reliability `reliability`.
   */
  harness(model: HarnessRef, reliability: ToolReliability): ModelHarness {
    const override = this.override(model);
    return resolveHarness({
      identity: identify(model, isBuiltinProvider),
      catalogReliability: reliability,
      endpointReliability: override?.toolReliability ?? undefined,
      userProfile: override?.toolProfile ?? undefined,
      userEditFormat: override?.editFormat ?? undefined,
      editEngine: this.editEngine,
    });
  }

  /** The Tool Profile of a model with catalog reliability `reliability`. */
  profile(model: HarnessRef | undefined, reliability: ToolReliability): ToolProfileKind {
    return model === undefined ? 'default' : this.harness(model, reliability).toolProfile.value;
  }

  /** The `Edit` tool's input format of a model with catalog reliability `reliability`. */
  editFormat(model: HarnessRef | undefined, reliability: ToolReliability = 'unknown'): EditFormat {
    return model === undefined ? 'replace' : this.harness(model, reliability).editFormat.value;
  }

  /** `entry` (the catalog's facts of the model served at `baseUrl`) with the user's settings
   * and the harness decisions applied. */
  apply(entry: CatalogModel, baseUrl?: string): CatalogModel {
    const override = this.override(entry);
    const harness = this.harness(
      { provider: entry.provider, id: entry.id, baseUrl },
      entry.toolReliability,
    );
    const defaultEffort = this.defaultEffort(entry, entry.efforts);
    const profile = harness.toolProfile.value;
    const editFormat = harness.editFormat.value;
    const contextWindow: Decision<number> =
      override?.contextWindow == null
        ? { value: entry.contextWindow, source: 'catalog' }
        : { value: override.contextWindow, source: 'user' };
    const imageInput: Decision<boolean> =
      override?.vision == null
        ? { value: entry.vision, source: 'catalog' }
        : { value: override.vision, source: 'user' };
    return {
      ...entry,
      ...(override?.displayName == null ? {} : { name: override.displayName }),
      contextWindow: contextWindow.value,
      vision: imageInput.value,
      ...(override?.nativeWebSearch == null ? {} : { nativeWebSearch: override.nativeWebSearch }),
      toolReliability: harness.toolReliability.value,
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
      ...(profile === 'default' ? {} : { toolProfile: profile }),
      ...(editFormat === 'replace' ? {} : { editFormat }),
      harness: harnessView(harness, { contextWindow, imageInput }),
    };
  }
}
