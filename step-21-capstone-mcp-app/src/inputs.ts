import { z } from "zod";

// ---------------------------------------------------------------------------
// The input pieces the inventory tools share, so a sku or an order number is
// checked the same way everywhere. Every one is tight: a pattern, a length
// limit, whole numbers in a range. No transforms here on purpose: a schema with
// a transform can't always be turned into JSON Schema for the client, so the
// small clean-ups (upper case, PO-0007 from "7") happen in normalize* below.
//
// Nothing here is a company or user id: the company comes from the token.
// ---------------------------------------------------------------------------

export const MAX_LINES = 100;
export const MAX_QTY = 1_000_000;

export const sku = z
  .string()
  .min(2)
  .max(32)
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]{1,31}$/, "A sku is letters, digits and dashes, like RICE-BAS-25. Look it up with find_products.")
  .describe("The product's sku (the shop's own code), like RICE-BAS-25. Look it up with find_products if unsure.");

export const poNumber = z
  .string()
  .min(1)
  .max(16)
  .regex(/^(?:[Pp][Oo]-?)?[0-9]{1,9}$/, "An order number looks like PO-0007 (or just 7).")
  .describe("The purchase order number, like PO-0007 (7 also works).");

export const supplierName = z.string().min(1).max(120).describe("The supplier's name, or a unique part of it, like 'Al-Madina'.");

export const qty = z.number().int().min(1).max(MAX_QTY).describe("Whole units of the product's own unit (bag, kg, carton or piece).");

// A short reason a person gives (rejecting or cancelling an order).
export const reason = (what: string) => z.string().min(3).max(300).describe(what);

export const page = {
  limit: z.number().int().min(1).max(100).default(50).describe("How many to return (1 to 100)."),
  offset: z.number().int().min(0).max(100_000).default(0).describe("How many to skip, for the next page."),
};

// RICE-bas-25 -> RICE-BAS-25
export const normalizeSku = (s: string) => s.trim().toUpperCase();

// "po-7", "PO0007", "7" -> "PO-0007" (the database's own format).
export function normalizePo(s: string): string {
  const digits = s.replace(/^[Pp][Oo]-?/, "");
  return `PO-${digits.replace(/^0+(?=\d)/, "").padStart(4, "0")}`;
}

// Lines that name the same sku twice are refused (all or nothing), so a
// mistake is never quietly added up or dropped. Returns the sku that repeats.
export function repeatedSkus(skus: string[]): string[] {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const s of skus.map(normalizeSku)) (seen.has(s) ? twice : seen).add(s);
  return [...twice];
}
