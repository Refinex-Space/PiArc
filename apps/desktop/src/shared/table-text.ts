// Encode displayed cells for spreadsheet paste (TSV) or a CSV file. Quote fields rather
// than losing their line breaks, and keep formula-like model output literal in spreadsheets.
export function tableText(rows: readonly (readonly string[])[], separator: ',' | '\t'): string {
  function field(text: string): string {
    const trimmed = text.trimStart();
    const signedNumber = /^[+-](?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu;
    const literal = /^[=+@-]/u.test(trimmed) && !signedNumber.test(trimmed) ? "'" + text : text;
    return /["\r\n]/u.test(literal) || literal.includes(separator)
      ? '"' + literal.replaceAll('"', '""') + '"'
      : literal;
  }
  return rows.map((row) => row.map(field).join(separator)).join(separator === ',' ? '\r\n' : '\n');
}
