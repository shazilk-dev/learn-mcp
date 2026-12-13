// The two demo companies (PLAN.md Phase 2). All names are made up for the
// demo: no real supplier, brand or phone owner is meant. Prices are in
// rupees here and stored as whole paisa by db/seed.ts.
//
// WhatsApp numbers: +92 300 000 00xx are placeholders in the right format.
// Replace them with the supplier's real number before sending an order.

export type Unit = "bag" | "kg" | "carton" | "piece";

// How a product's six weeks of history are made (db/seed.ts):
//   normal        sales around `perDay`, topped up on the supplier's delivery day
//   running_low   the fast seller: steady sales, deliveries stop, ends just
//                 above zero and below its reorder point
//   out           sells out and stays at zero
//   over_stocked  the tea brand that was over-ordered: a big delivery, slow sales
export type Story = "normal" | "running_low" | "out" | "over_stocked";

export interface SupplierSeed {
  key: string;
  name: string;
  whatsapp: string;
  paymentDays: number;
  returnWindowDays: number;
  returnTerms: string;
  leadTimeDays: number;
  notes: string;
}

export interface ProductSeed {
  sku: string;
  name: string;
  category: string;
  unit: Unit;
  reorderPoint: number;
  costRs: number; // per unit, from the preferred supplier
  perDay: number; // average units sold per day
  supplier: string; // preferred supplier's key
  packSize?: number;
  story?: Story;
  // Other suppliers that also sell it, at their own price.
  alsoFrom?: Array<{ supplier: string; costRs: number }>;
}

export interface OrderSeed {
  supplier: string;
  lines: Array<{ sku: string; qty: number }>;
  // Day numbers count from the start of the history (day 0) to today (historyDays).
  createdDay: number;
  // How far it got. 'received_short' = delivered with some units missing.
  stage: "draft" | "submitted" | "approved_overdue" | "received_short";
  shortages?: Array<{ sku: string; short: number }>;
  note?: string;
}

export interface CompanySeed {
  label: string;
  historyDays: number;
  // Days before today that the shop started using Stockroom. Before that, the
  // history is the paper register, typed in: its deliveries have no order.
  stockroomDays: number;
  settings: { approvalLimitRs: number; lowStockSafetyDays: number };
  suppliers: SupplierSeed[];
  products: ProductSeed[];
  orders: OrderSeed[];
  // A shelf count, some days ago: products counted, and how many were missing.
  count?: { daysAgo: number; lines: Array<{ sku: string; missing: number }> };
  // Stock that left without a sale: a torn bag, a leaking pouch, tea for the staff.
  // `every` repeats it every so many days from `day`.
  writeOffs?: Array<{ sku: string; kind: "damage" | "own_use"; qty: number; day: number; every?: number }>;
}

const wa = (n: number) => `+92300000${String(n).padStart(4, "0")}`;

