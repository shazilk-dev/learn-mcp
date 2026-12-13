// Step 15: the pure rules behind events (src/event-rules.ts): cursors, the
// threshold rule, the callback-URL check (SSRF), signing and the subscription id.
import { describe, expect, it } from "vitest";
import {
  MAX_TTL_MS,
  checkWebhookUrl,
  cutName,
  decodeCursor,
  encodeCursor,
  eventDefinitions,
  grantTtl,
  matches,
  secretBytes,
  signWebhook,
  subscriptionId,
  thresholdCrossed,
  verifyWebhook,
} from "../src/event-rules";

const b64 = (bytes: number) => btoa(String.fromCharCode(...new Uint8Array(bytes).fill(9)));
const SECRET = `whsec_${b64(32)}`;

describe("cursors", () => {
  it("round-trip, and refuse anything the server did not make", () => {
    expect(decodeCursor(encodeCursor(42))).toBe(42);
    for (const bad of ["", "42", "e", "e-1", "e1.5", "e1; DROP", "E1", "e" + "9".repeat(20)]) expect(decodeCursor(bad), bad).toBeNull();
  });
});

describe("the threshold rule", () => {
  it("fires only on the order that takes the month from below the threshold to at or above it", () => {
    expect(thresholdCrossed(1000, 900, 100)).toBe(false); // 800 before, 900 now
    expect(thresholdCrossed(1000, 1000, 100)).toBe(true); // 900 before, exactly 1000 now
    expect(thresholdCrossed(1000, 1500, 700)).toBe(true);
    expect(thresholdCrossed(1000, 1600, 100)).toBe(false); // was already over
    expect(thresholdCrossed(0, 5000, 100)).toBe(false); // 0 = off
    expect(thresholdCrossed(-5, 5000, 100)).toBe(false);
  });
});

describe("filters", () => {
  it("min_total keeps orders at or above it, and nothing else is filtered", () => {
    expect(matches("order.created", { min_total: 100 }, { total: 100 })).toBe(true);
    expect(matches("order.created", { min_total: 100 }, { total: 99.99 })).toBe(false);
    expect(matches("order.created", {}, { total: 1 })).toBe(true);
    expect(matches("sales.threshold_reached", {}, { total: 1 })).toBe(true);
  });
});

describe("callback URLs: only public https names", () => {
  const ok = (u: string) => checkWebhookUrl(u).ok;
  it("accepts a normal public https address and strips the fragment", () => {
    expect(ok("https://hooks.example-client.com/stockroom")).toBe(true);
    expect(checkWebhookUrl("https://a.b.co.uk/x?y=1#frag")).toEqual({ ok: true, url: "https://a.b.co.uk/x?y=1" });
  });
  it("refuses http, other ports, user:password@, and anything that is not a URL", () => {
    for (const u of ["http://hooks.client.com/x", "https://hooks.client.com:8443/x", "https://u:p@hooks.client.com/x", "ftp://hooks.client.com", "hooks.client.com", ""]) expect(ok(u), u).toBe(false);
  });
  it("refuses every kind of IP address, including the disguised ones", () => {
    for (const u of [
      "https://127.0.0.1/x", "https://10.0.0.5/x", "https://192.168.1.1/x", "https://169.254.169.254/x", "https://0.0.0.0/x",
      "https://2130706433/x", "https://0x7f.0.0.1/x", "https://017700000001/x", "https://127.1/x",
      "https://[::1]/x", "https://[fe80::1]/x", "https://[::ffff:127.0.0.1]/x", "https://[2001:db8::1]/x",
    ]) expect(ok(u), u).toBe(false);
  });
  it("refuses local and internal names", () => {
    for (const u of ["https://localhost/x", "https://app.localhost/x", "https://printer.local/x", "https://db.internal/x", "https://metadata.google.internal/x", "https://nas.lan/x", "https://router.home.arpa/x", "https://intranet/x", "https://x.corp/x", "https://host.localdomain/x"]) expect(ok(u), u).toBe(false);
  });
  it("refuses a URL that is too long", () => {
    expect(ok(`https://hooks.client.com/${"a".repeat(2100)}`)).toBe(false);
  });
});

describe("signing secrets", () => {
  it("accepts whsec_ + base64 of 24 to 64 bytes and nothing else", () => {
    expect(secretBytes(`whsec_${b64(24)}`)?.length).toBe(24);
    expect(secretBytes(`whsec_${b64(64)}`)?.length).toBe(64);
    for (const bad of [`whsec_${b64(23)}`, `whsec_${b64(65)}`, b64(32), "whsec_", "whsec_!!!!", `whsec_${b64(32)}\n`]) expect(secretBytes(bad), bad).toBeNull();
  });
});

