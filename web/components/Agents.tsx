"use client";
import { useState } from "react";
import type { MeGrant } from "@/lib/types";

type RevokeFn = (agent: string, domains: string[]) => Promise<{ ok: boolean; error?: string }>;

function expiry(g: MeGrant): string {
  return g.expires_at ? `Expires ${new Date(g.expires_at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}` : "Until you revoke";
}

export function Agents({ grants, revoke }: { grants: MeGrant[]; revoke: RevokeFn }) {
  const [items, setItems] = useState(grants.filter((g) => !g.revoked_at));
  const [error, setError] = useState<string | null>(null);

  async function onRevoke(g: MeGrant) {
    const prev = items;
    setItems(items.filter((x) => x !== g));
    setError(null);
    const res = await revoke(g.agent, g.domains).catch(() => ({ ok: false, error: "Couldn't reach the server." }));
    if (!res.ok) { setItems(prev); setError(res.error ?? "Couldn't revoke."); }
  }

  return (
    <section>
      <h1>Agents</h1>
      <p className="muted">Who can ask about you, and for what.</p>
      {items.length === 0 && <p>No agents have access.</p>}
      <ul className="list">
        {items.map((g) => (
          <li key={`${g.agent}:${g.created_at}`} className="card row spread">
            <div>
              <h2>{g.agent_name}</h2>
              <p className="muted" style={{ margin: 0 }}>{g.domains.join(", ")} · {expiry(g)}</p>
            </div>
            <button className="danger" onClick={() => onRevoke(g)} aria-label={`Revoke ${g.agent_name}`}>Revoke</button>
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="err">{error}</p>}
    </section>
  );
}
