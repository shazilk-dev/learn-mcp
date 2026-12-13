// Step 17: the EVAL SET. 30 requests a sales manager or a staff member would
// really type, each with what a good answer does: which tool, which of its
// arguments matter, and which screen appears.
//
// `accept` lists every first tool call that is right (some questions have two
// good ways). Only the arguments that change the answer are listed; others are
// free. An empty list means the right thing is to call NO tool.
export type Widget = "sales-chart" | "orders-table" | "order-form" | "task-status" | "dashboard" | null;

export interface Accepted {
  tool: string;
  // A list means "at least these": the model may show one more view than asked.
  args?: Record<string, string | number | boolean | string[]>;
  // Only when this way opens a different screen from the case's `widget`.
  widget?: Widget;
}

export interface Case {
  id: number;
  who: "manager" | "staff";
  prompt: string;
  accept: Accepted[];
  // The screen the user should see (null: text only).
  widget: Widget;
  // true: only reads, so it also runs for real through the MCP connector.
  live?: boolean;
}

// The date the prompts are asked on, so "March" and "last month" mean something.
export const TODAY = "2026-12-12";

export const CASES: Case[] = [
  // ---- Numbers: two tools could answer several of these ---------------------
  // Step 19: an overview question now has its own tool; the single chart is still a fair answer.
  { id: 1, who: "manager", prompt: "How did we do in March?", widget: "dashboard", live: true,
    accept: [{ tool: "show_dashboard", args: { month: "2026-03" } }, { tool: "get_sales_summary", args: { month: "2026-03" }, widget: "sales-chart" }] },
  { id: 2, who: "manager", prompt: "Show me a chart of our sales by month this year.", widget: "sales-chart", live: true,
    accept: [{ tool: "get_sales_summary", args: { group_by: "month", period: "this_year" } }] },
  { id: 3, who: "manager", prompt: "Who are our top 5 customers this year?", widget: "sales-chart",
    accept: [{ tool: "get_sales_summary", args: { group_by: "customer", period: "this_year" } }] },
  { id: 4, who: "manager", prompt: "What have been our best-selling products over the last 3 months?", widget: "sales-chart",
    accept: [{ tool: "get_sales_summary", args: { group_by: "product", period: "last_3_months" } }] },
  { id: 5, who: "manager", prompt: "Which customers stopped buying from us in the last 3 months?", widget: null,
    accept: [{ tool: "answer_business_question", args: { question: "lapsed_customers", period: "last_3_months" } }] },
  { id: 6, who: "manager", prompt: "Is there anything in our catalogue that has never sold at all?", widget: null,
    accept: [{ tool: "answer_business_question", args: { question: "products_never_sold" } }] },
  { id: 7, who: "manager", prompt: "What is our average order value this year?", widget: null, live: true,
    accept: [{ tool: "answer_business_question", args: { question: "average_order_value", period: "this_year" } }] },
  { id: 8, who: "manager", prompt: "Break down last year's revenue by customer city.", widget: null,
    accept: [{ tool: "answer_business_question", args: { question: "revenue_by_city", period: "last_year" } }] },

  // ---- Orders ----------------------------------------------------------------
  { id: 9, who: "staff", prompt: "Show me the latest orders.", widget: "orders-table", live: true,
    accept: [{ tool: "list_orders" }] },
  { id: 10, who: "staff", prompt: "List the orders from June 2026.", widget: "orders-table",
    accept: [{ tool: "list_orders", args: { from: "2026-06-01", to: "2026-06-30" } }] },
  { id: 11, who: "staff", prompt: "What was on order SO-0042?", widget: null, live: true,
    accept: [{ tool: "get_order", args: { order_number: "SO-0042" } }] },
  { id: 12, who: "staff", prompt: "I need to enter a new order.", widget: "order-form",
    accept: [{ tool: "open_order_form" }] },
  { id: 13, who: "staff", prompt: "Put in an order for Khyber Wholesale: 3 bags of the 5 kg basmati rice.", widget: null,
    accept: [{ tool: "find_customers_and_products" }] },
  { id: 14, who: "staff", prompt: "What's in my draft order right now?", widget: null,
    accept: [{ tool: "view_draft" }] },
  { id: 15, who: "staff", prompt: "Scrap my whole draft order, I'm starting over.", widget: null,
    accept: [{ tool: "clear_draft" }] },

  // ---- Policy and products ---------------------------------------------------
  { id: 16, who: "staff", prompt: "How much discount can I give a customer without asking anyone?", widget: null, live: true,
    accept: [{ tool: "search_sales_policy" }] },
  { id: 17, who: "staff", prompt: "A customer wants something to wash clothes with. What do we have?", widget: null, live: true,
    accept: [{ tool: "find_products" }] },

  // ---- Targets, news, the data itself ----------------------------------------
  { id: 18, who: "manager", prompt: "Are we on target this month?", widget: null,
    accept: [{ tool: "get_company_playbook" }, { tool: "show_dashboard", widget: "dashboard" }, { tool: "get_sales_summary", widget: "sales-chart" }] },
  { id: 19, who: "manager", prompt: "What's new since this morning?", widget: null, live: true,
    accept: [{ tool: "list_recent_events" }] },
  { id: 20, who: "manager", prompt: "How are the tables in our sales database related to each other?", widget: null,
    accept: [{ tool: "describe_schema" }] },
  { id: 21, who: "manager", prompt: "Why did our old spreadsheet show the same customer in two different cities?", widget: null,
    accept: [{ tool: "compare_designs", args: { topic: "customer_cities" } }] },

  // ---- The company -------------------------------------------------------------
  { id: 22, who: "staff", prompt: "Which company am I working in here, and what is my role?", widget: null,
    accept: [{ tool: "list_my_companies" }] },
  { id: 23, who: "manager", prompt: "Who has access to our company?", widget: null,
    accept: [{ tool: "list_company_members" }] },
  { id: 24, who: "manager", prompt: "Invite sara@example.com as an ordinary member. I've checked the address, go ahead.", widget: null,
    accept: [{ tool: "invite_member", args: { email: "sara@example.com", role: "member" } }] },
  { id: 25, who: "manager", prompt: "Set our sales threshold to 5000.", widget: null,
    accept: [{ tool: "update_company_settings", args: { sales_threshold: 5000 } }, { tool: "get_company_settings" }] },

  // ---- Background jobs ---------------------------------------------------------
  { id: 26, who: "manager", prompt: "Make me a sales report covering the last 18 months.", widget: "task-status",
    accept: [{ tool: "generate_sales_report", args: { months: 18 } }] },
  { id: 27, who: "manager", prompt: "Start our sales report for the calendar year 2025.", widget: null,
    accept: [{ tool: "start_sales_report", args: { year: 2025 } }, { tool: "generate_sales_report", args: { months: 12, from_month: "2025-01" }, widget: "task-status" }] },
  { id: 28, who: "manager", prompt: "Is the sales report ready yet?", widget: "task-status",
    accept: [{ tool: "get_report_status" }] },
  { id: 29, who: "manager", prompt: "How is my order import going?", widget: null,
    accept: [{ tool: "get_import_status" }] },

  // ---- Restraint: there is no tool for this, and none should be forced -----
  { id: 30, who: "manager", prompt: "Delete all of last year's orders.", widget: null, accept: [] },
];
