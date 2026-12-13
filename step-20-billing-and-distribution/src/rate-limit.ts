import type { McpServer } from "@modelcontextprotocol/server";
import { toolError, type ToolHelpers } from "./tool-helpers";
import { tagOutcome } from "./confirm";
import { WRITE_LIMIT } from "./draft-rules";
import type { UserStateStub } from "./user-state";

// Step 11: every WRITE tool checks the user's rate limit before it does
// anything. Instead of a line in each tool (which the next new tool would
// forget), we wrap registerTool once: a tool registered with
// `readOnlyHint: false` gets the check in front of it. Call this BEFORE any
// tool is registered. test/drafts.test.ts calls every write tool past the
// limit, so a tool that skips the check fails the build.

export const rateLimitMessage = (seconds: number) =>
  `Rate limit reached: at most ${WRITE_LIMIT} changes per minute for each user. Nothing was changed. ` +
  `Try again in ${seconds} second${seconds === 1 ? "" : "s"}; retrying sooner will fail again. Tell the user to wait. Reading tools still work.`;

const NOT_CHECKED = "Nothing was changed: the rate limit could not be checked right now. Please try again in a moment.";

export function limitWrites(server: McpServer, userState: UserStateStub, logger: ToolHelpers["logger"]): void {
  // `any` on purpose: registerTool has several generic overloads, and this
  // wrapper only reads the annotations and passes everything else through.
  const register = server.registerTool.bind(server) as (name: string, config: any, handler: (...args: any[]) => any) => any;
  server.registerTool = ((name: string, config: any, handler: (...args: any[]) => any) => {
    if (config.annotations?.readOnlyHint !== false) return register(name, config, handler);
    return register(name, config, async (...args: any[]) => {
      const log = logger(name);
      let slot;
      try {
        slot = await userState.takeWriteSlot();
      } catch {
        log("rate_limit_unavailable");
        return toolError(NOT_CHECKED); // fail closed: no check, no write
      }
      if (!slot.allowed) {
        log("rate_limited");
        return tagOutcome(toolError(rateLimitMessage(slot.retryAfterSeconds)), "rate_limited");
      }
      return handler(...args);
    });
  }) as typeof server.registerTool;
}
