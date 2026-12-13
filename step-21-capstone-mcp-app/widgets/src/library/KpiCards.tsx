import { money } from "../shared/format";
import type { KpiCard } from "../shared/types";

// The headline figures: a number, how it moved, and its target if there is one.
export function KpiCards({ cards, currency }: { cards: KpiCard[]; currency: string }) {
  const show = (value: number, kind: KpiCard["kind"]) => (kind === "money" ? money(value, currency) : value.toLocaleString("en"));
  return (
    <ul className="cards">
      {cards.map((c) => (
        <li key={c.label} className="card">
          <span className="sub">{c.label}</span>
          <strong>{show(c.value, c.kind)}</strong>
          {c.change_percent !== undefined && (
            // The sign and the word say it too, so colour is not the only signal.
            <span className={c.change_percent < 0 ? "down" : "up"}>
              {c.change_percent < 0 ? "▼" : "▲"} {Math.abs(c.change_percent)}% {c.change_percent < 0 ? "down" : "up"}
            </span>
          )}
          {c.target !== undefined && (
            <span className="sub">
              {c.value >= c.target ? "Reached" : "Below"} target of {show(c.target, c.kind)}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}
