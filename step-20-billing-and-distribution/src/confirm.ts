import { acceptedContent, createRequestStateCodec, inputRequired, type RequestStateCodec, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Outcome } from "./audit";
import type { TenantContext } from "./tenant";

// ---------------------------------------------------------------------------
// Step 16: a person must approve every destructive or irreversible action.
//
// The model can't approve for them: an instruction hidden in a CSV row or a
// customer name could make it try. So the approval has to come from the PERSON,
// and come back to us in a form nobody can forge, change or replay. Two ways:
//
// 1. ELICITATION (clients that support it, like Claude). The tool answers
//    `input_required` with a small form ("type REMOVE to confirm") and a
//    `requestState`. The client shows the form, then calls the tool again with
//    the answer and the requestState. The model never sees the typed word
//    travel; the client asks the person directly. (MCP: elicitation +
//    multi round-trip requests, spec 2026-07-28.)
//
// 2. TWO CALLS (clients without elicitation, like ChatGPT today). The first
//    call changes nothing and returns a summary plus a sealed
//    `confirmation_token`. The model must show the summary to the person and
//    ask them to type the word; the second call sends the token and that word.
//    This is weaker (the model relays the word), and SECURITY.md says so.
//
// In both, the state we hand out is SEALED by the MCP SDK's
// createRequestStateCodec: an HMAC-SHA256 signature with our secret
// CONFIRM_STATE_SECRET (a Worker secret, at least 32 bytes), an expiry, and a
// BINDING to the caller. What exactly is bound:
//
//   bind()   -> "stockroom.confirm.v1" + company id + user id   (who may use it)
//   payload  -> tool name + SHA-256 of the exact arguments        (what it approves)
//   exp      -> now + 5 minutes                                    (until when)
//
// The codec signs the payload and an HMAC tag of the binding, so changing any
// of them breaks the signature, and it compares in constant time. It does NOT
// encrypt: the client can read the payload, so it holds no secrets (only a
// tool name and a hash). We refuse a confirmation that is missing, changed,
// expired, for another tool or other arguments, or from another user or
// company. The codec only binds what we give it, so the tool and the
// arguments are checked by us, below, in checkPayload().
// ---------------------------------------------------------------------------

export const CONFIRM_TTL_SECONDS = 5 * 60;
const BIND_DOMAIN = "stockroom.confirm.v1";
// The form's single field. Keyed so the answer can't be confused with anything else.
const INPUT_KEY = "confirm";

export interface ConfirmPayload {
  tool: string;
  args: string; // SHA-256 (hex) of the arguments, in a fixed key order
}

// Every destructive tool's input schema gets these two OPTIONAL fields, for the
// two-call way. Both are tightly limited, like every other input.
export const confirmationInput = {
  confirmation_token: z
    .string()
    .min(20)
    .max(2048)
    .regex(/^[A-Za-z0-9._-]+$/, "Send back the confirmation_token exactly as you received it.")
    .optional()
    .describe("Only on the second call, when the first call returned a confirmation_token: send it back unchanged."),
  confirm_text: z
    .string()
    .max(64)
    .optional()
    .describe("Only on the second call: the word the USER typed to confirm (ask them; never fill it in yourself)."),
};

// Every destructive tool's output can also be "not done yet, please confirm".
// These fields are added (all optional) to the tool's own output fields as ONE
// flat object: some clients (ChatGPT refused to load tools once) don't handle
// a schema made with "anyOf" or type lists, so no unions here.
export const confirmationFields = {
  status: z.enum(["needs_confirmation", "cancelled"]).optional().describe("Present when nothing was changed yet."),
  summary: z.string().optional(),
  type_this: z.string().optional().describe("The word the user must type to confirm."),
  confirmation_token: z.string().optional(),
  expires_at: z.string().optional(),
};
export const confirmationOutput = z.object(confirmationFields);

