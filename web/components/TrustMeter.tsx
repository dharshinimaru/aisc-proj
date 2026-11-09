import type { MeTrustResponse } from "@/lib/types";

export function TrustMeter({ trust }: { trust: MeTrustResponse }) {
  const { today, weeks } = trust;
  const max = Math.max(1, ...weeks.map((w) => w.asked));
  const cur = weeks.at(-1);
  const prev = weeks.at(-2);
  const delta = cur && prev ? cur.asked - prev.asked : null;
  const trend =
    delta === null ? null : delta === 0 ? "Same number of asks as last week." :
    delta < 0 ? `Asking you ${-delta} fewer than last week.` : `Asking you ${delta} more than last week.`;
  return (
    <section>
      <h1>Trust</h1>
      <p className="big">Agents acted {today.acted} {today.acted === 1 ? "time" : "times"} today.</p>
      <p className="big muted">Asked you {today.asked}.</p>
      <h2 style={{ marginTop: "1.5rem" }}>Asks per week</h2>
      <div className="bars" role="img" aria-label={`Asks per week: ${weeks.map((w) => w.asked).join(", ")}`}>
        {weeks.map((w) => <span key={w.week_start} style={{ height: `${(w.asked / max) * 100}%` }} title={`${w.week_start}: ${w.asked}`} />)}
      </div>
      {trend && <p className="muted">{trend}</p>}
    </section>
  );
}
