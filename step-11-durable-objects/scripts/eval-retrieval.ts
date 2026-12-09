// THE RETRIEVAL QUESTION SET (book lesson 19.x: measure search, don't guess).
//
// Asks the 12 questions in evals/retrieval.json the way the Worker does
// (embed the question, then the SAME SQL as search_sales_policy, as the
// app_connector role inside a transaction for one company) and reports:
//   found in top 3   how many answerable questions have the expected rule among
//                    the passages the tool would return;
//   abstained        how many off-topic questions correctly return nothing.
// It exits with an error when either is below the minimum, so CI fails the
// day a change makes search worse.
//
//   npm run eval:retrieval                          offline test embedder (no token, no cost)
//   npm run eval:retrieval -- --embedder recorded   the saved bge-m3 vectors in evals/recorded-bge-m3.json (no token, no cost)
//   npm run eval:retrieval:real                     bge-m3 on Workers AI (token in .env.embeddings)
//   npm run eval:retrieval:real -- --record         ...and save its vectors for CI
//
// Options: --threshold <0..1>   --min-found <n>   --min-abstain <n>   --products
// It needs DATABASE_URL (a migrated dev or CI database; the OWNER string). It
// writes two throwaway companies (eval-traders, eval-enterprise) and deletes them.
import { readFile, readdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import pg from "pg";
import { BGE_M3, checkVectors, testLexicon, thresholdFor, toVectorLiteral, type Embedder } from "../src/embeddings.ts";
import { replaceDocument, searchPassages, splitRules, titleFromId, type Hit } from "../src/policies.ts";
import { connectionString, describeUrl } from "./target.ts";
import { viaRestApi } from "./workers-ai.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url).href);
const arg = (name: string) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const flag = (name: string) => process.argv.includes(name);

type Expect = { document: string; line: number } | "abstain";
interface Question {
  id: string;
  company: "traders" | "enterprise";
  question: string;
  expect: Expect;
}
interface ProductQuestion {
  id: string;
  question: string;
  expectSku: string;
}
const set = JSON.parse(await readFile(here("../evals/retrieval.json"), "utf8")) as { questions: Question[]; productQuestions: ProductQuestion[] };
const RECORDED = here("../evals/recorded-bge-m3.json");

// ---- which embedder ------------------------------------------------------
const kind = arg("--embedder") ?? (flag("--record") ? "bge-m3" : process.env.EVAL_EMBEDDER ?? "test");
const seen = new Map<string, number[]>(); // every text embedded in this run, for --record
let base: Embedder;
if (kind === "test") base = testLexicon();
else if (kind === "bge-m3") base = viaRestApi();
else if (kind === "recorded") {
  const saved = JSON.parse(await readFile(RECORDED, "utf8")) as { model: string; vectors: Record<string, number[]> };
  base = {
    model: saved.model,
    async embed(texts) {
      const missing = texts.filter((t) => !(t in saved.vectors));
      if (missing.length) throw new Error(`evals/recorded-bge-m3.json has no vector for: "${missing[0]!.slice(0, 60)}...". A question or policy changed: record again with npm run eval:retrieval:real -- --record`);
      return checkVectors(texts.map((t) => saved.vectors[t]), texts.length, saved.model);
    },
  };
} else throw new Error(`--embedder is test, bge-m3 or recorded, not '${kind}'`);
const embedder: Embedder = {
  model: base.model,
  async embed(texts) {
    const vectors = await base.embed(texts);
    texts.forEach((t, i) => seen.set(t, vectors[i]!));
    return vectors;
  },
};
const threshold = arg("--threshold") !== undefined ? Number(arg("--threshold")) : thresholdFor(embedder.model);

// ---- the policies of the two companies ----------------------------------
const ORG = { traders: "eval-traders", enterprise: "eval-enterprise" } as const;
const docs: Array<{ company: keyof typeof ORG; documentId: string; title: string; rules: ReturnType<typeof splitRules> }> = [];
for (const company of ["traders", "enterprise"] as const) {
  const dir = here(`../policies/${company}/`);
  for (const file of (await readdir(dir)).filter((f) => f.endsWith(".md")).sort()) {
    const text = await readFile(join(dir, file), "utf8");
    const documentId = file.replace(/\.md$/, "");
    docs.push({ company, documentId, title: /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? titleFromId(documentId), rules: splitRules(text) });
  }
}

// ---- the database --------------------------------------------------------
const url = connectionString();
const owner = new pg.Client({ connectionString: url });
await owner.connect();
const ownerQuery = async (text: string, params: unknown[]) => (await owner.query(text, params)).rows as Array<Record<string, unknown>>;
const cleanUp = async () => {
  await owner.query("DELETE FROM policy_passages WHERE org_id LIKE 'eval-%'");
  await owner.query("DELETE FROM policy_documents WHERE org_id LIKE 'eval-%'");
  await owner.query("DELETE FROM products WHERE org_id LIKE 'eval-%'");
  await owner.query("DELETE FROM categories WHERE org_id LIKE 'eval-%'");
};

// The same thing db.forTenant does, as the Worker's role, rolled back at the end.
async function asCompany<T>(org: string, work: (q: (text: string, params: unknown[]) => Promise<Array<Record<string, unknown>>>) => Promise<T>): Promise<T> {
  await owner.query("BEGIN");
  try {
    await owner.query("SET LOCAL ROLE app_connector");
    await owner.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
    return await work(ownerQuery);
  } finally {
    await owner.query("ROLLBACK");
  }
}

console.log(`Retrieval eval: embedder ${embedder.model} (${kind}), threshold ${threshold}, database ${describeUrl(url)}`);
let failed = false;
try {
  await cleanUp();

  // Embed everything in as few calls as possible, then load the passages.
  const passageVectors = await embedder.embed(docs.flatMap((d) => d.rules.map((r) => r.content)));
  const questionVectors = await embedder.embed(set.questions.map((q) => q.question));
  let n = 0;
  for (const d of docs) {
    const vectors = d.rules.map(() => passageVectors[n++]!);
    await owner.query("BEGIN");
    await replaceDocument(ownerQuery, { orgId: ORG[d.company], userId: "eval", documentId: d.documentId, title: d.title, rules: d.rules, vectors, model: embedder.model });
    await owner.query("COMMIT");
  }

  // ---- the questions -------------------------------------------------------
  const rows: string[] = [];
  let answerable = 0;
  let found = 0;
  let offTopic = 0;
  let abstained = 0;
  const correctBest: number[] = [];
  const offTopicBest: number[] = [];
  for (const [i, q] of set.questions.entries()) {
    const { hits: raw } = await asCompany(ORG[q.company], (query) => searchPassages(query, questionVectors[i]!, embedder.model, -1));
    const kept = raw.filter((h: Hit) => h.similarity >= threshold);
    const top = raw[0];
    const show = raw.map((h) => `${h.document_id}#${h.line}=${h.similarity.toFixed(2)}`).join("  ");
    if (q.expect === "abstain") {
      offTopic++;
      const ok = kept.length === 0;
      if (ok) abstained++;
      if (top) offTopicBest.push(top.similarity);
      rows.push(`${ok ? "ok  " : "FAIL"} ${q.id} (abstain)  ${show}`);
    } else {
      answerable++;
      const want = q.expect;
      const ok = kept.some((h: Hit) => h.document_id === want.document && h.line === want.line);
      if (ok) found++;
      const hit = raw.find((h) => h.document_id === want.document && h.line === want.line);
      if (hit) correctBest.push(hit.similarity);
      rows.push(`${ok ? "ok  " : "FAIL"} ${q.id} (want ${want.document}#${want.line})  ${show}`);
    }
  }
  console.log(rows.join("\n"));
  const minFound = Number(arg("--min-found") ?? answerable);
  const minAbstain = Number(arg("--min-abstain") ?? offTopic);
  console.log(`\nfound in top 3: ${found} of ${answerable}   correct abstentions: ${abstained} of ${offTopic}`);
  if (correctBest.length && offTopicBest.length) {
    console.log(`lowest similarity of a correct rule: ${Math.min(...correctBest).toFixed(3)}   highest similarity of an off-topic question's best passage: ${Math.max(...offTopicBest).toFixed(3)}`);
    console.log(`(a threshold between these two separates them; now ${threshold})`);
  }
  if (found < minFound || abstained < minAbstain) {
    console.error(`FAILED: needs at least ${minFound} found and ${minAbstain} abstentions.`);
    failed = true;
  }

  // ---- the product-code experiment: meaning vs full-text vs both ----------
  if (flag("--products")) {
    await owner.query(`INSERT INTO categories (org_id, category_id, name) SELECT 'eval-traders', category_id, name FROM categories WHERE org_id = 'demo'`);
    await owner.query(
      `INSERT INTO products (org_id, product_id, category_id, name, list_price, sku, description)
       SELECT 'eval-traders', product_id, category_id, name, list_price, sku, description FROM products WHERE org_id = 'demo'`,
    );
    const products = await ownerQuery(`SELECT product_id, name, sku, description FROM products WHERE org_id = 'eval-traders' ORDER BY product_id`, []);
    const pv = await embedder.embed(products.map((p) => `${p.name}. ${p.description}`));
    for (const [i, p] of products.entries()) {
      await owner.query(`UPDATE products SET description_embedding = $2::vector, description_model = $3 WHERE org_id = 'eval-traders' AND product_id = $1`, [p.product_id, toVectorLiteral(pv[i]!), embedder.model]);
    }
    const qv = await embedder.embed(set.productQuestions.map((q) => q.question));
    console.log("\nProduct-code questions: rank of the right product (1 = first, - = not found)");
    const tally = { meaning: 0, fulltext: 0, hybrid: 0 };
    for (const [i, q] of set.productQuestions.entries()) {
      const bySku = (list: Array<Record<string, unknown>>) => {
        const at = list.findIndex((p) => p.sku === q.expectSku);
        return at < 0 ? "-" : String(at + 1);
      };
      const { meaning, fulltext } = await asCompany("eval-traders", async (query) => ({
        meaning: await query(`SELECT sku FROM products WHERE description_model = $2 ORDER BY description_embedding <=> $1::vector LIMIT 5`, [toVectorLiteral(qv[i]!), embedder.model]),
        // Full-text search over the code, name and description. 'simple' = no language rules, so a code is not stemmed.
        fulltext: await query(
          `SELECT sku FROM products
            WHERE to_tsvector('simple', coalesce(sku, '') || ' ' || name || ' ' || coalesce(description, '')) @@ to_tsquery('simple', $1)
            ORDER BY ts_rank(to_tsvector('simple', coalesce(sku, '') || ' ' || name || ' ' || coalesce(description, '')), to_tsquery('simple', $1)) DESC LIMIT 5`,
          // Any word may match (OR): a salesperson types a sentence, not just the code.
          [(q.question.match(/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/g) ?? []).join(" | ")],
        ),
      }));
      // Reciprocal rank fusion: each list gives 1 / (60 + place) to a product; add them up.
      const score = new Map<string, number>();
      for (const list of [meaning, fulltext]) list.forEach((p, place) => score.set(String(p.sku), (score.get(String(p.sku)) ?? 0) + 1 / (60 + place + 1)));
      const hybrid = [...score.entries()].sort((a, b) => b[1] - a[1]).map(([sku]) => ({ sku }));
      console.log(`  ${q.id} "${q.question}"  meaning ${bySku(meaning)}   full-text ${bySku(fulltext)}   both (RRF) ${bySku(hybrid)}`);
      if (bySku(meaning) === "1") tally.meaning++;
      if (bySku(fulltext) === "1") tally.fulltext++;
      if (bySku(hybrid) === "1") tally.hybrid++;
    }
    console.log(`  first place: meaning ${tally.meaning}, full-text ${tally.fulltext}, both ${tally.hybrid} of ${set.productQuestions.length}`);
  }

  if (flag("--record")) {
    if (kind !== "bge-m3") throw new Error("--record needs the real model: use npm run eval:retrieval:real -- --record");
    const vectors: Record<string, number[]> = {};
    // Five decimals are plenty for cosine similarity and keep the file small.
    for (const [text, v] of seen) vectors[text] = v.map((x) => Math.round(x * 1e5) / 1e5);
    await writeFile(RECORDED, JSON.stringify({ model: BGE_M3, recordedAt: new Date().toISOString().slice(0, 10), vectors }) + "\n");
    console.log(`\nRecorded ${seen.size} vectors in evals/recorded-bge-m3.json`);
  }
} finally {
  await cleanUp().catch(() => undefined);
  await owner.end();
}
if (failed) process.exit(1);
