// The vision model (model harness, ADR-0147): the model the user chose to describe images for
// models that take none. Images go to it only because the user chose it in the settings
// (`ModelPreferences.vision`); there is no fallback to the auxiliary or the session's model.
import type { Api, Model } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';

import type { ModelPreferencesStore } from './preferences.js';

/** The user's vision model, when it is configured, has credentials and takes images. */
export function visionModel(
  runtime: Pick<ModelRuntime, 'getModel' | 'hasConfiguredAuth'>,
  preferences: ModelPreferencesStore,
): Model<Api> | undefined {
  const chosen = preferences.visionModel;
  if (chosen === undefined) return undefined;
  const model = runtime.getModel(chosen.provider, chosen.id);
  if (model === undefined || !runtime.hasConfiguredAuth(model.provider)) return undefined;
  return preferences.vision(model) ? model : undefined;
}

/** Whether `model`'s images reach it as the vision model's descriptions: it takes none and a
 * vision model is available. */
export function describesImages(
  runtime: Pick<ModelRuntime, 'getModel' | 'hasConfiguredAuth'>,
  preferences: ModelPreferencesStore,
  model: Model<Api> | undefined,
): boolean {
  if (model === undefined || preferences.vision(model)) return false;
  return visionModel(runtime, preferences) !== undefined;
}
