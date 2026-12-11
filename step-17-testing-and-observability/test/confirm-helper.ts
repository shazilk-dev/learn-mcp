// Step 16: destructive tools never act on the first call: they ask the person
// to confirm (src/confirm.ts). Most older tests are about something else (who
// may change a setting, which database it lands in), so they call a tool the
// way a person who says "yes" would: if the first answer is "needs
// confirmation", send the second call with the token and the word the tool
// asked for. The tests that are ABOUT confirmation (test/security.test.ts) do
// NOT use this: they send each call by hand and check every refusal.
interface MaybeAsk {
  structuredContent?: { status?: string; confirmation_token?: string; type_this?: string };
}

export async function saidYes<R extends MaybeAsk>(call: (args: Record<string, unknown>) => Promise<R>, args: Record<string, unknown>): Promise<R> {
  const first = await call(args);
  const ask = first?.structuredContent;
  if (ask?.status === "needs_confirmation" && ask.confirmation_token) {
    return call({ ...args, confirmation_token: ask.confirmation_token, confirm_text: ask.type_this });
  }
  return first;
}
