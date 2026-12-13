// Step 20: the privacy policy and terms a directory listing has to link to.
// Drafts for a learner's demo server, not legal advice. DISTRIBUTION.md says
// what a real company would still have to add.

export const SUPPORT_URL = "https://github.com/shazilk-dev/learn-mcp/issues";

export const PRIVACY: [string, string][] = [
  ["Who we are", "Stockroom sales is a demonstration product built for the Panaversity MCP Apps bootcamp. It runs in Stripe test mode and takes no real money."],
  ["What we store", "Your account (name, email, password hash), your company and its members, the sales records, documents and settings your company adds, and a log of which tool was called, by whom and with what outcome. The log holds no arguments, results or message text."],
  ["What we do not collect", "We do not receive or store your conversations with Claude or ChatGPT: only the arguments of the tools they call. Card details are entered on Stripe's pages and never reach our server."],
  ["Why", "To sign you in, keep each company's data separate, answer the tools you ask for, enforce your plan's limits and let a company see who did what."],
  ["Who processes it", "Cloudflare (hosting and sign-in data), Neon (business records), Stripe (payments, test mode). Policy documents are turned into search vectors with Cloudflare Workers AI. What the app shows you is also processed by Claude or ChatGPT under their own terms."],
  ["How long", "Records are kept until your company asks for them to be deleted, or the demo is switched off."],
  ["Your choices", "Disconnect the connector at any time. A company admin can remove a member. To see, correct or delete data, open a request at the support address below."],
  ["Contact", SUPPORT_URL],
];

export const TERMS: [string, string][] = [
  ["The service", "A demonstration sales assistant used through Claude or ChatGPT. It is provided as is, for testing, with no promise that it is available or error free."],
  ["Your account", "Keep your password private. An admin is responsible for who is invited into the company."],
  ["Plans and payment", "Plans have monthly limits, counted per company. Payments run in Stripe test mode only. A subscription can be changed or cancelled from the billing page at any time."],
  ["Acceptable use", "Do not try to reach another company's data, get around plan limits or disturb the service. Do not upload data you have no right to use."],
  ["Your data", "Your company's records remain yours. See the privacy policy."],
  ["Liability", "As a free demonstration, we accept no liability for losses from using it."],
  ["Contact", SUPPORT_URL],
];
