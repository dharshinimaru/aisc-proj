"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { CHIPS, type Chip, type Swipe } from "@/lib/outcome";
import type { MeAsk } from "@/lib/types";

export type AnswerFn = (decisionId: string, swipe: Swipe, chip?: Chip, note?: string) => Promise<{ ok: boolean; error?: string }>;

const THRESHOLD = 100;

export function Deck({ asks, actedToday, answer }: { asks: MeAsk[]; actedToday: number; answer: AnswerFn }) {
  const [queue, setQueue] = useState(asks);
  const [handled, setHandled] = useState(0);
  // Swipes still being saved. Server actions run one at a time, so fast swipes queue; never claim "done" before they land.
  const [pending, setPending] = useState(0);
  const [picking, setPicking] = useState(false);
  const [otherOpen, setOtherOpen] = useState(false);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ x: number; y: number; active: boolean }>({ x: 0, y: 0, active: false });
  const start = useRef<{ x: number; y: number } | null>(null);
  const current = queue[0];

  const submit = useCallback(
    async (swipe: Swipe, chip?: Chip, text?: string) => {
      if (!current) return;
      const item = current;
      setQueue((q) => q.filter((a) => a.decision_id !== item.decision_id));
      setPicking(false); setOtherOpen(false); setNote(""); setError(null);
      setDrag({ x: 0, y: 0, active: false });
      setHandled((n) => n + 1);
      setPending((n) => n + 1);
      const res = await answer(item.decision_id, swipe, chip, text).catch(() => ({ ok: false, error: "Couldn't reach the server." }));
      setPending((n) => n - 1);
      if (!res.ok) {
        setQueue((q) => [item, ...q]); // put it back so nothing is silently lost
        setHandled((n) => n - 1);
        setError(res.error ?? "Couldn't save that. Try again.");
      }
    },
    [current, answer],
  );

  useEffect(() => {
    if (pending === 0) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [pending]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
      if (!current) return;
      const k = e.key.toLowerCase();
      if (picking) {
        const idx = Number(k) - 1;
        if (idx >= 0 && idx < CHIPS.length) { e.preventDefault(); pickChip(CHIPS[idx]!); }
        else if (k === "escape") setPicking(false), setOtherOpen(false);
        return;
      }
      if (k === "y" || k === "arrowright") { e.preventDefault(); void submit("yes"); }
      else if (k === "n" || k === "arrowleft") { e.preventDefault(); void submit("no"); }
      else if (k === "x" || k === "arrowup") { e.preventDefault(); setPicking(true); }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, picking, submit]);

  function pickChip(chip: Chip) {
    if (chip === "other") setOtherOpen(true);
    else void submit("not_like_that", chip);
  }

  if (!current && pending > 0) {
    return (
      <section aria-live="polite">
        <h1>Saving…</h1>
        <p className="muted">Don't close this tab yet.</p>
      </section>
    );
  }

  if (!current) {
    return (
      <section aria-live="polite">
        <h1>Nothing needs you.</h1>
        <p className="muted">Agents handled {actedToday} {actedToday === 1 ? "thing" : "things"} today.</p>
        {error && <p role="alert" className="err">{error}</p>}
      </section>
    );
  }

  const hint = drag.x > 40 ? "Yes" : drag.x < -40 ? "No" : drag.y < -40 ? "Not like that" : "";
  return (
    <section className="deck" aria-label="Asks">
      <div className="row spread">
        <h1>Needs you</h1>
        <span className="tag" aria-live="polite">{queue.length} waiting</span>
      </div>
      <article
        key={current.decision_id}
        className={`card ask${drag.active ? " dragging" : ""}`}
        style={{ transform: `translate(${drag.x}px, ${Math.min(0, drag.y)}px) rotate(${drag.x / 30}deg)`, opacity: 1 - Math.min(Math.abs(drag.x), 200) / 400 }}
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("button,input")) return;
          start.current = { x: e.clientX, y: e.clientY };
          setDrag({ x: 0, y: 0, active: true });
          e.currentTarget.setPointerCapture?.(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (!start.current) return;
          setDrag({ x: e.clientX - start.current.x, y: e.clientY - start.current.y, active: true });
        }}
        onPointerUp={() => {
          if (!start.current) return;
          start.current = null;
          if (drag.x > THRESHOLD) void submit("yes");
          else if (drag.x < -THRESHOLD) void submit("no");
          else if (drag.y < -THRESHOLD) { setDrag({ x: 0, y: 0, active: false }); setPicking(true); }
          else setDrag({ x: 0, y: 0, active: false });
        }}
        onPointerCancel={() => { start.current = null; setDrag({ x: 0, y: 0, active: false }); }}
      >
        <p className="tag">{current.agent.name} · {current.domain}</p>
        <h2>{current.summary}</h2>
        <p className="why">{current.why}</p>
        {hint && <p className="tag" aria-hidden="true">{hint}</p>}

        {picking ? (
          <div role="group" aria-label="What's not right?">
            <p className="muted">What should be different?</p>
            <div className="chips">
              {CHIPS.map((c, i) => (
                <button key={c} onClick={() => pickChip(c)}>{c === "other" ? "other…" : c} <span className="tag">{i + 1}</span></button>
              ))}
              <button onClick={() => { setPicking(false); setOtherOpen(false); }}>Cancel</button>
            </div>
            {otherOpen && (
              <form className="row" style={{ marginTop: ".75rem" }} onSubmit={(e) => { e.preventDefault(); void submit("not_like_that", "other", note); }}>
                <input aria-label="What should be different?" value={note} onChange={(e) => setNote(e.target.value)} maxLength={280} autoFocus placeholder="Tell it what to change" />
                <button className="primary">Send</button>
              </form>
            )}
          </div>
        ) : (
          <div className="actions">
            <button className="no" onClick={() => void submit("no")}>No</button>
            <button onClick={() => setPicking(true)}>Not like that</button>
            <button className="yes" onClick={() => void submit("yes")}>Yes</button>
          </div>
        )}
        <p className="kbd">Keys: <b>N</b> no · <b>X</b> not like that · <b>Y</b> yes · or swipe</p>
      </article>
      {error && <p role="alert" className="err">{error}</p>}
      <p className="sr" aria-live="polite">{handled} answered</p>
    </section>
  );
}
