// Shared by the scripts: where are we connecting, and say so WITHOUT the password.
//
//   DATABASE_URL                 the shared database (OWNER string)
//   DATABASE_URL_ENTERPRISE      the dedicated database behind HYPERDRIVE_ENTERPRISE
//   DATABASE_URL_<NAME>          ... and so on for each further dedicated database

const usable = (url: string | undefined): url is string => Boolean(url) && !url!.includes("USER:PASSWORD") && !url!.includes(":PASSWORD@");

export function connectionString(name = "DATABASE_URL"): string {
  const url = process.env[name];
  if (!usable(url)) {
    throw new Error(`${name} is not set. Put your Neon branch's connection string in .dev.vars (or .env.production for the real branch).`);
  }
  return url;
}

// HYPERDRIVE_ENTERPRISE <-> DATABASE_URL_ENTERPRISE
export function envNameFor(binding: string): string {
  const match = /^HYPERDRIVE_([A-Z0-9_]+)$/.exec(binding);
  if (!match) throw new Error(`A dedicated database binding looks like HYPERDRIVE_ENTERPRISE, not '${binding}'.`);
  return `DATABASE_URL_${match[1]}`;
}

// binding -> connection string, for every dedicated database that is configured.
export function dedicatedTargets(): Map<string, string> {
  const found = new Map<string, string>();
  for (const [name, value] of Object.entries(process.env)) {
    const match = /^DATABASE_URL_([A-Z0-9_]+)$/.exec(name);
    if (match && usable(value)) found.set(`HYPERDRIVE_${match[1]}`, value);
  }
  return found;
}

// e.g. "ep-cool-river-123456.ap-southeast-1.aws.neon.tech / neondb". Each Neon
// branch has its own endpoint (the ep-... part), so compare it with the branch
// page in the Neon console to be sure you are on the branch you meant.
export function describeUrl(connection: string): string {
  const url = new URL(connection);
  return `${url.hostname} / ${url.pathname.slice(1)}`;
}

export const describeTarget = (): string => describeUrl(connectionString());
