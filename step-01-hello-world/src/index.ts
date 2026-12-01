import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// The handler is created ONCE, when the Worker starts. It is stateless: for
// every request it calls createServer() to build a fresh McpServer, answers that
// one request, and throws the server away. It serves /mcp by default.
const mcp = createMcpHandler(() => createServer());

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return mcp(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
