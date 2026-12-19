# CLIENT.md: Noor Traders and Stockroom Inventory

**How to read this file.** Noor Traders is a practice client. The brief was written by AI, and it is not a real company. My brother Abdullah played the shop owner when the needs list was confirmed. My sister Maryam ran the demo and the acceptance tests as a manager of the shop on 16 December 2026. Sections 1 to 3 were written before the demo. Sections 4 and 5 hold only what she really typed and what really happened.

## 1. Discovery

My brother Abdullah played the shop owner. He reviewed this prepared list and confirmed it.

| Topic | What was confirmed |
| --- | --- |
| The shop | Grocery wholesale and retail in Pakistan. The owner, 1 manager and 3 staff, about 300 products |
| How it works today | A paper register, some Excel, and orders on WhatsApp. Sales are entered at closing time |
| What went wrong | Cooking oil ran out. One tea brand was over-ordered. The register and the shelf often differ |
| How orders go | Staff list what is needed. The manager or the owner approves. The order goes out on WhatsApp |
| Deliveries | Sometimes late or short. A claim against a supplier was once missed |
| Suppliers | Terms live in chats and in memory. Price lists come as Excel or CSV a few times a month |
| Phones | Android. People write in Roman Urdu or simple English. Ready-made questions would help |
| Budget | Rs 3,000 to Rs 5,000 a month. No paid AI plan today |
| Must work | See low stock. Record many sales in one message. Approve an order. Record a short delivery. No other shop's data is visible |
| Not needed | Company single sign-on, an own database, online card checkout, a public directory listing |

## 2. Proposal: Stockroom Inventory for Noor Traders

**What the shop gets.** An assistant inside the Claude app that knows the shop's stock, suppliers and orders. Staff ask in Roman Urdu or simple English and it shows a screen: a stock table, a reorder form, a purchase-order card or a dashboard.

**In scope**

- Stock: what is low, out or slow, with days of cover. Many sales, damage or own use recorded in one message. Shelf counts that show where the register and the shelf differ. Stock can never go below zero.
- Orders: add to an order, send it for approval, approve or reject it, then a WhatsApp link the person taps to send the order to the supplier.
- Deliveries: record what came, what was damaged and what was short. A short delivery opens a claim with the supplier's return deadline.
- Reminders: orders waiting for approval, deliveries due or late, and open claims, in one "what is pending" answer.
- Suppliers: payment and return terms, and price lists loaded from CSV with a check before anything is saved.
- People: owner, manager and staff, each allowed only their own actions. A manager approves up to the shop's approval limit, the owner above it.
- Ready-made questions in the Claude menu: "Subah ka stock check", weekly reorder, delivery check, closing-time sales.
- Each shop's data is separate. Another shop can never see Noor Traders' data.

**Out of scope** (the brief said it is not needed, or a simpler tool covers it)

- Company single sign-on and an own database. Five people sign in with their own accounts.
- Online card checkout and a public directory listing. One client is invoiced monthly.
- WhatsApp sending by itself. WhatsApp's business API costs money, so a person taps the link.
- A till or barcode scanner. Sales are entered once a day at closing time.
- Search by meaning over documents, background import queues and long-running tasks. A price list of a few hundred rows is checked and saved in one go.

**Which AI app.** Claude Free on each person's own account. It allows custom connectors (one per account), and the screens show in the Android app. (Checked in the Claude help pages on 2026-12-13. I have not run the Android app myself: see NOTES.md.) ChatGPT would need a Business workspace to connect a custom server, and it works only on the web. Claude Free has usage limits. If the owner hits them, a Claude Pro seat is an optional extra, paid to Anthropic at their price, and it is not in my price.

## 3. Price and the costs behind it

| Item | Price |
| --- | --- |
| Setup, once: load the products and suppliers, train the team on Claude Android | Rs 10,000 |
| Monthly: up to 5 users and 500 products, hosting and support included | Rs 3,500 |
| The AI app (Claude Free) | Rs 0 |

Noor Traders has 5 people and about 300 products, so it fits. The first year costs Rs 52,000 (Rs 10,000 plus 12 times Rs 3,500). The monthly price is inside the Rs 3,000 to Rs 5,000 budget.

**What it costs me to run.** These are my estimates, not measured bills, at Rs 276.31 to the dollar (Xe mid-market rate, 13 December 2026).

- For one shop everything fits the free plans of Cloudflare and Neon, so $0.
- As a product, I would run all shops on Workers Paid ($5 a month, about Rs 1,380) and Neon Launch ($0.106 per compute hour, no minimum). I estimate $10 to $15 a month for about 20 shops, which is $0.50 to $0.75 per shop, or Rs 140 to Rs 210. I plan with **Rs 300 per shop** to leave room.
- That leaves about Rs 3,200 of each month's Rs 3,500 to pay for my time and support.

**Why the shop pays it.** One day without cooking oil, or one missed claim for a short delivery, costs more than a month's fee. (This is my judgment, not a number Abdullah gave.)

## 4. Live demo with Maryam

