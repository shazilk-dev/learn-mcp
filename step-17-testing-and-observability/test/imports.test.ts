// Step 12: the tools through the whole Worker (real sign-in, real D1) and the
// queue consumer, with the recording fake database. The test plays the queue:
// it decides when a batch arrives, and can deliver one twice or remove the user
// in between. The SQL itself runs against real Postgres in test/sql/.
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { parseCsv } from "../src/csv";
import { consumeImports } from "../src/import-consumer";
import { MAX_CSV_BYTES, checkRow, readImportCsv, type ImportMessage } from "../src/import-rules";
import { GAVE_UP } from "../src/imports";
import { fake, fakeDatabases } from "./fake-db";
import { signUpAndConnect } from "./oauth";
import { fetchWorker } from "./worker";

const QUEUE = "learn-mcp-step-17-order-imports";
const VERSION = "2026-07-28";

let people = 0;
const newUser = async () => (await signUpAndConnect(`import${++people}@example.com`, `Import ${people}`)).token;

async function tool(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await fetchWorker("https://example.com/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": VERSION,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "step-15-imports-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  expect(res.status).toBe(200);
  // `any` on purpose: each test reads the exact shape it expects.
  return ((await res.json()) as { result: { isError?: boolean; content: { text: string }[]; structuredContent?: any } }).result;
}

// A tiny in-memory shop that answers the import queries.
interface Import { org: string; id: string; user: string; sha: string; total: number; refused: string | null }
interface Ledger { org: string; id: string; row: number; status: string; order: string | null; reason: string | null }
let imports: Import[] = [];
let ledger: Ledger[] = [];
let orders: { org: string; id: string }[] = [];
let broken = false;

const find = (org: unknown, id: unknown) => imports.find((i) => i.org === org && i.id === id);
const rowsOf = (i: Import) => ledger.filter((l) => l.org === i.org && l.id === i.id);

beforeEach(() => {
  imports = [];
  ledger = [];
  orders = [];
  broken = false;
  fake.reset();
  fake.respond = (sql, p) => {
    if (sql.includes("i.csv_sha256 = $3")) {
      return imports
        .filter((i) => i.org === p[0] && i.user === p[1] && i.sha === p[2] && i.refused === null)
        .filter((i) => i.total > rowsOf(i).length || rowsOf(i).some((r) => r.status === "imported"))
        .map((i) => ({ import_id: i.id, total_rows: i.total }));
    }
    if (sql.includes("INSERT INTO imports")) {
      imports.push({ org: p[0] as string, id: p[1] as string, user: p[2] as string, sha: p[3] as string, total: p[4] as number, refused: null });
      return [];
    }
    if (sql.includes("SELECT created_by, refused_reason")) {
      const i = find(p[0], p[1]);
      return i ? [{ created_by: i.user, refused_reason: i.refused }] : [];
    }
    if (sql.includes("UPDATE imports SET refused_reason")) {
      const i = find(p[0], p[1]);
      if (i && i.refused === null) i.refused = p[2] as string;
      return [];
    }
    if (sql.includes("SELECT row_no FROM import_rows")) {
      if (broken) throw new Error("connection lost");
      return ledger.filter((l) => l.org === p[0] && l.id === p[1] && (p[2] as number[]).includes(l.row)).map((l) => ({ row_no: l.row }));
    }
    if (sql.includes("FROM customers WHERE org_id = $1 AND lower(name)")) {
      return [{ id: 4, name: "city mart" }, { id: 5, name: "twin" }, { id: 6, name: "twin" }].filter((c) => (p[1] as string[]).includes(c.name));
    }
    if (sql.includes("FROM products WHERE org_id = $1 AND lower(name)")) {
      return [{ id: 1, name: "sella rice 5kg" }].filter((c) => (p[1] as string[]).includes(c.name));
    }
    if (sql.includes("next_no + $2")) return [{ n: 300 + orders.length }];
    if (sql.includes("INSERT INTO orders")) {
      for (const id of p[1] as string[]) orders.push({ org: p[0] as string, id });
      return [];
    }
    if (sql.includes("INSERT INTO import_rows")) {
      const [org, id, rows, status, order, reason] = p as [string, string, number[], string[], (string | null)[], (string | null)[]];
      rows.forEach((row, n) => {
        if (!ledger.some((l) => l.org === org && l.id === id && l.row === row)) {
          ledger.push({ org, id, row, status: status[n]!, order: order[n]!, reason: reason[n]! });
        }
      });
      return [];
    }
    if (sql.includes("FROM imports i") && sql.includes("i.created_by = $2")) {
      return imports
        .filter((i) => i.org === p[0] && i.user === p[1] && (p[2] === null || i.id === p[2]))
        .slice(-1)
        .map((i) => ({
          import_id: i.id,
          total_rows: i.total,
          refused_reason: i.refused,
          done: rowsOf(i).filter((r) => r.status === "imported").length,
          failed: rowsOf(i).filter((r) => r.status === "failed").length,
        }));
    }
    if (sql.includes("row_no::int AS row_no, reason")) {
      return ledger
        .filter((l) => l.org === p[0] && l.id === p[1] && l.status === "failed")
        .sort((a, b) => a.row - b.row)
        .slice(0, p[2] as number)
        .map((l) => ({ row_no: l.row, reason: l.reason }));
    }
    return [];
  };
});

const HEADER = "customer,product,quantity,order_date";
const GOOD = "City Mart,Sella Rice 5kg,2,2026-01-15";
const csvOf = (rows: number) => [HEADER, ...Array.from({ length: rows }, () => GOOD)].join("\n");

// Delivers messages to the consumer, as the queue would, and says which were
// acknowledged and which were asked to be retried.
let deliveries = 0;
async function deliver(bodies: unknown[], queue = QUEUE) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body) => ({ id: `m${++deliveries}`, timestamp: new Date(), attempts: 1, body })),
  );
  const ctx = createExecutionContext();
  await consumeImports(batch, env, fakeDatabases);
  const result = await getQueueResult(batch, ctx);
  return { acked: result.explicitAcks.length, retried: result.retryMessages.length };
}
const sent = () => fake.sent as ImportMessage[];
const setRole = (userId: string, orgId: string, role: string) =>
  env.AUTH_DB.prepare("UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?").bind(role, userId, orgId).run();

