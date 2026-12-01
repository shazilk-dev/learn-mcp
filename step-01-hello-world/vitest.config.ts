import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), using wrangler.jsonc.
export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
  // The very first request has to load and compile the server code, which can
  // take more than vitest's default 5 seconds on a cold machine (it did on
  // Windows). Later requests take milliseconds, so this only affects the first.
  test: { testTimeout: 30_000 },
});
