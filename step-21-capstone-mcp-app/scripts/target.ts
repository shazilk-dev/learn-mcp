// Shared by the scripts: where are we connecting, and say so WITHOUT the password.
//
//   DATABASE_URL                 the inventory database (OWNER string)

const usable = (url: string | undefined): url is string => Boolean(url) && !url!.includes("USER:PASSWORD") && !url!.includes(":PASSWORD@");

export function connectionString(name = "DATABASE_URL"): string {
  const url = process.env[name];
  if (!usable(url)) {
    throw new Error(`${name} is not set. Put your Neon branch's connection string in .dev.vars (or .env.production for the real branch).`);
  }
  return url;
}

// e.g. "ep-cool-river-123456.ap-southeast-1.aws.neon.tech / neondb". Each Neon
// branch has its own endpoint (the ep-... part), so compare it with the branch
// page in the Neon console to be sure you are on the branch you meant.
export function describeUrl(connection: string): string {
  const url = new URL(connection);
  return `${url.hostname} / ${url.pathname.slice(1)}`;
}

export const describeTarget = (): string => describeUrl(connectionString());
