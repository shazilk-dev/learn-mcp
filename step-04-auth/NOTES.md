# Step 04 notes: sign-in, companies and roles

**Live MCP URL:** https://learn-mcp-step-04.akn-shazil.workers.dev/mcp

**Project defence video:** I will add the link here before 13 December 2026.

## What I built

The notes server from step 3, now behind sign-in.

- **Better Auth** is both the sign-in system and the OAuth server that Claude and ChatGPT talk to. Its data (users, sessions, companies, OAuth clients, signing keys) lives in **Cloudflare D1** (`AUTH_DB`, migration in `migrations/0001_better_auth.sql`).
- **`@better-auth/mcp`** (`mcp()`) is the OAuth provider set up for MCP. `/mcp` is wrapped in `requireMcpAuth`, which checks the token's signature, expiry, issuer and audience. Without a valid token it answers `401` with a `WWW-Authenticate` header that points to `/.well-known/oauth-protected-resource/mcp`.
- **Client registration:** `@better-auth/cimd` is installed, so an app can identify itself with a Client ID Metadata Document (its client id is a URL). Dynamic Client Registration is kept only as the fallback the 2026-07-28 spec still allows. Better Auth ships a fetcher for Node.js only, so `src/cimd-fetch.ts` is my Workers version, with an SSRF guard (https only, public host names only, no redirects, 5 second timeout).
- **Companies and roles:** the `organization` plugin. The first sign-up creates a personal company and makes the person its `admin`.
- **Per-user notes:** every KV key is `org:<orgId>:user:<userId>:note:<id>`, built in one place (`notePrefix` in `src/tenant.ts`). Listing uses the same prefix, so another user's keys are out of reach.
- **`list_company_members`** is admin only. A member gets a 403-style tool error.

## How a request is authorized

1. The token's `sub` is the user and its `org_id` claim is the company the person chose when connecting (put there by `customAccessTokenClaims` from the consent reference).
2. On **every** request the role is read from the `member` table, not from the token. A removed member gets `401` on the next call and a demoted admin loses admin rights on the next call, even with a token that has not expired.
3. The verified identity (`userId`, `orgId`, `role`) is handed to the MCP server factory. No tool, resource or prompt takes a company or user id as input.

## Tenant-isolation decision (for the defence)

The company id comes **only** from the verified token, never from a tool argument, and the role is re-checked in the database each time. If a tool took `orgId` as an argument, a model (or text a model had read) could ask for another company's notes. By building the KV prefix from the verified identity in one helper, a bug in one tool cannot read across companies. Tests prove it: user B cannot list, read, delete or open (as a resource) user A's note.

## Things I learned that are not in the README

- Better Auth 1.7.29 no longer ships the old `mcp` plugin that older tutorials show. The current way is `mcp()` from `@better-auth/mcp`, plus `@better-auth/cimd`. Do not register `oauthProvider()` next to it.
- Tests passed but the first deploy crashed with `ZodLazy is not a constructor` (Cloudflare error 10021). Wrangler's bundler wraps zod and forgets to start it before the MCP SDK uses it. `src/zod-first.ts`, imported first in `src/index.ts` and used, fixes it. Reproduce without deploying: `npx wrangler deploy --dry-run` then `npx wrangler dev`.
- Never share a Better Auth instance, or an unfinished promise, between two requests in a Worker: tests hung. `createAuth(env)` is called lazily, once per request.
- The first answer from the discovery route could miss what plugins add, so the route waits for `auth.$context` before answering.

## Security review

| Check | Result |
| --- | --- |
| Token validation | Signature, expiry, issuer and audience (this exact `/mcp` URL) are checked by `requireMcpAuth`. Forged and garbage tokens get 401 (tested). |
| Redirect URIs | Better Auth checks them against the client's registered list. Our consent and sign-in pages only redirect to relative paths or to the URL Better Auth returns. |
| Secrets | `BETTER_AUTH_SECRET` is a Worker secret. Only `.dev.vars.example` with placeholders is committed. The D1 and KV ids in `wrangler.jsonc` are identifiers, not secrets. |
| CORS | Open only on `token`, `register`, `revoke`, `introspect`, `userinfo` and `jwks` (tested). Sign-in, consent and account endpoints send no CORS headers. |
| Roles | Read from the database per request. Removal and demotion take effect immediately (tested). |
| CIMD | Fetching a client's metadata URL is guarded against SSRF (tested). |
| Pages | Strict `Content-Security-Policy`, `no-store`, no framing. |

## Known gaps (honest list)

- **No company picker yet.** The token uses the person's first company. `postLogin.consentReferenceId` in `src/auth.ts` is the one place that decides it.
- **Open sign-up with no email verification.** Anyone can create an account and a personal company. Fine for a bootcamp. A real client would verify email or use SSO.
- **Unauthenticated client registration** (the Dynamic Client Registration fallback) lets anyone create OAuth client rows. Real fixes are rate limiting, which step 16 covers, and turning the fallback off once Claude and ChatGPT both use CIMD.
- **SSO (optional part 9)** was not built.
- **Enterprise-Managed Authorization** (ID-JAG) was not built. Notes on how it differs: SSO proves who a person is when they sign in. Enterprise-Managed Authorization lets the company's identity provider hand the AI app a pass, so an admin decides once who may use the server and nobody clicks a consent screen. Our auth server would have to check the pass against the identity provider's published keys, issuer, audience and expiry, map its subject to a user and company, then issue its own token.

## Tests

41 tests in the Workers runtime (`npm test`): the 28 from step 3 (now sending a token), plus sign-in and consent in the browser path, forged tokens, cross-user access through tools and resources, admin versus member, removal on the next call, CIMD advertised, the SSRF guard, and CORS limits.

## Reflection

**What was hard.** Sign-in. Better Auth had changed from what older tutorials show, tests passed but the first deploy crashed with `ZodLazy is not a constructor`, and tests hung when requests shared one auth instance.

**How I got past it.** I used `mcp()` from `@better-auth/mcp` with the CIMD plugin, added `src/zod-first.ts` after reproducing the crash locally with a dry run and `wrangler dev`, and created the auth instance once per request.

**What I'll learn next on my own.** A company picker, email verification, rate limits on client registration, and how single sign-on differs from Enterprise-Managed Authorization.
