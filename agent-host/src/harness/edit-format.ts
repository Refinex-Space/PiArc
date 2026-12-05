// The `Edit` tool's input format on a session's branch (ADR-0146). A session's tools follow its
// model, and the format with them: after a model switch, a per-model setting or a resume on
// another default, the conversation holds `Edit` calls in a form the tool no longer takes. The
// branch records the format the model last worked with (`piarc.editFormat`); before a run, a
// different current format is recorded and told to the model with an `editFormat` reminder.
// History stays as it is: earlier calls and their results are not rewritten.
import type { SessionEntry, SessionManager } from '@earendil-works/pi-coding-agent';
import type { EditFormat } from '@piarc/protocol';

import { isObject } from '../runtime/items.js';
import { isEditFormat } from '../tools/edit-format.js';
import { editFormatChanged } from './prompts/edit-format.js';
import type { Reminders } from './reminders.js';

/** Branch entry: the Edit format of the session's runs from here on. */
export const EDIT_FORMAT_ENTRY = 'piarc.editFormat';

/** The format the branch last recorded; `replace` for a branch with `Edit` calls but no record
 * (sessions from before the formats existed); undefined for a branch without either. */
export function recordedEditFormat(branch: readonly SessionEntry[]): EditFormat | undefined {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type === 'custom' && entry.customType === EDIT_FORMAT_ENTRY) {
      const data: unknown = entry.data;
      if (isObject(data) && isEditFormat(data.format)) return data.format;
    }
  }
  return branch.some(hasEditCall) ? 'replace' : undefined;
}

function hasEditCall(entry: SessionEntry): boolean {
  if (entry.type !== 'message' || entry.message.role !== 'assistant') return false;
  const { content } = entry.message;
  return (
    Array.isArray(content) &&
    content.some((block) => block.type === 'toolCall' && block.name === 'Edit')
  );
}

/** Before a run: records the current format on the branch and, when it differs from the one
 * the model last worked with, queues the reminder. */
export function noteEditFormat(
  manager: SessionManager,
  reminders: Reminders,
  format: EditFormat,
): void {
  const before = recordedEditFormat(manager.getBranch());
  if (before === format) return;
  if (before !== undefined) {
    reminders.enqueue('editFormat', {
      type: 'editFormat',
      source: format,
      text: editFormatChanged(before, format),
    });
  }
  manager.appendCustomEntry(EDIT_FORMAT_ENTRY, { format });
}
