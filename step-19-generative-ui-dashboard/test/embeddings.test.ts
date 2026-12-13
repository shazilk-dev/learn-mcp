import { describe, expect, it } from "vitest";
import { DIMENSIONS, TEST_MODEL, checkVectors, embedderFor, testLexicon, thresholdFor, toVectorLiteral, workersAi } from "../src/embeddings";

const cosine = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i]!, 0);

describe("the 1,024-number check", () => {
  const good = () => new Array<number>(DIMENSIONS).fill(0.5);

  it("accepts vectors of exactly 1,024 finite numbers", () => {
    expect(checkVectors([good(), good()], 2, "m")).toHaveLength(2);
  });
  it("refuses a vector that is too short, with a message that says so", () => {
    expect(() => checkVectors([[1, 2, 3]], 1, "m")).toThrow(/3 numbers for text 1; 1024 are required/);
  });
  it("refuses NaN and Infinity", () => {
    const bad = good();
    bad[10] = Number.NaN;
    expect(() => checkVectors([bad], 1, "m")).toThrow(/not finite/);
    const inf = good();
    inf[0] = Number.POSITIVE_INFINITY;
    expect(() => checkVectors([inf], 1, "m")).toThrow(/not finite/);
  });
  it("refuses the wrong number of vectors, and a non-list", () => {
    expect(() => checkVectors([good()], 2, "m")).toThrow(/returned 1 vectors for 2 texts/);
    expect(() => checkVectors(undefined, 1, "m")).toThrow(/no vectors/);
  });
});

describe("the offline test embedder", () => {
  it("gives every text a unit-length vector of 1,024 numbers", async () => {
    const [a, b, empty] = await testLexicon().embed(["Discounts above ten percent need approval.", "x", "   "]);
    for (const v of [a!, b!, empty!]) {
      expect(v).toHaveLength(DIMENSIONS);
      expect(Math.sqrt(v.reduce((s, n) => s + n * n, 0))).toBeCloseTo(1, 6);
    }
  });
  it("gives the same answer every time", async () => {
    const e = testLexicon();
    expect(await e.embed(["refund policy"])).toEqual(await e.embed(["refund policy"]));
  });
  it("puts related texts closer than unrelated ones, using its short synonym list", async () => {
    const [po, rule, refund, returns, tea] = await testLexicon().embed([
      "What does a PO need?",
      "A purchase order must show the customer's name, the products and the quantities.",
      "Can I get a refund?",
      "Goods may be returned within 7 days.",
      "Black tea 950g",
    ]);
    // Short question against a long rule scores modestly with word counting;
    // what matters is that related beats unrelated (Phase 6 tunes the threshold).
    expect(cosine(po!, rule!)).toBeGreaterThan(cosine(po!, tea!) + 0.2);
    expect(cosine(refund!, returns!)).toBeGreaterThan(cosine(refund!, tea!) + 0.2);
    expect(cosine(po!, tea!)).toBe(0);
  });
});

describe("choosing the embedder", () => {
  it("EMBEDDINGS=test gives the offline one", () => {
    expect(embedderFor({ EMBEDDINGS: "test" }).model).toBe(TEST_MODEL);
    expect(thresholdFor(TEST_MODEL)).toBe(0.3);
  });
  it("production needs the AI binding and fails loudly without it", () => {
    expect(() => embedderFor({ EMBEDDINGS: "workers-ai" })).toThrow(/AI binding is missing/);
  });
  it("workersAi calls bge-m3 with the texts and checks what comes back", async () => {
    const calls: unknown[] = [];
    const ok = workersAi({
      run: async (model, input) => {
        calls.push([model, input]);
        return { data: [new Array<number>(DIMENSIONS).fill(0.1)] };
      },
    });
    expect(ok.model).toBe("@cf/baai/bge-m3");
    expect(await ok.embed(["one"])).toHaveLength(1);
    expect(calls).toEqual([["@cf/baai/bge-m3", { text: ["one"] }]]);
    expect(thresholdFor(ok.model)).toBe(0.56);

    const broken = workersAi({ run: async () => ({ data: [[1, 2, 3]] }) });
    await expect(broken.embed(["one"])).rejects.toThrow(/1024 are required/);
  });
  it("writes vectors the way pgvector reads them", () => {
    expect(toVectorLiteral([0.5, 0, 1])).toBe("[0.5,0,1]");
  });
});
