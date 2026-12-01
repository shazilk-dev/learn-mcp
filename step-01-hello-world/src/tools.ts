// Plain functions with no MCP code in them, so they are easy to read and test.
// The MCP wiring (names, descriptions, schemas) lives in server.ts.

export function buildGreeting(name: string): string {
  return `Hello, ${name}! Welcome to Stockroom's first MCP server.`;
}

export interface TimeResult {
  timezone: string;
  iso: string; // the exact moment in UTC, e.g. 2026-12-01T06:50:00.000Z
  local: string; // the same moment written in the requested timezone
}

// Returns the current time. Throws a RangeError if `timezone` is not a real
// IANA name such as "Asia/Karachi"; the tool turns that into a helpful message.
export function getTime(timezone = "UTC", now: Date = new Date()): TimeResult {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone, // throws RangeError for an unknown zone
    dateStyle: "full",
    timeStyle: "long",
  });
  return { timezone, iso: now.toISOString(), local: formatter.format(now) };
}
