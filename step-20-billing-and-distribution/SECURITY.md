# Security: Stockroom sales assistant (step 16)

This is the threat model of the server in this folder: what can go wrong, what stops it, and **the test that proves it**. Every row has a passing test. If a row has no test, it is not a fix, it is a hope.

How to read the table: **Risk** is what an attacker (or a mistake) could do. **Fix** is the control in the code. **Proof** is the test file and the name of the test. Run them all with `npm test` (Worker tests plus SQL tests) and `bash scripts/check-security.sh` (static checks).

## What we protect, and from whom

| Asset | Why it matters |
|---|---|
| Each company's sales data (orders, customers, policies, reports) | A leak from one company to another ends the product. |
| The right to change things (settings, members, playbook, policies, imports) | A wrong change hurts a real business. |
| Tokens and secrets (`BETTER_AUTH_SECRET`, `CONFIRM_STATE_SECRET`, database strings) | Whoever holds them can act as anyone. |

| Who | What they can do |
|---|---|
| Someone with no account | Send requests to `/mcp` with no token, a stolen-looking token or a forged one. |
| A member of company A | Use the app normally, then try to reach company B, or to do admin things. |
| A malicious customer, file or event | Put text in a customer name, a CSV or an event that tries to talk to the AI model. |
| The AI model itself | Be tricked by that text and call a destructive tool the person never asked for. |
| Time | A person is removed or demoted while their background work is still running. |

## The threats, ranked, with their fixes and proofs