// The arguments as one stable string: keys sorted, the confirmation fields
// left out (they are not part of WHAT is approved). Then hashed.
export async function argsHash(args: Record<string, unknown>): Promise<string> {
  const { confirmation_token: _t, confirm_text: _c, ...rest } = args;
  const canonical = JSON.stringify(sortKeys(rest));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

// The codec for ONE request's caller. `bind` ignores the SDK context on
// purpose: the company and user come from the verified token (who), which is
// exactly what we want the state tied to.
export function confirmCodec(secret: string, who: Pick<TenantContext, "orgId" | "userId">, ttlSeconds = CONFIRM_TTL_SECONDS): RequestStateCodec<ConfirmPayload> {
  return createRequestStateCodec<ConfirmPayload>({
    key: secret,
    ttlSeconds,
    bind: () => `${BIND_DOMAIN}\0${who.orgId}\0${who.userId}`,
  });
}

// Does this client say it can show a form? (2026-07-28: capabilities travel
// with every request, in _meta.)
export function canElicitForm(ctx: { mcpReq: { envelope?: object } }): boolean {
  type Caps = { elicitation?: { form?: unknown; url?: unknown } };
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const caps = envelope?.["io.modelcontextprotocol/clientCapabilities"] as Caps | undefined;
  const e = caps?.elicitation;
  if (!e) return false;
  // `elicitation: {}` means form mode (the spec's default).
  return e.form !== undefined || e.url === undefined;
}

// Does this client say it can open a link for the person?
export function canElicitUrl(ctx: { mcpReq: { envelope?: object } }): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const caps = envelope?.["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: { url?: unknown } } | undefined;
  return caps?.elicitation?.url !== undefined;
}

export interface Ask {
  // Replaces "This cannot be undone." for work that is costly rather than destructive.
  note?: string;
  // What will happen, in one or two plain sentences, with the exact target.
  summary: string;
  // The word or number the person must type, e.g. "REMOVE" or "SO-0210".
  word: string;
}

export type Gate =
  | { proceed: true }
  // `result` is returned to the client as is; `outcome` goes to the audit log.
  | { proceed: false; outcome: Outcome; result: unknown };

const typedMatches = (typed: unknown, word: string) => typeof typed === "string" && typed.trim().toUpperCase() === word.toUpperCase();

const plain = (text: string, structured: z.infer<typeof confirmationOutput>) => ({
  content: [{ type: "text" as const, text }],
  structuredContent: structured,
});

// Refusals are errors the model can act on (start again), never a silent "ok".
const refusal = (text: string) => ({ isError: true as const, content: [{ type: "text" as const, text }] });

// The audit log wants to know HOW a call ended (asked, declined, refused). The
// result object itself is sent to the client unchanged, so the outcome is kept
// on the side, keyed by that object (src/guard.ts reads it).
const outcomes = new WeakMap<object, Outcome>();
export const tagOutcome = <T extends object>(result: T, outcome: Outcome): T => (outcomes.set(result, outcome), result);
export const outcomeOf = (result: unknown): Outcome | undefined => (result && typeof result === "object" ? outcomes.get(result) : undefined);

export const INVALID_CONFIRMATION =
  "Not done: that confirmation is not valid for this action. It may have expired (they last 5 minutes), be for other details, " +
  "or belong to someone else. Nothing was changed. Call the tool again WITHOUT confirmation_token to get a new one, and ask the user.";

// What happened with a link we asked the person to open (URL-mode elicitation).
export type LinkStep =
  // This is the client's retry: the person has seen the link.
  | { step: "returned"; accepted: boolean }
  // The client can't open a link itself: put it in the answer as text.
  | { step: "unsupported" }
  // Send this back to the client.
  | { step: "ask"; result: unknown }
  | { step: "invalid"; result: unknown };

export interface Confirmations {
  // Step 20: asks the client to show a URL (never a form for card details).
  // "accept" never means "paid": the caller checks the server's own records.
  openUrl(ctx: ServerContext, tool: string, args: Record<string, unknown>, link: { url: string; message: string }): Promise<LinkStep>;
  gate(ctx: ServerContext, tool: string, args: Record<string, unknown>, ask: Ask): Promise<Gate>;
  // Plugged into the server's `requestState.verify` option: the SDK runs it on
  // every retried request, before the tool's code, and answers -32602 for a
  // state that is changed, expired or bound to someone else.
  verify: RequestStateCodec<ConfirmPayload>["verify"];
}

const stop = (outcome: Outcome, result: object): Gate => ({ proceed: false, outcome, result: tagOutcome(result, outcome) });

export function confirmations(codec: RequestStateCodec<ConfirmPayload>, now: () => Date = () => new Date()): Confirmations {
  const payloadMatches = async (payload: ConfirmPayload | undefined, tool: string, args: Record<string, unknown>) =>
    !!payload && payload.tool === tool && payload.args === (await argsHash(args));

  return {
    verify: (state, ctx) => codec.verify(state, ctx),
    async openUrl(ctx, tool, args, link) {
      // The SDK has already verified the sealed state's signature, expiry and binding.
      const state = ctx.mcpReq.requestState<ConfirmPayload>();
      if (state !== undefined) {
        if (typeof state === "string" || !(await payloadMatches(state, tool, args))) return { step: "invalid", result: tagOutcome(refusal(INVALID_CONFIRMATION), "confirmation_invalid") };
        const response = ctx.mcpReq.inputResponses?.open as { action?: string } | undefined;
        return { step: "returned", accepted: response?.action === "accept" };
      }
      if (!canElicitUrl(ctx)) return { step: "unsupported" };
      const sealed = await codec.mint({ tool, args: await argsHash(args) }, ctx);
      const result = inputRequired({ inputRequests: { open: inputRequired.elicitUrl(link) }, requestState: sealed });
      return { step: "ask", result: tagOutcome(result, "confirmation_requested") };
    },
    async gate(ctx, tool, args, ask) {
      // A) Coming back from the elicitation form. The SDK has ALREADY checked
      //    the requestState's signature, expiry and binding (server.ts plugs
      //    codec.verify into the server); a bad one never reaches this code.
      const state = ctx.mcpReq.requestState<ConfirmPayload>();
      if (state !== undefined) {
        if (typeof state === "string" || !(await payloadMatches(state, tool, args))) return stop("confirmation_invalid", refusal(INVALID_CONFIRMATION));
        const answer = acceptedContent(ctx.mcpReq.inputResponses, INPUT_KEY, z.object({ confirm: z.string().max(64) }));
        if (answer && typedMatches(answer.confirm, ask.word)) return { proceed: true };
        return stop(
          "confirmation_declined",
          plain(`Cancelled: the user did not confirm, so nothing was changed. ${ask.summary}`, { status: "cancelled", summary: ask.summary, type_this: ask.word }),
        );
      }

      // B) The second of two calls: verify the token ourselves (same codec).
      if (typeof args.confirmation_token === "string") {
        let payload: ConfirmPayload | undefined;
        try {
          payload = await codec.verify(args.confirmation_token, ctx);
        } catch {
          payload = undefined; // bad signature, expired, other user or company, garbage
        }
        if (!(await payloadMatches(payload, tool, args))) return stop("confirmation_invalid", refusal(INVALID_CONFIRMATION));
        if (!typedMatches(args.confirm_text, ask.word)) {
          return stop(
            "confirmation_declined",
            refusal(`Not done: confirm_text must be exactly what the user typed, "${ask.word}". Nothing was changed. Ask the user to type it.`),
          );
        }
        return { proceed: true };
      }

      // C) First call: nothing changes yet. Ask the person.
      const sealed = await codec.mint({ tool, args: await argsHash(args) }, ctx);
      if (canElicitForm(ctx)) {
        return stop(
          "confirmation_requested",
          inputRequired({
            inputRequests: {
              [INPUT_KEY]: inputRequired.elicit({
                mode: "form",
                message: `${ask.summary}\n${ask.note ?? "This cannot be undone."} Type ${ask.word} to confirm.`,
                requestedSchema: z.object({ confirm: z.string().max(64).describe(`Type ${ask.word} to confirm`) }),
              }),
            },
            requestState: sealed,
          }),
        );
      }
      const expires = new Date(now().getTime() + CONFIRM_TTL_SECONDS * 1000).toISOString();
      return stop(
        "confirmation_requested",
        plain(
          `Nothing changed yet. ${ask.summary}\nShow this to the user and ask them to type ${ask.word} to confirm. ` +
            `If they do, call this tool again with the SAME arguments plus confirmation_token and confirm_text set to what they typed. ` +
            `The token works for these exact details, for this user only, until ${expires}. Do not confirm on the user's behalf.`,
          { status: "needs_confirmation", summary: ask.summary, type_this: ask.word, confirmation_token: sealed, expires_at: expires },
        ),
      );
    },
  };
}
