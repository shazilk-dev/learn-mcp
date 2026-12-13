import type { ReactNode } from "react";

// One table for the whole library. The first cell of each row is its header.
export interface Column {
  title: string;
  num?: boolean;
}

export function DataTable({ caption, columns, rows, empty = "Nothing to show." }: { caption: string; columns: Column[]; rows: ReactNode[][]; empty?: string }) {
  if (rows.length === 0) return <p className="sub">{empty}</p>;
  return (
    <div className="table-wrap">
      <table>
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.title} scope="col" className={c.num ? "num" : undefined}>
                {c.title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              {row.map((cell, j) =>
                j === 0 ? (
                  <th key={j} scope="row" className="wrap">
                    {cell}
                  </th>
                ) : (
                  <td key={j} className={columns[j]?.num ? "num" : "wrap"}>
                    {cell}
                  </td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
