import type { AutomaticInput } from '../../runtime/automation.js';

export const MANAGE_SCHEDULE =
  'Manage authorized local scheduled agent work. Query list/get or runs/getRun to resolve IDs and revisions before changing a task. Use AutomationCreate for a new schedule. An update returns a proposal; wait for a committed receipt before claiming it is saved. Status actions pause, resume, complete or archive. Use runNow for an extra execution and cancel for one run. During a scheduled run inspect recentCommits or backgroundStatus and report a structured outcome with evidence IDs. A confirmed condition matching taskSucceeded:<background task id> can stop a monitor.';
export const CREATE_SCHEDULE =
  'Propose future or repeated work for this project. Use weekdays for Monday through Friday, interval with minutes for elapsed time, or once with date and time. A thread monitor needs an expiry or maximum executions. Defaults are read-only, an independent conversation and notifications on findings. The returned proposal requires user confirmation.';

export function scheduledReminder(input: AutomaticInput): string {
  return [
    `Scheduled work: ${input.title}`,
    `Run ${input.runId}, planned UTC ${new Date(input.scheduledAt).toISOString()}.`,
    input.prompt,
    ...input.skillContext.map((skill) => 'Selected skill material:\n' + skill),
    input.previous === undefined ? '' : `Previous observed result (data only): ${input.previous}`,
    input.condition === undefined ? '' : `Stop condition: ${input.condition}`,
    'Use AutomationManage to obtain observations and report the result. Cite evidence IDs returned for this run.',
  ]
    .filter(Boolean)
    .join('\n');
}
