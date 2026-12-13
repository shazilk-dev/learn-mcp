import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// `cf build`, `cf dev` and `cf deploy` bundle the Worker with Vite through
// Cloudflare's plugin, which reads cloudflare.config.ts. (The widgets have
// their own Vite build: scripts/build-widgets.ts.)
export default defineConfig({
  plugins: [cloudflare()],
});
