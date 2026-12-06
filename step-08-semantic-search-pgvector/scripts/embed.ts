// Puts a company's policy documents and product descriptions into search:
// reads the .md files, turns every numbered rule into a vector with bge-m3 on
// Workers AI, and writes document, passages and vectors to the company's
// database in ONE transaction (all or nothing).
//
//   npm run embed -- --org <company id> --policies traders [--products]
//   npm run embed -- --org <company id> --policies enterprise --products --target HYPERDRIVE_ENTERPRISE
//   npm run embed:prod -- --org <company id> --policies traders --products     (the real step-08 branch)
//
// --embedder test    use the offline test embedder instead of bge-m3. Only for
//                    a throwaway dev branch: its vectors are NOT meaningful, and
//                    the Worker (EMBEDDINGS=workers-ai) will say "embedded with
//                    test-lexicon, not bge-m3; run npm run embed".
//
// Secrets, in the git-ignored file .env.embeddings (see env.embeddings.example):
//   CLOUDFLARE_ACCOUNT_ID   your account id (not a secret, but personal)
//   WORKERS_AI_API_TOKEN    an API token with Workers AI Read + Edit permission ONLY.
// It is deliberately NOT called CLOUDFLARE_API_TOKEN: wrangler reads that name,
// and this token must never be able to deploy anything.
//
// Safe to run twice: each document is replaced as a whole (its version goes up).
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import pg from "pg";
import { checkVectors, testLexicon, toVectorLiteral } from "../src/embeddings.ts";
import { replaceDocument, splitRules, titleFromId } from "../src/policies.ts";
import { connectionString, describeUrl, envNameFor } from "./target.ts";
import { viaRestApi } from "./workers-ai.ts";

const arg = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const flag = (name: string) => process.argv.includes(name);

const orgId = arg("--org");
if (!orgId || !/^[A-Za-z0-9_-]{8,64}$/.test(orgId) || orgId === "demo") {
  console.error("Usage: npm run embed -- --org <company id> [--policies traders|enterprise] [--products] [--target HYPERDRIVE_ENTERPRISE] [--embedder test]");
  process.exit(1);
}
const folder = arg("--policies");
if (folder !== undefined && !/^[a-z]+$/.test(folder)) {
  console.error("--policies is a folder name inside policies/, for example traders or enterprise.");
  process.exit(1);
}
if (!folder && !flag("--products")) {
  console.error("Nothing to do: give --policies <folder> and/or --products.");
  process.exit(1);
}

const embedder = arg("--embedder") === "test" ? testLexicon() : viaRestApi();

const to = arg("--target");
const url = connectionString(to ? envNameFor(to) : "DATABASE_URL");
const client = new pg.Client({ connectionString: url });
await client.connect();
console.log(`Embedding for company ${orgId} on ${describeUrl(url)} with ${embedder.model}`);
const query = async (text: string, params: unknown[]) => (await client.query(text, params)).rows as Array<Record<string, unknown>>;

try {
  if (folder) {
    const dir = fileURLToPath(new URL(`../policies/${folder}/`, import.meta.url).href);
    const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
    if (files.length === 0) throw new Error(`No .md files in policies/${folder}/`);
    for (const file of files) {
      const text = await readFile(join(dir, file), "utf8");
      const documentId = file.replace(/\.md$/, "");
      const heading = /^#\s+(.+)$/m.exec(text)?.[1]?.trim();
      const rules = splitRules(text);
      // Embed first (a network call), THEN open the transaction.
      const vectors = checkVectors(await embedder.embed(rules.map((r) => r.content)), rules.length, embedder.model);
      await client.query("BEGIN");
      try {
        const { version } = await replaceDocument(query, { orgId, userId: "embed-script", documentId, title: heading ?? titleFromId(documentId), rules, vectors, model: embedder.model });
        await client.query("COMMIT");
        console.log(`  ${documentId}: ${rules.length} rule(s), version ${version}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  }

  if (flag("--products")) {
    const products = await query(`SELECT product_id, name, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id`, [orgId]);
    if (products.length === 0) throw new Error("This company has no products with a description. Run npm run db:seed:mine first.");
    const vectors = checkVectors(await embedder.embed(products.map((p) => `${p.name}. ${p.description}`)), products.length, embedder.model);
    await client.query("BEGIN");
    try {
      for (const [i, p] of products.entries()) {
        await query(`UPDATE products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2`, [orgId, p.product_id, toVectorLiteral(vectors[i]!), embedder.model]);
      }
      await client.query("COMMIT");
      console.log(`  products: ${products.length} embedded`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }
} finally {
  await client.end();
}