describe("Standard Webhooks signatures", () => {
  const body = JSON.stringify({ eventId: "e1", name: "order.created" });
  const headersFor = async (secret: string, id = "msg_1", ts = Math.floor(Date.now() / 1000), text = body) =>
    new Headers({ "webhook-id": id, "webhook-timestamp": String(ts), "webhook-signature": await signWebhook(secretBytes(secret)!, id, ts, text) });

  it("verifies with the right secret, and rejects a changed body, a wrong secret, a changed id and an old timestamp", async () => {
    expect(await verifyWebhook(SECRET, await headersFor(SECRET), body)).toBe(true);
    expect(await verifyWebhook(SECRET, await headersFor(SECRET), body + " ")).toBe(false);
    expect(await verifyWebhook(`whsec_${b64(33)}`, await headersFor(SECRET), body)).toBe(false);
    const swapped = await headersFor(SECRET);
    swapped.set("webhook-id", "msg_2");
    expect(await verifyWebhook(SECRET, swapped, body)).toBe(false);
    expect(await verifyWebhook(SECRET, await headersFor(SECRET, "msg_1", Math.floor(Date.now() / 1000) - 600), body)).toBe(false);
  });

  it("matches the Standard Webhooks specification's own test vector", async () => {
    // From https://www.standardwebhooks.com/ (the reference example): secret
    // whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw, id msg_p5jXN8AQM9LWM0D4loKWxJek,
    // timestamp 1614265330, body {"test": 2432232314}.
    const secret = secretBytesLoose("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw");
    const sig = await signWebhook(secret, "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}');
    expect(sig).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });
});
// The specification's example secret is 24 bytes of base64 and must work.
function secretBytesLoose(secret: string): Uint8Array {
  return Uint8Array.from(atob(secret.slice("whsec_".length)), (c) => c.charCodeAt(0));
}

describe("subscription ids", () => {
  it("are derived from who, where and what, so a refresh is the same id and nobody can pick another's", async () => {
    const a = await subscriptionId("org1", "u1", "https://h.com/x", "order.created", { min_total: 5, z: 1 });
    expect(a).toMatch(/^sub_[0-9a-f]{32}$/);
    expect(await subscriptionId("org1", "u1", "https://h.com/x", "order.created", { z: 1, min_total: 5 })).toBe(a); // key order doesn't matter
    for (const other of [
      await subscriptionId("org2", "u1", "https://h.com/x", "order.created", { min_total: 5, z: 1 }),
      await subscriptionId("org1", "u2", "https://h.com/x", "order.created", { min_total: 5, z: 1 }),
      await subscriptionId("org1", "u1", "https://h.com/y", "order.created", { min_total: 5, z: 1 }),
      await subscriptionId("org1", "u1", "https://h.com/x", "sales.threshold_reached", { min_total: 5, z: 1 }),
      await subscriptionId("org1", "u1", "https://h.com/x", "order.created", { min_total: 6, z: 1 }),
    ]) expect(other).not.toBe(a);
  });
});

describe("grants and definitions", () => {
  it("keeps a subscription's lifetime between a minute and a week, and never grants 'forever'", () => {
    expect(grantTtl(undefined)).toBe(24 * 3600_000);
    expect(grantTtl(5)).toBe(60_000);
    expect(grantTtl(null)).toBe(MAX_TTL_MS);
    expect(grantTtl(10 ** 12)).toBe(MAX_TTL_MS);
    expect(grantTtl(3_600_000)).toBe(3_600_000);
  });
  it("cuts long names, keeps short ones", () => {
    expect(cutName("City Mart")).toBe("City Mart");
    expect(cutName("x".repeat(500)).length).toBe(80);
  });
  it("describes both events as JSON Schema, with the delivery modes we really offer", () => {
    const defs = eventDefinitions();
    expect(defs.map((d) => d.name)).toEqual(["order.created", "sales.threshold_reached"]);
    expect(defs.every((d) => d.delivery.join() === "webhook,poll")).toBe(true);
    expect((defs[0]!.inputSchema.properties as Record<string, unknown>).min_total).toBeDefined();
    expect(defs[0]!.inputSchema.additionalProperties).toBe(false);
  });
});
