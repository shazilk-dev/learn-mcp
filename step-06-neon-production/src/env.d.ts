// Secrets are not in wrangler.jsonc (that file is committed), so `wrangler types`
// can't see them. Declare them here so the code type-checks everywhere.
// Set the real value with `wrangler secret put BETTER_AUTH_SECRET` (and in
// .dev.vars for local runs).
//
// There is no database secret any more: the Worker reaches Neon through the
// HYPERDRIVE binding (wrangler.jsonc), and the connection string, with the
// app_connector password, is stored inside Cloudflare's Hyperdrive config.
interface Secrets {
  BETTER_AUTH_SECRET: string;
}
// `env` passed to fetch() uses the global Env; `import { env } from
// "cloudflare:workers"` uses Cloudflare.Env. Add the secrets to both.
interface Env extends Secrets {}
declare namespace Cloudflare {
  interface Env extends Secrets {}
}
