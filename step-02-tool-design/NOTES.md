# Step 02 notes

**Live MCP URL:** https://learn-mcp-step-02.akn-shazil.workers.dev/mcp

Worker name: `learn-mcp-step-02`. Four notes tools stored in Workers KV (binding `NOTES`): `list_notes`, `get_note`, `create_note`, `delete_note`. No auth yet (Step 04), so the notes are shared by everyone who connects.

## Bad design vs good design

The bad tool is in `src/bad-example.ts`. It is never registered, so the live server cannot offer it.

| | Bad (`do_note`) | Good (the four tools) |
| --- | --- | --- |
| Name | Vague: do what with a note? | Verb + noun: `create_note`, `get_note` |
| Description | None, so the model guesses | Says what it does, when to use it, what it returns |
| Granularity | One tool for add, get and delete, chosen by a free-text `action` | One job per tool |
| Input schema | `action` any string, `data` any type, no limits | Required fields, length limits, `category` enum, id pattern |
| Output | Text `ok` only | `structuredContent` plus a short text summary |
| Annotations | None, so a host can't tell delete is dangerous | `readOnlyHint` on reads, `destructiveHint` on delete |
| Errors | `throw new Error("error")`, a dead end | `isError` with what failed and the next call to make |

Why the good version is called correctly more often: the model picks tools only from name, description and schema. With the bad tool it has to guess the `action` words, so it often sends the wrong one or the wrong shape of `data`. With the good tools each request maps to one clearly described tool, a wrong argument is rejected early with a message that says how to fix it, and the host knows `delete_note` needs a confirmation.

## Evidence
- `claude.png`: Claude calling `get_note` through the "Stockroom Step 02" connector to show the Karachi Foods note (after `list_notes`).
- `chatgpt.png`: ChatGPT calling `create_note` through a custom MCP server, then `list_notes` for "What notes do I have?".
- `claude-delete.png` and `chatgpt-delete.png`: both models call `delete_note` for the Karachi Foods note, then for "Delete the note about Lahore Traders" (which does not exist) they check the list and say there is no such note, instead of guessing.

## Self-check against the submission checklist
- Code is in `step-02-tool-design/`, with no secrets (`.dev.vars.example` only; the KV namespace id is not a secret).
- Deployed to my own Cloudflare account as `learn-mcp-step-02`; the `/mcp` URL above works.
- Works in Claude (`claude.png`) and in ChatGPT (`chatgpt.png`).
- 17 tests pass (`npm test`) and `npm run typecheck` passes. Tests cover all four tools, bad input, unknown ids, paging, annotations, 20 concurrent creates and planted instruction text in a note.
- Known limits, on purpose: no auth until Step 04, so all notes are shared by everyone who connects.

## Run, test, deploy
Run everything from inside `step-02-tool-design/`.

```
npm install
npx wrangler kv namespace create NOTES   # once; put the printed id in wrangler.jsonc
npm run dev
npm test
npm run typecheck
npm run deploy
```

## Reflection

**What was hard.** Designing tools for a model, not for a programmer. The model only sees the name, description and schema, so a vague tool like `do_note` makes it guess.

**How I got past it.** I compared the bad tool with four small tools, gave each one limits, annotations and an error that says what to do next, covered them with tests, and checked in Claude and ChatGPT that deleting a note that does not exist gets an honest answer.

**What I'll learn next on my own.** How to measure whether a model picks the right tool, with a set of test prompts, and how Workers KV behaves when a value is not yet up to date.
