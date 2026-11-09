/**
 * Founder dogfooding (Track C): the hook daemon as the first Personify API client.
 *
 * On decision events it calls POST /v1/decide with domain "coding" and shadow:true (the answer is
 * logged and scored, never acted on), then reports the outcome when the user's next action shows
 * what actually happened (signal: implicit).
 *
 *   permission request          noul   "Would she approve this command?"        accepted | rejected
 *   AskUserQuestion             choice declared options                          accepted(final) | edited | rejected
 *   Stop ending in a question   noul   "Would she answer yes ...?"               by the next message
 *   done-claim after changes    noul   "Would she accept this as done?"          by the next message
 *
 * Guarantees: `observe` returns synchronously and never throws (it never delays the hook); every API
 * call is detached and fails open; a circuit breaker stops calling a dead API; no text, paths or
 * repo names leave the machine (see dogfoodFeatures.ts); nothing is logged except generic counters.
 */
import type { AgentEvent } from "../shared/schema.js";
import type { DecideRequest, DecideResponse, ReportOutcomeRequest, ReportOutcomeResponse } from "../shared/decision.js";
import { Personify } from "../sdk/client.js";
import { loadConfig } from "../sdk/config.js";
import {
  askDecision,
  doneDecision,
  DOGFOOD_DOMAIN,
  EDIT_TOOLS,
  endsInQuestion,
  permissionDecision,
  stopQuestionDecision,
  type SessionFacts,
} from "./dogfoodFeatures.js";
import { classifyReply, objectsToResult, parseAskAnswers } from "./dogfoodReplies.js";

export interface DogfoodClient {
  decide(req: DecideRequest, opts?: { timeoutMs?: number }): Promise<DecideResponse>;
  reportOutcome(req: ReportOutcomeRequest, opts?: { timeoutMs?: number }): Promise<ReportOutcomeResponse>;
}

export interface DogfoodOptions {
  client: DogfoodClient;
  user: string;
  agent: string;
  /** Per-call timeout for the detached API calls. */
  timeoutMs?: number;
  now?: () => number;
  /** Generic diagnostics only (never payloads, prompts or state). */
  log?: (msg: string) => void;
}

const PENDING_TTL_MS = 30 * 60_000;
const MAX_SESSIONS = 50;
const MAX_PENDING = 20;
const BREAKER_FAILURES = 3;
const BREAKER_PAUSE_MS = 60_000;

type Kind = "permission" | "ask" | "stop_question" | "done";

interface Pending {
  kind: Kind;
  tool?: string;
  at: number;
  decisionId: Promise<string | null>;
  options?: Record<string, string[]>;
  texts?: Record<string, string>;
}

interface Session {
  files: Set<string>;
  editCalls: number;
  toolFailures: number;
  bashRuns: number;
  lastToolFailed: boolean;
  pending: Pending[];
  touched: number;
}

type Body = Omit<ReportOutcomeRequest, "decision_id" | "signal">;

