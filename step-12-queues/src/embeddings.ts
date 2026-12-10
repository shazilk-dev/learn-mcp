// Turning text into a list of 1,024 numbers that stands for its MEANING
// (book chapter 19: search by meaning). Two texts about the same thing get
// lists that point in nearly the same direction, even when they share no words
// ("refund" and "send the goods back"). Postgres (pgvector) then finds the
// nearest lists.
//
// This file has NO imports on purpose: scripts/embed.ts (plain Node) uses it
// too, and Node can't follow the extension-less imports the Worker code uses.

export const DIMENSIONS = 1024;
export const BGE_M3 = "@cf/baai/bge-m3";
export const TEST_MODEL = "test-lexicon";

// "Give me a vector for each of these texts." `model` is stored next to every
// vector, because vectors from two models can never be compared.
export interface Embedder {
  model: string;
  embed(texts: string[]): Promise<number[][]>;
}

// The one guard every embedder goes through. A vector that is the wrong length,
// or holds NaN or Infinity, would either be refused by Postgres later with a
// confusing message or (worse) quietly give wrong search results, so we stop
// here and say exactly what is wrong.
export function checkVectors(vectors: unknown, expectedCount: number, model: string): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error(`The embedding model ${model} returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${expectedCount} texts.`);
  }
  vectors.forEach((v, i) => {
    if (!Array.isArray(v) || v.length !== DIMENSIONS) {
      throw new Error(`The embedding model ${model} returned ${Array.isArray(v) ? v.length : "no"} numbers for text ${i + 1}; ${DIMENSIONS} are required.`);
    }
    if (!v.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`The embedding model ${model} returned a number that is not finite for text ${i + 1}.`);
    }
  });
  return vectors as number[][];
}

// How pgvector wants a vector in SQL text: '[0.1,0.2,...]'::vector. We send it
// as text, so no extra library is needed.
export const toVectorLiteral = (v: number[]): string => `[${v.join(",")}]`;

// Workers AI accepts a list of texts per call; stay well below its batch limit.
const BATCH = 50;

// Real embeddings: bge-m3 on Workers AI, through the AI binding (no key in the Worker).
export function workersAi(ai: { run(model: string, input: unknown): Promise<unknown> }): Embedder {
  return {
    model: BGE_M3,
    async embed(texts) {
      const all: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const chunk = texts.slice(i, i + BATCH);
        const out = (await ai.run(BGE_M3, { text: chunk })) as { data?: unknown };
        all.push(...checkVectors(out?.data, chunk.length, BGE_M3));
      }
      return all;
    },
  };
}

// ---------------------------------------------------------------------------
// The test embedder. Tests must not call the network or cost money, and CI
// must give the same answer every time, so this one is plain arithmetic:
// every word is hashed to one of the 1,024 positions, the position counts are
// the vector, and the vector is scaled to length 1. Two texts that share
// words point the same way, which is enough to test our code (splitting,
// the threshold, abstaining, citations, company isolation).
// It is NOT a model of meaning. A short fixed list of synonyms makes a few
// "different words, same meaning" examples work, and nothing more.
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set(["a", "an", "the", "is", "are", "of", "to", "for", "and", "or", "in", "on", "at", "do", "does", "we", "you", "i", "what", "how", "can", "be", "it", "this", "that", "with", "my", "our"]);

// word -> the words it counts as
const SYNONYMS: Record<string, string[]> = {
  po: ["purchase", "order"],
  refund: ["return"],
  refunds: ["return"],
  returns: ["return"],
  returned: ["return"],
  rebate: ["discount"],
  discounts: ["discount"],
  credit: ["credit"],
};

function tokens(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (!raw || STOP_WORDS.has(raw)) continue;
    const mapped = SYNONYMS[raw] ?? [raw.length > 3 && raw.endsWith("s") ? raw.slice(0, -1) : raw];
    out.push(...mapped);
  }
  return out;
}

// FNV-1a: a tiny, fixed hash, so the same word always lands on the same position.
function position(word: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    h ^= word.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % DIMENSIONS;
}

export function testLexicon(): Embedder {
  return {
    model: TEST_MODEL,
    async embed(texts) {
      const vectors = texts.map((text) => {
        const v = new Array<number>(DIMENSIONS).fill(0);
        for (const t of tokens(text)) v[position(t)]! += 1;
        const length = Math.sqrt(v.reduce((sum, n) => sum + n * n, 0));
        // A text with no usable words still needs a direction (never a zero vector).
        if (length === 0) v[0] = 1;
        else for (let i = 0; i < v.length; i++) v[i] = v[i]! / length;
        return v;
      });
      return checkVectors(vectors, texts.length, TEST_MODEL);
    },
  };
}

// Which embedder this Worker uses: the EMBEDDINGS variable decides.
// "workers-ai" in production, "test" in the Worker tests and in CI.
export function embedderFor(env: { EMBEDDINGS?: string; AI?: { run(model: string, input: unknown): Promise<unknown> } }): Embedder {
  if (env.EMBEDDINGS === "test") return testLexicon();
  if (!env.AI) throw new Error("The AI binding is missing. Add \"ai\": { \"binding\": \"AI\" } to wrangler.jsonc.");
  return workersAi(env.AI);
}

// A passage is "close enough" at this cosine similarity or higher.
// bge-m3: tuned with the retrieval question set (evals/retrieval.json). With
// the 12 questions the weakest CORRECT rule scored 0.588 and the strongest
// OFF-TOPIC best passage scored 0.530, so 0.56 sits in the middle of that gap.
// The gap is only about 0.06 wide: re-run npm run eval:retrieval:real after
// adding policies or questions, and move this number if the gap moves.
// Test embedder: 0.3 (it only counts words; see scripts/eval-retrieval.ts).
export function thresholdFor(model: string): number {
  return model === TEST_MODEL ? 0.3 : 0.56;
}
