// Model-facing text of the `AstGrep` and `AstEdit` tools (ADR-0149). Written for PiArc; after
// changing it run `node scripts/dev/check-prompt-originality.mjs`.
import type { ToolPresentation } from '../../tools/profile.js';

/** The languages Core has grammars for (`piarc-ast`'s `Lang`), as the model reads them. */
const LANGUAGES =
  'TypeScript, TSX, JavaScript (with JSX), Python, Rust, Go, Java, Kotlin, C#, C, C++, PHP, Ruby, Swift and Bash, plus the <script> blocks of Vue files';

export const AST_GREP_DESCRIPTION =
  'Find code by its syntax tree rather than its text. `pattern` is code in the language of the files, with metavariables in place of syntax nodes: `$NAME` matches exactly one node (an expression, identifier, argument or statement), `$$$NAME` matches any number of nodes (arguments, statements, members), `$_` and `$$$` match without capturing, and a name used twice must match the same code both times. Names use capital letters, digits and `_`. ' +
  'The pattern must parse as one complete node, for example `fetchJson($URL, $$$OPTS)`, `import { $$$NAMES } from "lodash"`, `if err != nil { return $E }` or `@Autowired private $T $F;`; layout, comments and string contents never decide a match. A fragment that only parses inside more code (an annotation, a class member, an object property) goes in that code, with `selector` naming the node kind to match: pattern `class A { @RequestMapping($$$ARGS) void m() {} }` with selector `annotation`. ' +
  `Languages: ${LANGUAGES}. Each file is parsed in the language of its extension; \`lang\` keeps only one language. \`path\` is a file or directory inside the workspace (default: the working directory) and \`glob\` filters a directory's files as in Grep. ` +
  'The result lists each match as file, line:column, its lines and its captures, 50 per page (`offset`, `limit`), and notes files it could not parse. With `rewrite`, a template that uses the captures, it instead previews every replacement AstEdit would make and the previewId of that change, writing nothing.';

export const AST_EDIT_DESCRIPTION =
  'Replace every match of a structural `pattern` (written as for AstGrep, same `path`, `glob`, `lang` and `selector`) in the files in scope with `rewrite`, where the pattern\'s captures (`$NAME`, `$$$NAME`) are filled in and an empty `rewrite` removes the matched code. Indentation of inserted lines follows the match. ' +
  'The edit applies everywhere or nowhere: nothing is written when a file with matches has syntax errors, when a rewritten file would no longer parse, or when `previewId` (from an AstGrep preview) is given and the files no longer produce exactly that change. A match inside another match keeps its inner code; run the edit again to rewrite those too. ' +
  'PiArc shows every changed file for approval when the permission rules ask, writes all of them into the turn\'s checkpoint and adds the errors that running language servers report for them. Read a changed file again before editing it with Edit.';

export const AST_GREP_GUIDANCE: Pick<ToolPresentation, 'snippet' | 'guidelines'> = {
  snippet: 'AstGrep: find code by syntax pattern (calls, declarations, annotations), not text',
  guidelines: [
    'Use AstGrep instead of Grep when the shape of the code matters: every call of a function whatever its arguments, an API used a certain way, declarations or annotations of a kind. It ignores comments and strings.',
  ],
};

export const AST_EDIT_GUIDANCE: Pick<ToolPresentation, 'snippet' | 'guidelines'> = {
  snippet: 'AstEdit: apply one structural rewrite to every match across files',
  guidelines: [
    'For a change repeated in many places (an API migration, a changed call shape, a replaced annotation), preview it with AstGrep and `rewrite`, then apply it with AstEdit and the previewId instead of editing each place by hand.',
    'AstEdit follows syntax, not meaning: it changes every code of that shape whatever the names refer to. To rename one symbol with its references, use LSP rename when that tool is offered.',
  ],
};

/** What each parameter's description says. */
export const AST_PARAMETERS = {
  pattern:
    'Code of the target language with metavariables ($NAME one node, $$$NAME several, $_ and $$$ without capturing)',
  path: 'A file or directory inside the workspace; default the working directory',
  glob: 'Only the files of a directory search that match this glob, e.g. "src/**/*.ts" or "!**/*.test.ts"',
  lang: 'Only files of this language: typescript, tsx, javascript, python, rust, go, java, kotlin, csharp, c, cpp, php, ruby, swift, bash or vue',
  selector:
    'The node kind to match inside `pattern` when the pattern is surrounding code for a fragment (annotation, method_declaration, pair, …)',
  previewRewrite:
    'Preview a rewrite: the replacement of each match, using the pattern\'s captures; nothing is written',
  rewrite: "The replacement of each match, using the pattern's captures; empty removes the match",
  offset: 'Matches (or replacements) to skip, to read the next page',
  limit: 'Matches (or replacements) to show, 50 by default, at most 500',
  previewId: 'The previewId of an AstGrep preview: write only if the change is still exactly that',
} as const;
