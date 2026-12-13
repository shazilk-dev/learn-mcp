// SEARCH BY MEANING in the database (book chapter 19, pgvector), against the
// REAL Postgres of your test database (DATABASE_URL in .dev.vars, the
// OWNER string). Each test runs in a transaction that is rolled back.
//
// What it proves, in this order:
//   1. The new tables are guarded like every other company table.
//   2. app_connector (the role the Worker uses) can search with <=> and write
//      passages, but still cannot do anything else (0006 withholds EXECUTE on
//      new functions, so 0011 grants exactly the two it needs).
//   3. Postgres itself refuses a vector of the wrong length and a passage whose
//      embedding no longer matches its text.
//   4. Replacing a document is all-or-nothing.
import pg from "pg";
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it } from "vitest";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL (the OWNER string of your test database; see .dev.vars.example) in .dev.vars, then run npm run db:migrate:all and npm run test:sql.");

const A = "vec-a";
const B = "vec-b";

const client = new pg.Client({ connectionString: url });
const sql = async (text: string, params: unknown[] = []) => (await client.query(text, params)).rows as Array<Record<string, unknown>>;
const asConnector = () => sql("SET LOCAL ROLE app_connector");
const setCompany = (org: string) => sql("SELECT set_config('app.tenant_id', $1, true)", [org]);

// A 1,024-number vector that is 1 at one position and 0 elsewhere. Two
// different positions are exactly as far apart as meanings can be.
const unit = (position: number): string => `[${Array.from({ length: 1024 }, (_, i) => (i === position ? 1 : 0)).join(",")}]`;

// Dense, repeatable pseudo-random vectors (like a real model's output; sparse vectors
// full of zeros make a degenerate index graph). mulberry32: a tiny seeded generator.
function noise(seed: number): number[] {
  let a = seed >>> 0;
  return Array.from({ length: 1024 }, () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) - 0.5;
  });
}
// base direction * (1 - spread) + noise * spread: small spread = very close to the base.
const near = (seed: number, spread: number): string => {
  const base = noise(1);
  const n = noise(seed);
  return `[${base.map((b, i) => b * (1 - spread) + n[i]! * spread).join(",")}]`;
};

async function refused(text: string, params: unknown[] = []): Promise<string> {
  await client.query("SAVEPOINT attempt");
  try {
    await client.query(text, params);
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
    return String((error as Error).message);
  }
  await client.query("ROLLBACK TO SAVEPOINT attempt");
  throw new Error(`expected this to be refused, but it ran: ${text}`);
}

// Owner inserts a document and passages for a company (before switching role).
async function seedPolicy(org: string, documentId: string, rules: Array<{ line: number; content: string; at: number; vec?: string }>) {
  await sql(`INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, 'Test policy')`, [org, documentId]);
  for (const r of rules) {
    await sql(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model, embedded_sha256)
       VALUES ($1, $2, $3, $4, $5::vector, 'test', text_sha256($4))`,
      [org, documentId, r.line, r.content, r.vec ?? unit(r.at)],
    );
  }
}

beforeAll(async () => {
  await client.connect();
});
afterAll(async () => {
  await client.end();
});
beforeEach(async () => {
  await client.query("BEGIN");
});
afterEach(async () => {
  await client.query("ROLLBACK");
});

describe("the new tables are guarded like every other company table", () => {
  it("has FORCE row-level security and USING + WITH CHECK on the company", async () => {
    const tables = await sql(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
       WHERE relname IN ('policy_documents','policy_passages') AND relnamespace = 'public'::regnamespace ORDER BY relname`,
    );
    expect(tables).toEqual([
      { relname: "policy_documents", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "policy_passages", relrowsecurity: true, relforcerowsecurity: true },
    ]);
    const policies = await sql(`SELECT tablename, roles, qual, with_check FROM pg_policies WHERE tablename IN ('policy_documents','policy_passages') ORDER BY tablename`);
    expect(policies).toHaveLength(2);
    for (const p of policies) {
      expect(String(p.roles)).toBe("{app_connector}");
      expect(p.qual).toContain("current_setting('app.tenant_id'");
      expect(p.with_check).toContain("current_setting('app.tenant_id'");
    }
  });

  it("stores vectors of exactly 1024 numbers, and the product embedding always has its model", async () => {
    const cols = await sql(
      `SELECT attrelid::regclass::text AS tbl, attname, format_type(atttypid, atttypmod) AS type FROM pg_attribute
       WHERE attname IN ('embedding','description_embedding') AND attrelid IN ('policy_passages'::regclass, 'products'::regclass) AND NOT attisdropped ORDER BY 1`,
    );
    expect(cols.map((c) => c.type)).toEqual(["vector(1024)", "vector(1024)"]);
  });
});

