// Secrets are not in wrangler.jsonc (that file is committed), so `wrangler types`
// can't see them. Declare them here so the code type-checks everywhere.
// Set the real value with `wrangler secret put BETTER_AUTH_SECRET`.
interface Env {
  BETTER_AUTH_SECRET: string;
}
