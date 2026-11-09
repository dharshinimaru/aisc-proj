/**
 * `personify stats`: production metrics for the Decision API, computed from the user's own
 * GET /v1/profile/{user}/export (no extra endpoint, no contract change).
 *
 *   ask rate per week          non-shadow decisions whose action was ask/interrupt
 *   accuracy on acted          non-shadow `act` decisions whose latest outcome is `accepted`
 *   undo/dispute rate          acted decisions with ANY outcome undone/disputed (denominator: all acted)
 *   per-user calibration error stored ECE per (domain, type) + ECE measured on labeled decisions
 *   shadow accuracy            argmax answer vs what happened, shadow decisions only (never acted on)
 *   outcome reporting rate     decisions with >= 1 outcome / decisions older than the grace period
 *
 * Read-only. Prints counts and rates only: never state, context or answers.
 */
import type { DecisionRecord, OutcomeRecord, ProfileExport } from "../shared/decision.js";
import { Personify } from "../sdk/client.js";
import { loadConfig } from "../sdk/config.js";
import { deriveTruth, ece, metrics, observations, type LabeledDecision, type Metrics } from "../pipeline/calibrationFit.js";
import type { CliEnv } from "./env.js";

export const EARLY_N = 30;
const WEEK_MS = 7 * 86_400_000;

export interface Rate {
  n: number;
  k: number;
  rate: number | null;
}
const rate = (k: number, n: number): Rate => ({ k, n, rate: n === 0 ? null : k / n });

export interface WeekRow {
  week: string; // UTC Monday, YYYY-MM-DD
  decisions: number;
  live: number;
  shadow: number;
  asked: number;
  askRate: number | null; // asked / live
}

export interface CalibrationRow {
  domain: string;
  questionType: string;
  nOutcomes: number;
  storedEce: number | null;
  measuredEce: number | null;
  measuredN: number;
}

export interface Stats {
  user: string;
  generatedAt: string;
  weeks: number;
  decisions: number;
  weekly: WeekRow[];
  acted: { total: number; labeled: number; accuracy: Rate; undoDispute: Rate };
  shadow: { total: number; labeled: number; accuracy: Rate; brier: number | null };
  reporting: { all: Rate; live: Rate; shadow: Rate; graceHours: number };
  calibration: CalibrationRow[];
  measured: Metrics;
}

export interface StatsOptions {
  now?: Date;
  /** Weeks shown (default 8). */
  weeks?: number;
  /** Decisions younger than this are not yet expected to have an outcome (default 1h). */
  graceHours?: number;
}

