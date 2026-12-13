import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ToolProblem, type Db } from "./db";
import { toolError, toolHelpers } from "./tool-helpers";
import type { Members } from "./members";
import type { SettingsStore } from "./settings";
import type { TenantContext } from "./tenant";
import {
  COMPARISONS,
  COMPARISON_NAMES,
  PERIODS,
  QUESTIONS,
  QUESTION_NAMES,
  answerQuestion,
  compareDesigns,
  describeSchema,
  hasSalesData,
  resolvePeriod,
} from "./sales";
import { GROUPINGS, MAX_MONTHS, NO_SUCH_ORDER, ORDER_NUMBER, createOrder, findCustomersAndProducts, getOrder, listOrders, salesSummary } from "./orders";
import { registerCompanyTools } from "./company-tools";
import { registerDashboardTools } from "./dashboard-tools";
import { registerPlaybookTools } from "./playbook-tools";
import { registerDraftTools } from "./draft-tools";
import { registerImportTools, type ImportQueue } from "./import-tools";
import { registerReportTools, type ReportRuns } from "./report-tools";
import { registerTasks } from "./tasks";
import { registerEvents, wakeEvents, type EventServices } from "./event-tools";
import { limitWrites } from "./rate-limit";
import { guardTools } from "./guard";
import type { Billing } from "./billing";
import { registerBillingTools } from "./billing-tools";
import { meterTools } from "./meter";
import type { AuditSink } from "./audit";
import type { Confirmations } from "./confirm";
import type { UserStateStub } from "./user-state";
import { registerSkills } from "./skills";
import { registerSearchTools } from "./search-tools";
import type { Embedder } from "./embeddings";
import { registerOrderResource } from "./order-resource";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_URI, registerWidgets } from "./widgets";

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

// What a request's server needs besides the database, each already bound to the
// caller's company.
export interface Services {
  members: Members;
  settings: SettingsStore;
  // Turns text into vectors for search by meaning (Workers AI in production, an offline one in tests).
  embedder: Embedder;
  // The caller's own Durable Object (draft order and rate limit), named from
  // their verified company and user (step 11).
  userState: UserStateStub;
  // Where bulk_import_orders puts its rows (step 12).
  imports: ImportQueue;
  // The report Workflow: start a run, look one up, send it an event (step 13),
  // stop it (step 14, cancelling a task).
  reports: ReportRuns;
  // Step 15: the events queue, the company's subscriptions and how webhooks are called.
  events: EventServices;
  // Step 16: where audit rows go, how to run work after the answer is sent, and
  // the sealed confirmations destructive tools ask for.
  audit: AuditSink;
  waitUntil: (work: Promise<unknown>) => void;
  confirm: Confirmations;
  // Step 20: this company's plan and usage (checked on every tool call).
  billing: Billing;
}