export const NOOR_TRADERS: CompanySeed = {
  label: "Noor Traders (demo)",
  historyDays: 42,
  stockroomDays: 7,
  settings: { approvalLimitRs: 150_000, lowStockSafetyDays: 3 },
  suppliers: [
    { key: "rice", name: "Al-Madina Rice Traders", whatsapp: wa(1), paymentDays: 15, returnWindowDays: 3, leadTimeDays: 2,
      returnTerms: "Wet or torn bags and missing bags are claimed within 3 days, with the delivery slip.", notes: "Delivers on Mondays and Thursdays." },
    { key: "oil", name: "Punjab Oil Mills (demo)", whatsapp: wa(2), paymentDays: 7, returnWindowDays: 2, leadTimeDays: 3,
      returnTerms: "Leaking tins are replaced on the next delivery if reported within 2 days.", notes: "Price changes often; ask for the new rate list each month." },
    { key: "tea", name: "Chai Ghar Distributors", whatsapp: wa(3), paymentDays: 30, returnWindowDays: 7, leadTimeDays: 2,
      returnTerms: "Unopened cartons can be returned within 7 days.", notes: "" },
    { key: "flour", name: "Ravi Flour Mills", whatsapp: wa(4), paymentDays: 0, returnWindowDays: 1, leadTimeDays: 1,
      returnTerms: "Cash on delivery. Torn bags are taken back the next day only.", notes: "Cash only." },
    { key: "sugar", name: "Sheereen Sugar Agency", whatsapp: wa(5), paymentDays: 7, returnWindowDays: 2, leadTimeDays: 2,
      returnTerms: "Short weight is claimed within 2 days.", notes: "" },
    { key: "pulses", name: "Daal Bazaar Wholesale", whatsapp: wa(6), paymentDays: 15, returnWindowDays: 5, leadTimeDays: 3,
      returnTerms: "Insect-damaged stock is returned within 5 days.", notes: "Minimum order Rs 20,000." },
    { key: "spices", name: "Masala House", whatsapp: wa(7), paymentDays: 30, returnWindowDays: 10, leadTimeDays: 4,
      returnTerms: "Expired or damaged packs are exchanged within 10 days.", notes: "" },
    { key: "dairy", name: "Doodh Wala Dairy Supplies", whatsapp: wa(8), paymentDays: 15, returnWindowDays: 3, leadTimeDays: 1,
      returnTerms: "Dented or puffed packs are returned within 3 days.", notes: "" },
    { key: "soap", name: "Saaf Household Supplies", whatsapp: wa(9), paymentDays: 30, returnWindowDays: 7, leadTimeDays: 5,
      returnTerms: "Damaged cartons are exchanged within 7 days.", notes: "" },
    { key: "biscuits", name: "Biscuit Corner Distributors", whatsapp: wa(10), paymentDays: 15, returnWindowDays: 5, leadTimeDays: 2,
      returnTerms: "Packs near their expiry date are taken back within 5 days.", notes: "" },
    { key: "salt", name: "Khewra Salt Works (demo)", whatsapp: wa(11), paymentDays: 30, returnWindowDays: 3, leadTimeDays: 3,
      returnTerms: "Wet cartons are claimed within 3 days.", notes: "" },
    { key: "dryfruit", name: "Bolton Market Dry Fruit Traders", whatsapp: wa(12), paymentDays: 0, returnWindowDays: 2, leadTimeDays: 5,
      returnTerms: "Cash on delivery. Quality complaints within 2 days.", notes: "Prices go up before Ramazan." },
  ],
  products: [
    // Rice
    { sku: "RICE-BAS-25", name: "Basmati Rice Super Kernel 25 kg", category: "Rice", unit: "bag", reorderPoint: 8, costRs: 9_500, perDay: 2, supplier: "rice" },
    { sku: "RICE-BAS-5", name: "Basmati Rice 5 kg", category: "Rice", unit: "bag", reorderPoint: 20, costRs: 2_000, perDay: 5, supplier: "rice" },
    { sku: "RICE-SEL-25", name: "Sella Rice 25 kg", category: "Rice", unit: "bag", reorderPoint: 6, costRs: 7_800, perDay: 1.5, supplier: "rice" },
    { sku: "RICE-SEL-5", name: "Sella Rice 5 kg", category: "Rice", unit: "bag", reorderPoint: 15, costRs: 1_650, perDay: 3.5, supplier: "rice" },
    { sku: "RICE-BRK-10", name: "Broken Rice (Tota) 10 kg", category: "Rice", unit: "bag", reorderPoint: 5, costRs: 1_900, perDay: 0.8, supplier: "rice" },
    { sku: "RICE-BRN-1", name: "Brown Rice 1 kg", category: "Rice", unit: "piece", reorderPoint: 6, costRs: 450, perDay: 0.6, supplier: "rice" },
    // Cooking oil and ghee
    { sku: "OIL-COOK-5L", name: "Sunrise Cooking Oil 5 L tin", category: "Cooking oil", unit: "piece", reorderPoint: 30, costRs: 2_950, perDay: 12, supplier: "oil", story: "running_low" },
    { sku: "OIL-COOK-1L", name: "Sunrise Cooking Oil 1 L pouch", category: "Cooking oil", unit: "piece", reorderPoint: 48, costRs: 590, perDay: 20, supplier: "oil", packSize: 12 },
    { sku: "GHEE-BAN-5", name: "Banaspati Ghee 5 kg tin", category: "Cooking oil", unit: "piece", reorderPoint: 12, costRs: 2_700, perDay: 3, supplier: "oil" },
    { sku: "GHEE-BAN-1", name: "Banaspati Ghee 1 kg pack", category: "Cooking oil", unit: "piece", reorderPoint: 36, costRs: 560, perDay: 9, supplier: "oil", packSize: 12 },
    { sku: "OIL-CAN-3L", name: "Canola Oil 3 L bottle", category: "Cooking oil", unit: "piece", reorderPoint: 10, costRs: 1_950, perDay: 2, supplier: "oil" },
    // Tea
    { sku: "TEA-DAN-950", name: "Karak Danedar Tea 950 g", category: "Tea", unit: "piece", reorderPoint: 24, costRs: 1_650, perDay: 6, supplier: "tea",
      alsoFrom: [{ supplier: "dairy", costRs: 1_720 }] },
    { sku: "TEA-DAN-475", name: "Karak Danedar Tea 475 g", category: "Tea", unit: "piece", reorderPoint: 36, costRs: 850, perDay: 9, supplier: "tea" },
    { sku: "TEA-ROY-950", name: "Royal Leaf Tea 950 g", category: "Tea", unit: "piece", reorderPoint: 12, costRs: 1_750, perDay: 0.4, supplier: "tea", story: "over_stocked" },
    { sku: "TEA-GRN-25", name: "Green Tea 25 bags", category: "Tea", unit: "piece", reorderPoint: 10, costRs: 280, perDay: 1.2, supplier: "tea" },
    { sku: "TEA-BAG-100", name: "Tea Bags 100 pack", category: "Tea", unit: "piece", reorderPoint: 10, costRs: 650, perDay: 1.5, supplier: "tea" },
    // Flour
    { sku: "ATTA-20", name: "Chakki Atta 20 kg", category: "Flour", unit: "bag", reorderPoint: 15, costRs: 2_500, perDay: 6, supplier: "flour",
      alsoFrom: [{ supplier: "sugar", costRs: 2_580 }] },
    { sku: "ATTA-10", name: "Chakki Atta 10 kg", category: "Flour", unit: "bag", reorderPoint: 20, costRs: 1_280, perDay: 7, supplier: "flour" },
    { sku: "MAIDA-5", name: "Maida 5 kg", category: "Flour", unit: "bag", reorderPoint: 6, costRs: 650, perDay: 1.5, supplier: "flour" },
    { sku: "SUJI-1", name: "Suji 1 kg", category: "Flour", unit: "piece", reorderPoint: 15, costRs: 180, perDay: 3, supplier: "flour" },
    { sku: "BESAN-1", name: "Besan 1 kg", category: "Flour", unit: "piece", reorderPoint: 12, costRs: 320, perDay: 2.5, supplier: "flour" },
    { sku: "CORN-500", name: "Corn Flour 500 g", category: "Flour", unit: "piece", reorderPoint: 6, costRs: 210, perDay: 0.7, supplier: "flour" },
    // Sugar
    { sku: "SUGAR-50", name: "Sugar 50 kg bag", category: "Sugar", unit: "bag", reorderPoint: 4, costRs: 7_250, perDay: 1.2, supplier: "sugar",
      alsoFrom: [{ supplier: "pulses", costRs: 7_400 }] },
    { sku: "SUGAR-KG", name: "Sugar (loose)", category: "Sugar", unit: "kg", reorderPoint: 60, costRs: 148, perDay: 25, supplier: "sugar" },
    { sku: "SUGAR-1", name: "Sugar 1 kg packed", category: "Sugar", unit: "piece", reorderPoint: 30, costRs: 155, perDay: 8, supplier: "sugar" },
    { sku: "GUR-1", name: "Gur 1 kg", category: "Sugar", unit: "piece", reorderPoint: 10, costRs: 260, perDay: 1.5, supplier: "sugar" },
    // Pulses
    { sku: "DAAL-MAS-KG", name: "Masoor Daal", category: "Pulses", unit: "kg", reorderPoint: 25, costRs: 320, perDay: 6, supplier: "pulses" },
    { sku: "DAAL-CHA-KG", name: "Chana Daal", category: "Pulses", unit: "kg", reorderPoint: 25, costRs: 280, perDay: 6, supplier: "pulses" },
    { sku: "DAAL-MOO-KG", name: "Moong Daal", category: "Pulses", unit: "kg", reorderPoint: 15, costRs: 340, perDay: 3.5, supplier: "pulses" },
    { sku: "DAAL-MAA-KG", name: "Maash Daal", category: "Pulses", unit: "kg", reorderPoint: 10, costRs: 520, perDay: 2, supplier: "pulses" },
    { sku: "CHANA-KAL-KG", name: "Kala Chana", category: "Pulses", unit: "kg", reorderPoint: 15, costRs: 300, perDay: 3, supplier: "pulses" },
    { sku: "LOBIA-KG", name: "White Lobia", category: "Pulses", unit: "kg", reorderPoint: 8, costRs: 360, perDay: 1.2, supplier: "pulses" },
    // Spices
    { sku: "MAS-RED-200", name: "Red Chilli Powder 200 g", category: "Spices", unit: "piece", reorderPoint: 20, costRs: 290, perDay: 4, supplier: "spices" },
    { sku: "MAS-HAL-200", name: "Haldi Powder 200 g", category: "Spices", unit: "piece", reorderPoint: 15, costRs: 210, perDay: 3, supplier: "spices" },
    { sku: "MAS-DHA-200", name: "Dhania Powder 200 g", category: "Spices", unit: "piece", reorderPoint: 15, costRs: 190, perDay: 2.5, supplier: "spices" },
    { sku: "MAS-GAR-100", name: "Garam Masala 100 g", category: "Spices", unit: "piece", reorderPoint: 12, costRs: 240, perDay: 2, supplier: "spices", story: "out" },
    { sku: "MAS-BIR-50", name: "Biryani Masala 50 g", category: "Spices", unit: "piece", reorderPoint: 24, costRs: 120, perDay: 5, supplier: "spices" },
    { sku: "MAS-ZEE-100", name: "Zeera 100 g", category: "Spices", unit: "piece", reorderPoint: 10, costRs: 260, perDay: 1.5, supplier: "spices" },
    // Dairy
    { sku: "MILK-PWD-900", name: "Milk Powder 900 g", category: "Dairy", unit: "piece", reorderPoint: 12, costRs: 1_850, perDay: 2.5, supplier: "dairy" },
    { sku: "MILK-PWD-390", name: "Milk Powder 390 g", category: "Dairy", unit: "piece", reorderPoint: 20, costRs: 850, perDay: 4, supplier: "dairy" },
    { sku: "WHITENER-1L", name: "Tea Whitener 1 L", category: "Dairy", unit: "piece", reorderPoint: 24, costRs: 380, perDay: 6, supplier: "dairy", packSize: 12 },
    { sku: "MILK-UHT-1L", name: "UHT Milk 1 L", category: "Dairy", unit: "piece", reorderPoint: 36, costRs: 290, perDay: 10, supplier: "dairy", packSize: 12 },
    // Household
    { sku: "SOAP-BATH-4", name: "Bath Soap pack of 4", category: "Household", unit: "piece", reorderPoint: 12, costRs: 420, perDay: 2, supplier: "soap" },
    { sku: "SURF-1", name: "Washing Powder 1 kg", category: "Household", unit: "piece", reorderPoint: 15, costRs: 520, perDay: 3, supplier: "soap" },
    { sku: "SURF-500", name: "Washing Powder 500 g", category: "Household", unit: "piece", reorderPoint: 20, costRs: 270, perDay: 4, supplier: "soap" },
    { sku: "DISH-BAR", name: "Dishwash Bar", category: "Household", unit: "piece", reorderPoint: 24, costRs: 90, perDay: 5, supplier: "soap" },
    { sku: "BLEACH-1L", name: "Bleach 1 L", category: "Household", unit: "piece", reorderPoint: 6, costRs: 220, perDay: 0.8, supplier: "soap" },
    { sku: "MATCH-10", name: "Matchboxes pack of 10", category: "Household", unit: "piece", reorderPoint: 10, costRs: 60, perDay: 2, supplier: "soap" },
    // Snacks
    { sku: "BISC-GLU-CTN", name: "Glucose Biscuits carton (24 packs)", category: "Snacks", unit: "carton", reorderPoint: 4, costRs: 1_150, perDay: 0.9, supplier: "biscuits" },
    { sku: "BISC-CRM-CTN", name: "Cream Biscuits carton (24 packs)", category: "Snacks", unit: "carton", reorderPoint: 3, costRs: 1_650, perDay: 0.7, supplier: "biscuits" },
    { sku: "RUSK-400", name: "Rusk 400 g", category: "Snacks", unit: "piece", reorderPoint: 12, costRs: 230, perDay: 2.5, supplier: "biscuits" },
    { sku: "NIMKO-400", name: "Nimko 400 g", category: "Snacks", unit: "piece", reorderPoint: 10, costRs: 280, perDay: 2, supplier: "biscuits" },
    { sku: "CHIPS-CTN", name: "Salted Crisps carton (48 packs)", category: "Snacks", unit: "carton", reorderPoint: 2, costRs: 1_400, perDay: 0.5, supplier: "biscuits" },
    // Salt and baking
    { sku: "SALT-800", name: "Iodised Salt 800 g", category: "Salt and baking", unit: "piece", reorderPoint: 30, costRs: 55, perDay: 6, supplier: "salt" },
    { sku: "SALT-PINK-1", name: "Pink Salt 1 kg", category: "Salt and baking", unit: "piece", reorderPoint: 10, costRs: 140, perDay: 1.5, supplier: "salt" },
    { sku: "SODA-100", name: "Baking Soda 100 g", category: "Salt and baking", unit: "piece", reorderPoint: 10, costRs: 60, perDay: 1, supplier: "salt" },
    // Dry fruit
    { sku: "DRY-BAD-250", name: "Almonds 250 g", category: "Dry fruit", unit: "piece", reorderPoint: 6, costRs: 950, perDay: 0.6, supplier: "dryfruit" },
    { sku: "DRY-KIS-250", name: "Raisins 250 g", category: "Dry fruit", unit: "piece", reorderPoint: 6, costRs: 380, perDay: 0.8, supplier: "dryfruit" },
    { sku: "DRY-KHA-500", name: "Dates 500 g", category: "Dry fruit", unit: "piece", reorderPoint: 10, costRs: 450, perDay: 1.5, supplier: "dryfruit" },
    { sku: "DRY-CHU-250", name: "Chuhara 250 g", category: "Dry fruit", unit: "piece", reorderPoint: 4, costRs: 520, perDay: 0.3, supplier: "dryfruit" },
  ],
  orders: [
    // The rice came two bags short: an open shortage claim, due when the
    // supplier's 3-day return window closes.
    { supplier: "rice", createdDay: 37, stage: "received_short",
      lines: [{ sku: "RICE-BAS-25", qty: 10 }, { sku: "RICE-SEL-5", qty: 20 }], shortages: [{ sku: "RICE-BAS-25", short: 2 }] },
    // Why the cooking oil is low again: approved (by the owner, as it is above
    // the approval limit) but the delivery is late.
    { supplier: "oil", createdDay: 36, stage: "approved_overdue",
      lines: [{ sku: "OIL-COOK-5L", qty: 120 }, { sku: "GHEE-BAN-5", qty: 20 }] },
    // Waiting for approval. Rs 153,400: just above the Rs 150,000 limit, so only
    // the owner can approve it.
    { supplier: "tea", createdDay: 41, stage: "submitted",
      lines: [{ sku: "TEA-DAN-950", qty: 48 }, { sku: "TEA-DAN-475", qty: 72 }, { sku: "TEA-BAG-100", qty: 20 }] },
    // Still being put together by staff.
    { supplier: "spices", createdDay: 41, stage: "draft",
      lines: [{ sku: "MAS-GAR-100", qty: 24 }, { sku: "MAS-RED-200", qty: 24 }] },
  ],
  count: { daysAgo: 6, lines: [
    { sku: "SUGAR-KG", missing: 3 }, { sku: "DAAL-MAS-KG", missing: 1 }, { sku: "RICE-BAS-5", missing: 0 },
    { sku: "TEA-DAN-950", missing: 0 }, { sku: "SALT-800", missing: 0 },
  ] },
  writeOffs: [
    { sku: "ATTA-20", kind: "damage", qty: 1, day: 15 },
    { sku: "OIL-COOK-1L", kind: "damage", qty: 2, day: 30 },
    { sku: "TEA-DAN-475", kind: "own_use", qty: 1, day: 3, every: 7 },
  ],
};

