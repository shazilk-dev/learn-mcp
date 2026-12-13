import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { toolError } from "./tool-helpers";
import type { Db } from "./db";
import { MAX_VIEWS, SALES_VIEWS, VIEWS, VIEW_GUIDE, panelText, readTotals, salesPanel, type Panel, type Totals, type ViewName } from "./dashboard";
import { describeDraft } from "./draft-tools";
import type { DraftState } from "./draft-rules";
import { importStatus } from "./imports";
import { readPlaybook } from "./playbook";
import { withLiveStatus } from "./report-actions";
import { describePeriod, findReport, type ReportRow } from "./reports";
import { PERIODS, hasSalesData, resolvePeriod } from "./sales";
import type { Services } from "./server";
import type { TenantContext } from "./tenant";
import type { ToolHelpers } from "./tool-helpers";
import { WIDGET_URI } from "./widgets";

// Step 19: ONE tool that composes a screen from the views the request needs
// (src/dashboard.ts). The input is a list of names from a fixed list and a
// period from a fixed list: no HTML, no numbers, no company or user id.

const viewList = VIEWS.map((v) => `${v} (${VIEW_GUIDE[v]})`).join("; ");

const input = z.object({
  views: z
    .array(z.enum(VIEWS))
    .min(1)
    .max(MAX_VIEWS)
    .refine((v) => new Set(v).size === v.length, "Name each view once.")
    .default(["kpis", "revenue_trend", "top_products"])
    .describe(`The views to show, in order, 1 to ${MAX_VIEWS}. Pick only what answers the question. Defaults to kpis, revenue_trend and top_products.`),
  period: z
    .enum(PERIODS)
    .default("last_month")
    .describe("Which dates the sales views cover, counted from today. 'last quarter' is last_quarter. Defaults to last_month."),
  month: z
    .string()
    .regex(/^20\d\d-(0[1-9]|1[0-2])$/, "Use YYYY-MM, for example 2026-03.")
    .optional()
    .describe("A specific calendar month as YYYY-MM. When given, it replaces period."),
  top: z.number().int().min(1).max(10).default(5).describe("For top_products and top_customers: how many before 'everything else'. 1 to 10, default 5."),
});

// What the client is told. A panel is described loosely on purpose: a list of
// nine different shapes becomes JSON Schema that not every client can read. The
// exact shapes are Zod schemas in dashboard.ts, checked in the tests.
const output = z.object({
  period: z.object({ label: z.string(), from: z.string(), to: z.string() }),
  currency: z.string(),
  views: z.array(z.string()),
  top: z.number(),
  totals: z.object({ orders: z.number(), units: z.number(), revenue: z.number() }).optional(),
  panels: z.array(z.looseObject({ view: z.string(), title: z.string() })),
});

