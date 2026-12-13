import { z } from "zod";
import { traceCarrier } from "./observe";
import { parseCsv } from "./csv";
import { ToolProblem } from "./db";

// Step 12's limits, message shape and checks on one CSV row. No database and no
// Cloudflare imports here, so every rule can be read (and tested) on its own.

export const MAX_CSV_BYTES = 100_000;
export const MAX_IMPORT_ROWS = 500;
export const ROWS_PER_MESSAGE = 50;
export const MAX_CELL = 200;
export const COLUMNS = ["customer", "product", "quantity", "order_date"] as const;
export const OPTIONAL_COLUMN = "unit_price";

// One CSV row as it travels on the queue. The values are still text: the
// consumer checks them, and records why a row failed.
const importRow = z.object({
  n: z.number().int().positive(), // 1 = the first row under the header
  customer: z.string(),
  product: z.string(),
  quantity: z.string(),
  order_date: z.string(),
  unit_price: z.string(),
  problem: z.string().optional(), // found while splitting the file (wrong number of cells...)
});
export type ImportRow = z.infer<typeof importRow>;

// What every message carries: step 7's tenant envelope (never a role), the
// import it belongs to, and its rows. The consumer checks the shape, because a
// message is input like any other.
export const importMessage = z.object({
  envelope: z.object({ orgId: z.string().min(1), userId: z.string().min(1), requestId: z.string() }),
  importId: z.string().min(1),
  rows: z.array(importRow).min(1).max(ROWS_PER_MESSAGE),
  // Step 17: the trace of the tool call that queued the rows.
  trace: traceCarrier.optional(),
});
export type ImportMessage = z.infer<typeof importMessage>;

const FORMAT = `The first line must be exactly these column names: ${COLUMNS.join(",")} (optionally also ${OPTIONAL_COLUMN}).`;

// Turns the CSV text into numbered rows. Only the header and the size limits can
// refuse the whole file; a bad row is passed on and reported by itself.
export function readImportCsv(csv: string): ImportRow[] {
  if (new TextEncoder().encode(csv).length > MAX_CSV_BYTES) {
    throw new ToolProblem(`The CSV is larger than ${MAX_CSV_BYTES / 1000} KB. Nothing was imported. Split it and import the parts one at a time.`);
  }
  let table: string[][];
  try {
    table = parseCsv(csv);
  } catch (error) {
    throw new ToolProblem(`The CSV could not be read: ${(error as Error).message} Nothing was imported.`);
  }
  const [header, ...body] = table;
  const names = (header ?? []).map((h) => h.toLowerCase());
  const allowed: string[] = [...COLUMNS, OPTIONAL_COLUMN];
  const valid = COLUMNS.every((c) => names.includes(c)) && names.every((c, i) => allowed.includes(c) && names.indexOf(c) === i);
  if (!valid) throw new ToolProblem(`${FORMAT} Nothing was imported.`);
  if (body.length === 0) throw new ToolProblem("The CSV has a header but no rows. Nothing was imported.");
  if (body.length > MAX_IMPORT_ROWS) {
    throw new ToolProblem(`The CSV has ${body.length} rows; one import takes at most ${MAX_IMPORT_ROWS}. Nothing was imported. Split it and import the parts one at a time.`);
  }

  return body.map((cells, i) => {
    const get = (name: string) => cells[names.indexOf(name)] ?? "";
    const problem =
      cells.length !== names.length
        ? `The row has ${cells.length} values but the header has ${names.length} columns.`
        : cells.some((c) => c.length > MAX_CELL)
          ? `A value is longer than ${MAX_CELL} characters.`
          : undefined;
    const cut = (value: string) => value.slice(0, MAX_CELL);
    return {
      n: i + 1,
      customer: cut(get("customer")),
      product: cut(get("product")),
      quantity: cut(get("quantity")),
      order_date: cut(get("order_date")),
      unit_price: cut(get(OPTIONAL_COLUMN)),
      ...(problem ? { problem } : {}),
    };
  });
}

export function toMessages(envelope: ImportMessage["envelope"], importId: string, rows: ImportRow[]): ImportMessage[] {
  const messages: ImportMessage[] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_MESSAGE) messages.push({ envelope, importId, rows: rows.slice(i, i + ROWS_PER_MESSAGE) });
  return messages;
}

// A value from the file, quoted and shortened before it goes into a message the
// model will read. It is data from a stranger's spreadsheet, not an instruction.
export const quoted = (value: string) => JSON.stringify(value.length > 60 ? `${value.slice(0, 57)}...` : value);

const isRealDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);

export interface CheckedRow {
  n: number;
  customer: string;
  product: string;
  quantity: number;
  orderDate: string;
  unitPrice: number | null; // null: charge today's list price
}

// The checks that need no database. Returns the row ready to use, or the reason
// it can't be. These are never retried: the same text fails the same way.
export function checkRow(row: ImportRow, todayIso: string): { ok: true; row: CheckedRow } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (row.problem) return no(row.problem);
  if (!row.customer) return no("The customer is empty.");
  if (!row.product) return no("The product is empty.");
  const quantity = /^\d{1,5}$/.test(row.quantity) ? Number(row.quantity) : 0;
  if (quantity < 1 || quantity > 10_000) return no(`quantity must be a whole number from 1 to 10000, not ${quoted(row.quantity)}.`);
  if (!isRealDate(row.order_date)) return no(`order_date must be a real date written YYYY-MM-DD, not ${quoted(row.order_date)}.`);
  if (row.order_date > todayIso) return no(`order_date ${row.order_date} is in the future.`);
  if (row.order_date < "2000-01-01") return no("order_date must be in the year 2000 or later.");
  let unitPrice: number | null = null;
  if (row.unit_price !== "") {
    unitPrice = /^\d{1,7}(\.\d{1,2})?$/.test(row.unit_price) ? Number(row.unit_price) : 0;
    if (!(unitPrice > 0)) return no(`unit_price must be a number above 0 with at most 2 decimals, or empty, not ${quoted(row.unit_price)}.`);
  }
  return { ok: true, row: { n: row.n, customer: row.customer, product: row.product, quantity, orderDate: row.order_date, unitPrice } };
}
