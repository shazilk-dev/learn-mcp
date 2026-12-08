// Look at the widgets on your own computer, without Claude or ChatGPT.
//   npm run preview:widgets
// Builds the widgets and a small preview host (widgets/preview/), then serves them
// on http://localhost:4173. It touches no database and no deployed Worker.
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import "./build-widgets.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
await build({
  root: resolve(root, "widgets", "preview"),
  configFile: false,
  logLevel: "warn",
  plugins: [react()],
  build: { outDir: resolve(root, "widgets-dist", "preview"), emptyOutDir: true },
});

const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };
const dist = resolve(root, "widgets-dist");
createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  // The preview host's own files live in widgets-dist/preview; widget pages are /<name>/<name>.html.
  const candidates = [join(dist, "preview", path === "/" ? "index.html" : path), join(dist, path)];
  const file = candidates.find((f) => f.startsWith(dist) && existsSync(f) && statSync(f).isFile());
  if (!file) return void res.writeHead(404).end("not found");
  res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
}).listen(4173, () => console.log("Preview host: http://localhost:4173/?widget=orders-table&scenario=normal"));
