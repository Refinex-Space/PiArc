// The reminder sent when the `Edit` tool's input format changed during a session (ADR-0146).
// PiArc's own text (ADR-0006); run the prompt originality check after changing it.
import type { EditFormat } from '@piarc/protocol';

const SHAPES: Record<EditFormat, string> = {
  replace: '`edits` of exact passages (`oldText` copied from the file, `newText`)',
  anchored:
    '`edits` of line anchors from Read (`op`, `start`, `end`, `text`; Read now shows lines as `12:kq<TAB>text`)',
  patch: 'a `patch` of hunks (`@@`, then lines starting with a space, `-` or `+`)',
};

/** The reminder text for a change from `before` to `now`. */
export function editFormatChanged(before: EditFormat, now: EditFormat): string {
  return (
    `The Edit tool's input changed for this model: it now takes ${SHAPES[now]}. Earlier Edit ` +
    `calls in this conversation used ${SHAPES[before]}; that form no longer works. Follow the ` +
    'tool description, and Read a file again before editing it if you need the new line prefixes.'
  );
}
