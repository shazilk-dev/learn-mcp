// Level 3 browser check: drives claude.ai in a separate Chrome profile over the
// Chrome DevTools Protocol. The user signs in by hand; this never types a password.
// Usage: node drive-claude.mjs <outDir> <name> "<prompt>"
import { writeFileSync, mkdirSync } from "node:fs";

const [outDir, name, prompt] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const targets = await (await fetch("http://127.0.0.1:9333/json")).json();
const page = targets.find((t) => t.type === "page" && t.url.includes("claude.ai")) ?? targets.find((t) => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let id = 0;
const pending = new Map();
const errors = [];
ws.addEventListener("message", (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error")
    errors.push(m.params.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 300));
  if (m.method === "Runtime.exceptionThrown") errors.push(String(m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text).slice(0, 300));
});
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const evalJs = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await send("Runtime.enable");
await send("Page.enable");
await send("Page.navigate", { url: "https://claude.ai/new" });
await sleep(6000);
const ok = await evalJs(`(() => { const el = document.querySelector('div[contenteditable="true"]'); if (!el) return false; el.focus(); document.execCommand('selectAll'); document.execCommand('delete'); return true; })()`);
if (!ok) { console.log("NO_COMPOSER: is the user signed in?"); process.exit(2); }
await send("Input.insertText", { text: prompt });
await sleep(1000);
// Click the send button (Enter alone was not reliable).
const sent = await evalJs(`(() => { const b = document.querySelector('button[aria-label="Send message"]'); if (!b || b.disabled) return false; b.click(); return true; })()`);
if (!sent) {
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
}
// Wait for the reply to start and then finish: the "Stop response" button
// appears while Claude answers and goes away when it is done (max 4 minutes).
const busy = `!!document.querySelector('button[aria-label="Stop response"]')`;
let last = "";
for (let i = 0; i < 15 && !(await evalJs(busy)); i++) await sleep(1000);
for (let i = 0; i < 120 && (await evalJs(busy)); i++) await sleep(2000);
await sleep(5000); // let the widget iframe render
last = await evalJs(`document.querySelectorAll('iframe').length + ' iframes'`);
// Scroll the conversation to the end so the widget is on screen.
await evalJs(`[...document.querySelectorAll('*')].filter(e => e.scrollHeight > e.clientHeight + 50 && getComputedStyle(e).overflowY.match(/auto|scroll/)).forEach(e => e.scrollTop = e.scrollHeight)`);
await sleep(3000);
const shot = await send("Page.captureScreenshot", { format: "png" });
writeFileSync(`${outDir}/${name}.png`, Buffer.from(shot.result.data, "base64"));
const text = await evalJs(`[...document.querySelectorAll('[data-testid="user-message"], .font-claude-response, .font-claude-message')].map(e => e.innerText).join('\\n---\\n').slice(-3000)`);
const url = await evalJs("location.href");
writeFileSync(`${outDir}/${name}.txt`, `prompt: ${prompt}\nurl: ${url}\nconsole errors: ${errors.length ? errors.join(" | ") : "none"}\n\n${text ?? ""}\n`);
console.log(`saved ${name}.png; console errors: ${errors.length}; iframes/len: ${last}`);
ws.close();
