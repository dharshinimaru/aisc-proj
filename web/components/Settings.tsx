"use client";
import { useState } from "react";

const PHRASE = "delete everything";
type DeleteFn = (confirmation: string) => Promise<{ ok: boolean; error?: string }>;

export function Settings({ onDelete, onDone, onSignOut }: { onDelete: DeleteFn; onDone: () => void; onSignOut: () => void }) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    const res = await onDelete(text).catch(() => ({ ok: false, error: "Couldn't reach the server." }));
    setBusy(false);
    if (res.ok) onDone(); else setError(res.error ?? "Couldn't delete.");
  }

  return (
    <section className="stack">
      <h1>Settings</h1>
      <div className="card">
        <h2>Export</h2>
        <p className="muted">Download everything Personify holds about you as JSON.</p>
        <a href="/export" download><button type="button">Download my data</button></a>
      </div>
      <form className="card stack" onSubmit={submit}>
        <h2>Delete everything</h2>
        <p className="muted">Permanently removes your history, preferences and grants. This can't be undone.</p>
        <label htmlFor="confirm" className="muted">Type “{PHRASE}” to confirm</label>
        <input id="confirm" value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" />
        {error && <p role="alert" className="err">{error}</p>}
        <button className="danger" disabled={text !== PHRASE || busy}>{busy ? "Deleting…" : "Delete everything"}</button>
      </form>
      <button type="button" onClick={onSignOut}>Sign out</button>
    </section>
  );
}
