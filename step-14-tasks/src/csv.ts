// A small CSV reader (RFC 4180): quoted cells may hold commas, line breaks and
// "" for a quote. Written here instead of adding a library, because we only
// need to turn text into rows of cells. Blank lines are skipped.
export class CsvError extends Error {}

export function parseCsv(input: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input; // Excel adds this mark
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false; // inside "..."
  let closed = false; // the cell was quoted and its closing quote has passed

  const endCell = () => {
    row.push(cell.trim());
    cell = "";
    closed = false;
  };
  const endRow = () => {
    endCell();
    if (row.length > 1 || row[0] !== "") rows.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (c === ",") endCell();
    else if (c === "\n") endRow();
    else if (c === "\r") continue;
    else if (c === '"' && cell.trim() === "" && !closed) {
      cell = "";
      quoted = true;
    } else if (!closed) cell += c;
    else if (c !== " " && c !== "\t") throw new CsvError("There is text after a closing quote.");
  }
  // A quote that never closes would swallow the rest of the file into one cell.
  if (quoted) throw new CsvError("A quoted value is never closed.");
  if (cell !== "" || row.length) endRow();
  return rows;
}
