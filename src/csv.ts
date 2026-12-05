// Adapted from d3-dsv 3.0.1 src/dsv.js, parseRows/token (ISC).
// Copyright 2013-2021 Mike Bostock. See licenses/D3-DSV-ISC.txt.
// Local changes: TypeScript, physical row numbers, strict quotes and bounded rows.
export class CsvError extends Error {
  constructor(readonly row: number) { super('invalid_csv'); }
}

export function csvRows(input: string): { line: number; cells: string[] }[] {
  const text = input.replace(/^\uFEFF/, '');
  const EOL = Symbol(), EOF = Symbol();
  let size = text.length, index = 0, line = 1, eof = size <= 0, eol = false;
  if (text.charCodeAt(size - 1) === 10) --size;
  if (text.charCodeAt(size - 1) === 13) --size;
  function newline() {
    if (text.charCodeAt(index - 1) === 13 && text.charCodeAt(index) === 10) ++index;
    ++line;
  }
  function token(): string | typeof EOL | typeof EOF {
    if (eof) return EOF;
    if (eol) { eol = false; return EOL; }
    const start = index;
    if (text.charCodeAt(start) === 34) {
      ++index;
      let closed = false;
      while (index < size) {
        const char = text.charCodeAt(index++);
        if (char === 34) {
          if (text.charCodeAt(index) === 34) { ++index; continue; }
          closed = true; break;
        }
        if (char === 10 || char === 13) newline();
      }
      if (!closed) throw new CsvError(line);
      const end = index - 1;
      if (index >= size) eof = true;
      else {
        const char = text.charCodeAt(index++);
        if (char === 10 || char === 13) { eol = true; newline(); }
        else if (char !== 44) throw new CsvError(line);
      }
      return text.slice(start + 1, end).replace(/""/g, '"');
    }
    while (index < size) {
      const at = index++, char = text.charCodeAt(at);
      if (char === 34) throw new CsvError(line);
      if (char === 10 || char === 13) { eol = true; newline(); }
      else if (char !== 44) continue;
      return text.slice(start, at);
    }
    eof = true;
    return text.slice(start, size);
  }
  const rows: { line: number; cells: string[] }[] = [];
  let rowLine = 1, cell = token();
  while (cell !== EOF) {
    const cells: string[] = [];
    while (cell !== EOL && cell !== EOF) { cells.push(cell); cell = token(); }
    rows.push({ line: rowLine, cells });
    if (rows.length > 201) throw new CsvError(rowLine);
    rowLine = line;
    cell = token();
  }
  return rows;
}
