// Migrates the ONE database in DATABASE_URL (Stockroom Inventory keeps every
// company in one shared database, PLAN.md 2.2).
//
//   npm run db:migrate        -> the test database (DATABASE_URL in .dev.vars)
//   npm run db:migrate:prod   -> a real Neon branch (.env.production), Phase 7,
//                                staging first, only with my approval
import { migrate } from "./migrations.ts";
import { connectionString, describeTarget } from "./target.ts";

console.log(`Migrating ${describeTarget()}`);
await migrate(connectionString());
