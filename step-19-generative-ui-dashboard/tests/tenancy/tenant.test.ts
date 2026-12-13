// Unit tests for the tenant module and the tenant router (no Worker routes).
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { ROUTE_CACHE_SECONDS, RoutingError, resolveRoute } from "../../src/router";
import { claimsOf, currentRole, tenantEnvelope, tenantKey, tenantObjectName, toRole, type TenantContext } from "../../src/tenant";
import { fake, fakeDatabases } from "../../test/fake-db";

const ctx: TenantContext = { orgId: "orgA", userId: "userA", role: "admin", tier: "shared", requestId: "req-1" };
const ENTERPRISE = [{ tier: "enterprise", db_binding: "HYPERDRIVE_ENTERPRISE" }];
// Runs one query through a route and returns the databases that saw a TOOL query.
async function use(orgId: string) {
  const route = await resolveRoute(orgId, fakeDatabases, env.SETTINGS_KV);
  await route.db.forTenant(orgId, (query) => query("SELECT 1 FROM orders WHERE org_id = $1", [orgId]));
  return { route, dbs: [...new Set(fake.toolQueries().map((c) => c.db))] };
}
beforeEach(() => fake.reset());

describe("tenant-scoped names", () => {
  it("start with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(ctx, "cache", "x")).toBe("org:orgA:cache:x");
    expect(tenantObjectName(ctx)).toBe("org:orgA:user:userA");
  });

  it("two companies can never make the same name, because no part may contain ':'", () => {
    expect(() => tenantKey(ctx, "settings:x")).toThrow();
    expect(() => tenantKey({ orgId: "orgA:settings" }, "x")).toThrow();
    expect(() => tenantKey(ctx, "")).toThrow();
    expect(() => tenantKey(ctx)).toThrow();
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
    expect(() => tenantObjectName({ orgId: "orgA", userId: "u:v" })).toThrow();
  });

  it("the envelope for background work carries company, user and request, and no role", () => {
    expect(tenantEnvelope(ctx)).toEqual({ orgId: "orgA", userId: "userA", requestId: "req-1" });
  });
});

describe("who is calling", () => {
  it("takes the company and user only from the token's claims", () => {
    expect(claimsOf({ sub: "u", org_id: "o" })).toEqual({ userId: "u", orgId: "o" });
    for (const bad of [{}, { sub: "u" }, { org_id: "o" }, { sub: 1, org_id: "o" }, { sub: "u", org_id: ["o"] }]) expect(claimsOf(bad as never)).toBeNull();
  });

  it("reads the role from the membership table: no row means no access", async () => {
    expect(await currentRole(env.AUTH_DB, "nobody", "nowhere")).toBeNull();
    expect(await currentRole(env.AUTH_DB, "", "")).toBeNull();
    expect(toRole("member")).toBe("member");
    expect(toRole("member,admin")).toBe("admin");
    expect(toRole("administrator")).toBe("member");
  });
});

describe("the tenant router", () => {
  it("no tenants row: the shared database, and the answer is NOT cached", async () => {
    const { route, dbs } = await use("shared-co");
    expect(route.tier).toBe("shared");
    expect(dbs).toEqual(["shared"]);
    expect(await env.SETTINGS_KV.get("org:shared-co:route")).toBeNull();
    // So an upgrade takes effect on the very next request.
    fake.reset();
    fake.tenant = () => ENTERPRISE;
    expect((await use("shared-co")).dbs).toEqual(["HYPERDRIVE_ENTERPRISE"]);
  });

  it("an enterprise row: the dedicated database, which confirms it before any query, and the route is cached briefly", async () => {
    fake.tenant = () => ENTERPRISE;
    const { route, dbs } = await use("big-co");
    expect(route.tier).toBe("enterprise");
    expect(dbs).toEqual(["HYPERDRIVE_ENTERPRISE"]);
    expect(await env.SETTINGS_KV.get("org:big-co:route")).toBe("HYPERDRIVE_ENTERPRISE");
    expect(ROUTE_CACHE_SECONDS).toBe(60);
    // With the cached route the shared database isn't asked, the dedicated one still is.
    fake.reset();
    fake.tenant = () => ENTERPRISE;
    await use("big-co");
    expect(fake.calls.every((c) => c.db === "HYPERDRIVE_ENTERPRISE")).toBe(true);
    expect(fake.calls.some((c) => c.text.includes("FROM tenants"))).toBe(true);
  });

  it("refuses a binding this server does not have, and never falls back to shared", async () => {
    for (const binding of ["HYPERDRIVE_MISSING", "constructor", "HYPERDRIVE"]) {
      fake.reset();
      fake.tenant = () => [{ tier: "enterprise", db_binding: binding }];
      await expect(resolveRoute(`co-${binding}`, fakeDatabases, env.SETTINGS_KV)).rejects.toThrow(RoutingError);
      expect(fake.toolQueries()).toEqual([]);
    }
  });

  it("refuses a tenant record that makes no sense", async () => {
    for (const row of [{ tier: "gold", db_binding: null }, { tier: "enterprise", db_binding: null }]) {
      fake.tenant = () => [row];
      await expect(resolveRoute("odd-co", fakeDatabases, env.SETTINGS_KV)).rejects.toThrow(RoutingError);
    }
  });

  it("refuses when the dedicated database does not itself name this company (wrong wiring or stale cache)", async () => {
    await env.SETTINGS_KV.put("org:stale-co:route", "HYPERDRIVE_ENTERPRISE", { expirationTtl: 60 });
    // The dedicated database has no row for stale-co (it belongs to someone else).
    const route = await resolveRoute("stale-co", fakeDatabases, env.SETTINGS_KV);
    await expect(route.db.forTenant("stale-co", (q) => q("SELECT 1 FROM orders WHERE org_id = $1", ["stale-co"]))).rejects.toThrow(/does not belong/);
    expect(fake.toolQueries()).toEqual([]);
    expect(fake.calls.at(-1)?.text).toBe("ROLLBACK");
  });

  it("a route only ever works for its own company", async () => {
    const route = await resolveRoute("co-one", fakeDatabases, env.SETTINGS_KV);
    fake.reset();
    await expect(route.db.forTenant("co-two", async () => 1)).rejects.toThrow(RoutingError);
    expect(fake.calls).toEqual([]);
  });

  it("a failed lookup is an error, not 'shared'", async () => {
    fake.tenant = () => {
      throw new Error("connection refused");
    };
    await expect(resolveRoute("unlucky-co", fakeDatabases, env.SETTINGS_KV)).rejects.toThrow("connection refused");
  });
});
