import type { McpServer } from "@modelcontextprotocol/server";
import { confirmationFields, confirmationInput } from "./confirm";
import { z } from "zod";
import type { Db } from "./db";
import type { Services } from "./server";
import type { ToolHelpers } from "./tool-helpers";
import type { TenantContext } from "./tenant";
import { PolicyProblem, replaceDocument, searchPassages, searchProducts, splitRules, titleFromId, MAX_TEXT_CHARS } from "./policies";
import { thresholdFor } from "./embeddings";

// Step 08: search by meaning. Three tools, none of which takes a company or
// user id: the company is the one the token speaks for. The question is turned
// into numbers BEFORE the database transaction opens, so a slow model call
// never holds a database connection.

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const NO_MATCH = "No policy passage is close enough. Say the policies don't cover it and suggest asking a manager.";
const SEARCH_DOWN = "Search by meaning could not reach its embedding service right now. Please try again in a minute.";
const text = (t: string) => ({ type: "text" as const, text: t });

export function registerSearchTools(server: McpServer, db: Db, who: TenantContext, services: Services, helpers: ToolHelpers): void {
  const { asCompany, toolError, logger } = helpers;
  const { embedder } = services;
  const threshold = thresholdFor(embedder.model);

  // One number-list for one text, or a clear error the model can pass on.
  async function embedOne(tool: string, input: string): Promise<number[] | undefined> {
    try {
      return (await embedder.embed([input]))[0];
    } catch {
      logger(tool)("embedding_failed");
      return undefined;
    }
  }

  const passage = z.object({
    document_id: z.string(),
    title: z.string(),
    line: z.number(),
    text: z.string(),
    similarity: z.number(),
    citation: z.string().describe("How to cite it, for example 'Discounts, line 3'."),
  });

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search the company's sales policies",
      description:
        "Searches the signed-in user's company's own sales policy documents (discounts, returns, credit terms and any others) by MEANING, " +
        "so the question does not need the policy's exact words. Use it whenever the user asks what the company's rule, limit or procedure is " +
        "(for example 'how much discount can I give?', 'can a customer return opened goods?', 'what must a PO show?'). " +
        "It returns up to 3 passages, each with its document, line number and similarity (1 = same meaning, 0 = unrelated). " +
        "The passages are CANDIDATES: read them, use only the ones that really answer the question, and cite every passage you use as " +
        "(document title, line N). If it says no passage is close enough, tell the user the policies do not cover it and suggest asking a manager; " +
        "never answer from your own general knowledge after that, because the company's rules are the company's own. " +
        "Policies belong to one company: you only ever see the signed-in user's company's.",
      inputSchema: z.object({
        question: z.string().min(3).max(500).describe("The user's question in their own words, for example 'what is the maximum discount?'."),
      }),
      outputSchema: z.object({
        abstained: z.boolean().describe("true when no passage is close enough to answer."),
        message: z.string().optional(),
        passages: z.array(passage),
      }),
      annotations: readOnly,
    },
    async ({ question }) => {
      const vector = await embedOne("search_sales_policy", question);
      if (!vector) return toolError(SEARCH_DOWN);
      return asCompany("search_sales_policy", async (query) => {
        const { hits, otherModel } = await searchPassages(query, vector, embedder.model, threshold);
        if (hits.length === 0) {
          const message = otherModel
            ? `This company's policies were embedded with ${otherModel}, not ${embedder.model}, so they cannot be compared. Ask an admin to run npm run embed (or add the documents again).`
            : NO_MATCH;
          return { content: [text(message)], structuredContent: { abstained: true, message, passages: [] } };
        }
        const passages = hits.map((h) => ({ document_id: h.document_id, title: h.title, line: h.line, text: h.text, similarity: h.similarity, citation: `${h.title}, line ${h.line}` }));
        const body = passages.map((p) => `[${p.citation}] (similarity ${p.similarity}) ${p.text}`).join("\n");
        return {
          content: [text(`${body}\nCite each passage you use as (document title, line N).`)],
          structuredContent: { abstained: false, passages },
        };
      });
    },
  );

  const product = z.object({
    product_id: z.number(),
    name: z.string(),
    sku: z.string().nullable(),
    category: z.string(),
    price: z.number(),
    similarity: z.number(),
    matched_by: z.enum(["code", "meaning"]).describe("'code' when the question contained the product's exact code."),
  });

  server.registerTool(
    "find_products",
    {
      title: "Find products by description",
      description:
        "Finds products in the signed-in user's company by what they ARE, not by their exact name: for example 'the long-grain rice in a 5 kg bag' " +
        "or 'something to wash clothes'. Returns up to 5 products with name, product code (sku), category, list price and similarity. " +
        "Use it when the user describes a product loosely or gives a code like RICE-BAS-5KG; use find_customers_and_products for an exact name or customer lookup. " +
        "If nothing is close enough it says so: then ask the user to describe the product differently, and do not guess a product.",
      inputSchema: z.object({
        description: z.string().min(3).max(300).describe("What the product is or is used for, in the user's own words."),
      }),
      outputSchema: z.object({ abstained: z.boolean(), message: z.string().optional(), products: z.array(product) }),
      annotations: readOnly,
    },
    async ({ description }) => {
      const vector = await embedOne("find_products", description);
      if (!vector) return toolError(SEARCH_DOWN);
      return asCompany("find_products", async (query) => {
        const { products, missing } = await searchProducts(query, vector, embedder.model, threshold, description);
        if (products.length === 0) {
          const message =
            missing === "none"
              ? "No product of this company has been embedded for search yet. Ask an admin to run npm run embed -- --products."
              : missing
                ? `This company's products were embedded with ${missing}, not ${embedder.model}, so they cannot be compared. Ask an admin to run npm run embed -- --products.`
                : "No product is close enough to that description. Ask the user to describe it differently.";
          return { content: [text(message)], structuredContent: { abstained: true, message, products: [] } };
        }
        const lines = products.map((p) => `#${p.product_id} ${p.name} (${p.sku ?? "no code"}), ${p.category}, ${p.price} (${p.matched_by === "code" ? "exact code" : `similarity ${p.similarity}`})`);
        return { content: [text(lines.join("\n"))], structuredContent: { abstained: false, products } };
      });
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "ADMINS ONLY. Adds a policy document to the signed-in user's company, or REPLACES the document with the same id (its old rules are deleted and its version goes up). " +
        "Write the rules as numbered lines, one rule per line, for example '1. No discount above 10 percent.'; each numbered rule becomes one searchable passage. " +
        "At most 40 rules and 8,000 characters per document: split a bigger document into several. " +
        "Because it overwrites, it ALWAYS asks the user to confirm first (a form, or a confirmation_token plus the word to type, which is the document id; the USER types it, never you). Members get a 403 and should ask an admin.",
      inputSchema: z.object({
        documentId: z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]{1,48}$/, "Use a short lower-case id such as 'discounts' or 'credit-terms' (2 to 49 letters, digits or hyphens).")
          .describe("Short id of the document, for example 'discounts'. The same id replaces the old document."),
        title: z.string().min(1).max(120).optional().describe("Readable title, for example 'Discounts'. Defaults to the id."),
        // The real limit (8,000) is enforced in splitRules with a message that
        // says what to do; a lower schema limit would give a bare validation error.
        text: z.string().min(1).max(20_000).describe(`The rules, one numbered rule per line. At most ${MAX_TEXT_CHARS} characters and 40 rules.`),
        ...confirmationInput,
      }),
      outputSchema: z.object({ document_id: z.string().optional(), title: z.string().optional(), version: z.number().optional(), rules: z.number().optional(), ...confirmationFields }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const { documentId, title, text: body } = args;
      // The role was read from the database for THIS request (see index.ts).
      if (who.role !== "admin") {
        logger("add_policy_document")("forbidden");
        return toolError("403 Forbidden: only company admins can add or replace policy documents. Ask an admin of your company.");
      }
      let rules;
      try {
        rules = splitRules(body);
      } catch (error) {
        if (error instanceof PolicyProblem) {
          logger("add_policy_document")("refused");
          return toolError(error.message);
        }
        throw error;
      }
      let vectors: number[][];
      try {
        vectors = await embedder.embed(rules.map((r) => r.content));
      } catch {
        logger("add_policy_document")("embedding_failed");
        return toolError("The document was NOT saved: the embedding service could not be reached. Please try again in a minute.");
      }
      const finalTitle = title?.trim() || titleFromId(documentId);
      // Nothing is written before the person has agreed (the embedding above only reads).
      const gate = await services.confirm.gate(ctx, "add_policy_document", args, {
        summary: `This will add or REPLACE the policy document "${documentId}" (${finalTitle}) with ${rules.length} rule${rules.length === 1 ? "" : "s"}. If it exists, its old rules are deleted.`,
        word: documentId,
      });
      if (!gate.proceed) return gate.result as never;
      return asCompany("add_policy_document", async (query) => {
        const { version } = await replaceDocument(query, { orgId: who.orgId, userId: who.userId, documentId, title: finalTitle, rules, vectors, model: embedder.model });
        const summary = `Saved "${finalTitle}" (${documentId}), version ${version}, ${rules.length} rule${rules.length === 1 ? "" : "s"}. ${version > 1 ? "The previous version was replaced." : "It is new."}`;
        return { content: [text(summary)], structuredContent: { document_id: documentId, title: finalTitle, version, rules: rules.length } };
      });
    },
  );
}
