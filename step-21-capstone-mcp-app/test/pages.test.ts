// The sign-in, consent and invitation pages: what their browser script sends,
// and what they tell a person they are agreeing to.
import { describe, expect, it } from "vitest";
import { consentPage, invitePage, signInPage } from "../src/pages";

const pages = { signIn: signInPage, invite: invitePage, consent: consentPage };

describe("sign-in pages", () => {
  // Found in production (Phase 7): a bare `name` in a page script is window.name,
  // a built-in string, not the <input id="name">, so `name.value` was always
  // undefined and every new account got its email as its name.
  it.each(["signIn", "invite"] as const)("the %s page reads the name input by its id, never as a bare global", async (which) => {
    const html = await pages[which]().text();
    expect(html).toContain(`<input id="name"`);
    expect(html).toMatch(/document\.getElementById\('name'\)\.value/);
    expect(html).not.toMatch(/(?<![\w.')])name\.value/);
  });

  it.each(Object.keys(pages) as Array<keyof typeof pages>)("the %s page names this product, not the step 20 sales app", async (which) => {
    const html = await pages[which]().text();
    expect(html).not.toMatch(/Stockroom sales|sales data/);
  });

  it("the consent page says which actions ask to confirm first, and no others", async () => {
    const html = await consentPage().text();
    expect(html).toContain("Approving or cancelling an order, importing a price list, changing settings and removing a person each ask you to confirm first.");
  });
});
