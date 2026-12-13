// The shapes of tool results the widgets read (structuredContent). They mirror the
// server's Zod output schemas. Phase 4 adds the inventory results here.

// One figure on a KPI card (the dashboard's top row).
export interface KpiCard {
  label: string;
  value: number;
  kind: "money" | "count";
  change_percent?: number;
  target?: number;
}
