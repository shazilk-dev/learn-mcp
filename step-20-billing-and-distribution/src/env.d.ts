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
  // Step 16: signs the confirmation a destructive tool asks for (src/confirm.ts).
  // At least 32 characters. A DIFFERENT value from BETTER_AUTH_SECRET, so
  // leaking one never weakens the other. Rotate with `cf workers secrets update
  // CONFIRM_STATE_SECRET`: confirmations still open (5 minutes) simply stop working.
  CONFIRM_STATE_SECRET: string;
  // Step 20: Stripe TEST mode only (src/stripe-gateway.ts refuses a live key).
  // STRIPE_WEBHOOK_SECRET is the signing secret of the webhook endpoint (whsec_...).
  STRIPE_SECRET_KEY: string;
  STRIPE_WEBHOOK_SECRET: string;
}
// `env` passed to fetch() uses the global Env; `import { env } from
// "cloudflare:workers"` uses Cloudflare.Env. Add the secrets to both.
interface Env extends Secrets {}
declare namespace Cloudflare {
  interface Env extends Secrets {}
}
