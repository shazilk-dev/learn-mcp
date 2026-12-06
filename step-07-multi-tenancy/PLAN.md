# Step 07 plan: multi-tenancy

Written 2026-12-05. This is a plan only. No code changes until I approve it.

## 1. Facts checked on 2026-12-05

| Fact | Source | What it means here |
| --- | --- | --- |
| `better-auth` and `@better-auth/*` 1.7.29, `@modelcontextprotocol/server` 2.4.0, `zod` 4.6.7, `pg` 8.23.1 are the latest | `npm view` | Keep them |
| Newer: `agents` 0.35.0 (released 2026-12-04), `wrangler` 4.171.0, `@cloudflare/vitest-plugin` 1.10.3 | `npm view` | Keep the step 6 pins. A one-day-old release adds risk and no needed feature |
| Neon Free: 100 projects, 10 branches per project (root included), 100 CU-hours and 1 GB per project | [Neon plans](https://neon.com/docs/introduction/plans) | A dedicated project is free. Branches in the main project will run out during later steps |
| Hyperdrive on Workers Free: 10 configs per account | [Hyperdrive limits](https://developers.cloudflare.com/hyperdrive/platform/limits/) | Step 07 uses 2 more. At 2 per step the limit is reached around step 11 |
| KV: a change can take 60 seconds or more to show in other locations. Free: 1,000 writes a day, 1 write a second per key | [How KV works](https://developers.cloudflare.com/kv/concepts/how-kv-works/), [limits](https://developers.cloudflare.com/kv/platform/limits/) | KV only caches settings. Role, membership and tier are never read from KV |
| Neon's guide prefers a project per tenant, and calls shared schema "a good starting point" | [Neon multitenancy](https://neon.com/docs/guides/multitenancy) | TENANCY.md must say why we still choose shared by default |
| Better Auth `createInvitation` and `removeMember` need a session cookie. `addMember` is server-only | [Organization plugin](https://better-auth.com/docs/plugins/organization), installed 1.7.29 source | A tool only has a bearer token, so it uses the plugin's own adapter and repeats the plugin's checks |
| Company choice: `postLogin` with a picker page, `organization.setActive`, then `oauth2.continue` | [Sign-in flow](https://better-auth.com/docs/plugins/oauth-provider/sign-in-flow) | This is how a token gets its company. The refresh token keeps the same reference |
| CVE-2026-53514: invitations could be accepted with an unverified email. Fixed before 1.7.29 | [Better Auth June 2026 security update](https://better-auth.com/blog/security-update-june-2026) | We have no email sender, so the secret invitation link is the guard (see 3.5) |

## 2. State of the folder

`step-07-multi-tenancy/` has the step 6 copy. While I planned, another local session on this PC was renaming it to step 07. The D1 and Hyperdrive ids are now zero placeholders. Only one session should write here.

## 3. Design

### 3.1 Isolation model (goes into TENANCY.md)

Shared tables with row-level security for most companies. A separate Neon project for the "enterprise" tier. Not schema per tenant: migrations multiply and Neon does not recommend it. Not a project for everyone: every migration runs once per company and each needs its own Hyperdrive config, and the free plan allows 10.

### 3.2 Tenant context (`src/tenant.ts`)

- `{ orgId, userId, role, tier, requestId }`, built once per request.
- `orgId` and `userId` come from the verified token. `role` is read from D1 on every request. `tier` is read from the `tenants` table.
- No membership row means 401.
- `tenantKey(ctx, ...parts)` gives `org:<orgId>:...`. `tenantObjectName(ctx)` gives `org:<orgId>:user:<userId>`. `TenantEnvelope` is `{ orgId, userId, requestId }`.
- The helpers refuse empty parts and parts containing `:`, so one name can't imitate another.

### 3.3 Tenant router (`src/router.ts`)

- Migration `0009_tenants.sql`: `tenants(org_id, tier, db_binding)` in the shared database, forced RLS, `app_connector` can only SELECT. `db_binding` is unique, so two companies can't share a dedicated database.
- Only an owner script (`npm run tenants:set`) writes it. No tool can change a tier.
- No row means shared tier. A row naming an unknown binding, or a failed lookup, means refuse. Never fall back to shared.
- The dedicated database holds its own `tenants` row, and the router checks it matches the caller. A wrongly wired binding is then refused.
- Tools still call `db.forTenant`. They never see the tier.
- The log line gets `tenant`, `requestId` and `db` (shared or dedicated), so I can show where each query went.

### 3.4 Company picker (`src/auth.ts`, `src/pages.ts`)

- One company: used without asking.
- More than one: a `/choose-company` page, shown on every new connection.
- `consentReferenceId` checks membership in D1 and throws if the chosen company isn't mine.
- No tool switches company. To work elsewhere, disconnect and reconnect.

### 3.5 Tools

| Tool | Who | Input | Annotations |
| --- | --- | --- | --- |
| `list_my_companies` | anyone | none | read-only |
| `get_company_settings` | anyone | none | read-only |
| `update_company_settings` | admin | currency, fiscal year start month, sales threshold, max order lines | destructive, idempotent |
| `invite_member` | admin | email, role (member or admin) | not destructive |
| `remove_member` | admin | email, confirm | destructive, idempotent |

- No tool takes a company id or user id.
- Settings do real work: the currency labels amounts (it does not convert, and the description says so); the fiscal year start adds `this_fiscal_year` and `last_fiscal_year`; the sales threshold marks groups below target in the summary; max order lines is enforced by `create_order`.
- Migration `0010_company_settings.sql`: forced RLS, `app_connector` can SELECT, INSERT and UPDATE.
- KV key `org:<orgId>:settings`, deleted on update, 5 minute expiry so a stale copy can't live long.
- `invite_member` returns a single-use link (48 hours). The admin sends it privately. The invited person signs in with that email and accepts on our page. Pending invitations are never listed by email, because emails are not verified. Remaining risk: whoever gets the link and registers that email first gets in.
- `remove_member` refuses removing myself or the last admin, and deletes that person's refresh tokens for this company. Without `confirm: true` it only previews. Elicitation comes in step 16.
- One message for "not a member here", whether or not the email exists elsewhere.
- New resource `sales://orders/{order_id}`, so the "guess a resource URI" test has something real to attack. Step 6 has no resources, prompts or notes. No prompt is added, and a test checks the prompt list is empty.

### 3.6 Scripts

- `db:migrate:all` and `db:migrate:all:prod`: same numbered files on every database; fails if a tenant names a database with no connection string.
- `tenants:set`, and a `--target` option on the seed script.

## 4. Tests (`tests/tenancy/`, run by `npm test`)

Two companies: A shared, B dedicated. Two real Neon dev databases for the SQL part. Without their connection strings that part fails with a clear message; it does not silently skip.

| Attack | Must happen |
| --- | --- |
| Guess B's order id through the resource, filters and `create_order` | Same "not found" as a missing id |
| Every tool and resource, called as A through the real router and databases | Nothing of B's |
| Query with `WHERE org_id` removed | RLS returns nothing of B's |
| Extra `org_id` or `user_id` argument; schema scan of every tool | Ignored or refused; no tool declares one |
| Build B's KV key from A's input | Not possible |
| Choose a company I don't belong to | Refused |
| Removed member's old token and refresh token | Refused on the next call |
| Demoted admin calls an admin tool | 403 |
| Wrong or missing dedicated binding | Refused, no fallback |
| Member invites, removes or updates settings | 403 |
| Invitation accepted by another email, twice, or expired | Refused |

Also: keep all step 6 tests passing; add the new tables to the query check and role check; plant bugs one at a time (no `WHERE`, wrong router binding, cache key without company) and record which test caught each.

## 5. Order of work

| Phase | Work | I must do or approve |
| --- | --- | --- |
| 0 | Confirm copy, install, typecheck, tests | nothing |
| 1 | TENANCY.md and the list of places that touch company data | read it |
| 2 | Tenant module, helpers, negative tests | nothing |
| 3 | Neon: branches `step-07` and `step-07-dev`; new project for the dedicated database with the same two branches | approve; set `app_connector` passwords; fill `.dev.vars`, `.env`, `.env.production` |
| 4 | Migrations 0009 and 0010, router, migrate-all script | approve remote migrations on dev |
| 5 | Picker page, settings, members, resource | nothing |
| 6 | Cross-tenant suite, planted bugs, results into TENANCY.md | nothing |
| 7 | Create D1 `learn-mcp-auth-07`, a KV namespace, 2 Hyperdrive configs (caching off); migrate; set secret; dry run; deploy | approve each; type connection strings and the secret |
| 8 | Make test accounts, set B to enterprise, seed both, test in Claude and ChatGPT, screenshots | real accounts and screenshots |
| 9 | A real person runs the acceptance test; NOTES.md; checklist and grade; commit, tag, push | get the person; commit |

`/mcp` for step 6 and earlier is not touched.

## 6. Acceptance test (run by a real person, not Claude)

1. Admin of A and admin of B each list orders and see only their own.
2. A invites the second person as member; they accept by the link, reconnect and choose A.
3. As member, changing settings is refused. As admin it works.
4. Asking for the other company's order id is refused.
5. After removal, the very next call fails.

Repeat in Claude and ChatGPT.

## 7. Decisions for me

1. Single sign-on (optional in the README). Recommended: leave it out until everything else is passed and tagged. It needs a real identity provider, `@better-auth/sso` and a D1 migration, and the deadline is 13 December.
2. Dedicated database as a separate Neon project. Recommended: yes.
3. Invitation by secret link without email verification. Recommended: yes, with the risk in 3.5.
4. Branch space: `step-06-dev` was a throwaway. Deleting it frees a branch. Nothing is deleted without my OK.

## 8. Risks

- Neon free branch limit and the Hyperdrive limit of 10 will bite in later steps. Plan cleanup before step 8; never delete anything a grader still needs.
- Real Neon is slow from here; the SQL suite took about 3 minutes in step 6 and will take longer.
- Behaviour of resource caching hints in the SDK, and of the picker inside Claude and ChatGPT, still has to be proven while building.
