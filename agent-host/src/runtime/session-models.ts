// The model and effort of a session (T21): the catalog, the switch preview and the selection.
// The registry checks that the session is idle; these work on Pi's session and the workspace's
// ModelRuntime.
import type { Api, Model } from '@earendil-works/pi-ai';
import { getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import type {
  HarnessChange,
  ModelRef,
  ModelSwitchPreviewResult,
  ModelsListResult,
  SessionModelSelection,
} from '@piarc/protocol';

import {
  capabilities,
  supportedEffort,
  supportedEfforts,
  switchPreview,
  withReviewer,
} from '../providers/catalog.js';
import { AhpError } from '../protocol/errors.js';
import { loginProviders } from '../providers/login.js';
import { imagesIn } from '../harness/vision-fallback.js';
import { describesImages } from '../providers/vision.js';
import type { Workspace } from './workspace.js';

/** The configured providers and models, with `session`'s selection when given. */
export async function listModels(
  workspace: Workspace,
  session: AgentSession | undefined,
): Promise<ModelsListResult> {
  const runtime = workspace.modelRuntime;
  const providers = getBuiltinProviders().flatMap((id) => {
    const provider = runtime.getProvider(id);
    return provider?.auth.apiKey ? [{ id, name: provider.name }] : [];
  });
  const models = (await runtime.getAvailable()).map((m) => {
    const applied = withReviewer(workspace.preferences.apply(capabilities(m), m.baseUrl));
    // A model that takes no images gets them described by the user's vision model (ADR-0147).
    const entry = describesImages(runtime, workspace.preferences, m)
      ? { ...applied, imageDescriptions: true }
      : applied;
    // What this Agent Host measured of the model's tokens (ADR-0147).
    const measured = workspace.tokens.measured(`${m.provider}/${m.id}`);
    return measured === undefined || entry.harness == null
      ? entry
      : {
          ...entry,
          harness: {
            ...entry.harness,
            measuredTokens: {
              perThousand: Math.round(measured.ratio * 1000),
              samples: measured.samples,
            },
          },
        };
  });
  const model = session?.model;
  return {
    providers,
    models,
    loginProviders: await loginProviders(runtime, workspace.credentials),
    ...(session && model
      ? {
          model: { provider: model.provider, id: model.id },
          ...(session.thinkingLevel === 'minimal' ? {} : { effort: session.thinkingLevel }),
        }
      : {}),
  };
}

function target(workspace: Workspace, ref: ModelRef) {
  const model = workspace.modelRuntime.getModel(ref.provider, ref.id);
  if (!model) throw new AhpError('notFound', 'The selected model is unavailable');
  return model;
}

/** The distinct images of the conversation a model would be sent. */
function distinctImages(messages: AgentSession['messages']): number {
  return new Set(imagesIn(messages, (tool) => tool).map((image) => image.hash)).size;
}

/**
 * What moving `session` to `to` changes for the conversation besides cost (ADR-0147): harness
 * decisions that differ (the session reopens with the target's tools), images the target will
 * get as a note, and a context at or above the target's compaction threshold `threshold`.
 */
export function switchEffects(
  workspace: Workspace,
  session: Pick<AgentSession, 'model' | 'messages' | 'getContextUsage'>,
  to: Model<Api>,
  threshold: number | undefined,
): Pick<
  ModelSwitchPreviewResult,
  'harnessChanges' | 'imagesOmitted' | 'imagesDescribed' | 'compactsFirst'
> {
  const { preferences } = workspace;
  const from: Model<Api> | undefined = session.model;
  const harnessChanges: HarnessChange[] = [];
  if (from !== undefined) {
    const before = preferences.harness(from, capabilities(from).toolReliability);
    const after = preferences.harness(to, capabilities(to).toolReliability);
    for (const dimension of ['toolProfile', 'editFormat'] as const) {
      if (before[dimension].value !== after[dimension].value) {
        harnessChanges.push({
          dimension,
          from: before[dimension].value,
          to: after[dimension].value,
        });
      }
    }
  }
  // Images the target cannot take: described by the vision model, or omitted (ADR-0147).
  const images = preferences.vision(to) ? 0 : distinctImages(session.messages);
  const described =
    images > 0 && describesImages(workspace.modelRuntime, preferences, to) ? images : 0;
  const imagesOmitted = images > 0 && described === 0;
  const tokens = session.getContextUsage()?.tokens ?? null;
  const compactsFirst = tokens !== null && threshold !== undefined && tokens >= threshold;
  return {
    ...(harnessChanges.length === 0 ? {} : { harnessChanges }),
    ...(imagesOmitted ? { imagesOmitted } : {}),
    ...(described > 0 ? { imagesDescribed: described } : {}),
    ...(compactsFirst ? { compactsFirst } : {}),
  };
}

export function previewSwitch(
  workspace: Workspace,
  session: AgentSession,
  ref: ModelRef,
  thresholdFor?: (model: Model<Api>) => number,
) {
  const current: Model<Api> | undefined = session.model;
  const to = target(workspace, ref);
  const preview = {
    ...switchPreview(session, to, workspace.unpriced),
    ...switchEffects(workspace, session, to, thresholdFor?.(to)),
  };
  const last = session.messages.findLast(
    (message) =>
      message.role === 'assistant' &&
      message.provider === current?.provider &&
      message.model === current.id &&
      message.stopReason !== 'error' &&
      message.stopReason !== 'aborted',
  );
  const used =
    last?.role === 'assistant' && (last.usage.cacheRead > 0 || last.usage.cacheWrite > 0);
  const ttl =
    used && last.usage.cacheWrite1h ? current?.promptCache?.long : current?.promptCache?.short;
  const age = last?.role === 'assistant' ? Date.now() - last.timestamp : Infinity;
  return {
    ...preview,
    ...(current === undefined ? {} : { fromModel: { provider: current.provider, id: current.id } }),
    ...(used && ttl && age >= 0 && age < ttl * 1000 ? { promptCacheWarm: true } : {}),
    ...(ttl ? { cacheTtl: ttl } : {}),
  };
}

/** Switches `session` to `ref`, keeping the effort when the model supports it. */
export async function selectModel(
  workspace: Workspace,
  session: AgentSession,
  ref: ModelRef,
  requested?: string,
): Promise<SessionModelSelection> {
  const model = target(workspace, ref);
  // The model's default effort (per-model setting, T29) applies when none is given.
  const effort = supportedEffort(
    model,
    requested ??
      workspace.preferences.defaultEffort(model, supportedEfforts(model)) ??
      session.thinkingLevel,
  );
  await session.setModel(model);
  session.setThinkingLevel(effort);
  return { model: ref, effort };
}

export function selectEffort(
  workspace: Workspace,
  session: AgentSession,
  requested: string,
): SessionModelSelection {
  const model = session.model;
  if (!model) throw new AhpError('notFound', 'Select a model first');
  const ref = { provider: model.provider, id: model.id };
  const effort = supportedEffort(target(workspace, ref), requested);
  session.setThinkingLevel(effort);
  return { model: ref, effort };
}

/** The settings' defaults of a new session (T31, I113). */
export interface SessionDefaults {
  /** `<provider>/<model id>` or a model id; Core resolved an alias. */
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
}

/** The configured model the settings' default names, if any. */
export async function defaultModel(
  workspace: Workspace,
  name: string | undefined,
  log: (line: string) => void,
): Promise<ModelRef | undefined> {
  if (name === undefined) return undefined;
  const available = await workspace.modelRuntime.getAvailable();
  const slash = name.indexOf('/');
  const found =
    slash > 0
      ? available.find((m) => m.provider === name.slice(0, slash) && m.id === name.slice(slash + 1))
      : available.filter((m) => m.id === name).length === 1
        ? available.find((m) => m.id === name)
        : undefined;
  if (found === undefined) {
    log(`the default model ${name} is not a configured model; using the default`);
    return undefined;
  }
  return { provider: found.provider, id: found.id };
}

/** The settings' default effort, when the model supports it and has no default of its own. */
export function applyDefaultEffort(
  workspace: Workspace,
  session: AgentSession,
  effort: string | undefined,
): void {
  // Pi types the session's model loosely (`Model<any>`).
  const model = session.model as Model<Api> | undefined;
  if (effort === undefined || model === undefined) return;
  const supported = supportedEfforts(model);
  if (workspace.preferences.defaultEffort(model, supported) !== undefined) return;
  const level = supported.find((level) => level === effort);
  if (level !== undefined) session.setThinkingLevel(level);
}
