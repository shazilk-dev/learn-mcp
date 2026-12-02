import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// The handler is created ONCE, when the Worker starts. It is stateless: for
// every request it calls the factory to build a fresh McpServer, answers that
// one request, and throws the server away. It serves /mcp by default.
// The only thing we hand the server is the KV binding, where the notes live.
//
// mcp.notify sends "the resource list changed" to clients that keep a
// subscriptions/listen stream open. A note created in one request is announced
// from here, because the per-request server is already gone by then.
const mcp = createMcpHandler(() => createServer(env.NOTES, () => mcp.notify.resourcesChanged()));

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return mcp(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
