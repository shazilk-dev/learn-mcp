import type { Db, Query, Row } from "./db";
import type { TenantContext } from "./tenant";

// ---------------------------------------------------------------------------
// Per-company settings: stored in Neon, under row-level security, and read
// inside the tool's own transaction. No cache: at a few people per shop a
// cache would add a way to be stale and nothing else (PLAN.md 2.7, KV left out).
// Phase 2 replaces these sales fields with the inventory ones (approval limit,
// low-stock safety days).
// ---------------------------------------------------------------------------

export interface Settings {
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold: number;
  daily_order_limit: number;
}

// The same defaults as migration 0010.
export const DEFAULT_SETTINGS: Readonly<Settings> = {
  currency: "PKR",
  fiscal_year_start_month: 1,
  sales_threshold: 0,
  daily_order_limit: 100,
};

export const GET_SETTINGS_SQL = `
SELECT currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold, daily_order_limit
FROM company_settings
WHERE org_id = $1`;

// One statement, so two admins saving at once can't half-overwrite each other.
// A field that was not given ($n is NULL) keeps its current value.
export const SAVE_SETTINGS_SQL = `
INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, daily_order_limit, updated_by)
VALUES ($1, coalesce($2, 'PKR'), coalesce($3::int, 1), coalesce($4::numeric, 0), coalesce($5::int, 100), $6)
ON CONFLICT (org_id) DO UPDATE SET
  currency                = coalesce($2, company_settings.currency),
  fiscal_year_start_month = coalesce($3::int, company_settings.fiscal_year_start_month),
  sales_threshold         = coalesce($4::numeric, company_settings.sales_threshold),
  daily_order_limit       = coalesce($5::int, company_settings.daily_order_limit),
  updated_by              = $6,
  updated_at              = now()
RETURNING currency, fiscal_year_start_month, sales_threshold::float8 AS sales_threshold, daily_order_limit`;

const fromRow = (row: Row | undefined): Settings =>
  row
    ? {
        currency: String(row.currency),
        fiscal_year_start_month: Number(row.fiscal_year_start_month),
        sales_threshold: Number(row.sales_threshold),
        daily_order_limit: Number(row.daily_order_limit),
      }
    : { ...DEFAULT_SETTINGS };

export async function readSettings(query: Query, orgId: string): Promise<Settings> {
  const [row] = await query(GET_SETTINGS_SQL, [orgId]);
  return fromRow(row);
}

export type SettingsChange = Partial<Settings>;

export async function saveSettings(query: Query, orgId: string, userId: string, change: SettingsChange): Promise<Settings> {
  const [row] = await query(SAVE_SETTINGS_SQL, [
    orgId,
    change.currency ?? null,
    change.fiscal_year_start_month ?? null,
    change.sales_threshold ?? null,
    change.daily_order_limit ?? null,
    userId,
  ]);
  return fromRow(row);
}

export interface SettingsStore {
  get(query: Query): Promise<Settings>; // inside the tool's transaction
  save(db: Db, change: SettingsChange): Promise<Settings>;
}

// One store per request, bound to the request's company.
export function settingsStore(ctx: TenantContext): SettingsStore {
  return {
    get: (query) => readSettings(query, ctx.orgId),
    save: (db, change) => db.forTenant(ctx.orgId, (query) => saveSettings(query, ctx.orgId, ctx.userId, change)),
  };
}
