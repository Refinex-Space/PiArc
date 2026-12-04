import { isMessageId, type Translator } from './i18n/index.js';
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
const fieldNames: Record<string, string> = {
  title: 'name',
  workspace: 'project',
  timezone: 'zone',
  kind: 'target',
  cadence: 'period',
  throughDate: 'date',
  durationMinutes: 'duration',
  maxRuns: 'count',
  retryLimit: 'retries',
  rrule: 'rule',
  skills: 'resourceSkills',
  mcp: 'resourceMcp',
  provider: 'modelProvider',
  id: 'model',
  sessionId: 'thread',
  maxCostCents: 'maxCostCents',
  condition: 'condition',
};

export function grantDetails(
  value: Record<string, unknown>,
  t: Pick<Translator, 't'>,
  patch = false,
): string[] {
  const translate = (name: string) => {
    const key = 'automation.' + name;
    return isMessageId(key) ? t.t(key) : name;
  };
  const lines: string[] = [];
  for (const [key, item] of Object.entries(value)) {
    if (item == null) {
      if (patch || key === 'model')
        lines.push(
          translate(fieldNames[key] ?? key) +
            ' · ' +
            translate(key === 'model' ? 'default' : 'none'),
        );
      continue;
    }
    if (key === 'mcp' && Array.isArray(item)) {
      for (const pair of item)
        if (record(pair))
          lines.push(
            translate('resourceMcp') + ' · ' + String(pair.server) + ' / ' + String(pair.tool),
          );
    } else if (record(item)) {
      lines.push(...grantDetails(item, t, patch));
    } else if (Array.isArray(item)) {
      if (item.length) lines.push(translate(fieldNames[key] ?? key) + ' · ' + item.join(', '));
    } else if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
      const rendered =
        typeof item === 'boolean'
          ? t.t(item ? 'automation.yes' : 'automation.no')
          : ['kind', 'permission', 'notify', 'misfire', 'overlap', 'status'].includes(key)
            ? translate(String(item))
            : String(item);
      lines.push(
        translate(
          key === 'kind' && ['calendar', 'interval', 'once'].includes(String(item))
            ? 'period'
            : (fieldNames[key] ?? key),
        ) +
          ' · ' +
          rendered,
      );
    }
  }
  return lines;
}
