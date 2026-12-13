import { count, rs } from "../shared/format";
import type { KpiCard } from "../shared/types";

// The headline figures: a number, a short note under it, and a mark when it needs attention.
export function KpiCards({ cards }: { cards: KpiCard[] }) {
  return (
    <ul className="cards">
      {cards.map((c) => (
        <li key={c.label} className={`card${c.tone === "warn" ? " warn" : ""}`}>
          <span className="sub">{c.label}</span>
          <strong>
            {/* The mark and the word say it too, so colour is not the only signal. */}
            {c.tone === "warn" && <span aria-hidden="true">⚠ </span>}
            {c.kind === "money" ? rs(c.value) : count(c.value)}
          </strong>
          {c.note && <span className={c.tone === "warn" ? "tag" : "sub"}>{c.note}</span>}
        </li>
      ))}
    </ul>
  );
}
