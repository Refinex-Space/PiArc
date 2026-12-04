// All writes go to the same Core command entry used by approved chat proposals.
import type {
  AutomationRecord,
  AutomationRun,
  AutomationSpec,
  AutomationSchedule,
} from '@piarc/protocol';
export async function request(command: Record<string, unknown>): Promise<unknown> {
  const result: unknown = JSON.parse(await window.piarc.automationRequest(JSON.stringify(command)));
  return result;
}
export function mutate(
  action: string,
  fields: Record<string, unknown>,
  requestId = crypto.randomUUID(),
): Promise<unknown> {
  return request({ action, ...fields, requestId });
}
export function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
export function isSpec(v: unknown): v is AutomationSpec {
  return (
    object(v) &&
    typeof v.title === 'string' &&
    typeof v.prompt === 'string' &&
    typeof v.workspace === 'string' &&
    object(v.schedule) &&
    typeof v.schedule.start === 'string' &&
    typeof v.schedule.timezone === 'string' &&
    object(v.schedule.trigger) &&
    ['once', 'interval', 'calendar'].includes(String(v.schedule.trigger.kind)) &&
    object(v.target) &&
    ['thread', 'standalone'].includes(String(v.target.kind)) &&
    object(v.end) &&
    object(v.budget)
  );
}
export function definition(v: unknown): v is AutomationRecord {
  return (
    object(v) &&
    typeof v.id === 'string' &&
    typeof v.revision === 'number' &&
    typeof v.status === 'string' &&
    isSpec(v.spec)
  );
}
export function run(v: unknown): v is AutomationRun {
  return (
    object(v) &&
    typeof v.id === 'string' &&
    typeof v.automationId === 'string' &&
    typeof v.scheduledAt === 'number' &&
    typeof v.status === 'string' &&
    isSpec(v.snapshot)
  );
}
export function page<T>(value: unknown, guard: (v: unknown) => v is T): T[] {
  if (!Array.isArray(value) || !value.every(guard))
    throw new Error('Invalid Core automation response');
  return value;
}
export function scheduleText(
  schedule: AutomationSchedule,
  t: (
    key:
      | 'automation.once'
      | 'automation.intervalText'
      | 'automation.daily'
      | 'automation.weekdays'
      | 'automation.weekly'
      | 'automation.monthly'
      | 'automation.custom',
    values?: { count: number },
  ) => string,
) {
  const trig = schedule.trigger,
    time = schedule.start.slice(11, 16);
  if (trig.kind === 'once') return schedule.start.replace('T', ' ');
  if (trig.kind === 'interval') return t('automation.intervalText', { count: trig.minutes });
  const rule = trig.rrule.replace(/^RRULE:/iu, '');
  if (rule === 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR') return t('automation.weekdays') + ' · ' + time;
  if (rule === 'FREQ=DAILY') return t('automation.daily') + ' · ' + time;
  if (rule.startsWith('FREQ=MONTHLY;BYMONTHDAY='))
    return t('automation.monthly') + ' · ' + (rule.split('=').at(-1) ?? '') + ' · ' + time;
  return rule;
}

/** Empty editor fields clear optional keys, while a chat patch keeps omitted keys intact. */
export function changedFields(before: unknown, after: unknown): unknown {
  if (!object(before) || !object(after) || ('kind' in after && before.kind !== after.kind))
    return after;
  const updates: Record<string, unknown> = {};
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k]))
      updates[k] = k in after ? changedFields(before[k], after[k]) : null;
  }
  return updates;
}
