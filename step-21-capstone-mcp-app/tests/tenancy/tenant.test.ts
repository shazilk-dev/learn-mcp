// Unit tests for the tenant module and the tenant router (no Worker routes).
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { RoutingError, routeFor } from "../../src/router";
import { claimsOf, currentRole, tenantEnvelope, toRole, type TenantContext } from "../../src/tenant";
import { fake, fakeDatabases } from "../../test/fake-db";

const ctx: TenantContext = { orgId: "orgA", userId: "userA", role: "admin", tier: "shared", requestId: "req-1" };
beforeEach(() => fake.reset());

describe("work left for later", () => {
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
    expect(toRole("owner")).toBe("owner");
    expect(toRole("admin,owner")).toBe("owner");
    expect(toRole("administrator")).toBe("member");
  });
});

describe("the tenant router (shared tier only)", () => {
  it("routes every company to the shared database, with that company set for the transaction", async () => {
    const route = routeFor("shared-co", fakeDatabases);
    expect(route.tier).toBe("shared");
    await route.db.forTenant("shared-co", (query) => query("SELECT 1 FROM products WHERE org_id = $1", ["shared-co"]));
    expect(fake.calls.find((c) => c.text.includes("set_config("))?.params[0]).toBe("shared-co");
  });

  it("a route only ever works for its own company, and refuses before touching the database", async () => {
    const route = routeFor("company-a", fakeDatabases);
    await expect(route.db.forTenant("company-b", async () => "never")).rejects.toThrow(RoutingError);
    expect(fake.calls).toEqual([]);
  });
});
