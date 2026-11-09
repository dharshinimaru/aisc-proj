"use client";
import { useState } from "react";
import { DIAL_LEVELS, type DialLevel } from "@/lib/types";

type Row = { domain: string; level: DialLevel };
type SetFn = (domain: string, level: DialLevel) => Promise<{ ok: boolean; error?: string; dials?: Row[] }>;

const LABEL: Record<DialLevel, string> = { off: "Always ask", low: "Little", medium: "Some", high: "A lot" };

export function Dial({ initial, save }: { initial: Row[]; save: SetFn }) {
  const [rows, setRows] = useState(initial);
  const [error, setError] = useState<string | null>(null);

  async function choose(domain: string, level: DialLevel) {
    const prev = rows;
    setRows(rows.map((r) => (r.domain === domain ? { ...r, level } : r)));
    setError(null);
    const res = await save(domain, level).catch(() => ({ ok: false, error: "Couldn't reach the server." }));
    if (!res.ok) { setRows(prev); setError(res.error ?? "Couldn't save that."); }
  }

  return (
    <section>
      <h1>How much can my agents do without asking?</h1>
      <p className="muted">Per area. “Always ask” means agents check with you every time.</p>
      {rows.length === 0 && <p className="muted">No areas yet. They appear once an agent has asked about something.</p>}
      <ul className="list">
        {rows.map((r) => (
          <li key={r.domain} className="card">
            <h2 style={{ textTransform: "capitalize" }}>{r.domain}</h2>
            <div className="seg" role="radiogroup" aria-label={`${r.domain} autonomy`}>
              {DIAL_LEVELS.map((l) => (
                <button key={l} role="radio" aria-checked={r.level === l} onClick={() => choose(r.domain, l)}>{LABEL[l]}</button>
              ))}
            </div>
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="err">{error}</p>}
    </section>
  );
}
