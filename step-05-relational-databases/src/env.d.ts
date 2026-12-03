// Secrets are not in wrangler.jsonc (that file is committed), so `wrangler types`
// can't see them. Declare them here so the code type-checks everywhere.
// Set the real values with `wrangler secret put BETTER_AUTH_SECRET` and
// `wrangler secret put DATABASE_URL` (and in .dev.vars for local runs).
interface Secrets {
  BETTER_AUTH_SECRET: string;
  // Neon connection string for this step's branch (step-05).
  DATABASE_URL: string;
}
// `env` passed to fetch() uses the global Env; `import { env } from
// "cloudflare:workers"` uses Cloudflare.Env. Add the secrets to both.
interface Env extends Secrets {}
declare namespace Cloudflare {
  interface Env extends Secrets {}
}