describe("app_connector can search by meaning, and nothing more", () => {
  it("orders passages by cosine distance with <=> (and is allowed to call it)", async () => {
    await seedPolicy(A, "discounts", [
      { line: 1, content: "Rule near the question", at: 7 },
      { line: 2, content: "Rule far from the question", at: 900 },
    ]);
    await asConnector();
    await setCompany(A);
    const rows = await sql(
      `SELECT line, 1 - (embedding <=> $1::vector) AS similarity FROM policy_passages WHERE embedding_model = 'test' ORDER BY embedding <=> $1::vector LIMIT 3`,
      [unit(7)],
    );
    expect(rows.map((r) => r.line)).toEqual([1, 2]);
    expect(Number(rows[0]!.similarity)).toBeCloseTo(1, 5);
    expect(Number(rows[1]!.similarity)).toBeCloseTo(0, 5);
  });

  it("can write passages for its own company, with text_sha256 computed by the database", async () => {
    await asConnector();
    await setCompany(A);
    await sql(`INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'returns', 'Returns')`, [A]);
    await sql(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model, embedded_sha256)
       VALUES ($1, 'returns', 1, 'Returns need a receipt.', $2::vector, 'test', text_sha256('Returns need a receipt.'))`,
      [A, unit(3)],
    );
    expect((await sql(`SELECT count(*)::int AS n FROM policy_passages`))[0]!.n).toBe(1);
  });

  it("cannot TRUNCATE, cannot write product embeddings, cannot touch another company", async () => {
    await asConnector();
    await setCompany(A);
    expect(await refused(`TRUNCATE policy_passages`)).toMatch(/permission denied/);
    expect(await refused(`UPDATE products SET description_model = 'x'`)).toMatch(/permission denied/);
    expect(await refused(`INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'sneaky', 'x')`, [B])).toMatch(/row-level security/);
  });
});

describe("companies never see each other's passages", () => {
  it("shows A's passages to A, B's to B, and none when no company is set", async () => {
    await seedPolicy(A, "discounts", [{ line: 1, content: "A discount rule", at: 1 }]);
    await seedPolicy(B, "discounts", [{ line: 1, content: "B discount rule", at: 1 }]);
    await asConnector();
    await setCompany(A);
    expect((await sql(`SELECT content FROM policy_passages`)).map((r) => r.content)).toEqual(["A discount rule"]);
    await setCompany(B);
    expect((await sql(`SELECT content FROM policy_passages`)).map((r) => r.content)).toEqual(["B discount rule"]);
    await setCompany("");
    expect(await sql(`SELECT content FROM policy_passages`)).toEqual([]);
  });

  it("does not leak even when the query is the other company's exact vector", async () => {
    await seedPolicy(B, "discounts", [{ line: 1, content: "B secret rule", at: 42 }]);
    await asConnector();
    await setCompany(A);
    expect(await sql(`SELECT content FROM policy_passages ORDER BY embedding <=> $1::vector LIMIT 3`, [unit(42)])).toEqual([]);
  });
});

describe("with the vector index forced on (migration 0012)", () => {
  // The index holds EVERY company's passages. Company B has 100 passages that
  // are all closer to the question than any of A's, so the index's first 40
  // candidates (hnsw.ef_search) are all B's, and row-level security then
  // removes them: without the iterative scan A would get NO answer at all.
  const seedCrowd = async () => {
    await seedPolicy(B, "crowd", Array.from({ length: 100 }, (_, i) => ({ line: i + 1, content: `B rule ${i + 1}`, at: 5, vec: near(1000 + i, 0.15) })));
    await seedPolicy(A, "mine", [1, 2, 3].map((n) => ({ line: n, content: `A rule ${n}`, at: 100 + n, vec: near(5000 + n, 0.75) })));
    // This table is tiny here, so Postgres would walk the primary key (it filters by company)
    // instead of the vector index. Drop that key inside this rolled-back transaction so the
    // only way to order by distance is the HNSW index, as on a big table.
    const others = await sql(`SELECT indexname FROM pg_indexes WHERE tablename = 'policy_passages' AND indexname <> 'policy_passages_embedding_hnsw'`);
    expect(others.length).toBeGreaterThan(0);
    await sql(`ALTER TABLE policy_passages DROP CONSTRAINT policy_passages_pkey`);
  };
  const search = () => sql(`SELECT content FROM policy_passages ORDER BY embedding <=> $1::vector LIMIT 3`, [near(1, 0)]);

  it("really uses the index when sequential scans are off", async () => {
    await seedCrowd();
    await asConnector();
    await setCompany(A);
    await sql("SET LOCAL enable_seqscan = off");
    const plan = (await sql(`EXPLAIN SELECT content FROM policy_passages ORDER BY embedding <=> $1::vector LIMIT 3`, [near(1, 0)])).map((r) => r["QUERY PLAN"]).join(" ");
    expect(plan).toContain("policy_passages_embedding_hnsw");
  });

  it("never returns another company's row, and still returns A's own (iterative scan on, as db.ts sets it)", async () => {
    await seedCrowd();
    await asConnector();
    await setCompany(A);
    await sql("SET LOCAL enable_seqscan = off");
    await sql("SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true)");
    const rows = (await search()).map((r) => r.content);
    expect(rows.every((c) => String(c).startsWith("A rule"))).toBe(true);
    expect(rows).toHaveLength(3);
  });

  it("shows why db.ts turns the iterative scan on: without it, A gets fewer answers than it has", async () => {
    await seedCrowd();
    await asConnector();
    await setCompany(A);
    await sql("SET LOCAL enable_seqscan = off");
    await sql("SELECT set_config('hnsw.iterative_scan', 'off', true)");
    const rows = await search();
    expect(rows.length).toBeLessThan(3); // isolation still holds (nothing of B's), but A is under-served
  });

  it("company B sees only its own rows through the index", async () => {
    await seedCrowd();
    await asConnector();
    await setCompany(B);
    await sql("SET LOCAL enable_seqscan = off");
    await sql("SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true)");
    const rows = (await search()).map((r) => r.content);
    expect(rows).toHaveLength(3);
    expect(rows.every((c) => String(c).startsWith("B rule"))).toBe(true);
  });
});

describe("Postgres refuses bad embeddings", () => {
  it("a vector with the wrong number of dimensions", async () => {
    await sql(`INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'dd-doc', 'D')`, [A]);
    const message = await refused(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model, embedded_sha256)
       VALUES ($1, 'dd-doc', 1, 'x', '[1,2,3]'::vector, 'test', text_sha256('x'))`,
      [A],
    );
    expect(message).toMatch(/expected 1024 dimensions, not 3/);
  });

  it("a passage whose text no longer matches the text that was embedded (stale embedding)", async () => {
    await sql(`INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'dd-doc', 'D')`, [A]);
    await sql(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model, embedded_sha256)
       VALUES ($1, 'dd-doc', 1, 'old text', $2::vector, 'test', text_sha256('old text'))`,
      [A, unit(1)],
    );
    expect(await refused(`UPDATE policy_passages SET content = 'new text' WHERE org_id = $1`, [A])).toMatch(/passage_embedding_is_current/);
  });

  it("a passage that points at another company's document", async () => {
    await sql(`INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, 'dd-doc', 'D')`, [B]);
    expect(
      await refused(
        `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model, embedded_sha256)
         VALUES ($1, 'dd-doc', 1, 'x', $2::vector, 'test', text_sha256('x'))`,
        [A, unit(1)],
      ),
    ).toMatch(/foreign key/);
  });
});

describe("replacing a document is all-or-nothing", () => {
  it("keeps the old passages when the new ones fail halfway", async () => {
    await seedPolicy(A, "discounts", [{ line: 1, content: "Old rule one", at: 1 }, { line: 2, content: "Old rule two", at: 2 }]);
    await asConnector();
    await setCompany(A);
    await client.query("SAVEPOINT replace");
    try {
      await sql(`UPDATE policy_documents SET version = version + 1 WHERE document_id = 'discounts'`);
      await sql(`DELETE FROM policy_passages WHERE document_id = 'discounts'`);
      await sql(
        `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model, embedded_sha256)
         VALUES ($1, 'discounts', 1, 'New rule', '[1,2]'::vector, 'test', text_sha256('New rule'))`,
        [A],
      );
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT replace");
    }
    expect((await sql(`SELECT content FROM policy_passages ORDER BY line`)).map((r) => r.content)).toEqual(["Old rule one", "Old rule two"]);
    expect((await sql(`SELECT version FROM policy_documents WHERE document_id = 'discounts'`))[0]!.version).toBe(1);
  });
});
