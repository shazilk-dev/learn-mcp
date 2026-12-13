# Step 19 design: a dashboard built from what the user asks

## The rule

**The model chooses the screen. The server supplies every number.**

This is the middle of the three ways in book lesson 20.10: not one fixed layout, and not a page the model writes itself, but a library of **approved views** the model picks from.

```
"how did we do last quarter?"
      |
   model picks:  show_dashboard { period: "last_quarter", views: ["kpis", "revenue_trend", "top_products"] }
      |
   server:       checks the views (Zod), takes the company from the token,
                 reads Neon / the Durable Object / the Workflow, returns data + a text answer
      |
   one widget:   draws each panel with the matching component. An unknown view shows as text.
```

The model can't send HTML, a number, a company or a user. It can only name views from the list and a period from the list.

## The view library

| View | What it shows | Where the data lives | Component |
| --- | --- | --- | --- |
| `kpis` | Revenue, orders, units, average order; change on the previous period; the target | Neon, company playbook | KPI cards |
| `revenue_trend` | Twelve months of revenue, the chosen period highlighted | Neon | Column chart + table |
| `top_products`, `top_customers` | Ranking by revenue, plus "everything else" | Neon | Bar chart + table |
| `recent_orders` | The latest orders of the period | Neon | Table |
| `forecast` | The last six full months and a straight-line estimate for three | Neon | Column chart |
| `draft_order` | The user's unsaved draft | the user's Durable Object | Table |
| `import_status` | The user's latest CSV import | Neon rows written by the queue consumer | Cards |
| `report_status` | The company's latest sales report run | Neon and the Workflow | Progress bar |

The order form (`open_order_form`) and the full report screen (`get_report_status`) stay as their own screens: they are tasks, not dashboard panels.

## Ten intents

| # | The user says | Tool | Views or screen | Skill |
| --- | --- | --- | --- | --- |
| 1 | "How did we do last quarter?" | `show_dashboard` | kpis, revenue_trend, top_products | |
| 2 | "Give me the monthly sales review" | `get_company_playbook`, then `show_dashboard` | kpis, revenue_trend, top_products, top_customers | monthly-sales-review |
| 3 | "Are we on target this month?" | `show_dashboard` | kpis | company-playbook |
| 4 | "Show me last quarter's sales forecast" | `show_dashboard` | kpis, forecast | |
| 5 | "What's in my draft, and how is my import going?" | `show_dashboard` | draft_order, import_status | |
| 6 | "Show me what's still pending" | `show_dashboard` | draft_order, import_status, report_status | |
| 7 | "Who are our top customers this year?" | `get_sales_summary` | sales chart | |
| 8 | "List the orders from June" | `list_orders` | orders table | |
| 9 | "I need to enter a new order" | `open_order_form` | order form | |
| 10 | "Make a report for the last 18 months" | `generate_sales_report` | report screen | |

Intents 7 to 10 matter as much as 1 to 6: a single question should still get a single screen, not a dashboard.

## Decisions

- **One tool, not one per combination.** Nine views give hundreds of combinations from one schema.
- **A flat list of view names**, not a nested layout. Claude and ChatGPT both read a list of fixed words reliably (ChatGPT has refused richer JSON Schema before, in this project).
- **No new SQL.** The dashboard reuses queries that already filter by company and are tested against row-level security.
- **Totals are added up in the database**, so a panel is a few rows, however many orders there are.
- **A running period is not compared** with a finished one: "this month" against all of last month would look like a fall.
- **The widget tells the model what changed.** When the user picks another period in the widget, it sends the period and totals with `ui/update-model-context`. Only numbers and view names are sent, never customer or product names, so text from a CSV can't reach the model that way.
- **The forecast is called an estimate** on screen and in text, with its method.