export function weekStart(ts: Date): string {
  const d = new Date(Date.UTC(ts.getUTCFullYear(), ts.getUTCMonth(), ts.getUTCDate()));
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

export function computeStats(exp: ProfileExport, opts: StatsOptions = {}): Stats {
  const now = opts.now ?? new Date();
  const weeks = opts.weeks ?? 8;
  const graceHours = opts.graceHours ?? 1;
  const since = new Date(now.getTime() - weeks * WEEK_MS);

  const byDecision = new Map<string, OutcomeRecord[]>();
  for (const o of exp.outcomes) byDecision.set(o.decision_id, [...(byDecision.get(o.decision_id) ?? []), o]);
  const latest = (id: string): OutcomeRecord | undefined =>
    (byDecision.get(id) ?? []).reduce<OutcomeRecord | undefined>((best, o) => (!best || new Date(o.ts) >= new Date(best.ts) ? o : best), undefined);

  const decisions = exp.decisions.filter((d) => new Date(d.ts) >= since && new Date(d.ts) <= now);

  // Weekly ask rate over decisions that were actually surfaced (non-shadow).
  const weekMap = new Map<string, WeekRow>();
  for (const d of decisions) {
    const w = weekStart(new Date(d.ts));
    const row = weekMap.get(w) ?? { week: w, decisions: 0, live: 0, shadow: 0, asked: 0, askRate: null };
    row.decisions++;
    if (d.shadow) row.shadow++;
    else {
      row.live++;
      if (d.action !== "act") row.asked++;
    }
    weekMap.set(w, row);
  }
  const weekly = [...weekMap.values()]
    .sort((a, b) => a.week.localeCompare(b.week))
    .map((r) => ({ ...r, askRate: r.live === 0 ? null : r.asked / r.live }));

  const label = (d: DecisionRecord): LabeledDecision | null => {
    const o = latest(d.id);
    if (!o) return null;
    return {
      id: d.id,
      user: d.user,
      domain: d.domain,
      ts: new Date(d.ts),
      questions: d.questions,
      raw: d.raw,
      answers: d.answers,
      truth: deriveTruth(d.questions, o.outcome, o.final, o.finals),
    };
  };

  // Acted decisions (live, action = act).
  const acted = decisions.filter((d) => !d.shadow && d.action === "act");
  const actedLabeled = acted.filter((d) => latest(d.id));
  const actedOk = actedLabeled.filter((d) => latest(d.id)!.outcome === "accepted").length;
  const undone = acted.filter((d) => (byDecision.get(d.id) ?? []).some((o) => o.outcome === "undone" || o.outcome === "disputed")).length;

  // Shadow decisions: how often the argmax answer matched what happened.
  const shadow = decisions.filter((d) => d.shadow);
  const shadowLabeled = shadow.map(label).filter((d): d is LabeledDecision => d !== null);
  const shadowObs = observations(shadowLabeled, "live");
  const shadowM = metrics(shadowObs);

  // Outcome reporting rate over decisions old enough to have one.
  const mature = decisions.filter((d) => now.getTime() - new Date(d.ts).getTime() >= graceHours * 3_600_000);
  const reported = (ds: DecisionRecord[]): number => ds.filter((d) => latest(d.id)).length;
  const matureLive = mature.filter((d) => !d.shadow);
  const matureShadow = mature.filter((d) => d.shadow);

  // Calibration error: stored per (domain, type) + measured on every labeled decision in the window.
  const allLabeled = decisions.map(label).filter((d): d is LabeledDecision => d !== null);
  const measuredObs = observations(allLabeled, "live");
  const calibration: CalibrationRow[] = exp.calibration
    .map((c): CalibrationRow => {
      const obs = measuredObs.filter((o) => o.domain === c.domain && o.qtype === c.question_type);
      return {
        domain: c.domain,
        questionType: c.question_type,
        nOutcomes: c.n_outcomes,
        storedEce: c.ece,
        measuredEce: obs.length ? ece(obs) : null,
        measuredN: obs.length,
      };
    })
    .sort((a, b) => (a.domain + a.questionType).localeCompare(b.domain + b.questionType));

  return {
    user: exp.user,
    generatedAt: now.toISOString(),
    weeks,
    decisions: decisions.length,
    weekly,
    acted: {
      total: acted.length,
      labeled: actedLabeled.length,
      accuracy: rate(actedOk, actedLabeled.length),
      undoDispute: rate(undone, acted.length),
    },
    shadow: {
      total: shadow.length,
      labeled: shadowLabeled.length,
      accuracy: rate(shadowObs.filter((o) => o.correct).length, shadowObs.length),
      brier: shadowM.brier,
    },
    reporting: {
      all: rate(reported(mature), mature.length),
      live: rate(reported(matureLive), matureLive.length),
      shadow: rate(reported(matureShadow), matureShadow.length),
      graceHours,
    },
    calibration,
    measured: metrics(measuredObs),
  };
}

// ─── Rendering ────────────────────────────────────────────────────────

const pct = (r: number | null): string => (r === null ? "n/a" : `${(r * 100).toFixed(1)}%`);
const num = (n: number | null): string => (n === null ? "n/a" : n.toFixed(3));
const withN = (r: Rate): string => (r.rate === null ? "n/a (no data)" : `${pct(r.rate)}  (${r.k}/${r.n}${r.n < EARLY_N ? ", early" : ""})`);

function table(header: string[], rows: string[][]): string[] {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const fmt = (cells: string[]): string => "  " + cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join("  ");
  return [fmt(header), "  " + widths.map((w) => "-".repeat(w)).join("  "), ...rows.map(fmt)];
}

export function statsLines(s: Stats): string[] {
  const lines = [`personify stats  ${s.user}  (last ${s.weeks} weeks, ${s.decisions} decisions)`, ""];

  lines.push("  Ask rate per week (non-shadow decisions)");
  if (s.weekly.length === 0) lines.push("    no decisions in range");
  else {
    lines.push(
      ...table(
        ["week of", "decisions", "live", "shadow", "asked", "ask rate"],
        s.weekly.map((w) => [w.week, String(w.decisions), String(w.live), String(w.shadow), String(w.asked), pct(w.askRate)]),
      ).map((l) => "  " + l),
    );
  }

  lines.push("", "  Production metrics");
  lines.push(
    ...table(
      ["metric", "value"],
      [
        ["accuracy on acted decisions", withN(s.acted.accuracy)],
        ["undo / dispute rate (acted)", withN(s.acted.undoDispute)],
        ["shadow accuracy", s.shadow.accuracy.rate === null ? "n/a (no data)" : `${withN(s.shadow.accuracy)}  brier ${num(s.shadow.brier)}`],
        ["outcome reporting rate", withN(s.reporting.all)],
        ["  live decisions", withN(s.reporting.live)],
        ["  shadow decisions", withN(s.reporting.shadow)],
      ],
    ).map((l) => "  " + l),
  );

  lines.push("", "  Calibration error (this user)");
  if (s.calibration.length === 0) lines.push("    no calibration fitted yet");
  else {
    lines.push(
      ...table(
        ["domain", "type", "outcomes", "ece (stored)", "ece (measured)", "n"],
        s.calibration.map((c) => [c.domain, c.questionType, String(c.nOutcomes), num(c.storedEce), num(c.measuredEce), String(c.measuredN)]),
      ).map((l) => "  " + l),
    );
  }
  lines.push(
    "",
    `  Overall measured on ${s.measured.n} labeled answers: ece ${num(s.measured.ece)}, brier ${num(s.measured.brier)}.`,
    `  "early" = fewer than ${EARLY_N} samples; do not read it as a trend. Reporting rate excludes decisions younger than ${s.reporting.graceHours}h.`,
  );
  return lines;
}

// ─── Command ──────────────────────────────────────────────────────────

export interface StatsDeps {
  client?: Pick<Personify, "export">;
  now?: Date;
}

/** `personify stats [--user usr_x] [--weeks N] [--json]`. Returns the exit code and output lines. */
export async function statsCommand(args: string[], env: CliEnv, deps: StatsDeps = {}): Promise<{ code: number; lines: string[] }> {
  const flag = (n: string): string | undefined => {
    const i = args.indexOf(n);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const cfg = loadConfig({ dir: env.personifyDir });
  let client = deps.client;
  if (!client) {
    if (!cfg) {
      return {
        code: 1,
        lines: ["personify stats needs PERSONIFY_API_URL and PERSONIFY_API_KEY (plus PERSONIFY_USER_KEY for the user-scoped export) in env or <.personify dir>/config, mode 0600."],
      };
    }
    // export is user-scoped: use the user key (falls back to the configured key)
    client = new Personify({ apiKey: cfg.userKey, baseUrl: cfg.apiUrl });
  }
  const user = flag("--user") ?? cfg?.user;
  if (!user) return { code: 1, lines: ["personify stats: pass --user <usr_id>."] };
  const weeks = flag("--weeks") ? Number(flag("--weeks")) : undefined;
  if (weeks !== undefined && (!Number.isFinite(weeks) || weeks < 1)) return { code: 1, lines: ["personify stats: --weeks must be >= 1."] };

  let exp: ProfileExport;
  try {
    exp = await client.export(user);
  } catch (err) {
    const status = (err as { status?: number | null }).status;
    return { code: 1, lines: [`personify stats: could not fetch the export${status ? ` (HTTP ${status})` : ""}.`] };
  }
  const stats = computeStats(exp, { now: deps.now, weeks });
  return { code: 0, lines: args.includes("--json") ? [JSON.stringify(stats, null, 2)] : statsLines(stats) };
}
