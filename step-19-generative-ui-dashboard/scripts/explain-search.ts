// EVIDENCE for "does the vector index matter, and is it safe?" (Step 08, phase 7).
// Run on a DEV branch only. It makes 3,000 synthetic passages (3 throwaway
// companies, explain-a/b/c, random vectors), prints how Postgres runs the real
// search query (EXPLAIN ANALYZE, as app_connector with row-level security on),
// and removes the data again.
//
//   npm run explain -- --setup      make the synthetic data
//   npm run explain                 EXPLAIN the search (run it before AND after migration 0012)
//   npm run explain -- --cleanup    delete the synthetic data
import pg from "pg";
import { connectionString, describeUrl } from "./target.ts";

const url = connectionString();
const client = new pg.Client({ connectionString: url });
await client.connect();
const flag = (n: string) => process.argv.includes(n);
console.log(`explain-search on ${describeUrl(url)}`);

try {
  if (flag("--cleanup")) {
    await client.query("DELETE FROM policy_passages WHERE org_id LIKE 'explain-%'");
    await client.query("DELETE FROM policy_documents WHERE org_id LIKE 'explain-%'");
    console.log("synthetic data removed");
  } else if (flag("--setup")) {
    await client.query("DELETE FROM policy_passages WHERE org_id LIKE 'explain-%'");
    await client.query("DELETE FROM policy_documents WHERE org_id LIKE 'explain-%'");
    await client.query(`INSERT INTO policy_documents (org_id, document_id, title)
      SELECT o, 'doc-' || d, 'Synthetic ' || d FROM unnest(ARRAY['explain-a','explain-b','explain-c']) o, generate_series(1, 10) d`);
    // The vector is made on the server. `WHERE i > 0` ties the sub-select to the row, so Postgres draws new random numbers for every row.
    await client.query(`INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model, embedded_sha256)
      SELECT org, 'doc-' || ((i - 1) / 100 + 1), ((i - 1) % 100) + 1, 'synthetic passage ' || org || ' ' || i, v, 'test', text_sha256('synthetic passage ' || org || ' ' || i)
      FROM (
        SELECT org, i, (SELECT array_agg((random() - 0.5)::real) FROM generate_series(1, 1024) g WHERE i > 0)::vector AS v
        FROM unnest(ARRAY['explain-a','explain-b','explain-c']) org, generate_series(1, 1000) i
      ) s`);
    await client.query("ANALYZE policy_passages");
    const { rows } = await client.query("SELECT count(*)::int AS n FROM policy_passages WHERE org_id LIKE 'explain-%'");
    console.log(`made ${rows[0].n} synthetic passages`);
  } else {
    const { rows: sizes } = await client.query(`SELECT pg_size_pretty(pg_relation_size('policy_passages')) AS table_size, pg_size_pretty(pg_total_relation_size('policy_passages')) AS total_with_indexes,
        (SELECT string_agg(indexname, ', ') FROM pg_indexes WHERE tablename = 'policy_passages' AND indexdef LIKE '%hnsw%') AS hnsw_index`);
    console.log("sizes:", JSON.stringify(sizes[0]));
    const { rows: [q] } = await client.query("SELECT embedding::text AS v FROM policy_passages WHERE org_id = 'explain-a' ORDER BY line LIMIT 1 OFFSET 7");
    const explain = async (label: string, settings: string[]) => {
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL ROLE app_connector");
        await client.query("SELECT set_config('app.tenant_id', 'explain-a', true)");
        for (const s of settings) await client.query(`SET LOCAL ${s}`);
        const { rows } = await client.query(
          `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF)
           SELECT p.document_id, d.title, p.line, p.content AS text, 1 - (p.embedding <=> $1::vector) AS similarity
             FROM policy_passages p JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
            WHERE p.embedding_model = $2 ORDER BY p.embedding <=> $1::vector LIMIT 3`,
          [q.v, "test"],
        );
        console.log(`\n--- ${label}${settings.length ? ` (${settings.join(", ")})` : ""}`);
        console.log(rows.map((r) => r["QUERY PLAN"]).join("\n"));
      } finally {
        await client.query("ROLLBACK");
      }
    };
    await explain("search as company explain-a, as the database chooses", []);
    await explain("same, index forced on", ["enable_seqscan = off"]);
  }
} finally {
  await client.end();
}