| # | Risk | Fix | Proof (test) |
|---|---|---|---|
| R1 | **No token, a forged token, or a token meant for another server** is accepted | Every request is verified against our own keys (signature, issuer, audience = this `/mcp`, expiry) by `requireMcpAuth`. A failed check is `401` with a `WWW-Authenticate` header pointing at the discovery page and naming the scopes. The server never forwards a user's token to anything else (no token passthrough). | `test/security.test.ts` R1: "no token", "garbage and forged token", "cannot even get a token meant for another server", "never passes a user's token on"; `scripts/check-security.sh` check 1 |
| R2 | **An app does more than the person allowed** (a read-only connection changes data) | Three scopes: `stockroom:read`, `stockroom:write`, `stockroom:admin`. Every tool names its scope in one table (`src/tool-policy.ts`); the server refuses to start if a tool is missing from it. A token without the scope gets `403 insufficient_scope` naming the scope to ask for, **before** any tool code runs. | R2: "every tool has a scope", "sign-in scopes only is refused", "a read-only token reads but cannot change", "read and write but not admin" |
| R2b | **A valid token outlives the person's rights** (removed or demoted) | The role is a second, independent guard: membership and role are re-read from the database on **every** request, so removal or demotion works on the next call even though the token and its scopes are still valid. | R2: "the role is the second guard"; `tests/tenancy/worker.test.ts`: "a demoted admin is refused on the next call with the same token", "remove_member asks first, then removes: next call 401" |
| R3 | **A destructive tool acts on the first call**, because the model was fooled or the person misclicked | Six destructive tools (`remove_member`, `clear_draft`, `update_company_settings`, `update_company_playbook`, `add_policy_document`, `cancel_report`) never act on the first call. They ask the person to confirm. Clients that can show a form get an `input_required` question; others get a plain `needs_confirmation` result and the two-call way (a `confirmation_token` plus the word the **person** types). The server refuses to start if a destructive tool does not ask. | R3: the six first-call tests, "forms path", "wrong word or no cancels", "two-call way"; the guard test "the six destructive tools exactly match the ones that ask" |
| R3b | **A confirmation is forged, replayed, reused or stolen** | The `requestState`/`confirmation_token` is signed with HMAC-SHA-256 (`CONFIRM_STATE_SECRET`, the SDK's `createRequestStateCodec`), expires after 5 minutes, and is bound to the **company and user** who were asked, to the **tool**, and to a hash of the **exact arguments**. Another user, another company, another tool, a changed argument, a tampered or expired token are all refused and nothing is written. The state holds only the tool name and a hash, so nothing secret is in it even though it is only signed, not encrypted. | R3 + R3b: "tampered requestState (-32602)", "another user in another company", "bound to the exact arguments", "changed argument", "another tool", "replayed by ANOTHER COMPANY", "tampered, truncated or made-up token"; R3b: "opens for the same company and user, refuses…", "expires", "holds no secret" |
| R4 | **Prompt injection: text other people wrote tells the model what to do** (a customer name, a CSV cell, a policy document, an event) | Three layers. (1) Tools that show text written by other people (`untrusted: true` in the policy table) add a notice block saying it is data, not instructions. (2) Even a model that obeys it cannot do harm alone: every destructive action needs the person's own confirmation (R3). (3) The sign-in pages and widgets never put such text in HTML (`textContent` only). | R4: "an injected customer name is shown as data, with a notice, and the model obeying it still cannot change anything", "an injected CSV import", "every tool that shows text is labelled"; `check-security.sh` check 2 |
| R5 | **Bad input**: huge, malformed or smuggled arguments; SQL or path tricks | Every input is a strict Zod schema (types, ranges, lengths, formats, enums). All SQL uses bound parameters, never string-building. A tool takes no company or user id at all. Arguments a tool does not declare are ignored. | R5: "oversized, malformed and out-of-range arguments are refused", "smuggled org_id, user_id, role are ignored"; `test/query-check.test.ts` (parameterised SQL) |
| R6 | **Secrets leak** (into an error, a log, an audit row or the repo) | Database failures return a fixed, friendly message; the real error is logged without the connection string. Audit rows hold ids and codes only, with database CHECK constraints on the text columns. Secrets are Worker secrets; `.dev.vars` is git-ignored and `.dev.vars.example` holds placeholders. | R5: "a database failure that quotes the connection string reaches neither the result nor the logs", "no secret in unauthenticated endpoints"; R6: "holds no argument, result, email or token"; `check-security.sh` checks 3, 4, 7 |
| R7 | **Abuse and runaway use** (hammering write tools, including the confirmation questions) | A per-user limit of 20 write calls a minute in a Durable Object (strongly consistent, so parallel calls cannot sneak past). A question asking for confirmation counts as a call, so it cannot be used to hammer a tool. | R7 test; `test/drafts.test.ts` (the full limit) |
| R8 | **Nobody can say who did what** | An append-only audit log (`audit_log`, migration `0019`): company, who (a user id, or a `service:` identity), which tool, the outcome code, the request id and how long it took. It never stores arguments or results. The app role can only `SELECT` and `INSERT`: `UPDATE`, `DELETE` and `TRUNCATE` are denied. Row-level security shows each company only its own rows. A failing audit write never breaks the tool call; it falls back to a structured log line. | R6: "one row per tool call with exactly these fields", "records a rate-limited call", "a failing audit write never breaks the tool call"; `test/sql/audit.test.ts` (7 tests: isolation, append-only, constraints, service identity) |
| R9 | **Stale authority in background work**: a person is removed or demoted while their import, report, task or event delivery is running | Background work re-checks the person's **current** membership and role in the database right before each consequential action, never trusting what was true when it started. If the right is gone it stops, records why, and does nothing. Work with no person behind it (dead-letter handling, event delivery) runs as a named service identity with the least scope it needs, and the audit log says so. Each stop writes an audit row (`stopped_no_authority`). | `test/imports.test.ts`: "refuses the remaining batches when the user is removed from the company / demoted mid-import"; `test/reports.test.ts`: "does NOT publish when the approver is demoted between the approval and the publish step"; `test/tasks.test.ts`: "is cancelled when a yes arrives after the starter was removed"; `test/events.test.ts`: "re-checks membership at delivery: a removed member's subscription is dropped" |
| R10 | **Cross-tenant attacks** (company A reaching company B's data) | The company comes only from the verified token. Every business table has `org_id` with **forced** row-level security (`USING` and `WITH CHECK` on the company set per transaction), a connector role without `BYPASSRLS`, and Hyperdrive query caching off. Names (KV keys, Durable Objects, caches) start with the company. A guessed id of another company looks exactly like a missing one. | `tests/tenancy/worker.test.ts` and `tests/tenancy/sql/cross-tenant.test.ts` (the whole cross-tenant suite, now also covering `audit_log`); `test/sql/isolation.test.ts` ("matrix 1: reads", writes, policies); security R3b "replayed by ANOTHER COMPANY" |
| R11 | **Webhook abuse** (our server is made to call internal addresses, or events are forged) | Event subscriptions accept only `https` names (no IPs, no local names, no user:password, no other ports), prove they want the events with a signed challenge, and every delivery is signed. | `test/events.test.ts`: "refuses addresses it must never call", "sends each new event, signed", "proves the endpoint wants our events" |
| R12 | **Supply chain and old code paths** | Versions are pinned and `package-lock.json` is committed. The deprecated `McpAgent` class and the v1 SDK are banned by a static check. | `check-security.sh` check 6 |

## Billing threats (step 20)

| # | Risk | Fix | Proof (test) |
|---|---|---|---|
| R13 | **A company gets paid features for free, or changes another company's plan** (a forged webhook, or metadata naming another company) | The webhook checks Stripe's signature over the raw bytes and refuses live events. The company comes only from our own record of the Checkout session or subscription id, never from metadata. That lookup can read one row and write nothing. Plan tables have forced row-level security. | `test/billing.test.ts` "Stripe's webhook"; `test/sql/billing.test.ts` |
| R14 | **Replayed or out-of-order events** undo a cancellation | Each event id is stored in the same transaction as the change; an older event is ignored; the subscription is read again from Stripe instead of trusting the event's copy. | "counts a repeated event once, and ignores one older"; `test/sql/billing.test.ts` "the same event twice counts once" |
| R15 | **The limit is passed by sending many calls at once**, or a cancelled company's queued work still runs | One Durable Object per company counts with no `await` between read and write. The plan is read on every call, and again by the report Workflow and the import consumer before they act. If the plan cannot be read, nothing runs. | "twenty calls at once cannot pass a limit of five"; "fails closed"; "a cancelled plan stops work that was already queued" |
| R16 | **Someone is tricked into paying for another company** with a link | The link opens our own page, not Stripe. The person signs in there, must be the person the link was made for, and must be an admin of that company now. The link is signed and lasts 30 minutes. A form posted from another site is refused. | `test/billing.test.ts` "the upgrade page" |

Card details never reach this server. Only Stripe **test mode** keys are accepted.

Two more secrets, both typed by me in my own terminal: `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`. To rotate either, make a new one in the Stripe dashboard, run `cf workers secrets update <NAME>`, then deploy.

## Secrets and rotation

| Secret | What it protects | How to rotate | Effect |
|---|---|---|---|
| `BETTER_AUTH_SECRET` | Sign-in sessions, token signing keys' protection | `cf workers secrets update BETTER_AUTH_SECRET` (the person pastes a fresh random value in their own terminal), then deploy | Everyone signs in again; apps reconnect |
| `CONFIRM_STATE_SECRET` | The seal on confirmations (R3b). A **different** value from the one above, at least 32 characters. | `cf workers secrets update CONFIRM_STATE_SECRET`, then deploy | Open confirmations stop working (they live 5 minutes anyway); the person just asks again |
| Neon owner string (migrations only) | Schema changes | Reset the role password in the Neon console, update the git-ignored `.env.production` on the machine that runs migrations | The Worker is not affected: it uses Hyperdrive, which holds the app role's string |
| Hyperdrive origin string | The Worker's database access | Reset the `app_connector` password in Neon, then `cf hyperdrive update` | Brief errors until updated |

Nothing here is ever pasted in a chat or committed. If one leaks, rotate it first, then investigate.

## Honest limits (what this step does not do)

1. **The two-call way relies on the model relaying the word the person typed.** A model that lies about what the person typed could pass a word it invented. The seal stops forged tokens and changed arguments, but cannot see who typed the word. Clients that show a form (the first path) do not have this gap. This is why the form path is preferred when the client supports it.
2. A scope refusal (`403`) happens before the tool runs, so it is **not** in the audit log. It shows up in the Worker's request logs.
3. `stockroom:admin` is an app-level permission; the person's database role is checked separately (R2b). Both must allow an action.
4. Removing a **single product** from a draft (`clear_draft` with `product_id`) is not confirmed: it only edits the person's own private draft and is undoable by adding the product again.
5. A confirmation question uses one slot of the write limit (R7). This is deliberate.
6. Audit rows are not yet shipped to an external log store or alerted on. That is step 17 (observability).
7. Untrusted-text notices lower the risk of injection; they cannot remove it. The real defence is that destructive actions need the person's own confirmation and every action is limited by scope, role and tenant.
