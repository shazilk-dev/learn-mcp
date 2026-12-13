// Step 20: creates the two paid plans in your Stripe TEST account, once:
// a product and a monthly price each, found later by their lookup key
// (stockroom_pro_monthly, stockroom_team_monthly), so no price id is ever
// copied into the code. Safe to run again: what exists is kept.
//
//   npm run stripe:setup
//
// It reads STRIPE_SECRET_KEY from .env.stripe (git-ignored). A live key is
// refused, so this can never create anything that takes real money.
import Stripe from "stripe";

const PLANS = [
  { plan: "pro", name: "Stockroom Pro", cents: 2900 },
  { plan: "team", name: "Stockroom Team", cents: 9900 },
] as const;

const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!/^(sk|rk)_test_/.test(key)) {
  console.error("STRIPE_SECRET_KEY in .env.stripe must be a TEST mode key (sk_test_ or rk_test_). Nothing was done.");
  process.exit(1);
}
const stripe = new Stripe(key);

for (const { plan, name, cents } of PLANS) {
  const lookupKey = `stockroom_${plan}_monthly`;
  const found = (await stripe.prices.list({ lookup_keys: [lookupKey], active: true, limit: 1 })).data[0];
  if (found) {
    console.log(`${lookupKey}: already there ($${(found.unit_amount ?? 0) / 100} a month). Kept.`);
    continue;
  }
  const product = await stripe.products.create({ name });
  await stripe.prices.create({
    product: product.id,
    currency: "usd",
    unit_amount: cents,
    recurring: { interval: "month" },
    lookup_key: lookupKey,
  });
  console.log(`${lookupKey}: created, $${cents / 100} a month.`);
}
console.log("Done. Next: the webhook endpoint in the Stripe dashboard (test mode).");
