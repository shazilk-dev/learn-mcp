import { describe, expect, it } from "vitest";
import { testLexicon } from "../src/embeddings";
import { codesIn, MAX_RULES, MAX_TEXT_CHARS, PolicyProblem, replaceDocument, searchPassages, splitRules, titleFromId } from "../src/policies";

describe("splitRules: one passage per numbered rule", () => {
  it("splits numbered rules, keeps the rule's own number and ignores the heading", () => {
    const rules = splitRules("# Discounts\n\n1. No discount above 10 percent.\n2) Orders over 100,000 PKR get 3 percent.\n7. A rule that is number seven.");
    expect(rules).toEqual([
      { line: 1, content: "No discount above 10 percent." },
      { line: 2, content: "Orders over 100,000 PKR get 3 percent." },
      { line: 7, content: "A rule that is number seven." },
    ]);
  });
  it("joins a continuation line to the rule above, and ignores an introduction", () => {
    expect(splitRules("Our rules:\n1. Refunds are made as account credit,\n   never as cash.\n2. Second.")).toEqual([
      { line: 1, content: "Refunds are made as account credit, never as cash." },
      { line: 2, content: "Second." },
    ]);
  });
  it("says how to fix text with no numbered rules", () => {
    expect(() => splitRules("Just a paragraph.")).toThrow(/No numbered rules found.*starting with its number/);
  });
  it("refuses text over the size limit and too many rules, saying what to do", () => {
    expect(() => splitRules("1. " + "x".repeat(MAX_TEXT_CHARS))).toThrow(/limit is 8000.*Split it/);
    const many = Array.from({ length: MAX_RULES + 1 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n");
    expect(() => splitRules(many)).toThrow(/limit is 40/);
  });
  it("refuses a rule number used twice, and a rule that is too long", () => {
    expect(() => splitRules("1. One.\n1. Again.")).toThrow(/appears twice/);
    expect(() => splitRules("1. " + "x".repeat(2001))).toThrow(PolicyProblem);
  });
  it("makes a readable title from a document id", () => {
    expect(titleFromId("credit-terms")).toBe("Credit terms");
  });
});

// A recording stand-in for the company's database transaction.
function recorder(answers: Array<Array<Record<string, unknown>>>) {
  const calls: Array<{ text: string; params: unknown[] }> = [];
  const query = async (text: string, params: unknown[]) => {
    calls.push({ text, params });
    return answers.shift() ?? [];
  };
  return { calls, query };
}

describe("searchPassages", () => {
  const vector = new Array<number>(1024).fill(0);

  it("asks for the 3 nearest passages of the current model only, and drops those below the threshold", async () => {
    const { calls, query } = recorder([
      [
        { document_id: "discounts", title: "Discounts", line: 1, text: "near", similarity: "0.8123" },
        { document_id: "returns", title: "Returns", line: 2, text: "far", similarity: "0.12" },
      ],
    ]);
    const out = await searchPassages(query, vector, "test-lexicon", 0.3);
    expect(out.hits).toEqual([{ document_id: "discounts", title: "Discounts", line: 1, text: "near", similarity: 0.812 }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.text).toContain("embedding <=> $1::vector");
    expect(calls[0]!.text).toContain("embedding_model = $2");
    expect(calls[0]!.params.slice(1)).toEqual(["test-lexicon", 3]);
    // no company anywhere in the query: row-level security does that
    expect(calls[0]!.text).not.toMatch(/org_id = \$/);
  });

  it("reports passages embedded with another model instead of saying nothing matched", async () => {
    const { query } = recorder([[], [{ embedding_model: "test-lexicon" }]]);
    expect(await searchPassages(query, vector, "@cf/baai/bge-m3", 0.5)).toEqual({ hits: [], otherModel: "test-lexicon" });
  });
});

describe("replaceDocument", () => {
  it("raises the version, deletes the old passages and inserts the new ones, in that order", async () => {
    const rules = splitRules("1. One rule.\n2. Another rule.");
    const vectors = await testLexicon().embed(rules.map((r) => r.content));
    const { calls, query } = recorder([[{ version: 3 }]]);
    const out = await replaceDocument(query, { orgId: "org1", userId: "u1", documentId: "discounts", title: "Discounts", rules, vectors, model: "test-lexicon" });
    expect(out).toEqual({ version: 3 });
    expect(calls.map((c) => c.text.split(/\s+/)[0])).toEqual(["INSERT", "DELETE", "INSERT", "INSERT"]);
    expect(calls[0]!.text).toContain("version = policy_documents.version + 1");
    expect(calls[2]!.params.slice(0, 4)).toEqual(["org1", "discounts", 1, "One rule."]);
    expect(calls[2]!.text).toContain("text_sha256($4)");
  });
});

describe("codesIn: only real product codes are looked up exactly", () => {
  it("finds hyphenated codes, upper-cased, once each", () => {
    expect(codesIn("Do you stock rice-bas-5kg? And RICE-BAS-5KG again, plus OIL-CANO-1L")).toEqual(["RICE-BAS-5KG", "OIL-CANO-1L"]);
  });
  it("ignores ordinary words, even hyphenated ones that are not codes", () => {
    expect(codesIn("long grain rice for biryani")).toEqual([]);
    expect(codesIn("")).toEqual([]);
  });
});
