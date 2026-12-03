import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Query } from "./db";
import type { Identity } from "./tenant";
import {
  COMPARISONS,
  COMPARISON_NAMES,
  CURRENCY,
  PERIODS,
  QUESTIONS,
  QUESTION_NAMES,
  answerQuestion,
  compareDesigns,
  describeSchema,
  hasSalesData,
  resolvePeriod,
} from "./sales";

// A tool error the model can act on: it says what failed and what to do next.
const toolError = (text: string) => ({ isError: true as const, content: [{ type: "text" as const, text }] });

// A result row: column name -> a text or a number. Small and flat, so it is
// easy for the model to read and cheap for its context. We describe it as a
// plain "object with any properties" on purpose: fancier JSON Schema (record
// key patterns, ["string","null"] type lists) is not understood by every client,
// and ChatGPT refused to load the tools when we used it.
const row = z.looseObject({});
const asRows = (rows: Record<string, unknown>[]) => rows;

// Rows as a small text table for hosts that only show text.
const asText = (rows: Record<string, unknown>[]) =>
  rows.length ? rows.map((r) => Object.entries(r).map(([k, v]) => `${k}: ${v ?? "-"}`).join(" | ")).join("\n") : "(no rows)";

// If Neon is down or a query fails, the model gets a short message it can act
// on, and the details (which may include the host name) go only to our logs.
async function guarded<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    console.error("sales database error", error);
    return toolError("The sales database could not answer right now. Please try again in a minute; if it keeps failing, tell the user the data service is unavailable.");
  }
}

const NO_DATA =
  "Your company has no sales data yet. An admin can load the demo data into it with `npm run db:seed:mine` (see the step's NOTES.md).";

