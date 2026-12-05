// How `Edit` and `Read` present themselves in each `Edit` input format (ADR-0146). The
// replacement format keeps the profile's own presentation; the line-anchor and patch formats
// replace `Edit`'s description and prompt lines, and the line-anchor format also `Read`'s
// description (its line prefix changes). Names stay the profile's.
//
// The texts are PiArc's own (ADR-0006); after changing them run the prompt originality check.
import type { EditFormat } from '@piarc/protocol';

import type { CanonicalTool, ToolPresentation, ToolProfile } from './profile.js';

const ANCHORED_EDIT =
  'Change an existing file by line anchors. Read shows each line as `12:kq<TAB>text`: line ' +
  "number 12, tag `kq`; `12:kq` is that line's anchor (the prefix is not part of the file). " +
  'The file must have been read with Read first and not changed since. Each entry of `edits` ' +
  'has `op`: `replace` (lines `start` to `end` become `text`), `delete` (lines `start` to ' +
  '`end` go), `insert_after` or `insert_before` (`text` goes after or before line `start`; ' +
  '`start: "0"` with `insert_after` inserts at the top). `end` defaults to `start`. `text` is ' +
  'the complete new lines, indentation included, without anchors or line numbers. Copy anchors ' +
  'from the latest Read or Edit result: a tag that does not match the line refuses the edit ' +
  'and shows the current lines. All entries of a call refer to the file as you last saw it ' +
  'and must not overlap; put several changes to one file into one call. The result shows the ' +
  'changed lines with their new anchors.';

const PATCH_EDIT =
  'Change an existing file with a patch of that file. The file must have been read with Read ' +
  'first and not changed since. `patch` holds one or more hunks; each starts with a line ' +
  '`@@` (optionally followed by text of a line just above the change, to say where it is), ' +
  'then the lines around and in the change: a space and the line for an unchanged line, `-` ' +
  'and the line for a removed one, `+` and the line for an added one. Copy unchanged and ' +
  "removed lines exactly as the file has them (Read's line number prefixes left out) and " +
  'include two or three unchanged lines around each change so it is found exactly once. List ' +
  'hunks from the top of the file down. A hunk that is not found, or found more than once, ' +
  'refuses the whole patch and shows the closest lines. To create or replace a whole file use ' +
  'Write.';

const ANCHORED_READ =
  'Return the contents of one file. Text comes back with each line prefixed by its number, a ' +
  'colon, a two-letter tag and a tab (`12:kq<TAB>`; the prefix is not part of the file, and ' +
  "`12:kq` is the line's anchor for Edit), at most 2000 lines or 50 KB, whichever ends first; " +
  'page through longer files with `offset` (first line to show, counting from 1) and `limit` ' +
  '(number of lines), following the note at the end of the output. JPEG, PNG, GIF, WebP and ' +
  'BMP files come back as images; PDF files as the text of their pages (`pages`, such as ' +
  '"1-5", is required for PDFs over 10 pages, at most 20 per call); Jupyter notebooks as their ' +
  'cells and outputs. Reading the same range of an unchanged file again returns a short note ' +
  'instead of the content. `path` is absolute or relative to the working directory.';

type Presentation = Pick<ToolPresentation, 'description' | 'snippet' | 'guidelines'>;

const EDIT: Record<Exclude<EditFormat, 'replace'>, Presentation> = {
  anchored: {
    description: ANCHORED_EDIT,
    snippet: 'Edit: change lines of an existing file by their Read anchors',
    guidelines: [
      'Name lines by the anchors of the latest Read or Edit result; give replacement lines in full and nothing outside the range.',
    ],
  },
  patch: {
    description: PATCH_EDIT,
    snippet: 'Edit: apply a patch of hunks to an existing file',
    guidelines: [
      'Give each hunk enough unchanged lines to place it exactly once; copy them from the file verbatim.',
    ],
  },
};

/** `profile` with `Edit` (and for line anchors `Read`) presented for `format`. */
export function withEditFormat(profile: ToolProfile, format: EditFormat): ToolProfile {
  if (format === 'replace') return profile;
  const next: Record<CanonicalTool, ToolPresentation> = { ...profile };
  next.Edit = { ...profile.Edit, ...EDIT[format] };
  if (format === 'anchored') next.Read = { ...profile.Read, description: ANCHORED_READ };
  return next;
}