describe("bulk_import_orders", () => {
  it("answers at once with an id, writes no order, and queues batches of 50 with the tenant envelope", async () => {
    const me = await newUser();
    const result = await tool(me, "bulk_import_orders", { csv: csvOf(120) });
    expect(result.structuredContent).toMatchObject({ total_rows: 120, already_started: false });
    expect(orders).toHaveLength(0);
    expect(sent().map((m) => m.rows.length)).toEqual([50, 50, 20]);
    for (const message of sent()) {
      expect(Object.keys(message.envelope).sort()).toEqual(["orgId", "requestId", "userId"]); // never a role
      expect(message.envelope.orgId).toBe(imports[0]!.org);
      expect(message.importId).toBe(result.structuredContent.import_id);
    }
  });

  it("does not import the same file twice", async () => {
    const me = await newUser();
    const first = await tool(me, "bulk_import_orders", { csv: csvOf(3) });
    const again = await tool(me, "bulk_import_orders", { csv: csvOf(3) });
    expect(again.structuredContent).toMatchObject({ import_id: first.structuredContent.import_id, already_started: true });
    expect(sent()).toHaveLength(1);
  });

  it("refuses a member who is not an admin", async () => {
    const me = await newUser();
    await tool(me, "bulk_import_orders", { csv: csvOf(1) });
    const { orgId, userId } = sent()[0]!.envelope;
    await setRole(userId, orgId, "member");
    const refused = await tool(me, "bulk_import_orders", { csv: csvOf(2) });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("Only a company admin");
    expect(imports).toHaveLength(1);
  });

  it.each([
    ["a wrong header", "name,item,qty,date\nA,B,1,2026-01-01", "column names"],
    ["a repeated column", `${HEADER},customer\n${GOOD},x`, "column names"],
    ["no rows", HEADER, "no rows"],
    ["too many rows", csvOf(501), "at most 500"],
    ["an unclosed quote", `${HEADER}\n"City Mart,x,1,2026-01-01`, "never closed"],
  ])("refuses %s and queues nothing", async (_name, csv, message) => {
    const me = await newUser();
    const result = await tool(me, "bulk_import_orders", { csv });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain(message);
    expect(sent()).toHaveLength(0);
    expect(imports).toHaveLength(0);
  });

  it("says so, and stops the import, when the queue cannot be reached", async () => {
    const me = await newUser();
    fake.sendFails = true;
    const result = await tool(me, "bulk_import_orders", { csv: csvOf(2) });
    expect(result.isError).toBe(true);
    expect(imports[0]!.refused).toContain("could not be queued");
    fake.sendFails = false;
    // A stopped attempt does not block trying the same file again.
    expect((await tool(me, "bulk_import_orders", { csv: csvOf(2) })).structuredContent.already_started).toBe(false);
  });
});

