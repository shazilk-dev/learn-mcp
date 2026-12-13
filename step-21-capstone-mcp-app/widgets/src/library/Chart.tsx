import { barShares, compact } from "../shared/format";

// The library's chart, drawn by hand in SVG (no chart library, so every screen
// stays small). The numbers are also in each bar's <title> and in the text
// answer, for screen readers and hovering.
export interface ChartItem {
  label: string; // already formatted for the axis
  value: number;
  // accent: the usual bar. warn: needs attention (low or out of stock).
  tone?: "accent" | "warn";
  title: string;
}

const paint = (tone: ChartItem["tone"] = "accent") => ({ fill: tone === "warn" ? "var(--w-warn)" : "var(--w-accent)" });

// Horizontal bars: for rankings (fastest sellers), where the names are long.
// Each name sits on its own line above its bar, so long product names
// ("Sunrise Cooking Oil 5 L tin" and "... 1 L pouch") stay whole on a 360 px phone.
export function BarChart({ items, ariaLabel }: { items: ChartItem[]; ariaLabel: string }) {
  const rowH = 40;
  const barMax = 270;
  const shares = barShares(items.map((i) => i.value));
  return (
    <svg role="img" aria-label={ariaLabel} viewBox={`0 0 ${barMax + 50} ${items.length * rowH}`} width="100%" style={{ maxWidth: 520 }}>
      {items.map((item, i) => {
        const width = Math.max(2, shares[i]! * barMax);
        return (
          <g key={`${item.label}-${i}`} transform={`translate(0 ${i * rowH})`}>
            {/* Names are data: SVG text, never markup. */}
            <text x={0} y={13} fontSize="12" fill="var(--w-text)">
              {item.label.length > 44 ? `${item.label.slice(0, 43)}…` : item.label}
            </text>
            <rect x={0} y={18} width={width} height={14} rx={3} {...paint(item.tone)} />
            <text x={width + 5} y={30} fontSize="11" fill="var(--w-text2)">
              {compact(item.value)}
            </text>
            <title>{item.title}</title>
          </g>
        );
      })}
    </svg>
  );
}