export function registerDashboardTools(server: McpServer, db: Db, who: TenantContext, services: Services, helpers: ToolHelpers, today: () => Date): void {
  const { guarded } = helpers;

  registerAppTool(
    server,
    "show_dashboard",
    {
      _meta: { ui: { resourceUri: WIDGET_URI.dashboard } },
      title: "Show a sales dashboard",
      description:
        "The sales OVERVIEW and performance DASHBOARD: how did we do (last month, last quarter, this year), how are we doing, are we on target, and the sales forecast. " +
        "Builds it for the signed-in user's company from views you choose, with live data, shown as one screen. " +
        "Use it for an overview question ('how did we do', 'how are we doing', 'are we on target', 'where do we stand'), for a sales forecast, " +
        "or when the user asks for two or more things at once: for 'my draft order and my import', call this ONCE with those views instead of view_draft and get_import_status. " +
        "Also use it to compare a period with the one before ('last month against the month before'): the kpis view already shows the change. " +
        `Choose the views that answer the question: ${viewList}. ` +
        "For ONE grouped total (only revenue by month, only top products, only top customers) use get_sales_summary; " +
        "to browse or filter orders use list_orders; to enter an order use open_order_form; to follow one report use get_report_status. " +
        "Every number comes from the server: never state a figure that is not in the result. " +
        "In apps that cannot show screens the same figures come back as text.",
      inputSchema: input,
      outputSchema: output,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ views, period, month, top }) =>
      guarded("show_dashboard", null, async () => {
        const now = today();
        // The draft lives in the caller's own Durable Object, already bound to the
        // verified company and user. If it can't be read, the other panels still show.
        let draft: DraftState | null = null;
        if (views.includes("draft_order")) draft = await services.userState.getDraft().catch(() => null);

        const data = await db.forTenant(who.orgId, async (query) => {
          const { currency, fiscal_year_start_month } = await services.settings.get(query);
          const range = resolvePeriod(period, month, now, fiscal_year_start_month);
          const wantsSales = views.some((v) => SALES_VIEWS.includes(v));
          const totals: Totals | undefined = wantsSales ? await readTotals(query, who.orgId, range) : undefined;
          const playbook = views.includes("kpis") ? await readPlaybook(query, who.orgId) : null;
          const context = {
            orgId: who.orgId,
            range,
            today: now,
            top,
            monthlyRevenueTarget: playbook?.monthly_revenue_target ?? 0,
            monthlyOrderTarget: playbook?.monthly_order_target ?? 0,
          };

          const panels = new Map<ViewName, Panel>();
          let report: ReportRow | null = null;
          // One after another: a transaction is one connection.
          for (const view of views) {
            if (totals && SALES_VIEWS.includes(view)) panels.set(view, await salesPanel(query, view, context, totals));
            else if (view === "draft_order") {
              if (!draft) panels.set(view, { view, title: "Draft order", note: "The draft could not be read just now.", lines: [], total: 0 });
              else {
                const d = await describeDraft(query, who.orgId, currency, draft);
                panels.set(view, {
                  view,
                  title: "Draft order",
                  ...(d.lines.length === 0 && !d.customer ? { note: "The draft is empty." } : { note: "Not saved as an order." }),
                  ...(d.customer ? { customer: d.customer } : {}),
                  lines: d.lines.map((l) => ({ product: l.product, quantity: l.quantity, line_total: l.line_total })),
                  total: d.total,
                });
              }
            } else if (view === "import_status") {
              // Only the caller's OWN latest import: company and user in the query.
              const status = await importStatus(query, who.orgId, who.userId);
              panels.set(view, {
                view,
                title: "Latest order import",
                note: status ? `Import ${status.state}.` : "You have not started any import.",
                cards: status
                  ? [
                      { label: "Rows", value: status.total_rows, kind: "count" },
                      { label: "Imported", value: status.rows_done, kind: "count" },
                      { label: "Failed", value: status.rows_failed, kind: "count" },
                      { label: "Waiting", value: status.rows_not_imported_yet, kind: "count" },
                    ]
                  : [],
              });
            } else if (view === "report_status") report = await findReport(query, who.orgId);
          }
          const empty = wantsSales && views.every((v) => SALES_VIEWS.includes(v)) && !(await hasSalesData(query, who.orgId));
          return { currency, range, totals, panels, report: report as ReportRow | null, empty };
        });

        if (data.empty) return toolError("Your company has no sales data yet. An admin can load it or import orders.");

        if (views.includes("report_status")) {
          // Status and progress only: the report's figures are for admins until
          // it is published, and get_report_status enforces that.
          const row = data.report ? await withLiveStatus(data.report, services.reports) : null;
          data.panels.set("report_status", {
            view: "report_status",
            title: "Latest sales report",
            ...(row
              ? { note: `${describePeriod({ fromMonth: row.from_month, months: row.months })}: ${row.status.replaceAll("_", " ")}.`, progress: row.progress }
              : { note: "Nobody in your company has started a report yet." }),
          });
        }

        // The model's order is the screen's order.
        const panels = views.map((v) => data.panels.get(v)!);
        const text =
          `Dashboard for ${data.range.label} (${data.range.from} to before ${data.range.to}), money in ${data.currency}.\n\n` +
          panels.map((p) => panelText(p, data.currency)).join("\n\n");
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { period: data.range, currency: data.currency, views, top, ...(data.totals ? { totals: data.totals } : {}), panels },
        };
      }),
  );
}
