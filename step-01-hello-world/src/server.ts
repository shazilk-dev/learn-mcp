import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { buildGreeting, getTime } from "./tools";

// Called once per request (see index.ts). It builds a brand new McpServer, so
// nothing from one request can leak into another.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Returns a friendly greeting for one person. Use it when the user asks to greet, welcome or say hello to someone by name.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .describe("The first name or full name of the person to greet, e.g. 'Ayesha'."),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      // Read-only: it changes nothing anywhere and never talks to the outside world.
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = buildGreeting(name);
      return { content: [{ type: "text", text: greeting }], structuredContent: { greeting } };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time. Optionally give an IANA timezone such as 'Asia/Karachi' or 'America/New_York'. If no timezone is given, UTC is used.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("IANA timezone name, e.g. 'Asia/Karachi'. Defaults to UTC."),
      }),
      outputSchema: z.object({ timezone: z.string(), iso: z.string(), local: z.string() }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ timezone }) => {
      try {
        const result = getTime(timezone);
        return {
          content: [{ type: "text", text: `${result.local} (${result.timezone}); UTC: ${result.iso}` }],
          structuredContent: { ...result },
        };
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        // A recoverable error: tell the model exactly how to fix its next call.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `'${timezone}' is not a valid IANA timezone. Use a name like 'Asia/Karachi', 'Europe/London' or 'UTC', or leave timezone out.`,
            },
          ],
        };
      }
    },
  );

  return server;
}
