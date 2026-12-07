// Company policy documents: splitting them into numbered rules, replacing a
// document, and searching the rules by meaning.
//
// Like embeddings.ts, this file imports only with the .ts extension, so scripts/embed.ts can
// run the very same code from plain Node. It never decides WHICH company it
// works for: it runs the SQL it is given inside the caller's tenant
// transaction (db.forTenant), and row-level security does the rest.
import { toVectorLiteral } from "./embeddings.ts";

type Query = (text: string, params: unknown[]) => Promise<Array<Record<string, unknown>>>;

// A mistake the caller can fix (bad text, too large). The tool turns it into a
// plain message for the model.
export class PolicyProblem extends Error {}

export const MAX_TEXT_CHARS = 8000;
export const MAX_RULES = 40;
export const MAX_RULE_CHARS = 2000;
export const TOP_K = 3;

export interface Rule {
  line: number;
  content: string;
}

// One passage per numbered rule, so a citation ("Discounts, line 3") points at
// something a person can find. Accepts "3. text" or "3) text"; a line that
// does not start with a number continues the rule above it.
export function splitRules(text: string): Rule[] {
  if (text.length > MAX_TEXT_CHARS) {
    throw new PolicyProblem(`The text is ${text.length} characters; the limit is ${MAX_TEXT_CHARS}. Split it into several documents (for example discounts and returns) and add each one separately.`);
  }
  const rules: Rule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const numbered = /^(\d{1,3})[.)]\s+(.+)$/.exec(line);
    if (numbered) rules.push({ line: Number(numbered[1]), content: numbered[2]!.trim() });
    else if (rules.length) rules[rules.length - 1]!.content += ` ${line}`;
    // Text before the first numbered rule (an introduction) is ignored: it is not a rule.
  }
  if (rules.length === 0) {
    throw new PolicyProblem("No numbered rules found. Write each rule on its own line starting with its number, like \"1. Orders over 50,000 PKR get free delivery.\"");
  }
  if (rules.length > MAX_RULES) {
    throw new PolicyProblem(`There are ${rules.length} rules; the limit is ${MAX_RULES} per document. Split the document into two.`);
  }
  const seen = new Set<number>();
  for (const r of rules) {
    if (seen.has(r.line)) throw new PolicyProblem(`Rule number ${r.line} appears twice. Number the rules 1, 2, 3 ... once each.`);
    seen.add(r.line);
    if (r.content.length > MAX_RULE_CHARS) throw new PolicyProblem(`Rule ${r.line} is ${r.content.length} characters; the limit is ${MAX_RULE_CHARS}. Split it into shorter rules.`);
  }
  return rules;
}

// A readable title for a document id when none was given ("credit-terms" -> "Credit terms").
export const titleFromId = (id: string): string => id.charAt(0).toUpperCase() + id.slice(1).replace(/-/g, " ");

export interface Hit {
  document_id: string;
  title: string;
  line: number;
  text: string;
  similarity: number;
}

export interface SearchOutcome {
  hits: Hit[];
  // Set when the company's passages were embedded with a different model than
  // the one in use now: they can't be compared, so we say so instead of
  // pretending nothing matches.
  otherModel?: string;
}

// The nearest passages by cosine distance (<=>), for THIS model only.
// similarity = 1 - distance: 1 means the same direction, 0 unrelated.
// The question was embedded BEFORE the transaction opened (a slow model call
// must not hold a database connection).
export async function searchPassages(query: Query, vector: number[], model: string, threshold: number): Promise<SearchOutcome> {
  const rows = await query(
    `SELECT p.document_id, d.title, p.line, p.content AS text, 1 - (p.embedding <=> $1::vector) AS similarity
       FROM policy_passages p
       JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
      WHERE p.embedding_model = $2
      ORDER BY p.embedding <=> $1::vector
      LIMIT $3`,
    [toVectorLiteral(vector), model, TOP_K],
  );
  const hits = rows
    .map((r) => ({ document_id: String(r.document_id), title: String(r.title), line: Number(r.line), text: String(r.text), similarity: Math.round(Number(r.similarity) * 1000) / 1000 }))
    .filter((h) => h.similarity >= threshold);
  if (hits.length > 0) return { hits };
  const other = await query(`SELECT embedding_model FROM policy_passages WHERE embedding_model <> $1 LIMIT 1`, [model]);
  return other.length ? { hits, otherModel: String(other[0]!.embedding_model) } : { hits };
}