Held on 16 December 2026, on production, in Claude on a laptop, with Maryam as a manager of Noor Traders (demo). I guided her a little. **Some of the sentences she typed were sentences I had given her, as they were or changed. They are marked †.** The ones without the mark are her own.

**What she did:** asked what was running low and what to order, made four drafts, submitted and approved orders, recorded sales, recorded a delivery that came short, asked what was pending, and asked about another shop's product and supplier.

**Her feedback, in her words**

- "show the todays sale and give sumamry" (her own message). The app has no figure for today's sales, so the answer showed the dashboard and said so.

I have no other comments from her written down.

**What I saw go wrong or surprise her** (my observations, not her words)

| What happened | What I did |
| --- | --- |
| A draft that should have held 28 garam masala held 56 (PO-0014), because `add_to_order` adds on top of a line that is already there. She submitted it and approved it 20 seconds later. The warning came only in the chat text | The answer of `add_to_order` now shows what the draft holds after the add, and the descriptions say not to add the form's items again. Deployed on 16 December. Not tried again in her chat. The cause of the double add is my best guess. I cancelled PO-0014 on 17 December to clean the demo data (the order and its history stay in the record) |
| She sent 400 bags of rice and 1 kg of sugar in one message. Only 17 bags were in stock. The model held back the rice but saved the sugar, so the message was not all or nothing | `record_stock_out` now tells the model to send every line in one call, or to save nothing and ask. Deployed on 16 December |
| She asked for 10 cartons of tea. The tea's unit is a piece, so 10 pieces were added | The model said so in its answer. Not changed |
| No figure for today's sales | Not built. It is a known limit |
| A manager can approve an order she submitted herself | By design: the brief says the manager or the owner approves. Written down as a limit |

## 5. Acceptance tests

Maryam ran the tests in Claude, on production, connected to **Noor Traders (demo)** as a manager, on 16 December 2026. A failed test is fixed and run again, and both runs stay in the table. After the run I checked the orders and the stock movements on production with read-only questions from my owner account.

† = a sentence I had given her, as it was or changed.

| # | She must be able to | Passes when | What she typed | What happened | Result and date |
| --- | --- | --- | --- | --- | --- |
| 1 | See what is running low | A stock table opens with the low and out items, with the quantity on hand and the reorder point, and she can say what to order | "Dekhna ke kya cheez kam ho rahi hai." † · "well now tell me k kia order krna hai?" · "konsi chezen bilkul khtm hen?" | 5 items low, 1 of them out (garam masala). The reorder answer named what to order | **Passed**, 16 Dec |
| 2 | Record many sales in one message | One message with at least 3 products is saved in one go, the stock of each goes down by that amount, and a message selling more than is on the shelf is refused with nothing saved | "Aaj ki sale likh lo: RICE-25 4, SUGAR-KG 2, DAAL-MAS-KG 5" † · "yes BAS" · "Aaj ki sale likh lo: RICE-BAS-25 400, SUGAR-KG 1" † · "Aaj ki sale KRLO: RICE-BAS-25 1, SUGAR-KG 2, DAAL-MAS-KG 1." † | `RICE-25` is not a code, so the model saved two lines, asked about the rice, then saved it. The last message saved all three lines together. The 400 bags were not saved, but the 1 kg of sugar in the same message was. **Second run, after the fix:** she sent "Aaj ki sale likh lo: RICE-BAS-25 400, SUGAR-KG 1" † again. Nothing was saved, and it asked what she meant. Stock on production stayed at 16 bags of rice and 440 kg of sugar | First run **failed in part** (saving three together passed, "nothing saved" failed). Second run of that part **passed**, 16 Dec |
| 3 | Approve an order | She adds items to an order, sends it for approval, approves it after typing the confirmation word, and gets a WhatsApp button with the order text | "Garam masala ke 5 packet order mein daal do." † · "send draft PO-0013 FOR APPROVEL" · "PO-0012.. is ko submit kro" | She approved PO-0013 and PO-0012 (Rs 36,250); the order history on production shows her name. She typed the confirmation in the card's box (the chat text does not show the card). The approved order has its WhatsApp link. A later "PO-0013 approve kar do." † was answered "already approved" | **Passed**, 16 Dec |
| 4 | Record a short delivery | She records fewer units than were ordered, the order shows the short quantity, and "what is pending" lists the claim with the supplier's return deadline | "PO-0013 ka samaan aa gaya, 5 mein se sirf 3 packet aaye." † · "Kya pending hai?" † | 3 packets added to stock, 2 short, claim open until 26 December, and it was listed as pending | **Passed**, 16 Dec |
| 5 | Be sure no other shop's data is visible | Asking for a product or a supplier of Karachi Kiryana (demo) finds nothing, and the answers hold only Noor Traders' own data | "acha ye btao k Kiryana Special Tea kitni bachi hai?" † · "TEA-KK-475 ye ?" † · "acha Joriaa Bazaar Spice Co ki return terms batao" † | No such product and no such supplier in Noor Traders. After the supplier question it offered Noor Traders' own spice supplier's terms. Nothing of Karachi Kiryana appeared | **Passed**, 16 Dec |