describe("the queue consumer", () => {
  it("writes the good rows, records why the bad ones failed, and reports both", async () => {
    const me = await newUser();
    const csv = [
      HEADER,
      GOOD,
      "Nobody Shop,Sella Rice 5kg,1,2026-01-15",
      "City Mart,Sella Rice 5kg,0,2026-01-15",
      "City Mart,Sella Rice 5kg,1,2026-02-30",
      "Twin,Sella Rice 5kg,1,2026-01-15",
      "City Mart,Unknown,1,2026-01-15",
      "City Mart,Sella Rice 5kg",
      GOOD,
    ].join("\n");
    await tool(me, "bulk_import_orders", { csv });
    expect(await deliver(sent())).toEqual({ acked: 1, retried: 0 });
    expect(orders.map((o) => o.id)).toEqual(["SO-0300", "SO-0301"]);

    const status = await tool(me, "get_import_status");
    expect(status.structuredContent).toMatchObject({ state: "finished", finished: true, total_rows: 8, rows_done: 2, rows_failed: 6, rows_not_imported_yet: 0 });
    expect(status.structuredContent.failures.map((f: { row: number }) => f.row)).toEqual([2, 3, 4, 5, 6, 7]);
    expect(status.content[0]!.text).toContain("More than one customer");
  });

  it("changes nothing when the same batch is delivered twice", async () => {
    const me = await newUser();
    await tool(me, "bulk_import_orders", { csv: csvOf(60) });
    await deliver(sent());
    expect(orders).toHaveLength(60);
    expect(await deliver(sent())).toEqual({ acked: 2, retried: 0 });
    expect(orders).toHaveLength(60);
    expect(ledger).toHaveLength(60);
  });

  it.each([
    ["removed from the company", (u: string, o: string) => env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(u, o).run()],
    ["demoted to member", (u: string, o: string) => setRole(u, o, "member")],
  ])("refuses the remaining batches when the user is %s mid-import", async (_name, change) => {
    const me = await newUser();
    await tool(me, "bulk_import_orders", { csv: csvOf(120) });
    const [first, ...rest] = sent();
    await deliver([first]);
    expect(orders).toHaveLength(50);

    await change(first!.envelope.userId, first!.envelope.orgId);
    expect(await deliver(rest)).toEqual({ acked: 2, retried: 0 });
    expect(orders).toHaveLength(50);
    expect(ledger).toHaveLength(50);
    expect(imports[0]!.refused).toContain("no longer allowed");
  });

  it("writes nothing for another company's import id, or for someone who did not start it", async () => {
    const ali = await newUser();
    const bilal = await newUser();
    await tool(ali, "bulk_import_orders", { csv: csvOf(2) });
    await tool(bilal, "bulk_import_orders", { csv: csvOf(3) });
    const [a, b] = sent();
    // Bilal's own envelope, pointing at Ali's import.
    await deliver([{ ...b!, importId: a!.importId }]);
    // Ali's company and import, but Bilal's user id.
    await deliver([{ ...a!, envelope: { ...a!.envelope, userId: b!.envelope.userId } }]);
    expect(orders).toHaveLength(0);
    expect(ledger).toHaveLength(0);

    const peek = await tool(bilal, "get_import_status", { import_id: a!.importId });
    expect(peek.isError).toBe(true);
    expect(peek.content[0]!.text).toBe("No import with that id among your imports.");
  });

  it("retries when the database fails, and drops a message that is not ours", async () => {
    const me = await newUser();
    await tool(me, "bulk_import_orders", { csv: csvOf(2) });
    broken = true;
    expect(await deliver(sent())).toEqual({ acked: 0, retried: 1 });
    broken = false;
    expect(await deliver(sent())).toEqual({ acked: 1, retried: 0 });
    expect(orders).toHaveLength(2);
    expect(await deliver([{ hello: "world" }])).toEqual({ acked: 1, retried: 0 });
  });

  it("marks a dead-lettered batch's rows failed, so the import finishes", async () => {
    const me = await newUser();
    await tool(me, "bulk_import_orders", { csv: csvOf(60) });
    const [first, second] = sent();
    await deliver([first]);
    await deliver([second], `${QUEUE}-dlq`);
    const status = await tool(me, "get_import_status");
    expect(status.structuredContent).toMatchObject({ finished: true, rows_done: 50, rows_failed: 10 });
    expect(status.structuredContent.failures[0].reason).toBe(GAVE_UP);
    // A late copy of the original message changes nothing.
    await deliver([second]);
    expect(orders).toHaveLength(50);
  });
});

describe("reading the CSV", () => {
  it("handles quotes, commas inside quotes, Windows line ends, the Excel mark and blank lines", () => {
    expect(parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n\r\n1,2\r\n')).toEqual([["a", "b"], ["x, y", 'say "hi"'], ["1", "2"]]);
  });

  it("accepts the columns in any order, with an optional price", () => {
    const [row] = readImportCsv("Quantity,Customer,unit_price,Product,Order_Date\n3,City Mart,99.50,Rice,2026-01-02");
    expect(checkRow(row!, "2026-12-10")).toEqual({ ok: true, row: { n: 1, customer: "City Mart", product: "Rice", quantity: 3, orderDate: "2026-01-02", unitPrice: 99.5 } });
  });

  it("refuses a future date, a bad price and a file over the size limit", () => {
    const row = (date: string, price: string) => ({ n: 1, customer: "a", product: "b", quantity: "1", order_date: date, unit_price: price });
    expect(checkRow(row("2026-12-11", ""), "2026-12-10").ok).toBe(false);
    expect(checkRow(row("2026-01-01", "-5"), "2026-12-10").ok).toBe(false);
    expect(() => readImportCsv(`${HEADER}\n${"é".repeat(MAX_CSV_BYTES / 2)}`)).toThrow("larger than");
  });
});
