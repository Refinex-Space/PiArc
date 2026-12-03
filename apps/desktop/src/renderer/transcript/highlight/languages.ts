// Languages the highlight worker can load, keyed by shiki's language id, and the names a fence's
// info string may use for them. Grammars load on first use (one chunk each). Languages that
// embed many others (Markdown, MDX, Vue, PHP) are left out to keep that cost small; their code
// stays plain text.

/** Names accepted in an info string → shiki language id. */
const ALIASES: Readonly<Record<string, string>> = {
  bash: 'shellscript',
  c: 'c',
  'c++': 'cpp',
  cpp: 'cpp',
  cs: 'csharp',
  csharp: 'csharp',
  css: 'css',
  diff: 'diff',
  docker: 'dockerfile',
  dockerfile: 'dockerfile',
  go: 'go',
  golang: 'go',
  graphql: 'graphql',
  html: 'html',
  ini: 'ini',
  java: 'java',
  javascript: 'javascript',
  js: 'javascript',
  json: 'json',
  jsonc: 'jsonc',
  jsx: 'jsx',
  kotlin: 'kotlin',
  kt: 'kotlin',
  lua: 'lua',
  makefile: 'makefile',
  patch: 'diff',
  powershell: 'powershell',
  ps1: 'powershell',
  pwsh: 'powershell',
  py: 'python',
  python: 'python',
  rb: 'ruby',
  ruby: 'ruby',
  rs: 'rust',
  rust: 'rust',
  scss: 'scss',
  sh: 'shellscript',
  shell: 'shellscript',
  shellscript: 'shellscript',
  sql: 'sql',
  swift: 'swift',
  toml: 'toml',
  ts: 'typescript',
  tsx: 'tsx',
  typescript: 'typescript',
  xml: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
  zsh: 'shellscript',
};

/** The shiki language id for an info-string language, or `null` when it is not supported. */
export function languageId(lang: string | null): string | null {
  if (lang === null) {
    return null;
  }
  // The info string is untrusted text: look up own keys only, so names such as `constructor`
  // or `__proto__` do not reach `Object.prototype` and hand a function to the worker.
  const key = lang.toLowerCase();
  return Object.hasOwn(ALIASES, key) ? (ALIASES[key] ?? null) : null;
}

/** Code longer than this stays plain text: highlighting it would cost more than it helps. */
export const HIGHLIGHT_MAX_CHARS = 100_000;

// The label and a representative local file type for a fence without a filename.
const PRESENTATIONS: Readonly<Record<string, readonly [string, string]>> = {
  shellscript: ['Shell', 'sh'],
  c: ['C', 'c'],
  cpp: ['C++', 'cpp'],
  csharp: ['C#', 'cs'],
  css: ['CSS', 'css'],
  diff: ['Diff', 'diff'],
  dockerfile: ['Dockerfile', 'Dockerfile'],
  go: ['Go', 'go'],
  graphql: ['GraphQL', 'graphql'],
  html: ['HTML', 'html'],
  ini: ['INI', 'ini'],
  java: ['Java', 'java'],
  javascript: ['JavaScript', 'js'],
  json: ['JSON', 'json'],
  jsonc: ['JSONC', 'jsonc'],
  jsx: ['JSX', 'jsx'],
  kotlin: ['Kotlin', 'kt'],
  lua: ['Lua', 'lua'],
  makefile: ['Makefile', 'Makefile'],
  powershell: ['PowerShell', 'ps1'],
  python: ['Python', 'py'],
  ruby: ['Ruby', 'rb'],
  rust: ['Rust', 'rs'],
  scss: ['SCSS', 'scss'],
  sql: ['SQL', 'sql'],
  swift: ['Swift', 'swift'],
  toml: ['TOML', 'toml'],
  tsx: ['TSX', 'tsx'],
  typescript: ['TypeScript', 'ts'],
  xml: ['XML', 'xml'],
  yaml: ['YAML', 'yaml'],
};

export function fencePresentation(lang: string | null) {
  const id = languageId(lang);
  return id ? PRESENTATIONS[id] : undefined;
}
