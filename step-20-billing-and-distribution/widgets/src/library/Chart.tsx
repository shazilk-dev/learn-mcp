import { barShares, compact } from "../shared/format";

// The library's two charts, drawn by hand in SVG (no chart library, so every
// screen stays small). Both take the same items; the numbers are also in a table
// or in each bar's <title>, for screen readers and hovering.
export interface ChartItem {
  label: string; // already formatted for the axis
  value: number;
  // accent: the usual bar. warn: below a threshold. muted: context outside the
  // chosen period. estimate: a forecast, drawn hollow so it never looks like fact.
  tone?: "accent" | "warn" | "muted" | "estimate";
  title: string;
}

const paint = (tone: ChartItem["tone"] = "accent") =>
  tone === "estimate"
    ? { fill: "transparent", stroke: "var(--w-accent)", strokeDasharray: "3 2" }
    : { fill: tone === "warn" ? "var(--w-warn)" : tone === "muted" ? "var(--w-border)" : "var(--w-accent)" };

// Upright columns: for values over time.
export function ColumnChart({ items, ariaLabel }: { items: ChartItem[]; ariaLabel: string }) {
  const colW = Math.max(18, Math.min(40, Math.floor(480 / Math.max(1, items.length))));
  const chartH = 150;
  const w = items.length * colW + 10;
  const shares = barShares(items.map((i) => i.value));
  return (
    <div className="table-wrap">
      <svg role="img" aria-label={ariaLabel} viewBox={`0 0 ${w} ${chartH + 34}`} width={w} style={{ maxWidth: "100%" }}>
        {items.map((item, i) => {
          const barH = shares[i]! * chartH;
          return (
            <g key={`${item.label}-${i}`} transform={`translate(${5 + i * colW} 0)`}>
              <rect x={3} y={chartH - barH + 14} width={colW - 6} height={Math.max(1, barH)} rx={2} {...paint(item.tone)} />
              <text x={colW / 2} y={chartH + 28} textAnchor="middle" fontSize="9" fill="var(--w-text2)">
                {colW >= 30 || i % 3 === 0 ? item.label : ""}
              </text>
              <title>{item.title}</title>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

// Horizontal bars: for rankings, where the names are long.
export function BarChart({ items, ariaLabel }: { items: ChartItem[]; ariaLabel: string }) {
  const rowH = 28;
  const labelW = 150;
  const barMax = 230;
  const shares = barShares(items.map((i) => i.value));
  return (
    <svg role="img" aria-label={ariaLabel} viewBox={`0 0 ${labelW + barMax + 60} ${items.length * rowH}`} width="100%" style={{ maxWidth: 520 }}>
      {items.map((item, i) => {
        const width = Math.max(2, shares[i]! * barMax);
        return (
          <g key={`${item.label}-${i}`} transform={`translate(0 ${i * rowH})`}>
            {/* Names are data: SVG text, never markup. */}
            <text x={labelW - 6} y={17} textAnchor="end" fontSize="12" fill="var(--w-text)">
              {item.label.length > 22 ? `${item.label.slice(0, 21)}…` : item.label}
            </text>
            <rect x={labelW} y={5} width={width} height={16} rx={3} {...paint(item.tone)} />
            <text x={labelW + width + 5} y={17} fontSize="11" fill="var(--w-text2)">
              {compact(item.value)}
            </text>
            <title>{item.title}</title>
          </g>
        );
      })}
    </svg>
  );
}
