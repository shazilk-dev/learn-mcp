// Shared by the scripts: where are we connecting, and say so WITHOUT the password.

export function connectionString(): string {
  const url = process.env.DATABASE_URL;
  if (!url || url.includes("USER:PASSWORD")) {
    throw new Error("DATABASE_URL is not set. Put your Neon branch's connection string in .dev.vars (or .env.production for the real branch).");
  }
  return url;
}

// e.g. "ep-cool-river-123456.ap-southeast-1.aws.neon.tech / neondb". Each Neon
// branch has its own endpoint (the ep-... part), so compare it with the branch
// page in the Neon console to be sure you are on the branch you meant.
export function describeTarget(): string {
  const url = new URL(connectionString());
  return `${url.hostname} / ${url.pathname.slice(1)}`;
}
