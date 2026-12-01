# Step 00: Readiness Check Notes

Done in my own words. I studied each check in a guided lesson with Claude, then answered the test questions myself and fixed the mistakes I made.

## Tool versions

| Tool | Version |
| --- | --- |
| Node.js | v24.20.0 (the bootcamp needs 24 or later) |
| npm | 11.19.0 |
| git | 2.47.0.windows.2 |
| Wrangler (`npx wrangler --version`) | 4.169.1 |

## Results

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes. I also practised the whole flow in a private repo called `stockroom-practice` (`.gitignore`, separate commits, a branch and pull request, a tag, a fake leaked key, fetch and pull). The `step-00-done` tag on this fork comes with this commit. | Book 15.1 (what git keeps, how to read a diff, which commands need a pause) and 15.2 (remotes and pushing). GitHub Desktop docs on cloning and forking, committing and reviewing changes, and managing tags. |
| 2. The terminal | Yes. All four version commands printed a version, and I explained why an environment variable set in one PowerShell window is gone in a new one. | Book 13.2 (what the agent asks me to approve), 12.2 (the workspace), 12.7 (where else an agent can run), 13.1 (setting up), field guide F0 (keys on your computer), and the Wrangler install page. |
| 3. Reading TypeScript | Yes, after one fix. I first missed what `safeParse` does and why `as` is not a real check. I now understand both. | Book 13.1 (predict before you run), 13.3, 13.6, 14.2, 14.4, 14.5, 14.8 (`await`) and 14.9. I used the test function `checkStock` to practise. |
| 4. HTTP, JSON and APIs | Yes. I ran `curl.exe -i` on the GitHub API and read the status code (200), the content type (`application/json`), and `default_branch` (`main`). | Book 14.7 (parts of a request, JSON, status codes, where the key goes). The book page uses `X-API-Key`, so I read about `Authorization: Bearer` outside the book (MDN). |
| 5. SQL basics | Yes. I predicted the result of the join, `WHERE` and `GROUP BY` query correctly (`Karachi Foods`, 500) and named the primary and foreign key. | Book 19.2 (tables, rows and keys) and 19.3 (reading SQL: joins and `GROUP BY`). |
| 6. Keeping secrets safe | Yes, after one fix. I first thought `git rm --cached` removes old commits. It does not. A leaked key must be rotated first, because the old commit stays in the history. | Book 14.7 (where the key goes), field guide F0, F1 and F6, chapter 17.8, and GitHub's page on removing sensitive data. |
| 7. Working with Claude in a Claude project | Yes. My project has the local `learn-mcp` folder, my GitHub fork and instructions that say never to commit or push. I ran the `build-mcp-server` skill and checked what Claude can really do: its settings block commit, push, tag and reading `.dev.vars`. A tag command was refused when I tested it. | Book 12.1, 12.3, 12.6, 12.8 and 16.1, plus Anthropic's pages on projects and skills. |

## What I learned that I want to remember

- A tag is a fixed name for one commit, so I create `step-NN-done` only after the work is final.
- I read the diff before every commit. A one-character change such as `<=` to `<` can change what the code means.
- Secrets live in `.dev.vars` locally and in `wrangler secret put` in production. `.gitignore` comes first, and a leaked key is rotated before anything else.
- `safeParse` checks data. `as` only tells TypeScript to trust it.
- A rule in an instruction is not a permission. I check what Claude can really do in its settings.
