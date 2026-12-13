import { tenantDb, type Row } from "../src/db";
import type { Databases } from "../src/router";

// The Worker tests run inside workerd, which cannot reach a real Postgres. So
// here the database is a FAKE that records every statement and its parameters
// and answers with rows the test chose. It goes through the REAL forTenant
// (src/db.ts), so the tests see exactly what a real connection would get:
// BEGIN, set_config(company, true), the tool's queries, then COMMIT or ROLLBACK.
// The SQL itself, and row-level security, are tested against a real Postgres
// in test/sql/.
export interface Call {
  text: string;
  params: unknown[];
  conn?: number; // which connection ran it (1, 2, ...): a transaction lives on ONE connection
  db?: string; // which database: "shared" or a dedicated binding name
}

export const TEST_PLAN: Row = { plan: "team", title: "Team", price_cents: 9900, monthly_calls: 1_000_000, monthly_reports: 1_000_000, monthly_import_rows: 1_000_000, status: "active" };

export const fake = {
  calls: [] as Call[],
  // Queue messages the Worker sent (step 12).
  sent: [] as unknown[],
  // Report Workflow runs the Worker started, and events it sent them (step 13).
  runs: [] as { id: string; params: unknown }[],
  events: [] as { id: string; event: unknown }[],
  sendFails: false,
  // Step 16: the audit rows (src/audit.ts) the Worker wrote.
  audit: [] as import("../src/audit").AuditEntry[],
  // Step 15: the wake-ups sent to the events queue, and webhook calls made.
  wakes: [] as unknown[],
  eventQueueFails: false,
  webhooks: [] as { url: string; headers: Record<string, string>; body: string }[],
  // How the fake webhook endpoint answers (a test changes it).
  webhookAnswer: (_url: string, body: string): { status: number; text?: string } => {
    const challenge = (JSON.parse(body) as { challenge?: string }).challenge;
    return { status: 200, text: JSON.stringify({ challenge }) };
  },
  send: async (url: string, init: RequestInit): Promise<Response> => {
    const body = String(init.body ?? "");
    fake.webhooks.push({ url, headers: Object.fromEntries(new Headers(init.headers).entries()), body });
    const answer = fake.webhookAnswer(url, body);
    return new Response(answer.text ?? "", { status: answer.status });
  },
  // How many connections were opened and given back (each tool call = one).
  opened: 0,
  released: 0,
  // Rows to answer with; by default every query returns no rows, and the
  // "does this company have data?" check says yes.
  respond: (_text: string, _params: unknown[], _db?: string): Row[] => [],
  // The `tenants` row each database holds for a company. None = shared tier.
  tenant: (_orgId: string, _db: string): Row[] => [],
  // Step 20: the company's plan row. Default: limits so large that older tests
  // never meet one; billing tests set their own.
  plan: (_orgId: string): Row[] => [TEST_PLAN],
  // The company_settings row of a company. None = the defaults.
  settings: (_orgId: string): Row[] => [],
  // The company_playbook row of a company. None = an empty playbook.
  playbook: (_orgId: string): Row[] => [],
  reset() {
    this.playbook = () => [];
    this.plan = () => [TEST_PLAN];
    this.settings = () => [];
    this.tenant = () => [];
    this.calls = [];
    this.sent = [];
    this.runs = [];
    this.events = [];
    this.sendFails = false;
    this.audit = [];
    this.wakes = [];
    this.eventQueueFails = false;
    this.webhooks = [];
    this.webhookAnswer = (_url, body) => {
      const parsed = JSON.parse(body) as { challenge?: string; type?: string };
      return parsed.type === "verification" ? { status: 200, text: JSON.stringify({ challenge: parsed.challenge }) } : { status: 200 };
    };
    this.opened = 0;
    this.released = 0;
    this.respond = (text) => (text.includes("AS has") ? [{ has: true }] : []);
  },
  // Only the tools' own queries, without BEGIN/set_config/COMMIT/ROLLBACK and
  // without the lookups of the company's tier and settings.
  toolQueries() {
    return this.calls.filter((c) => !/^(BEGIN|COMMIT|ROLLBACK)$/.test(c.text) && !c.text.includes("set_config(") && !c.text.includes("FROM tenants") && !c.text.includes("FROM plans p") && !/FROM company_settings/.test(c.text));
  },
  // The statements of the LAST transaction (the tool's; the router's came first).
  lastTransaction() {
    const last = this.calls.at(-1)?.conn;
    return this.calls.filter((c) => c.conn === last);
  },
};
fake.reset();

// Two fake databases, so the tests can see WHERE a company's queries went: the
// shared one and the enterprise company's dedicated one.
const recording = (name: string) =>
  tenantDb(async () => {
    const conn = ++fake.opened;
    return {
      conn: {
        async query(text: string, params: unknown[] = []) {
          fake.calls.push({ text, params, conn, db: name });
          if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text) || text.includes("set_config(")) return { rows: [] };
          // The router's own lookup is answered separately, so a test that makes
          // a TOOL's queries fail doesn't also break routing (and vice versa).
          if (text.includes("FROM plans p")) return { rows: fake.plan(params[0] as string) };
          if (text.includes("FROM tenants")) return { rows: fake.tenant(params[0] as string, name) };
          if (/^\s*SELECT currency[\s\S]*FROM company_settings/.test(text)) return { rows: fake.settings(params[0] as string) };
          if (/^\s*SELECT monthly_revenue_target[\s\S]*FROM company_playbook/.test(text)) return { rows: fake.playbook(params[0] as string) };
          return { rows: fake.respond(text, params, name) };
        },
      },
      release: async () => {
        fake.released++;
      },
    };
  });

export const fakeDb = recording("shared");
export const fakeDatabases: Databases = { shared: fakeDb, dedicated: { HYPERDRIVE_ENTERPRISE: recording("HYPERDRIVE_ENTERPRISE") } };
