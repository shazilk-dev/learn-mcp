import { formatRs } from "./money";

// ---------------------------------------------------------------------------
// The approved order goes to the supplier on WhatsApp, the way the shop works
// today. We don't send anything ourselves (WhatsApp's business API costs money,
// PLAN.md section 7): we build a wa.me link, and a PERSON taps it, sees the
// message in their own WhatsApp, and presses send.
//
// Built safely, because the parts come from records people typed:
//   - the number must be exactly +92 and ten digits (the database checks the
//     same), so the link can only ever open a chat, never another site;
//   - the message is percent-encoded with encodeURIComponent, so a product
//     name with "&", "#" or a line break can't change the link;
//   - the text is cut to a safe length (long links fail on some phones).
// ---------------------------------------------------------------------------

export const MAX_MESSAGE = 1500;

export interface OrderMessage {
  poNumber: string;
  lines: { name: string; unit: string; qty: number }[];
  totalRs: number;
  expectedOn?: string;
}

export function orderMessage(order: OrderMessage): string {
  const lines = order.lines.map((l) => `- ${l.qty} ${l.unit} ${l.name}`).join("\n");
  const when = order.expectedOn ? `\nPlease deliver by ${order.expectedOn}.` : "";
  return `Assalam o Alaikum. Purchase order ${order.poNumber}:\n${lines}\nTotal: ${formatRs(order.totalRs)}${when}\nPlease confirm. Shukriya.`;
}

// null when the number is not a valid Pakistani WhatsApp number.
export function whatsappLink(number: string, message: string): string | null {
  if (!/^\+92[0-9]{10}$/.test(number)) return null;
  const text = message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE - 1)}…` : message;
  return `https://wa.me/${number.slice(1)}?text=${encodeURIComponent(text)}`;
}
