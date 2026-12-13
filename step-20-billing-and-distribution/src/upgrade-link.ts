import { z } from "zod";
import type { PaidPlan } from "./plans";

// ---------------------------------------------------------------------------
// Step 20: the upgrade link the server hands out. It does NOT go straight to
// Stripe. It opens our own page, which asks the person to sign in and checks
// they are an admin of this company before it creates a Checkout session
// (billing-pages.ts).
//
// Why: the MCP spec says a server must check that whoever opens a URL-mode link
// is the person it was made for. Without that, someone could send you a payment
// link for THEIR company and you would pay for it.
//
// The link holds no secret and grants nothing on its own: the company and user
// ids it names are signed (HMAC-SHA256) so they can't be changed, and it expires.
// ---------------------------------------------------------------------------

export const LINK_TTL_SECONDS = 30 * 60;
const DOMAIN = "stockroom.upgrade.v1";

const payload = z.object({ o: z.string().min(1).max(64), u: z.string().min(1).max(64), exp: z.number().int() });
export interface LinkFor {
  orgId: string;
  userId: string;
}

const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const decode = (text: string) => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const keyFor = (secret: string) => crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
const signed = (body: string) => new TextEncoder().encode(`${DOMAIN}.${body}`);

export interface UpgradeLinks {
  url(who: LinkFor, plan: PaidPlan): Promise<string>;
  // null: changed, expired or not ours.
  read(token: string): Promise<LinkFor | null>;
}

export function upgradeLinks(secret: string, baseUrl: string, now: () => number = Date.now): UpgradeLinks {
  return {
    async url({ orgId, userId }, plan) {
      const body = encode(new TextEncoder().encode(JSON.stringify({ o: orgId, u: userId, exp: Math.floor(now() / 1000) + LINK_TTL_SECONDS })));
      const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await keyFor(secret), signed(body)));
      return `${baseUrl}/billing/upgrade?plan=${plan}&t=${body}.${encode(mac)}`;
    },
    async read(token) {
      const [body, mac, extra] = token.split(".");
      if (!body || !mac || extra !== undefined || token.length > 600) return null;
      try {
        // verify() compares in constant time.
        if (!(await crypto.subtle.verify("HMAC", await keyFor(secret), decode(mac), signed(body)))) return null;
        const data = payload.parse(JSON.parse(new TextDecoder().decode(decode(body))));
        return data.exp * 1000 > now() ? { orgId: data.o, userId: data.u } : null;
      } catch {
        return null;
      }
    },
  };
}