// Built once per request (see index.ts): a brand new McpServer that only knows
// THIS caller's company, so nothing can leak between requests or companies.
export function createServer(
  query: Query,
  who: Identity,
  listMembers: () => Promise<Array<{ userId: string; name: string; email: string; role: string }>>,
  today: () => Date = () => new Date(),
): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });
  // Every tool here only reads, never changes anything, and never leaves our own database.
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Returns the design of the sales database: the tables (customers, categories, products, orders, order_items), " +
        "their columns and types, and their keys and rules (primary keys, foreign keys, unique and check constraints). " +
        "Use it when the user asks how the data is organised, what a table or column means, how tables relate, or to draw an ER diagram. " +
        "It returns the design only, not any sales rows; use answer_business_question for numbers.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            description: z.string(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean(), description: z.string().optional() })),
            constraints: z.array(z.object({ kind: z.enum(["primary key", "foreign key", "unique", "check"]), definition: z.string() })),
          }),
        ),
      }),
      annotations: readOnly,
    },
    async () => guarded(async () => {
      // A missing description is simply left out (no nulls in the schema).
      const tables = (await describeSchema(query)).map((t) => ({
        ...t,
        columns: t.columns.map((c) => ({ ...c, description: c.description ?? undefined })),
      }));
      const text = tables
        .map(
          (t) =>
            `${t.table}: ${t.description}\n  columns: ${t.columns.map((c) => `${c.name} ${c.type}${c.nullable ? "" : " not null"}`).join(", ")}\n` +
            t.constraints.map((c) => `  ${c.kind}: ${c.definition}`).join("\n"),
        )
        .join("\n\n");
      return { content: [{ type: "text" as const, text }], structuredContent: { tables } };
    }),
  );

  const questionList = QUESTION_NAMES.map((q) => `${q} (${QUESTIONS[q].summary})`).join("; ");
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers ONE named business question from the signed-in user's own company sales data, using a fixed, reviewed query. " +
        `Pick the question that matches what the user asked: ${questionList}. ` +
        "Choose the period from the user's words ('last month' -> last_month); use 'month' (YYYY-MM) for a specific month. " +
        `Money is in ${CURRENCY}. If no question fits, say so instead of guessing; this tool cannot run custom queries.`,
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which question to answer. One of the names listed in the tool description."),
        period: z
          .enum(PERIODS)
          .default("last_12_months")
          .describe("Which dates to include, counted from today. 'last_month' is the previous calendar month. Defaults to last_12_months."),
        month: z
          .string()
          .regex(/^20\d\d-(0[1-9]|1[0-2])$/, "Use YYYY-MM, for example 2026-03.")
          .optional()
          .describe("A specific calendar month as YYYY-MM, e.g. '2026-03'. When given, it replaces period."),
        limit: z.number().int().min(1).max(20).default(5).describe("For ranked lists (top_products, best_customers...): how many rows, 1 to 20. Defaults to 5."),
      }),
      outputSchema: z.object({
        question: z.string(),
        period: z.object({ label: z.string(), from: z.string(), to: z.string() }),
        currency: z.string(),
        rows: z.array(row),
      }),
      annotations: readOnly,
    },
    async ({ question, period, month, limit }) => guarded(async () => {
      const range = resolvePeriod(period, month, today());
      const rows = await answerQuestion(query, who.orgId, question, range, limit);
      if (rows.length === 0 && !(await hasSalesData(query, who.orgId))) return toolError(NO_DATA);
      const header = `${question} for ${range.label} (${range.from} to before ${range.to}), money in ${CURRENCY}:`;
      return {
        content: [{ type: "text" as const, text: `${header}\n${asText(rows)}` }],
        structuredContent: { question, period: range, currency: CURRENCY, rows: asRows(rows) },
      };
    }),
  );

  const comparisonList = COMPARISON_NAMES.map((c) => `${c} (${COMPARISONS[c].summary})`).join("; ");
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the old spreadsheet with the database",
      description:
        "Runs the same question against the company's ORIGINAL flat spreadsheet (one row per order line, everything repeated) " +
        "and against the normalized database tables, and returns both answers plus an explanation of the anomaly. " +
        "The old spreadsheet IS available: it is stored in the database and this tool reads it, so never say you cannot see it. " +
        "Use it whenever the user asks about the old spreadsheet, why it gave wrong or conflicting answers (for example a customer with two cities, or a product with two spellings), " +
        `or wants to see why normalization matters. Topics: ${comparisonList}.`,
      inputSchema: z.object({
        topic: z.enum(COMPARISON_NAMES).describe("Which comparison to run. One of the topics listed in the tool description."),
      }),
      outputSchema: z.object({
        topic: z.string(),
        flatSpreadsheet: z.array(row),
        normalizedTables: z.array(row),
        explanation: z.string(),
      }),
      annotations: readOnly,
    },
    async ({ topic }) => guarded(async () => {
      const { flat, normalized, why } = await compareDesigns(query, who.orgId, topic);
      if (flat.length === 0 && normalized.length === 0 && !(await hasSalesData(query, who.orgId))) return toolError(NO_DATA);
      const text =
        `Flat spreadsheet:\n${asText(flat)}\n\nNormalized tables:\n${asText(normalized)}\n\nWhy: ${why}`;
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { topic, flatSpreadsheet: asRows(flat), normalizedTables: asRows(normalized), explanation: why },
      };
    }),
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Admin only. Lists the people in the caller's own company with their role (admin or member). " +
        "Use it when an admin asks who has access. Members get a 403 error.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ userId: z.string(), name: z.string(), email: z.string(), role: z.string() })),
      }),
      annotations: readOnly,
    },
    async () => {
      // The role was read from the database for THIS request (see index.ts).
      if (who.role !== "admin") {
        return toolError("403 Forbidden: only company admins can list members. Ask an admin of your company.");
      }
      const members = await listMembers();
      return {
        content: [{ type: "text", text: members.map((m) => `${m.name} <${m.email}>: ${m.role}`).join("\n") }],
        structuredContent: { members },
      };
    },
  );

  return server;
}