const rec = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export class Dogfood {
  private readonly sessions = new Map<string, Session>();
  private failures = 0;
  private pausedUntil = 0;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  /** Counters for tests and diagnostics. */
  readonly stats = { decides: 0, reports: 0, failures: 0, skippedByBreaker: 0 };

  constructor(private readonly o: DogfoodOptions) {
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? 4000;
  }

  /** Never throws, never awaits: safe to call from the hook path. */
  observe(event: AgentEvent, payload: unknown, nativeEvent?: string): void {
    try {
      if (event.agent !== "claude_code") return;
      this.handle(event, rec(payload), nativeEvent);
    } catch {
      this.o.log?.("dogfood: observe error");
    }
  }

  /** Resolves when all detached work started so far has settled (tests). */
  async idle(): Promise<void> {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    await Promise.all([...this.sessions.values()].flatMap((s) => s.pending.map((p) => p.decisionId)));
    await new Promise((r) => setTimeout(r, 0));
  }

  private session(id: string): Session {
    let s = this.sessions.get(id);
    if (!s) {
      if (this.sessions.size >= MAX_SESSIONS) {
        const oldest = [...this.sessions.entries()].sort((a, b) => a[1].touched - b[1].touched)[0];
        if (oldest) this.sessions.delete(oldest[0]);
      }
      s = { files: new Set(), editCalls: 0, toolFailures: 0, bashRuns: 0, lastToolFailed: false, pending: [], touched: 0 };
      this.sessions.set(id, s);
    }
    s.touched = this.now();
    s.pending = s.pending.filter((p) => this.now() - p.at < PENDING_TTL_MS);
    return s;
  }

  private facts(s: Session): SessionFacts {
    return { filesEdited: s.files.size, editCalls: s.editCalls, toolFailures: s.toolFailures, bashRuns: s.bashRuns, lastToolFailed: s.lastToolFailed };
  }

  private handle(event: AgentEvent, p: Record<string, unknown>, _native?: string): void {
    const s = this.session(event.sessionId);
    const mode = p.permission_mode;

    switch (event.kind) {
      case "permission_request": {
        if (!event.tool || event.tool.name === "AskUserQuestion") return; // asks are keyed on pre_tool
        const f = permissionDecision(event, mode, this.facts(s));
        if (f) this.open(s, "permission", f, { tool: event.tool.name });
        return;
      }
      case "pre_tool": {
        if (event.tool?.name !== "AskUserQuestion") return;
        const f = askDecision(event, mode);
        if (f) this.open(s, "ask", f, { tool: "AskUserQuestion", options: f.options, texts: f.texts });
        return;
      }
      case "post_tool": {
        this.afterTool(event, p, s);
        return;
      }
      case "prompt_submit": {
        this.afterPrompt(p.prompt, s);
        s.files.clear();
        s.editCalls = s.toolFailures = s.bashRuns = 0;
        s.lastToolFailed = false;
        return;
      }
      case "stop": {
        if (p.stop_hook_active === true) return;
        // The agent stopped without the tool ever running: the permission was refused.
        this.resolveWhere(s, (x) => x.kind === "permission" || x.kind === "ask", () => ({ outcome: "rejected" }), true);
        s.pending = s.pending.filter((x) => x.kind !== "stop_question" && x.kind !== "done");
        const msg = p.last_assistant_message;
        if (endsInQuestion(msg)) {
          this.open(s, "stop_question", stopQuestionDecision(event, msg, mode), {});
        } else if (s.files.size > 0 || s.editCalls > 0) {
          this.open(s, "done", doneDecision(event, msg, mode, this.facts(s)), {});
        }
        return;
      }
      default:
        return;
    }
  }

  private afterTool(event: AgentEvent, p: Record<string, unknown>, s: Session): void {
    const tool = event.tool;
    if (!tool) return;
    if (event.toolFailed) {
      s.toolFailures++;
      s.lastToolFailed = true;
    } else {
      s.lastToolFailed = false;
      if (EDIT_TOOLS.has(tool.name)) {
        s.editCalls++;
        const fp = tool.input.file_path ?? tool.input.path;
        s.files.add(typeof fp === "string" ? fp : `#${s.editCalls}`);
      }
      if (tool.name === "Bash") s.bashRuns++;
    }

    const idx = s.pending.findIndex((x) => (x.kind === "permission" || x.kind === "ask") && x.tool === tool.name);
    if (idx < 0) return;
    const [pend] = s.pending.splice(idx, 1);
    if (!pend) return;

    if (pend.kind === "permission") {
      // An interrupt is a rejection; a tool that ran (even if it then failed) was approved.
      this.report(pend, event.interrupted ? { outcome: "rejected", finals: { approve: false } } : { outcome: "accepted", finals: { approve: true } });
      return;
    }
    if (event.interrupted || event.toolFailed) {
      this.report(pend, { outcome: "rejected" });
      return;
    }
    const body = this.askOutcome(pend, p.tool_response);
    if (body) this.report(pend, body);
  }

  private askOutcome(pend: Pending, response: unknown): Body | null {
    const answers = parseAskAnswers(response);
    if (answers.length === 0) return null; // can't tell what she chose: report nothing rather than guess
    const keys = Object.keys(pend.options ?? {});
    const finals: Record<string, string> = {};
    keys.forEach((key, i) => {
      const text = pend.texts?.[key] ?? "";
      const hit = answers.find((a) => text && a.q === text) ?? (keys.length === 1 && answers.length === 1 ? answers[0] : answers[i]);
      const match = hit && pend.options?.[key]?.find((o) => o.toLowerCase() === hit.a.toLowerCase());
      if (match) finals[key] = match;
    });
    const matched = Object.keys(finals);
    if (matched.length === keys.length) return { outcome: "accepted", final: finals[keys[0]!], finals };
    return { outcome: "edited", ...(matched.length ? { finals } : {}) }; // she wrote her own answer
  }

  private afterPrompt(prompt: unknown, s: Session): void {
    // Permissions/asks still open when she types again never ran: refused.
    this.resolveWhere(s, (x) => x.kind === "permission" || x.kind === "ask", () => ({ outcome: "rejected" }), true);
    this.resolveWhere(
      s,
      (x) => x.kind === "stop_question",
      () => {
        const r = classifyReply(prompt);
        const outcome = r === "affirm" ? "accepted" : r === "negate" ? "rejected" : "edited";
        return { outcome, finals: { proceed: r === "affirm" } };
      },
    );
    this.resolveWhere(
      s,
      (x) => x.kind === "done",
      () => {
        const obj = objectsToResult(prompt);
        return { outcome: obj ? "rejected" : "accepted", finals: { done: !obj } };
      },
    );
  }

  private resolveWhere(s: Session, pred: (p: Pending) => boolean, body: () => Body, withPermissionFinals = false): void {
    const hit = s.pending.filter(pred);
    s.pending = s.pending.filter((p) => !pred(p));
    for (const p of hit) {
      const b = body();
      this.report(p, withPermissionFinals && p.kind === "permission" ? { ...b, finals: { approve: false } } : b);
    }
  }

  private open(
    s: Session,
    kind: Kind,
    f: { state: Record<string, unknown>; questions: DecideRequest["questions"] },
    extra: { tool?: string; options?: Record<string, string[]>; texts?: Record<string, string> },
  ): void {
    if (this.now() < this.pausedUntil) {
      this.stats.skippedByBreaker++;
      return;
    }
    if (s.pending.length >= MAX_PENDING) s.pending.shift();
    const req: DecideRequest = {
      user: this.o.user,
      agent: this.o.agent,
      domain: DOGFOOD_DOMAIN,
      state: f.state,
      questions: f.questions,
      shadow: true,
    };
    this.stats.decides++;
    const decisionId = this.call(() => this.o.client.decide(req, { timeoutMs: this.timeoutMs })).then((r) =>
      r && typeof r.decision_id === "string" ? r.decision_id : null,
    );
    s.pending.push({ kind, at: this.now(), decisionId, ...extra });
  }

  private report(p: Pending, body: Body): void {
    void p.decisionId.then(async (id) => {
      if (!id) return;
      this.stats.reports++;
      await this.call(() => this.o.client.reportOutcome({ decision_id: id, signal: "implicit", ...body }, { timeoutMs: this.timeoutMs }));
    });
  }

  /** Runs one API call; resolves null on any failure and feeds the circuit breaker. */
  private async call<T>(fn: () => Promise<T>): Promise<T | null> {
    try {
      const r = await fn();
      this.failures = 0;
      return r;
    } catch {
      this.stats.failures++;
      if (++this.failures >= BREAKER_FAILURES) {
        this.pausedUntil = this.now() + BREAKER_PAUSE_MS;
        this.failures = 0;
      }
      this.o.log?.("dogfood: api call failed (failing open)");
      return null;
    }
  }
}

/** Build the dogfood tracker from <.personify dir>/config (or PERSONIFY_API_URL/KEY). Null = disabled. */
export function loadDogfood(opts: { dir?: string; env?: NodeJS.ProcessEnv; log?: (m: string) => void } = {}): Dogfood | null {
  const cfg = loadConfig({ dir: opts.dir, env: opts.env });
  if (!cfg) return null;
  try {
    const client = new Personify({ apiKey: cfg.apiKey, baseUrl: cfg.apiUrl, timeoutMs: 4000 });
    return new Dogfood({ client, user: cfg.user, agent: cfg.agent, log: opts.log });
  } catch {
    return null;
  }
}
