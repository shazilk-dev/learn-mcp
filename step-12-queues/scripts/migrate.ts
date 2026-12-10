// Migrates the ONE database in DATABASE_URL (the shared database).
//
//   npm run db:migrate        -> your step-12-dev branch (DATABASE_URL in .dev.vars)
//   npm run db:migrate:prod   -> your real step-12 branch (.env.production)
//
// To migrate the shared database AND every dedicated one, use
// `npm run db:migrate:all` (migrate-all.ts).
import { migrate } from "./migrations.ts";
import { connectionString, describeTarget } from "./target.ts";

console.log(`Migrating ${describeTarget()}`);
await migrate(connectionString());
