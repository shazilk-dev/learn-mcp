// Workers AI over HTTPS, with the narrow token from .env.embeddings. Shared by
// embed.ts and eval-retrieval.ts. (Inside the Worker the AI binding does this
// with no key.)
import { BGE_M3, checkVectors, type Embedder } from "../src/embeddings.ts";

export function viaRestApi(): Embedder {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.WORKERS_AI_API_TOKEN;
  if (!account || !token || token.includes("replace-me")) {
    console.error("Set CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env.embeddings (see env.embeddings.example).");
    process.exit(1);
  }
  return {
    model: BGE_M3,
    async embed(texts) {
      const all: number[][] = [];
      for (let i = 0; i < texts.length; i += 50) {
        const chunk = texts.slice(i, i + 50);
        const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${BGE_M3}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ text: chunk }),
        });
        const body = (await res.json()) as { success?: boolean; errors?: Array<{ message?: string }>; result?: { data?: unknown } };
        if (!res.ok || body.success === false) throw new Error(`Workers AI said ${res.status}: ${body.errors?.map((e) => e.message).join("; ") ?? "no details"}`);
        all.push(...checkVectors(body.result?.data, chunk.length, BGE_M3));
      }
      return all;
    },
  };
}
