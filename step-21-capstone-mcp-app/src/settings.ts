import type { Db, Query, Row } from "./db";
import type { TenantContext } from "./tenant";

// ---------------------------------------------------------------------------
// Per-company settings: stored in Neon (table company_settings, migration
// 0002), under row-level security, and read inside the tool's own
// transaction. No cache: at a few people per shop a cache would add a way to be
// stale and nothing else (PLAN.md 2.7, KV left out).
//
// Money: the database keeps whole paisa (no rounding errors); tools and people
// talk in whole rupees. This file is where one becomes the other.
// ---------------------------------------------------------------------------

export interface Settings {
  // Orders above this total (in rupees) need the owner, not a manager.
  approval_limit_rs: number;
  // Used for "today", closing time and reminder times.
  time_zone: string;
  // "Low" = fewer days of stock left than the supplier's lead time plus these.
  low_stock_safety_days: number;
}

// The same defaults as migration 0002.
export const DEFAULT_SETTINGS: Readonly<Settings> = {
  approval_limit_rs: 100_000,
  time_zone: "Asia/Karachi",
  low_stock_safety_days: 3,
};

// The biggest limit the database accepts: 100,000,000,000 paisa = Rs 1 billion.
export const MAX_APPROVAL_LIMIT_RS = 1_000_000_000;

// True if the runtime knows this IANA time zone name (Asia/Karachi, UTC...).
export function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

// Paisa -> whole rupees, in SQL, so the number that reaches JavaScript is small
// enough to be exact (bigint arrives from pg as text otherwise).
const COLUMNS = "(approval_limit_paisa / 100)::int AS approval_limit_rs, time_zone, low_stock_safety_days";

export const GET_SETTINGS_SQL = `
SELECT ${COLUMNS}
FROM company_settings
WHERE org_id = $1`;

// One statement, so two people saving at once can't half-overwrite each other.
// A field that was not given ($n is NULL) keeps its current value.
export const SAVE_SETTINGS_SQL = `
INSERT INTO company_settings (org_id, approval_limit_paisa, time_zone, low_stock_safety_days, updated_by)
VALUES ($1, coalesce($2::bigint * 100, 10000000), coalesce($3, 'Asia/Karachi'), coalesce($4::int, 3), $5)
ON CONFLICT (org_id) DO UPDATE SET
  approval_limit_paisa  = coalesce($2::bigint * 100, company_settings.approval_limit_paisa),
  time_zone             = coalesce($3, company_settings.time_zone),
  low_stock_safety_days = coalesce($4::int, company_settings.low_stock_safety_days),
  updated_by            = $5,
  updated_at            = now()
RETURNING ${COLUMNS}`;

const fromRow = (row: Row | undefined): Settings =>
  row
    ? {
        approval_limit_rs: Number(row.approval_limit_rs),
        time_zone: String(row.time_zone),
        low_stock_safety_days: Number(row.low_stock_safety_days),
      }
    : { ...DEFAULT_SETTINGS };

export async function readSettings(query: Query, orgId: string): Promise<Settings> {
  const [row] = await query(GET_SETTINGS_SQL, [orgId]);
  return fromRow(row);
}

export type SettingsChange = Partial<Settings>;

export async function saveSettings(query: Query, orgId: string, userId: string, change: SettingsChange): Promise<Settings> {
  const [row] = await query(SAVE_SETTINGS_SQL, [orgId, change.approval_limit_rs ?? null, change.time_zone ?? null, change.low_stock_safety_days ?? null, userId]);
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
