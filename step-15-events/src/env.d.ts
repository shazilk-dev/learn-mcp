// Secrets are not in cloudflare.config.ts (that file is committed), so
// `cf workers types` can't see them. Declare them here so the code type-checks
// everywhere. Set the real value with `cf workers secrets update
// BETTER_AUTH_SECRET` (you run it and paste the value; .dev.vars for local runs).
//
// There is no database secret any more: the Worker reaches Neon through the
// HYPERDRIVE binding (cloudflare.config.ts), and the connection string, with the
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
