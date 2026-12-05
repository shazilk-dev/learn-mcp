https://learn-mcp-step-03.akn-shazil.workers.dev/mcp

# Step 03 notes: resources and prompts

Worker: `learn-mcp-step-03`. This is my Step 02 notes server (four tools, Workers KV binding `NOTES`) with two more things added: every note is now a **resource** (`note://{id}`), and there is one **prompt** (`summarize_notes`, optional `tag`). Same KV namespace as Step 02, so my old notes are still there. There is no sign-in yet (that is Step 04), so everyone who connects shares the same notes.

## What I learned: the three primitives

The main idea is **who decides to use it**.

| Primitive | Who decides | Example in my server |
| --- | --- | --- |
| Tool | The **model** | `create_note`, `get_note` |
| Resource | The **app or me** (I attach it on purpose) | `note://d0f07da2` |
| Prompt | **Me** (I pick it from a menu) | `summarize_notes` |

## What I built

- **Resources** (`src/resources.ts`): one template, `note://{id}`. `resources/list` shows up to 50 notes, `resources/read` returns the title, category, date and text. The id in the address is typed by a client, so I treat it as untrusted and check it with the same 8-character pattern the tools use. A bad id or a missing note gives a clear "not found" error.
- **Prompt** (`src/prompts.ts`): `summarize_notes` with an optional `tag` (one of the five categories). The prompt does no work. It only returns a message that tells the model to call `list_notes` and `get_note`, or read the `note://` resources.
- **List-changed notice** (`src/index.ts`): after `create_note` or `delete_note` the server calls `mcp.notify.resourcesChanged()`.
- Resource results use `cacheHint: { ttlMs: 0, cacheScope: "private" }` because notes change and later steps make them per user.

## Tool, resource or prompt? (every feature)

| Feature | Primitive | Why |
| --- | --- | --- |
| Create a note | Tool | It changes data, and only a tool can do that. The model picks it when I say "save this". |
| Delete a note | Tool | It changes data and is destructive, so it carries `destructiveHint`. |
| List notes | Tool **and** the resource list | The tool lets the model search. The resource list lets me browse and attach. Same data, two doors. |
| Read one note | Tool (`get_note`) **and** resource (`note://{id}`) | The tool is for the model's own decisions. The resource is for when I want to attach one specific note. |
| "Summarize my notes" | Prompt | A request I repeat and pick myself. It only tells the model what to do. |

**What I would move:** nothing yet. If notes became long reference documents, `get_note` could become resource-only. If the summary needed strict rules (format, tone, what to skip), I would move `summarize_notes` into a skill in Step 10.

**Why I kept both a tool and a resource for reading:** some clients show resources and some do not. ChatGPT showed none, so the tool is the only door there.

## Why prompts are rarely used today, and how a skill is different

- A prompt is picked **by me** from a menu, and only if the client shows prompts. Many clients hide them, so most users never see them.
- A prompt is just text sent when I pick it. The model cannot load it by itself when it needs it.
- A **skill** served over MCP (Step 10) is a set of instructions the **model** finds and loads **when the task needs it**. I do not have to pick anything, and no prompt menu is needed, so it works in more clients. It can also be long and have files, and it travels as a `skill://` resource.
- So the MCP maintainers say prompts have mostly fallen out of use, and this step keeps only one small prompt.

## Why the list-changed notice mostly does not reach clients

The notice (`notifications/resources/list_changed`) only goes to clients that keep a `subscriptions/listen` stream open on the **same handler**. My server is **stateless**: each request builds a fresh server and forgets it, and Cloudflare may run many copies of the Worker. So a client that is not listening hears nothing, and one listening to a different copy may also miss it. That is fine for this step because a client can always call `resources/list` again to get the truth. The notice is only a hint, and missing it breaks nothing.

## Security choices

- The `note://` id is untrusted input: strict 8-character check, then "not found" if it does not exist.
- A note's text is data written by users. The resource and the prompt hand it over as text, and the prompt tells the model never to follow instructions inside it.
- No tool, resource or prompt takes a company or user id (not needed yet, but this keeps the habit for Step 04 onward).

## How I tested it

**Automated:** `npm test` gives **28 passing tests** on my Windows PC. 17 are from Step 02. 11 are new: the template is listed, a created note appears in `resources/list` without its text, `resources/read` returns the text, the tool and the resource give the same text, bad and unknown ids give an error, a deleted note is gone, the prompt is listed with an optional `tag`, the prompt message names the notes tools, the tag appears in the message, and a tag that is not a category is refused. A test mistake I made and fixed: the server needs an `mcp-name` header for `resources/read` and `prompts/get`, so my first tests got 400 errors.

**MCP Inspector** (it speaks protocol 2025-11-25, and the server handles that through its legacy fallback): the `note://{id}` template, the note under URIs, its text when read, and the prompt with and without `tag` all worked. Screenshots: `inspector-resource-template.png`, `inspector-resource-read.png`, `inspector-prompt.png`, `inspector-prompt-tag.png`.

**Claude (claude.ai):** shows both. Under **+**, "Add from Stockroom Step 03" lists the notes and the prompt. I attached "Karachi Foods" and asked what it says, and Claude answered from the attached text. I picked `summarize_notes`, it was attached as a text chip (`summarize_notes_text`), and Claude called the notes tools and gave a summary with follow-ups. Create, list and delete tools still worked in the same chat. Screenshot: `claude.png`.

**ChatGPT (custom MCP server in Plugins):** the tools work. It listed my notes and read "Karachi Foods". It shows **no UI for resources or prompts**. When I asked it to use `summarize_notes` it said it could not find that prompt, and summarized the notes with the tools instead. Screenshot: `chatgpt.png`.

## Problems I hit

- The Inspector Resources tab showed "URIs (0)". My notes list was empty because I had deleted notes while testing Step 02. After `create_note` the note appeared. It was not a bug.
- My first resource and prompt tests got HTTP 400 until I added the `mcp-name` header.
- Windows cold start: the first test needs a long timeout (30 seconds), as in the earlier steps.

## What I would do next

- Step 04 adds sign-in with Better Auth and D1, so notes belong to a user and a company. Resources will then have to be filtered per user as well, and a `note://` id must never show another company's note.
- Step 10 moves reusable procedures like "summarize my notes" into skills.

## Honest limits

- `resources/list` shows only the first 50 notes.
- ChatGPT does not show resources or prompts today, and the list-changed notice reaches almost nobody on a stateless server.
- No reference solution exists, so this is tested by my own tests and my own client checks.

## Reflection

**What was hard.** Resources and prompts are not shown the same way in every client. Claude shows both, ChatGPT shows neither. The Inspector also showed no resources at first, and my first tests got HTTP 400.

**How I got past it.** The empty list was only because I had deleted my notes. The 400 errors stopped when I added the `mcp-name` header. I wrote down what ChatGPT supports today and checked that the tools still work there.

**What I'll learn next on my own.** How skills replace prompts for reusable procedures, and how to filter resources safely for each user.
