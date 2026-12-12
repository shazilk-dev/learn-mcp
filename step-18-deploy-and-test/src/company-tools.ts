import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Db } from "./db";
import type { Services } from "./server";
import type { ToolHelpers } from "./tool-helpers";
import type { TenantContext } from "./tenant";
import { confirmationFields, confirmationInput } from "./confirm";

// Step 07's company tools. None of them takes a company id or a user id: the
// company is the one the token speaks for, and people are named by email.

const role = z.enum(["member", "admin"]);
const email = z.email().max(254).describe("The person's email address.");

export function registerCompanyTools(server: McpServer, db: Db, who: TenantContext, services: Services, helpers: ToolHelpers): void {
  const { asCompany, guarded, toolError, logger } = helpers;
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

  // The role was read from the database for THIS request (see index.ts). The
  // member changes check it once more right before writing (members.ts).
  const refuseMember = (tool: string, action: string) => {
    if (who.role === "admin") return undefined;
    logger(tool)("forbidden");
    return toolError(`403 Forbidden: only company admins can ${action}. Ask an admin of your company.`);
  };

  const PEOPLE_DOWN = "The company's member list could not be reached right now. Please try again in a minute.";

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "Lists the companies the signed-in user belongs to, their role in each, and which one this connection is for. " +
        "A connection speaks for ONE company and no tool can change it: to work in another company, the user must " +
        "disconnect this connector, connect it again and choose the other company. Use it when the user asks which company they are in.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(z.object({ name: z.string(), role, current: z.boolean() })),
        how_to_switch: z.string(),
      }),
      annotations: readOnly,
    },
    async () =>
      guarded("list_my_companies", PEOPLE_DOWN, async () => {
        const companies = await services.members.myCompanies();
        const how = "To work in another company, disconnect this connector, connect it again and choose that company.";
        const text = companies.map((c) => `${c.name}: ${c.role}${c.current ? " (this connection)" : ""}`).join("\n");
        return { content: [{ type: "text" as const, text: `${text}\n${how}` }], structuredContent: { companies, how_to_switch: how } };
      }),
  );

  const settingsShape = z.object({
    currency: z.string(),
    fiscal_year_start_month: z.number(),
    sales_threshold: z.number(),
    daily_order_limit: z.number(),
  });
  const settingsText = (s: z.infer<typeof settingsShape>) =>
    `Currency: ${s.currency}\nFiscal year starts in month: ${s.fiscal_year_start_month}\n` +
    `Sales threshold: ${s.sales_threshold ? `${s.sales_threshold} ${s.currency}` : "off"}\nDaily order limit: ${s.daily_order_limit}`;

  server.registerTool(
    "get_company_settings",
    {
      title: "Show company settings",
      description:
        "Returns the settings of the signed-in user's company: currency of its amounts, the month its fiscal year starts, " +
        "the sales threshold used to mark weak groups in get_sales_summary (0 = off) and the daily limit on new orders. " +
        "Use it when the user asks about these, or before changing them.",
      inputSchema: z.object({}),
      outputSchema: settingsShape,
      annotations: readOnly,
    },
    async () =>
      asCompany("get_company_settings", async (query) => {
        const settings = await services.settings.get(query);
        return { content: [{ type: "text" as const, text: settingsText(settings) }], structuredContent: { ...settings } };
      }),
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Change company settings",
      description:
        "Admin only. Changes settings of the signed-in user's company for everyone in it. Give only the fields to change; " +
        "the others stay as they are. 'currency' is only a label for the company's amounts: nothing is converted. " +
        "It ALWAYS asks the user to confirm first (a form, or a confirmation_token plus the word to type; the USER types it, never you). Members get a 403 error.",
      inputSchema: z
        .object({
          currency: z.string().regex(/^[A-Z]{3}$/, "Three capital letters, for example PKR or USD.").optional().describe("Currency code of the company's amounts."),
          fiscal_year_start_month: z.number().int().min(1).max(12).optional().describe("Month the fiscal year starts: 1 = January, 7 = July."),
          sales_threshold: z.number().min(0).max(1_000_000_000).multipleOf(0.01).optional().describe("Mark summary groups with less revenue than this. 0 switches it off."),
          daily_order_limit: z.number().int().min(1).max(10_000).optional().describe("Most new orders the company may create per day."),
          ...confirmationInput,
        })
        .refine((v) => [v.currency, v.fiscal_year_start_month, v.sales_threshold, v.daily_order_limit].some((x) => x !== undefined), { message: "Give at least one setting to change." }),
      outputSchema: settingsShape.partial().extend(confirmationFields),
      // It overwrites earlier values (destructive), and saying the same thing twice changes nothing more.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) =>
      refuseMember("update_company_settings", "change company settings") ??
      guarded("update_company_settings", "The settings could not be saved right now. Check get_company_settings, then try again.", async () => {
        const { confirmation_token: _t, confirm_text: _c, ...change } = args;
        const changes = Object.entries(change).filter(([, v]) => v !== undefined).map(([k, v]) => `${k} = ${v}`).join(", ");
        const gate = await services.confirm.gate(ctx, "update_company_settings", args, { summary: `This will change the settings of your whole company: ${changes}.`, word: "CHANGE" });
        if (!gate.proceed) return gate.result as never;
        const saved = await services.settings.save(db, change);
        return { content: [{ type: "text" as const, text: `Saved.\n${settingsText(saved)}` }], structuredContent: { ...saved } };
      }),
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Admin only. Lists the people in the caller's own company with their role (admin or member). " +
        "Use it when an admin asks who has access. Members get a 403 error.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ userId: z.string(), name: z.string(), email: z.string(), role: z.string() })),
      }),
      annotations: readOnly,
    },
    async () =>
      refuseMember("list_company_members", "list members") ??
      guarded("list_company_members", PEOPLE_DOWN, async () => {
        const members = await services.members.list();
        return {
          content: [{ type: "text" as const, text: members.map((m) => `${m.name} <${m.email}>: ${m.role}`).join("\n") }],
          structuredContent: { members },
        };
      }),
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to the company",
      description:
        "Admin only. Creates an invitation for one email address to join the caller's company as member or admin, and returns " +
        "a private link that works once and expires after 48 hours. No email is sent: tell the user to send the link to that " +
        "person privately, because anyone who has it and registers that email can join. Calling it again for the same email and " +
        "role returns the same link. Confirm the email and role with the user first. Members get a 403 error.",
      inputSchema: z.object({ email, role: role.default("member").describe("member (default) or admin.") }),
      outputSchema: z.object({ email: z.string(), role, link: z.string(), expires_at: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) =>
      refuseMember("invite_member", "invite people") ??
      guarded("invite_member", "The invitation could not be created right now. Please try again in a minute.", async () => {
        const invitation = await services.members.invite(args.email, args.role);
        const text =
          `Invitation for ${invitation.email} as ${invitation.role}. No email was sent. Send this link to them privately ` +
          `(it works once, until ${invitation.expires_at}):\n${invitation.link}`;
        return { content: [{ type: "text" as const, text }], structuredContent: { ...invitation } };
      }),
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from the company",
      description:
        "Admin only. Removes the person with this email from the caller's company and cancels their open invitations. " +
        "Their access ends on their next call. It ALWAYS asks the user to confirm first: the first call changes nothing and either shows the user a form " +
        "or returns a confirmation_token and the word to type; relay the summary, let the USER type the word, and never confirm for them. " +
        "You cannot remove yourself. Members get a 403 error.",
      inputSchema: z.object({ email, ...confirmationInput }),
      outputSchema: z.object({
        email: z.string().optional(),
        removed: z.boolean().optional(),
        wasMember: z.boolean().optional(),
        pendingInvitations: z.number().optional(),
        ...confirmationFields,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) =>
      refuseMember("remove_member", "remove people") ??
      guarded("remove_member", "The removal could not be finished right now. Check list_company_members, then try again.", async () => {
        // A look first (changes nothing), so the person is asked about the real target.
        const preview = await services.members.remove(args.email, false);
        const what = [preview.wasMember ? "their membership" : "", preview.pendingInvitations ? `${preview.pendingInvitations} open invitation(s)` : ""].filter(Boolean).join(" and ");
        const gate = await services.confirm.gate(ctx, "remove_member", args, { summary: `This will remove ${preview.email}: ${what}. Their access ends on their next call.`, word: "REMOVE" });
        if (!gate.proceed) return gate.result as never;
        const r = await services.members.remove(args.email, true);
        return { content: [{ type: "text" as const, text: `Removed ${r.email}: ${what}. Their access ends on their next call.` }], structuredContent: { ...r } };
      }),
  );
}
