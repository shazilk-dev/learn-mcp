// Bundling workaround. Wrangler's bundler (esbuild) wraps zod's files in
// "run me when first needed" functions, and then forgets to run them before
// the MCP SDK uses zod while it loads. That crashes the Worker at start-up:
// "ZodLazy is not a constructor". Importing and USING zod here, as the very
// first import of index.ts, makes zod start first. (zod is marked as having no
// side effects, so a bare `import "zod"` would be thrown away: we must use it.)
import { z } from "zod";

export const zodStartedFirst = z.literal(true).parse(true);