// A smaller shop in another city, so the cross-tenant tests have a second
// company with its own data. Some skus and the order number PO-0001 are the
// SAME as Noor Traders' on purpose: each company must still see only its own.
export const KARACHI_KIRYANA: CompanySeed = {
  label: "Karachi Kiryana (demo)",
  historyDays: 21,
  stockroomDays: 5,
  settings: { approvalLimitRs: 50_000, lowStockSafetyDays: 2 },
  suppliers: [
    { key: "saddar", name: "Saddar Wholesale Mart", whatsapp: wa(101), paymentDays: 7, returnWindowDays: 3, leadTimeDays: 1,
      returnTerms: "Returns within 3 days with the bill.", notes: "" },
    { key: "lyari", name: "Lyari Oil Depot", whatsapp: wa(102), paymentDays: 0, returnWindowDays: 1, leadTimeDays: 2,
      returnTerms: "Cash only. Leaks reported the same day.", notes: "" },
    { key: "jodia", name: "Jodia Bazaar Spice Co", whatsapp: wa(103), paymentDays: 15, returnWindowDays: 7, leadTimeDays: 3,
      returnTerms: "Sealed packs exchanged within 7 days.", notes: "" },
  ],
  products: [
    { sku: "SUGAR-50", name: "Cheeni 50 kg bori", category: "Sugar", unit: "bag", reorderPoint: 2, costRs: 7_300, perDay: 0.6, supplier: "saddar" },
    { sku: "ATTA-20", name: "Fine Atta 20 kg", category: "Flour", unit: "bag", reorderPoint: 6, costRs: 2_450, perDay: 2, supplier: "saddar" },
    { sku: "RICE-IRRI-10", name: "Irri-6 Rice 10 kg", category: "Rice", unit: "bag", reorderPoint: 4, costRs: 2_300, perDay: 1, supplier: "saddar" },
    { sku: "DAAL-MAS-KG", name: "Masoor Daal (Karachi)", category: "Pulses", unit: "kg", reorderPoint: 10, costRs: 330, perDay: 2.5, supplier: "saddar" },
    { sku: "TEA-KK-475", name: "Kiryana Special Tea 475 g", category: "Tea", unit: "piece", reorderPoint: 12, costRs: 820, perDay: 3, supplier: "saddar" },
    { sku: "EGGS-30", name: "Eggs tray of 30", category: "Dairy", unit: "piece", reorderPoint: 5, costRs: 950, perDay: 2, supplier: "saddar" },
    { sku: "BREAD-L", name: "Bread large", category: "Bakery", unit: "piece", reorderPoint: 10, costRs: 180, perDay: 6, supplier: "saddar" },
    { sku: "OIL-COOK-5L", name: "Sea Breeze Cooking Oil 5 L", category: "Cooking oil", unit: "piece", reorderPoint: 8, costRs: 2_900, perDay: 2, supplier: "lyari" },
    { sku: "GHEE-KK-1", name: "Desi Style Ghee 1 kg", category: "Cooking oil", unit: "piece", reorderPoint: 10, costRs: 600, perDay: 2.5, supplier: "lyari" },
    { sku: "OIL-SUN-1L", name: "Sunflower Oil 1 L", category: "Cooking oil", unit: "piece", reorderPoint: 12, costRs: 640, perDay: 3, supplier: "lyari" },
    { sku: "MAS-KAR-100", name: "Karahi Masala 100 g", category: "Spices", unit: "piece", reorderPoint: 8, costRs: 150, perDay: 1.5, supplier: "jodia" },
    { sku: "MAS-NIH-100", name: "Nihari Masala 100 g", category: "Spices", unit: "piece", reorderPoint: 8, costRs: 160, perDay: 1.2, supplier: "jodia" },
    { sku: "MAS-RED-KG", name: "Red Chilli (loose)", category: "Spices", unit: "kg", reorderPoint: 3, costRs: 900, perDay: 0.5, supplier: "jodia" },
    { sku: "IMLI-250", name: "Imli 250 g", category: "Spices", unit: "piece", reorderPoint: 5, costRs: 140, perDay: 0.8, supplier: "jodia" },
    { sku: "SAUNF-100", name: "Saunf 100 g", category: "Spices", unit: "piece", reorderPoint: 5, costRs: 120, perDay: 0.6, supplier: "jodia" },
  ],
  orders: [
    { supplier: "lyari", createdDay: 20, stage: "submitted", lines: [{ sku: "OIL-COOK-5L", qty: 10 }, { sku: "GHEE-KK-1", qty: 24 }] },
    { supplier: "jodia", createdDay: 20, stage: "draft", lines: [{ sku: "MAS-KAR-100", qty: 12 }] },
  ],
};
