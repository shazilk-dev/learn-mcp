import type { ReactNode } from "react";

// Every dashboard view sits in the same frame: a heading, an optional note, the content.
export function Panel({ title, note, children }: { title: string; note?: string; children?: ReactNode }) {
  return (
    <section className="panel" aria-label={title}>
      <h2>{title}</h2>
      {note && <p className="sub">{note}</p>}
      {children}
    </section>
  );
}
