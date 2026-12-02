import type { InputMention } from './generated/ahp.js';

/** Decode a selection in the original input, including the legacy file-only form. */
export function inputMention(value: unknown): InputMention | undefined {
  if (typeof value !== 'object' || value === null || !('start' in value) || !('end' in value))
    return;
  const { start, end } = value;
  if (
    typeof start !== 'number' ||
    typeof end !== 'number' ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start
  )
    return;
  if (
    'command' in value &&
    typeof value.command === 'string' &&
    value.command &&
    'commandKind' in value &&
    typeof value.commandKind === 'string' &&
    'source' in value &&
    typeof value.source === 'string'
  ) {
    return {
      command: value.command,
      commandKind: value.commandKind,
      source: value.source,
      ...('plugin' in value && typeof value.plugin === 'string' ? { plugin: value.plugin } : {}),
      start,
      end,
    };
  }
  if (
    'resource' in value &&
    typeof value.resource === 'string' &&
    value.resource &&
    'label' in value &&
    typeof value.label === 'string' &&
    value.label
  ) {
    return { resource: value.resource, label: value.label, start, end };
  }
  if (
    'application' in value &&
    typeof value.application === 'string' &&
    value.application &&
    'label' in value &&
    typeof value.label === 'string' &&
    value.label
  ) {
    return { application: value.application, label: value.label, start, end };
  }
  if ('path' in value && typeof value.path === 'string' && value.path)
    return { path: value.path, start, end };
  return undefined;
}
