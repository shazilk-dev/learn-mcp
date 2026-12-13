import { SkillsExtension, skillEntry, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import type { McpServer } from "@modelcontextprotocol/server";
import type { Db } from "./db";
import { playbookSkill, readPlaybook } from "./playbook";
import { readSettings } from "./settings";
import type { ToolHelpers } from "./tool-helpers";
import type { TenantContext } from "./tenant";
import salesReview from "./skills/monthly-sales-review/SKILL.md?raw";
import reactToEvents from "./skills/react-to-events/SKILL.md?raw";

// ---------------------------------------------------------------------------
// Skills over MCP (io.modelcontextprotocol/skills).
//
// The SDK's SkillsExtension does the protocol work: it declares the capability,
// answers skills/list and skills/get, serves skill:// files through
// resources/read and adds the cache hints. skillEntry() reads the frontmatter
// and computes each file's size and sha256 digest.
//
// What WE decide is here: which skills this caller gets, what their text is,
// and that nothing is cached for anyone else. The source is built per request
// for one company (from the verified token), like every tool.
// ---------------------------------------------------------------------------

export const SALES_REVIEW_URI = "skill://monthly-sales-review/SKILL.md";
export const REACT_TO_EVENTS_URI = "skill://react-to-events/SKILL.md";
export const PLAYBOOK_URI = "skill://company-playbook/SKILL.md";

// "private": no shared cache may keep it. 0: ask again each time, so an edited
// playbook shows at once.
const CACHE = { ttlMs: 0, cacheScope: "private" } as const;

// Git may check the file out with Windows line endings; serve the same bytes everywhere.
const SALES_REVIEW = salesReview.replaceAll("\r\n", "\n");
const REACT_TO_EVENTS = reactToEvents.replaceAll("\r\n", "\n");

export function registerSkills(server: McpServer, db: Db, who: TenantContext, helpers: ToolHelpers): void {
  // The company's own text, read from Neon under row-level security.
  const playbookText = () =>
    db.forTenant(who.orgId, async (query) => {
      const playbook = await readPlaybook(query, who.orgId);
      const { currency } = await readSettings(query, who.orgId);
      return playbookSkill(playbook, currency);
    });

  const textOf = async (uri: string): Promise<string | undefined> => {
    if (uri === SALES_REVIEW_URI) return SALES_REVIEW;
    if (uri === REACT_TO_EVENTS_URI) return REACT_TO_EVENTS;
    if (uri === PLAYBOOK_URI) return playbookText();
    return undefined;
  };
  const entry = async (uri: string): Promise<Skill | undefined> => {
    const text = await textOf(uri);
    return text === undefined ? undefined : skillEntry(uri.slice("skill://".length, -"/SKILL.md".length), { "SKILL.md": text });
  };

  // One log line per call, and no database error text reaches the client.
  const logged = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const log = helpers.logger(name);
    try {
      const result = await run();
      log("ok");
      return result;
    } catch {
      log("failed");
      throw new Error("The company playbook cannot be read right now. Try again in a minute.");
    }
  };

  const source: SkillSource = {
    async list() {
      const skills = [(await entry(SALES_REVIEW_URI))!, (await entry(REACT_TO_EVENTS_URI))!];
      // If the database is down, still offer the shared skill: the extension
      // allows a partial list, and skills/get can fetch the other one later.
      const playbook = await logged("skills/list", () => entry(PLAYBOOK_URI)).catch(() => undefined);
      if (playbook) skills.push(playbook);
      return { skills };
    },
    get: (uri) => logged("skills/get", () => entry(uri)),
    async read(uri) {
      const text = await logged("skills/read", () => textOf(uri));
      return text === undefined ? undefined : { text, mimeType: "text/markdown" };
    },
  };

  new SkillsExtension({ source, cacheHint: CACHE }).attach(server);
}