// Replaces ONE document in the caller's transaction: raise the version (or
// create it), delete the old passages, insert the new ones. Because it all
// runs inside forTenant's single transaction, a failure halfway leaves the old
// document exactly as it was. `orgId` is the company from the verified token,
// never from tool input.
export async function replaceDocument(
  query: Query,
  doc: { orgId: string; userId: string; documentId: string; title: string; rules: Rule[]; vectors: number[][]; model: string },
): Promise<{ version: number }> {
  const [row] = await query(
    `INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, document_id) DO UPDATE
       SET title = EXCLUDED.title, version = policy_documents.version + 1, updated_by = EXCLUDED.updated_by, updated_at = now()
     RETURNING version`,
    [doc.orgId, doc.documentId, doc.title, doc.userId],
  );
  await query(`DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`, [doc.orgId, doc.documentId]);
  for (const [i, rule] of doc.rules.entries()) {
    await query(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model, embedded_sha256)
       VALUES ($1, $2, $3, $4, $5::vector, $6, text_sha256($4))`,
      [doc.orgId, doc.documentId, rule.line, rule.content, toVectorLiteral(doc.vectors[i]!), doc.model],
    );
  }
  return { version: Number(row!.version) };
}

export interface ProductHit {
  product_id: number;
  name: string;
  sku: string | null;
  category: string;
  price: number;
  similarity: number;
  // "code": the question contained this product's exact code. "meaning": found by description.
  matched_by: "code" | "meaning";
}

export interface ProductOutcome {
  products: ProductHit[];
  // "none": no product of this company has an embedding yet.
  // Otherwise the other model that made the stored embeddings.
  missing?: "none" | string;
}

// Product codes written in the question, like RICE-BAS-5KG: letters, then one
// or more hyphenated parts. Meaning search is weak on codes (a code has no
// meaning), so an exact code is looked up directly. On the 3 product-code
// questions of evals/retrieval.json, meaning alone put the right product first
// 2 times, the code lookup 3 times, both together 3 times. Only a CODE is
// matched this way, never ordinary words, so it cannot weaken "no match".
export function codesIn(text: string): string[] {
  return [...new Set((text.match(/[A-Za-z]{2,}(?:-[A-Za-z0-9]+)+/g) ?? []).map((c) => c.toUpperCase()))].slice(0, 5);
}

const RRF_K = 60;

// Products nearest to a description, by the meaning of the product's own
// description, plus any product whose exact code is in the question. The two
// lists are merged by reciprocal rank fusion: each list gives 1 / (60 + place)
// to its products and the scores are added. Same abstaining as searchPassages:
// this model only, below-threshold meaning matches dropped, and an honest
// reason when the company has nothing to compare.
export async function searchProducts(query: Query, vector: number[], model: string, threshold: number, question = "", limit = 5): Promise<ProductOutcome> {
  const rows = await query(
    `SELECT p.product_id, p.name, p.sku, c.name AS category, p.list_price, 1 - (p.description_embedding <=> $1::vector) AS similarity
       FROM products p
       JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.description_model = $2
      ORDER BY p.description_embedding <=> $1::vector
      LIMIT $3`,
    [toVectorLiteral(vector), model, limit],
  );
  const shape = (r: Record<string, unknown>, similarity: number, matched_by: ProductHit["matched_by"]): ProductHit => ({
    product_id: Number(r.product_id),
    name: String(r.name),
    sku: r.sku === null || r.sku === undefined ? null : String(r.sku),
    category: String(r.category),
    price: Number(r.list_price),
    similarity,
    matched_by,
  });
  const byMeaning = rows.map((r) => shape(r, Math.round(Number(r.similarity) * 1000) / 1000, "meaning")).filter((p) => p.similarity >= threshold);

  const codes = codesIn(question);
  const byCode = codes.length
    ? (
        await query(
          `SELECT p.product_id, p.name, p.sku, c.name AS category, p.list_price
             FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
            WHERE upper(p.sku) = ANY($1::text[]) ORDER BY p.product_id LIMIT $2`,
          [codes, limit],
        )
      ).map((r) => shape(r, 1, "code"))
    : [];

  const score = new Map<number, number>();
  const first = new Map<number, ProductHit>();
  for (const list of [byMeaning, byCode]) {
    list.forEach((p, place) => {
      score.set(p.product_id, (score.get(p.product_id) ?? 0) + 1 / (RRF_K + place + 1));
      // A code match wins the label: it is the stronger evidence.
      if (!first.has(p.product_id) || p.matched_by === "code") first.set(p.product_id, p);
    });
  }
  const products = [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id]) => first.get(id)!);
  if (products.length > 0) return { products };
  if (rows.length > 0) return { products }; // embedded, just nothing close enough
  const other = await query(`SELECT description_model FROM products WHERE description_model IS NOT NULL AND description_model <> $1 LIMIT 1`, [model]);
  return { products, missing: other.length ? String(other[0]!.description_model) : "none" };
}