// Built once per request (see index.ts): a brand new McpServer that only knows
// THIS caller's company, so nothing can leak between requests or companies.
// `db` is the company's own database, chosen by the router; the tools can't
// tell whether it is the shared one or a dedicated one.
export function createServer(db: Db, who: TenantContext, services: Services, today: () => Date = () => new Date()): McpServer {
  // Step 16: a retried confirmation comes back with a requestState. It is
  // attacker-controlled input, so every one is verified (signature, expiry, bound
  // to this company and user) before any tool code sees it.
  const server = new McpServer({ name: "learn-mcp-step-20", version: "1.0.0" }, {
    requestState: { verify: services.confirm.verify },
    // Some apps load tools by searching, and may find a single-number tool before the
    // dashboard. These lines reach the model up front, so overview questions go to it.
    instructions:
      "Sales tools for the signed-in user's company. For an OVERVIEW or performance question (how did we do, how are we doing, " +
      "are we on target, results for a month, quarter or year, or a forecast) call show_dashboard, even if another tool could give some of the numbers. " +
      "Use get_sales_summary only for one grouped list or chart, such as top customers or revenue by month. " +
      "Each company has a plan with monthly limits: after a 'Plan limit' message do not retry, tell the user what it says; get_my_plan shows usage.",
  });
  // Reading tools: change nothing, same answer on a retry, and never leave our own database.
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

  const helpers = toolHelpers(db, who);
  const { asCompany } = helpers;
  // All three wrappers must come before any registerTool call. Order matters: the
  // audit/scope guard (step 16) is installed first, so it ends up OUTSIDE the
  // plan check (step 20) and the write limiter (step 11), and the audit log also
  // sees "over_limit" and "rate_limited".
  guardTools(server, who, services.audit, services.waitUntil);
  meterTools(server, services.billing, helpers.logger);
  limitWrites(server, services.userState, helpers.logger);

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Returns the design of the sales database: the tables (customers, categories, products, orders, order_items), " +
        "their columns and types, and their keys and rules (primary keys, foreign keys, unique and check constraints). " +
        "Use it when the user asks how the data is organised, what a table or column means, how tables relate, or to draw an ER diagram. " +
        "It returns the design only, not any sales rows; use get_sales_summary or answer_business_question for numbers. " +
        "Not for questions about the old spreadsheet, or why it gave wrong or conflicting answers: use compare_designs for those.",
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
        "For revenue by month, the top or best-selling products, or the top or best customers, use get_sales_summary instead: " +
        "it gives the same numbers AND shows a chart. Use this tool for the other questions. " +
        `Pick the question that matches what the user asked: ${questionList}. ` +
        "Choose the period from the user's words ('last month' -> last_month); use 'month' (YYYY-MM) for a specific month. " +
        "Money is in the company's own currency. " +
        "If no question fits, say so instead of guessing; this tool cannot run custom queries.",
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
      const { currency, fiscal_year_start_month } = await services.settings.get(query);
      const range = resolvePeriod(period, month, today(), fiscal_year_start_month);
      const rows = await answerQuestion(query, who.orgId, question, range, limit);
      if (rows.length === 0 && !(await hasSalesData(query, who.orgId))) return toolError(NO_DATA);
      const header = `${question} for ${range.label} (${range.from} to before ${range.to}), money in ${currency}:`;
      return {
        content: [{ type: "text" as const, text: `${header}\n${asText(rows)}` }],
        structuredContent: { question, period: range, currency, rows: asRows(rows) },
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
  registerAppTool(
    server,
    "list_orders",
    {
      _meta: { ui: { resourceUri: WIDGET_URI.ordersTable } },
      title: "List orders, a page at a time",
      description:
        "Lists the signed-in user's company orders, newest first, one page at a time (default 20, at most 50). " +
        "Each order shows its number (SO-...), date, customer, number of lines and total in the company's currency. " +
        "Filter by date range (from and to are inclusive, YYYY-MM-DD), by customer_id or by product_id " +
        "(get ids from find_customers_and_products). If next_cursor is not null there are more orders: call again with " +
        "the SAME filters and cursor = next_cursor to get the next page. Do not fetch every page unless the user asks; " +
        "for totals use get_sales_summary instead. " +
        "In apps that can show screens this opens an interactive ORDERS TABLE (paging and each order's lines are inside it); " +
        "use it whenever the user wants to see, browse or list orders. Elsewhere the same data comes back as text.",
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
        const { currency } = await services.settings.get(query);
        const filters = { from, to, customerId: customer_id, productId: product_id };
        const { orders, nextCursor, pageTotal } = await listOrders(query, who.orgId, filters, limit, cursor);
        if (orders.length === 0 && !cursor && !(await hasSalesData(query, who.orgId))) return toolError(NO_DATA);
        const lines = orders.map((o) => `${o.order_id} | ${o.order_date} | ${o.customer} (#${o.customer_id}) | ${o.lines} lines | ${o.total} ${currency}`);
        const text =
          (orders.length ? lines.join("\n") : "No orders match these filters.") +
          `\nPage total: ${pageTotal} ${currency}. ` +
          // The cursor is printed here too: some clients give the model only this
          // text, not structuredContent, and without the value it can't page.
          (nextCursor ? `More orders: call list_orders again with the same filters and cursor = "${nextCursor}".` : "This is the last page.");
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { orders, next_cursor: nextCursor, page_total: pageTotal, currency },
        };
      }),
  );

  // The order resource, as a tool: many chat apps can't open a resource template
  // from a conversation. It takes only the order number; the token decides whose.
  server.registerTool(
    "get_order",
    {
      title: "Open one order",
      description:
        "Shows one sales order of the signed-in user's company with all its lines, by its order number (for example SO-0042). " +
        "Use it when the user asks about a specific order. It only ever looks in the user's own company: " +
        "a number that does not exist there is answered with 'not found'. To browse or search orders use list_orders.",
      inputSchema: z.object({
        order_number: z.string().regex(ORDER_NUMBER, "An order number looks like SO-0042.").describe("The order number, for example SO-0042."),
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
      annotations: readOnly,
    },
    async ({ order_number }) =>
      asCompany("get_order", async (query) => {
        const order = await getOrder(query, who.orgId, order_number);
        if (!order) throw new ToolProblem(NO_SUCH_ORDER);
        const { currency } = await services.settings.get(query);
        const lines = order.lines.map((l) => `${l.line_no}. ${l.product}: ${l.quantity} x ${l.unit_price} = ${l.line_total} ${currency}`);
        return {
          content: [{ type: "text" as const, text: `${order.order_id} | ${order.order_date} | ${order.customer}\n${lines.join("\n")}\nTotal: ${order.total} ${currency}` }],
          structuredContent: { ...order, currency },
        };
      }),
  );

  const summaryRow = z.object({
    label: z.string(),
    id: z.number().nullable(),
    orders: z.number().nullable(),
    units: z.number(),
    revenue: money,
    below_threshold: z.boolean().optional(),
  });
  registerAppTool(
    server,
    "get_sales_summary",
    {
      _meta: { ui: { resourceUri: WIDGET_URI.salesChart } },
      title: "Summarize sales",
      description:
        "Totals of the signed-in user's company sales for a period, grouped by month, product or customer: " +
        "orders, units and revenue (in the company's currency) per group. " +
        "If the company has set a sales threshold, groups with less revenue are marked below_threshold. For product and customer it returns the top groups by revenue " +
        `(default 10, at most 25) plus ONE 'everything else' row, and always the grand total, so the rows add up. ` +
        `Month grouping returns up to ${MAX_MONTHS} months in calendar order. ` +
        "Choose the period from the user's words ('last month' -> last_month); use 'month' (YYYY-MM) for one specific month. " +
        "Product and customer rows include their id, for list_orders filters. " +
        "In apps that can show screens this opens a SALES CHART with the numbers behind it. It is the first choice for ONE " +
        "grouped total: revenue by month, top or best-selling products, or top or best customers, even when the user does not ask for a chart. " +
        "For an overview ('how did we do', 'how are we doing', 'are we on target') or several things at once, use show_dashboard instead. " +
        "Elsewhere the same numbers come back as text.",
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
        const { currency, fiscal_year_start_month, sales_threshold } = await services.settings.get(query);
        const range = resolvePeriod(period, month, today(), fiscal_year_start_month);
        const summary = await salesSummary(query, who.orgId, group_by, range, top);
        const { totals } = summary;
        // "everything else" has no id and no order count: it is not one group.
        const rows = summary.rows.map((r) => (sales_threshold > 0 && r.orders !== null ? { ...r, below_threshold: r.revenue < sales_threshold } : r));
        if (rows.length === 0 && !(await hasSalesData(query, who.orgId))) return toolError(NO_DATA);
        const text =
          `Sales by ${group_by} for ${range.label} (${range.from} to before ${range.to}), money in ${currency}:\n` +
          (rows.length ? rows.map((r) => `${r.label}${r.id ? ` (#${r.id})` : ""}: ${r.orders ?? "-"} orders, ${r.units} units, ${r.revenue}${"below_threshold" in r && r.below_threshold ? ` (below the threshold of ${sales_threshold})` : ""}`).join("\n") : "(no sales in this period)") +
          `\nTotal: ${totals.orders} orders, ${totals.units} units, ${totals.revenue} ${currency}.`;
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { group_by, period: range, currency, rows, totals },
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
        "Products include today's list price in the company's currency.",
      inputSchema: z.object({
        text: z.string().trim().min(2).max(60).describe("Part of a name, email, city or category, at least 2 characters."),
      }),
      outputSchema: z.object({ customers: z.array(row), products: z.array(row) }),
      annotations: readOnly,
    },
    async ({ text }) =>
      asCompany("find_customers_and_products", async (query) => {
        const { currency } = await services.settings.get(query);
        const { customers, products } = await findCustomersAndProducts(query, who.orgId, text);
        const out =
          `Customers matching "${text}":\n${asText(customers)}\n\nProducts matching "${text}" (price in ${currency}):\n${asText(products)}`;
        return { content: [{ type: "text" as const, text: out }], structuredContent: { customers: asRows(customers), products: asRows(products) } };
      }),
  );

  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the new order form",
      description:
        "Opens an interactive FORM for entering a NEW sales order: the user searches for the customer and products, sets quantities and clicks 'Create order' themselves. " +
        "This tool creates nothing; the order exists only after the user clicks the button in the form. " +
        "Use it when the user wants to enter, place or record an order and has not given every detail: open it straight away, without first asking who it is for or what is on it, because the form is where they fill that in. " +
        "If the user already gave the customer, products and quantities, confirm them and call create_order instead. " +
        "In apps that cannot show screens, use find_customers_and_products and create_order.",
      inputSchema: z.object({}),
      outputSchema: z.object({ form: z.enum(["order"]) }),
      annotations: readOnly,
      _meta: { ui: { resourceUri: WIDGET_URI.orderForm } },
    },
    async () => ({
      content: [{ type: "text" as const, text: "The new order form is open. Nothing has been created yet: the user fills it in and clicks Create order." }],
      structuredContent: { form: "order" as const },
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
        "Calling it twice creates TWO orders. It either saves the whole order or nothing. " +
        "Use it when the whole order is known at once; to collect an order over several messages use add_to_draft and submit_draft. " +
        "The company has a daily limit on new orders.",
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
    async ({ customer_id, lines, order_date }) => {
      const result = await asCompany("create_order", async (query) => {
        const todayIso = today().toISOString().slice(0, 10);
        const date = order_date ?? todayIso;
        if (date > todayIso) throw new ToolProblem(`order_date ${date} is in the future. Use today (${todayIso}) or an earlier date.`);
        if (date < "2000-01-01") throw new ToolProblem("order_date must be in the year 2000 or later.");
        const { currency } = await services.settings.get(query);
        const order = await createOrder(query, who.orgId, who.userId, {
          customerId: customer_id,
          orderDate: date,
          lines: lines.map((l) => ({ productId: l.product_id, quantity: l.quantity })),
        });
        const text =
          `Created ${order.order_id} on ${order.order_date} for ${order.customer} (#${order.customer_id}):\n` +
          order.lines.map((l) => `${l.line_no}. ${l.product} x ${l.quantity} at ${l.unit_price} = ${l.line_total}`).join("\n") +
          `\nTotal: ${order.total} ${currency}.`;
        return { content: [{ type: "text" as const, text }], structuredContent: { ...order, currency } };
      });
      // Step 15: the order and its events are committed now: wake the delivery.
      if (!("isError" in result)) await wakeEvents(services.events, who, helpers.logger("create_order"));
      return result;
    },
  );

  // ---- Step 19: the dashboard, composed from an approved library of views ------
  registerDashboardTools(server, db, who, services, helpers, today);

  // ---- Step 07: the company itself, and one order as a resource ---------------
  registerCompanyTools(server, db, who, services, helpers);
  registerOrderResource(server, db, who, services.settings, helpers.logger);
  // ---- Step 09: the screens (MCP Apps widgets) --------------------------------
  registerWidgets(server);

  // ---- Step 08: search by meaning --------------------------------------------
  registerSearchTools(server, db, who, services, helpers);

  // ---- Step 10: the company playbook, and Skills over MCP ----------------------
  registerPlaybookTools(server, db, who, helpers, services);
  registerSkills(server, db, who, helpers);

  // ---- Step 11: the draft order, kept in the user's Durable Object -------------
  registerDraftTools(server, db, who, services, helpers, today);

  // ---- Step 12: bulk imports on a queue ---------------------------------------
  registerImportTools(server, db, who, services, helpers);

  // ---- Step 13: year-end reports as a durable Workflow --------------------------
  registerReportTools(server, db, who, services, helpers, today);

  // ---- Step 14: the same reports as MCP tasks (tasks/get, update, cancel) ------
  registerTasks(server, db, who, services, helpers);

  // ---- Step 15: business events (events/list, poll, subscribe) and list_recent_events ----
  registerEvents(server, db, who, services, helpers);

  // ---- Step 20: the plan, usage and upgrading ----------------------------------
  registerBillingTools(server, services.billing, services.confirm, helpers);

  return server;
}
