import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { describeDbError, ToolProblem, type Db, type Query } from "./db";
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
import { GROUPINGS, MAX_MONTHS, createOrder, findCustomersAndProducts, listOrders, salesSummary } from "./orders";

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

const NO_DATA =
  "Your company has no sales data yet. An admin can load the demo data into it with `npm run db:seed:mine` (see the step's NOTES.md).";

const isoDate = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, "Use YYYY-MM-DD, for example 2026-03-15.");
const dbId = z.number().int().positive().max(1_000_000_000);
const money = z.number();

// Built once per request (see index.ts): a brand new McpServer that only knows
// THIS caller's company, so nothing can leak between requests or companies.
export function createServer(
  db: Db,
  who: Identity,
  listMembers: () => Promise<Array<{ userId: string; name: string; email: string; role: string }>>,
  today: () => Date = () => new Date(),
): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-06", version: "1.0.0" });
  // Reading tools: change nothing, same answer on a retry, and never leave our own database.
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

  // Every database tool runs here: inside ONE forTenant transaction for the
  // caller's company (from the verified token), with one log line per call.
  // Lesson 19.10, gap 6: the log holds the company, tool, outcome and time,
  // never rows, SQL or the database's own error text (which can quote values).
  async function asCompany<T>(tool: string, work: (query: Query) => Promise<T>) {
    const started = Date.now();
    const log = (outcome: string) => console.log(JSON.stringify({ tool, org: who.orgId, outcome, ms: Date.now() - started }));
    try {
      const result = await db.forTenant(who.orgId, work);
      log("ok");
      return result;
    } catch (error) {
      if (error instanceof ToolProblem) {
        log("refused");
        return toolError(error.message);
      }
      const kind = describeDbError(error);
      log(`db_${kind}`);
      return toolError(
        kind === "timeout"
          ? "The sales database did not answer in time. It may be waking up. Try again in a few seconds."
          : "The sales database could not answer right now. Please try again in a minute; if it keeps failing, tell the user the data service is unavailable.",
      );
    }
  }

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
    async () => asCompany("describe_schema", async (query) => {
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
    async ({ question, period, month, limit }) => asCompany("answer_business_question", async (query) => {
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
    async ({ topic }) => asCompany("compare_designs", async (query) => {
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

  // ---- Step 06: production tools --------------------------------------------

  const orderRow = z.object({
    order_id: z.string(),
    order_date: z.string(),
    customer_id: z.number(),
    customer: z.string(),
    lines: z.number(),
    total: money,
  });
  server.registerTool(
    "list_orders",
    {
      title: "List orders, a page at a time",
      description:
        "Lists the signed-in user's company orders, newest first, one page at a time (default 20, at most 50). " +
        "Each order shows its number (SO-...), date, customer, number of lines and total in PKR. " +
        "Filter by date range (from and to are inclusive, YYYY-MM-DD), by customer_id or by product_id " +
        "(get ids from find_customers_and_products). If next_cursor is not null there are more orders: call again with " +
        "the SAME filters and cursor = next_cursor to get the next page. Do not fetch every page unless the user asks; " +
        "for totals use get_sales_summary instead.",
      inputSchema: z.object({
        from: isoDate.optional().describe("First order date to include, YYYY-MM-DD."),
        to: isoDate.optional().describe("Last order date to include, YYYY-MM-DD."),
        customer_id: dbId.optional().describe("Only this customer's orders. Get the id from find_customers_and_products."),
        product_id: dbId.optional().describe("Only orders that contain this product. Get the id from find_customers_and_products."),
        limit: z.number().int().min(1).max(50).default(20).describe("Orders per page, 1 to 50. Defaults to 20."),
        cursor: z.string().max(200).optional().describe("next_cursor from the previous page, to continue. Leave out for the first page."),
      }),
      outputSchema: z.object({
        orders: z.array(orderRow),
        next_cursor: z.string().nullable(),
        page_total: money,
        currency: z.string(),
      }),
      annotations: readOnly,
    },
    async ({ from, to, customer_id, product_id, limit, cursor }) =>
      asCompany("list_orders", async (query) => {
        if (from && to && from > to) throw new ToolProblem("'from' is after 'to'. Swap them or widen the range.");
        const filters = { from, to, customerId: customer_id, productId: product_id };
        const { orders, nextCursor, pageTotal } = await listOrders(query, who.orgId, filters, limit, cursor);
        if (orders.length === 0 && !cursor && !(await hasSalesData(query, who.orgId))) return toolError(NO_DATA);
        const lines = orders.map((o) => `${o.order_id} | ${o.order_date} | ${o.customer} (#${o.customer_id}) | ${o.lines} lines | ${o.total} ${CURRENCY}`);
        const text =
          (orders.length ? lines.join("\n") : "No orders match these filters.") +
          `\nPage total: ${pageTotal} ${CURRENCY}. ` +
          // The cursor is printed here too: some clients give the model only this
          // text, not structuredContent, and without the value it can't page.
          (nextCursor ? `More orders: call list_orders again with the same filters and cursor = "${nextCursor}".` : "This is the last page.");
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { orders, next_cursor: nextCursor, page_total: pageTotal, currency: CURRENCY },
        };
      }),
  );

  const summaryRow = z.object({
    label: z.string(),
    id: z.number().nullable(),
    orders: z.number().nullable(),
    units: z.number(),
    revenue: money,
  });
  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Totals of the signed-in user's company sales for a period, grouped by month, product or customer: " +
        "orders, units and revenue (PKR) per group. For product and customer it returns the top groups by revenue " +
        `(default 10, at most 25) plus ONE 'everything else' row, and always the grand total, so the rows add up. ` +
        `Month grouping returns up to ${MAX_MONTHS} months in calendar order. ` +
        "Choose the period from the user's words ('last month' -> last_month); use 'month' (YYYY-MM) for one specific month. " +
        "Product and customer rows include their id, for list_orders filters.",
      inputSchema: z.object({
        group_by: z.enum(GROUPINGS).describe("How to group the totals: month, product or customer."),
        period: z.enum(PERIODS).default("last_12_months").describe("Which dates to include, counted from today. Defaults to last_12_months."),
        month: z
          .string()
          .regex(/^20\d\d-(0[1-9]|1[0-2])$/, "Use YYYY-MM, for example 2026-03.")
          .optional()
          .describe("A specific calendar month as YYYY-MM. When given, it replaces period."),
        top: z.number().int().min(1).max(25).default(10).describe("For product or customer: how many groups to show before 'everything else'. 1 to 25, default 10."),
      }),
      outputSchema: z.object({
        group_by: z.string(),
        period: z.object({ label: z.string(), from: z.string(), to: z.string() }),
        currency: z.string(),
        rows: z.array(summaryRow),
        totals: z.object({ orders: z.number(), units: z.number(), revenue: money }),
      }),
      annotations: readOnly,
    },
    async ({ group_by, period, month, top }) =>
      asCompany("get_sales_summary", async (query) => {
        const range = resolvePeriod(period, month, today());
        const { rows, totals } = await salesSummary(query, who.orgId, group_by, range, top);
        if (rows.length === 0 && !(await hasSalesData(query, who.orgId))) return toolError(NO_DATA);
        const text =
          `Sales by ${group_by} for ${range.label} (${range.from} to before ${range.to}), money in ${CURRENCY}:\n` +
          (rows.length ? rows.map((r) => `${r.label}${r.id ? ` (#${r.id})` : ""}: ${r.orders ?? "-"} orders, ${r.units} units, ${r.revenue}`).join("\n") : "(no sales in this period)") +
          `\nTotal: ${totals.orders} orders, ${totals.units} units, ${totals.revenue} ${CURRENCY}.`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { group_by, period: range, currency: CURRENCY, rows, totals },
        };
      }),
  );

  server.registerTool(
    "find_customers_and_products",
    {
      title: "Find customers and products by name",
      description:
        "Looks up the signed-in user's company customers (by name, email or city) and products (by name or category) " +
        "that contain the given text, at most 10 of each, with their ids. Use it to turn names the user says " +
        "('Khyber Wholesale', 'basmati') into the ids that list_orders and create_order need. " +
        "Products include today's list price in PKR.",
      inputSchema: z.object({
        text: z.string().trim().min(2).max(60).describe("Part of a name, email, city or category, at least 2 characters."),
      }),
      outputSchema: z.object({ customers: z.array(row), products: z.array(row) }),
      annotations: readOnly,
    },
    async ({ text }) =>
      asCompany("find_customers_and_products", async (query) => {
        const { customers, products } = await findCustomersAndProducts(query, who.orgId, text);
        const out =
          `Customers matching "${text}":\n${asText(customers)}\n\nProducts matching "${text}" (price in ${CURRENCY}):\n${asText(products)}`;
        return { content: [{ type: "text" as const, text: out }], structuredContent: { customers: asRows(customers), products: asRows(products) } };
      }),
  );

  server.registerTool(
    "create_order",
    {
      title: "Create a sales order",
      description:
        "Records a NEW sales order for the signed-in user's company: one customer and 1 to 50 lines of product and quantity. " +
        "Prices are not given: each line is charged the product's current list price, which is saved on the order. " +
        "The order gets the company's next order number (SO-...) and today's date unless order_date is given (never in the future). " +
        "Get customer_id and product_id from find_customers_and_products first, and confirm the order with the user before calling. " +
        "Calling it twice creates TWO orders. It either saves the whole order or nothing.",
      inputSchema: z.object({
        customer_id: dbId.describe("The customer who is buying. From find_customers_and_products."),
        lines: z
          .array(
            z.object({
              product_id: dbId.describe("The product. From find_customers_and_products."),
              quantity: z.number().int().min(1).max(10_000).describe("How many units, 1 to 10,000."),
            }),
          )
          .min(1)
          .max(50)
          .refine((ls) => new Set(ls.map((l) => l.product_id)).size === ls.length, {
            message: "Each product may appear only once; add the quantities together instead.",
          })
          .describe("The order lines, 1 to 50, each product at most once."),
        order_date: isoDate.optional().describe("The order date, YYYY-MM-DD. Defaults to today. Never in the future."),
      }),
      outputSchema: z.object({
        order_id: z.string(),
        order_date: z.string(),
        customer_id: z.number(),
        customer: z.string(),
        lines: z.array(
          z.object({ line_no: z.number(), product_id: z.number(), product: z.string(), quantity: z.number(), unit_price: money, line_total: money }),
        ),
        total: money,
        currency: z.string(),
      }),
      // It ADDS a row (not read-only) but never changes or deletes anything that
      // was there (not destructive). A retry adds a second order (not idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer_id, lines, order_date }) =>
      asCompany("create_order", async (query) => {
        const todayIso = today().toISOString().slice(0, 10);
        const date = order_date ?? todayIso;
        if (date > todayIso) throw new ToolProblem(`order_date ${date} is in the future. Use today (${todayIso}) or an earlier date.`);
        if (date < "2000-01-01") throw new ToolProblem("order_date must be in the year 2000 or later.");
        const order = await createOrder(query, who.orgId, who.userId, {
          customerId: customer_id,
          orderDate: date,
          lines: lines.map((l) => ({ productId: l.product_id, quantity: l.quantity })),
        });
        const text =
          `Created ${order.order_id} on ${order.order_date} for ${order.customer} (#${order.customer_id}):\n` +
          order.lines.map((l) => `${l.line_no}. ${l.product} x ${l.quantity} at ${l.unit_price} = ${l.line_total}`).join("\n") +
          `\nTotal: ${order.total} ${CURRENCY}.`;
        return { content: [{ type: "text" as const, text }], structuredContent: { ...order, currency: CURRENCY } };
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
