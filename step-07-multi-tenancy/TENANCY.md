# Tenancy decision record: the Stockroom sales server

Date: 2026-12-05. Status: accepted.

A **tenant** is a customer company. One Worker serves all of them, and no company may ever see another's data.

## 1. The three ways to keep data apart

| | Shared tables with row-level security (pool) | Schema per company (bridge) | Database or Neon project per company (silo) |
| --- | --- | --- | --- |
| Isolation | Rows are separated by policies. One wrong policy or a role that skips them exposes everyone | Separated by schema and grants. One wrong grant or `search_path` crosses over | Strongest. Another company's data is not in the database at all |
| Cost | One database for everyone | One database | One database per company. Each also needs its own Hyperdrive config |
| Migrations | Run once | Run once per schema, in one database | Run once per database. Needs a script and a way to notice a failed one |
| Noisy neighbours | Companies share compute | Companies share compute | Each has its own compute |
| Backup and restore | Restoring one company means copying its rows out | Easier per schema, but still one database | Each company can be restored on its own |
| Compliance (own region, own keys, "our data apart") | Hard to promise | Hard to promise | Easy to show |
| Adding a company | Nothing to create | Create a schema and migrate it | Create a database, migrate it, create Hyperdrive, deploy |

Sources: [Neon: multitenancy](https://neon.com/docs/guides/multitenancy), [PostgreSQL: row security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html), [PostgreSQL: schemas](https://www.postgresql.org/docs/current/ddl-schemas.html), book lesson 19.7.

## 2. Decision

- **Shared tier (default):** shared tables with forced row-level security (built in step 6). Every new company starts here.
- **Enterprise tier:** its own Neon **project** (`stockroom-enterprise`), reached through its own Hyperdrive config (`HYPERDRIVE_ENTERPRISE`). It runs the same numbered migrations, and row-level security stays on there too.
- **Not schema per company:** it has the migration work of many databases without their isolation. Neon's guide advises against it for software-as-a-service.

**Neon's guide prefers a project per tenant.** We still choose shared tables by default, for three reasons: most of Stockroom's customers are small distributors who do not pay for their own database; every extra database needs its own Hyperdrive config, and the Workers Free plan allows 10 ([Hyperdrive limits](https://developers.cloudflare.com/hyperdrive/platform/limits/)); and every migration would run once per company. Neon's guide also calls shared tables a good starting point. A company that must be kept apart moves to the enterprise tier.

## 3. Where the company comes from

1. At connect time the user signs in. With more than one company they pick one on `/select-company`. The choice is checked against the membership table.
2. The access token carries that company (`org_id`). The refresh token keeps the same company, so a token speaks for one company for its whole life. No tool switches company; to work elsewhere you reconnect.
3. On **every** request the Worker checks the membership in D1 and reads the current role. A removed member gets 401 on the next call; a demoted admin is refused on the next admin call.
4. The **tier** comes from the `tenants` table in the shared database. Only an owner script writes it.

The result is one object, `{ orgId, userId, role, tier, requestId }` (`src/tenant.ts`). No tool, resource or prompt takes a company id or user id as input.

## 4. The tenant router

| Case | What happens |
| --- | --- |
| No row in `tenants` | Shared database |
| Row says enterprise, binding exists | Dedicated database. Every transaction first checks that this database's own `tenants` row names the same company |
| Row names a binding the Worker does not have | Refused |
| The dedicated database does not name this company | Refused |
| The lookup fails | Refused |

It **never falls back to the shared database**: that would silently put an enterprise company's data in the wrong place.

**Caching.** Only a "dedicated" answer is cached in KV (60 seconds, `org:<orgId>:route`). "Shared" is looked up every time, so a company that has just moved to enterprise cannot keep writing to the shared database from a stale cache. A stale "dedicated" answer is still checked by the dedicated database itself.

## 5. Every place company data is touched

| Place | What it holds | How it gets the company | What stops a crossing |
| --- | --- | --- | --- |
| Tools `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_order`, `get_sales_summary`, `find_customers_and_products`, `create_order` | Sales rows in Neon | The router's database, bound to the context's company | `org_id = $1` in every query, forced row-level security, company set per transaction |
| Tools `get_company_settings`, `update_company_settings` | `company_settings` in Neon, cached in KV | Context | Row-level security; KV key `org:<orgId>:settings`; admin check for the update |
| Tools `list_my_companies`, `list_company_members`, `invite_member`, `remove_member` | Auth data in D1 | Context (`userId` for my companies, `orgId` for members) | Every statement filters on the context's value; admin check |
| Resource `stockroom://orders/{orderNumber}` | One order | Context | Same query filter and policies; "not found" reads the same for another company's order |
| Prompts | none | n/a | The server registers no prompts |
| KV | Settings and dedicated routes | `tenantKey(ctx, ...)` | The key starts with the company; parts may not contain `:` |
| Logs | One line per call | `tenant: "org:<orgId>"`, `requestId`, `db` | Never rows, SQL, emails or database error text |
| Notes in KV | none since step 5 | n/a | n/a |
| Durable Objects, queues, Workflows, tasks, events (later steps) | none yet | `tenantObjectName(ctx)` and `TenantEnvelope` | The handler must re-check membership before acting |

## 6. A company's life

- **Create.** A first sign-up creates a personal company with that person as admin.
- **Invite.** An admin calls `invite_member`. The tool returns a single-use link that expires after 48 hours. There is no email sender, so the admin sends the link privately. The person signs in with the invited email and accepts.
  - Remaining risk: emails are not verified, so someone who gets the link and registers that email first could join. The link is the secret. (Better Auth advisory CVE-2026-53514 was about accepting invitations with unverified emails; its fix is older than the version used here, 1.7.29.) A production system should send the link by email and require verification.
- **Work in another company.** Disconnect and reconnect the connector, then pick the company.
- **Remove.** `remove_member` deletes the membership, that person's tokens and consents for this company, and any pending invitation. The next call fails.
- **Move to enterprise.** Create the dedicated database, migrate it, run `npm run tenants:set`. Rows already in the shared database are **not** copied automatically; copy and verify them before switching a company that has data.
- **Close.** There is deliberately no tool for this. The owner: (1) deletes the organization in D1, which removes its members and invitations, so every token for it fails on the next call; (2) exports the company's rows for the client; (3) deletes its rows in the shared database, or deletes its dedicated project, its Hyperdrive config and its `tenants` row; (4) lets the KV entries expire (at most 5 minutes).

## 7. Per-company settings and limits

Currency (a label for the amounts, not a conversion), the month the fiscal year starts, a sales threshold that marks weak groups in summaries, and a daily limit on orders created through the server. The limit also keeps one busy company from filling the shared database (a first answer to noisy neighbours; rate limits come in step 11).

## 8. Single sign-on (not built in this step)

The step marks it optional. Better Auth's [SSO plugin](https://better-auth.com/docs/plugins/sso) can link a company's OpenID Connect provider to its organization, so that its staff sign in with their work account and join that company. Unlike one sign-in provider for the whole server (step 4), each company would register its own provider and domain. Someone who belongs to two companies would still pick one on `/select-company`. It needs `@better-auth/sso`, a new D1 migration, a trusted origin per provider and a real identity provider to test against, so it is left for after this step is complete.

## 9. Test results

Last run: 6 December 2026, on my PC.

| Check | Result |
| --- | --- |
| Type check (`npm run typecheck`) | Passes |
| Worker tests (`npx vitest run`), with a fake sales database and a local D1 and KV | 90 of 90 pass |
| SQL tests on two real Neon dev databases (`npm run test:sql`) | 66 of 66 pass, including the 13 two-database cross-tenant tests |

The two databases are the `step-07-dev` branch of my main Neon project (shared) and the `step-07-dev` branch of a separate project, `stockroom-enterprise` (dedicated). Migrations 0009 and 0010 were applied to the first, and 0001 to 0010 to the empty second one.

The real run also showed a warning from the database driver: some tools sent two queries at once on one transaction's single connection, which the next major version of `pg` will not allow. The tools now run those queries one after another, and the warning is gone.

### Planted bugs

To prove the tests can fail, I broke the code on purpose, one bug at a time, ran the tests, and put the code back. (These runs used the Worker tests and a temporary in-memory Postgres, [PGlite](https://pglite.dev/), on 5 December.)

| Planted bug | Caught by |
| --- | --- |
| The order query loses its company filter | The query check. Row-level security alone still hid the rows, which is why both layers have a test |
| The router uses the shared database when a binding is unknown | 2 router tests |
| The dedicated database no longer has to confirm the company | The "wrong wiring or stale cache" router test |
| The route cache key has no company in it | 7 Worker tests and 5 SQL tests |
| The settings cache key has no company in it | 2 Worker tests and 1 SQL test |
| Membership is not checked again on each request | 2 removal tests |
| The company is set for the whole connection, not one transaction | The transaction test and the query check |
| The order resource may be cached publicly | The order resource test |
| `remove_member` skips its own admin check | The stale-admin test |

The first run of this exercise found two gaps: no test noticed bug 1 in the order resource, or bug 9. I added the resource to the query check and wrote the stale-admin test, and both bugs are now caught.
