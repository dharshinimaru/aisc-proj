/**
 * Turns parsed Claude Code transcript turns into Decision records. Pure: no LLM, no I/O.
 *
 * Privacy: raw turn text is only inspected in memory. Every free-text field that lands in a
 * Decision (options, proposed, chosen) goes through redactSummary: short, single-line,
 * secrets/paths/code stripped. Raw prompts and code are never stored.
 */
import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { Decision, DecisionType, Signal } from "../shared/schema.js";
import type { Turn } from "./claudeTranscripts.js";

// ─── Redaction ────────────────────────────────────────────────────────

const SENSITIVE_FILE = /^\.env|credential|secret|\.pem$|\.key$|id_rsa|id_ed25519|\.npmrc$|\.netrc$|auth/i;

/**
 * Short, single-line, redacted summary. Replaces code blocks, credentialed URLs, emails,
 * API-key-like strings, long hex/base64-ish tokens; reduces absolute paths to basenames.
 */
export function redactSummary(text: string, max = 80): string {
  let s = String(text ?? "");
  s = s.replace(/```[\s\S]*?(```|$)/g, " [code] ");
  s = s.replace(/\bhttps?:\/\/[^\s)>\]"']+/gi, (u) => {
    const rest = u.replace(/^https?:\/\//i, "");
    const authority = rest.split(/[/?#]/)[0] ?? "";
    return authority.includes("@") ? "[url]" : authority;
  });
  s = s.replace(/\b(password|passwd|secret|token|api[_-]?key|auth)\s*[:=]\s*\S+/gi, "$1=[redacted]");
  s = s.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email]");
  s = s.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, "[key]");
  s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat|xox[abprs]|AKIA|AIza)[A-Za-z0-9_-]{8,}/g, "[key]");
  // absolute paths (posix, ~, windows drive) -> basename
  s = s.replace(/(?<![\w/:.])(?:~|[A-Za-z]:)?[\\/](?:[\w.@+-]+[\\/])+[\w.@+-]*/g, (p) => {
    const b = basename(p.replace(/\\/g, "/"));
    return SENSITIVE_FILE.test(b) ? "[file]" : b;
  });
  s = s.replace(/\b[0-9a-f]{20,}\b/gi, "[token]");
  s = s.replace(/\b[A-Za-z0-9+/_=-]{32,}\b/g, "[token]");
  s = s.replace(/\s+/g, " ").trim();
  if (max > 0 && s.length > max) s = s.slice(0, Math.max(0, max - 1)).trimEnd() + "…";
  return s;
}

// ─── Small helpers ────────────────────────────────────────────────────

const stripCode = (t: string): string => t.replace(/```[\s\S]*?(```|$)/g, " [code] ");

const words = (t: string): string[] => t.split(/\s+/).filter(Boolean);

const sha1 = (s: string): string => createHash("sha1").update(s).digest("hex");

function firstSentence(raw: string): string {
  const t = stripCode(raw).trim();
  const first = t.split(/\n|(?<=[.!?])\s+/)[0] ?? "";
  return first.length > 0 ? first : t;
}

function isAskTool(name: string): boolean {
  return name === "AskUserQuestion";
}

// ─── Assistant blocks ─────────────────────────────────────────────────

/** Consecutive assistant turns merged (Claude Code writes one line per content block). */
interface Block {
  text: string;
  toolUses: Turn["toolUses"];
}

const QUESTION_PHRASES =
  /\b(should i|shall i|do you want|would you like|want me to|which (one|option|approach|way|of|do|would|should)|do you prefer|would you prefer|let me know (if|which|whether))\b/i;

function tailOf(text: string): string {
  return stripCode(text).trim().slice(-600);
}

function lastParagraph(tail: string): string {
  const paras = tail.split(/\n\s*\n/).filter((p) => p.trim().length > 0);
  return paras[paras.length - 1] ?? tail;
}

function looksLikeQuestion(text: string): boolean {
  const tail = tailOf(text);
  if (!tail) return false;
  if (/\?[\s*_`"')\]]*$/.test(tail)) return true;
  if (QUESTION_PHRASES.test(tail)) return true;
  const para = lastParagraph(tail);
  return para.includes("?") && /\bor\b/i.test(para);
}

function isQuestionBlock(b: Block): boolean {
  if (b.toolUses.some((t) => isAskTool(t.name))) return true;
  if (b.toolUses.length > 0) return false;
  return looksLikeQuestion(b.text);
}

interface AskInfo {
  question: string; // raw, in-memory only
  options: string[];
  proposed?: string;
}

function cleanLabel(raw: string, max = 40): string {
  return redactSummary(raw.replace(/[*_`]/g, ""), max);
}

function askInfoFromTool(input: unknown): AskInfo | undefined {
  if (!input || typeof input !== "object") return undefined;
  const qs = (input as Record<string, unknown>).questions;
  if (!Array.isArray(qs) || qs.length === 0) return undefined;
  const q = qs[0];
  if (!q || typeof q !== "object") return undefined;
  const rec = q as Record<string, unknown>;
  const question = typeof rec.question === "string" ? rec.question : "";
  const options: string[] = [];
  let proposed: string | undefined;
  if (Array.isArray(rec.options)) {
    for (const o of rec.options) {
      let label = "";
      if (typeof o === "string") label = o;
      else if (o && typeof o === "object") {
        const l = (o as Record<string, unknown>).label;
        if (typeof l === "string") label = l;
      }
      if (!label) continue;
      const recommended = /\(recommended\)/i.test(label);
      const clean = cleanLabel(label.replace(/\(recommended\)/i, ""));
      if (!clean) continue;
      options.push(clean);
      if (recommended && proposed === undefined) proposed = clean;
      if (options.length >= 6) break;
    }
  }
  return { question, options, proposed: proposed ?? options[0] };
}

const LIST_ITEM = /^\s*(?:[-*•]|\d{1,2}[.)]|\(?[A-Da-d][.)])\s+(.+)$/;

function listOptions(tail: string): string[] {
  const lines = tail.split("\n").slice(-15);
  const out: string[] = [];
  for (const line of lines) {
    const m = LIST_ITEM.exec(line);
    if (!m || !m[1]) continue;
    const label = (m[1].replace(/[*_`]/g, "").split(/\s+[-—–]\s+|:\s|\s\(/)[0] ?? "").trim();
    const short = words(label).slice(0, 6).join(" ");
    const clean = redactSummary(short, 40);
    if (clean) out.push(clean);
    if (out.length >= 6) break;
  }
  return out.length >= 2 ? out : [];
}

const LEAD_IN =
  /^.*?\b(?:should i|shall i|do you want me to|do you want to|would you like me to|would you like to|want me to|do you prefer|would you prefer)\s+/i;

function orOptions(tail: string): string[] {
  const sentences = tail
    .replace(/[*_`]/g, "")
    .split(/(?<=[.!?])\s+|\n/)
    .filter((s) => /\bor\b/i.test(s) && s.includes("?"));
  const sentence = sentences[sentences.length - 1];
  if (!sentence) return [];
  let body = sentence.replace(/\?.*$/, "");
  body = body.replace(LEAD_IN, "");
  const segs = body
    .split(/,\s*(?:or\s+)?|\s+or\s+/i)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 5);
  if (segs.length < 2) return [];
  const out: string[] = [];
  segs.forEach((seg, i) => {
    let w = words(seg.replace(/\b(instead|not)\b$/i, "").trim());
    if (i === 0) {
      w = w.slice(-4);
      while (w.length > 1 && /^(use|go|with|add|install|using|to|the)$/i.test(w[0] ?? "")) w.shift();
    } else {
      w = w.slice(0, 4);
    }
    const label = cleanLabel(w.join(" "));
    if (label) out.push(label);
  });
  return out.length >= 2 ? out : [];
}

function askInfoFromText(text: string): AskInfo {
  const tail = tailOf(text);
  const para = lastParagraph(tail);
  let options = listOptions(tail);
  if (options.length === 0) options = orOptions(tail);
  let proposed: string | undefined = options[0];
  if (proposed === undefined && /\b(should i|shall i|want me to|do you want me to|would you like me to)\b/i.test(para)) {
    const body = para.replace(/[*_`]/g, "").replace(/\?.*$/, "").replace(LEAD_IN, "");
    const p = words(body).slice(0, 8).join(" ");
    if (p) proposed = redactSummary(p, 60);
  }
  return { question: para, options, proposed };
}

function askInfoFromBlock(b: Block): AskInfo {
  const ask = b.toolUses.find((t) => isAskTool(t.name));
  if (ask) {
    const info = askInfoFromTool(ask.input);
    if (info) return { ...info, question: info.question || lastParagraph(tailOf(b.text)) };
  }
  return askInfoFromText(b.text);
}

// ─── Action description + stack ───────────────────────────────────────

const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "Read", "NotebookEdit"]);

function inputRec(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" ? (input as Record<string, unknown>) : {};
}

function filePathOf(input: unknown): string | undefined {
  const r = inputRec(input);
  for (const k of ["file_path", "notebook_path", "path"]) {
    const v = r[k];
    if (typeof v === "string" && v) return v;
  }
  return undefined;
}

function describeBash(command: string): string {
  const segs = command.split(/&&|\|\||;|\|/).map((s) => s.trim()).filter(Boolean);
  const seg = segs.find((s) => !/^cd\s/.test(s)) ?? segs[0] ?? "";
  const w = words(seg).filter((x) => !/^[A-Z_]+=/.test(x)); // drop env assignments
  const cmd = w[0] ? basename(w[0]) : "";
  if (!cmd) return "Bash";
  const second = w[1];
  const keep = second !== undefined && !/[/\\.=:@]/.test(second.replace(/^-+/, "")) && second.length <= 20;
  return `Bash: ${keep ? `${cmd} ${second}` : cmd}`;
}

function describeAction(uses: Turn["toolUses"]): string | undefined {
  const use = [...uses].reverse().find((t) => !isAskTool(t.name));
  if (!use) return undefined;
  let d: string;
  if (use.name === "Bash") {
    const cmd = inputRec(use.input).command;
    d = typeof cmd === "string" ? describeBash(cmd) : "Bash";
  } else if (FILE_TOOLS.has(use.name)) {
    const p = filePathOf(use.input);
    const b = p ? basename(p) : "";
    d = b ? `${use.name}: ${SENSITIVE_FILE.test(b) ? "[file]" : b}` : use.name;
  } else {
    d = use.name;
  }
  return redactSummary(d);
}

function stackFromPaths(paths: string[]): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    const b = basename(p).toLowerCase();
    if (b === "package.json") out.add("node");
    const ext = b.includes(".") ? b.slice(b.lastIndexOf(".") + 1) : "";
    if (ext === "ts" || ext === "tsx") out.add("ts");
    else if (ext === "js" || ext === "jsx" || ext === "mjs" || ext === "cjs") out.add("js");
    else if (ext === "py") out.add("python");
    else if (ext === "rs") out.add("rust");
    else if (ext === "go") out.add("go");
    else if (ext === "java") out.add("java");
    else if (ext === "rb") out.add("ruby");
  }
  return [...out].sort();
}

// ─── Type classification ──────────────────────────────────────────────

const TYPE_PATTERNS: Array<[DecisionType, RegExp]> = [
  ["destructive", /\b(delete|deleting|remove|removing|rm|force|overwrite|migrat\w*|reset|drop|wipe|purge|truncate)\b/g],
  [
    "library_choice",
    /\b(install\w*|dependenc\w*|librar\w*|package\w*|npm|pnpm|yarn|pip|cargo|vs\.?|versus|framework|module)\b|\buse\b[^.?]{1,40}\bor\b/g,
  ],
  ["file_placement", /\b(file|files|folder|directory|path|where|location|rename|move)\b/g],
  ["done_ness", /\b(done|finished|finish|complete\w*|ship|shipping|ready|wrap up)\b/g],
  ["scope", /\b(also|only|skip|just|more|less|out of scope|extra|additionally|instead)\b/g],
];
// tie-break order, most specific first
const TYPE_PRIORITY: DecisionType[] = ["destructive", "library_choice", "file_placement", "done_ness", "scope"];

function classify(...texts: Array<string | undefined>): DecisionType {
  const hay = texts.filter(Boolean).join(" \n ").toLowerCase();
  let best: DecisionType = "ask_or_proceed";
  let bestScore = 0;
  for (const type of TYPE_PRIORITY) {
    const re = TYPE_PATTERNS.find(([t]) => t === type)?.[1];
    if (!re) continue;
    const score = (hay.match(re) ?? []).length;
    if (score > bestScore) {
      best = type;
      bestScore = score;
    }
  }
  return best;
}

// ─── Answer + correction matching ─────────────────────────────────────

const CORRECTION_START = /^\s*(no|nope|don'?t|do not|stop|wait|actually|revert|undo|wrong|hold on)\b/i;
const CORRECTION_ANY = /\b(instead|actually|revert|undo|roll ?back|wrong|rather|don'?t|do not|stop)\b/i;
const REVERT = /\b(revert|undo|roll ?back)\b/i;
const YES = /^\s*(yes|yeah|yep|yup|sure|ok|okay|go ahead|do it|sounds good|please do|proceed|y)\b/i;
const NO = /^\s*(no|nope|n)\b[\s.!]*$/i;
const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth"];
const MAX_TEXT_ANSWER_LEN = 300;
const MAX_ANSWER_LEN = 600; // longer human turns are far more likely to be fresh task prompts

function isCorrection(text: string): boolean {
  return CORRECTION_START.test(text) || CORRECTION_ANY.test(text);
}

function matchOption(text: string, options: string[]): string | undefined {
  const t = text.toLowerCase();
  const num = /^\s*(?:option\s*|#)?(\d)\b/.exec(t);
  if (num?.[1]) {
    const o = options[Number(num[1]) - 1];
    if (o) return o;
  }
  const letter = /^\s*(?:option\s*)?([a-d])[.)]?\s*$/.exec(t);
  if (letter?.[1]) {
    const o = options["abcd".indexOf(letter[1])];
    if (o) return o;
  }
  const ord = new RegExp(`\\b(${ORDINALS.join("|")})\\b`).exec(t);
  if (ord?.[1] && /\b(option|one|choice)\b/.test(t)) {
    const o = options[ORDINALS.indexOf(ord[1])];
    if (o) return o;
  }
  const hits = options.filter((o) => {
    const l = o.toLowerCase();
    return l.length >= 2 && t.includes(l);
  });
  return hits.length === 1 ? hits[0] : undefined;
}

function summarizeAnswer(text: string, info: AskInfo): string {
  const short = text.trim().length <= 40;
  const m = matchOption(text, info.options);
  if (m) return m;
  if (short && YES.test(text)) return info.proposed ?? "yes";
  if (short && NO.test(text)) return "no";
  return redactSummary(firstSentence(text));
}

/** First `"question"="answer"` pair from an AskUserQuestion tool_result. */
function parseFirstAnswer(content: string): string | undefined {
  const m = /"((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(content);
  const a = m?.[2]?.trim();
  return a ? a : undefined;
}

// ─── Main ─────────────────────────────────────────────────────────────

function groupBySession(turns: Turn[]): Turn[][] {
  const groups = new Map<string, Turn[]>();
  for (const t of turns) {
    const g = groups.get(t.sessionId);
    if (g) g.push(t);
    else groups.set(t.sessionId, [t]);
  }
  return [...groups.values()];
}

export function extractDecisions(turns: Turn[], opts: { userId?: string } = {}): Decision[] {
  const userId = opts.userId ?? "local";
  const out: Decision[] = [];

  for (const session of groupBySession(turns)) {
    // `since` = assistant blocks seen since the previous human turn
    let since: Block[] = [];
    let open: Block | undefined; // block currently being merged
    let lastWasAssistant = false;
    const recentPaths: string[] = [];

    for (const turn of session) {
      if (turn.role === "assistant") {
        if (lastWasAssistant && open) {
          open.text = [open.text, turn.text].filter(Boolean).join("\n");
          open.toolUses = open.toolUses.concat(turn.toolUses);
        } else {
          open = { text: turn.text, toolUses: [...turn.toolUses] };
          since.push(open);
        }
        lastWasAssistant = true;
        for (const u of turn.toolUses) {
          const p = filePathOf(u.input);
          if (p) recentPaths.push(p);
        }
        if (recentPaths.length > 20) recentPaths.splice(0, recentPaths.length - 20);
        continue;
      }
      lastWasAssistant = false;
      if (!turn.isHuman) {
        // AskUserQuestion answers arrive as tool_result content, not as a human turn.
        const lastBlock = since[since.length - 1];
        const ask = lastBlock?.toolUses.find((t) => isAskTool(t.name));
        const res = ask ? turn.toolResults.find((r) => r.toolUseId === ask.id) : undefined;
        if (lastBlock && ask && res && !res.isError) {
          const info = askInfoFromBlock(lastBlock);
          const answer = parseFirstAnswer(res.content ?? "");
          if (answer) {
            const eq = info.options.find((o) => o.toLowerCase() === answer.trim().toLowerCase());
            const chosen = eq ?? redactSummary(answer);
            out.push({
              id: sha1(`${turn.sessionId}:${turn.uuid}`),
              userId,
              timestamp: turn.timestamp,
              source: "history",
              agent: "claude_code",
              chosenBy: "user",
              type: classify(info.question, info.options.join(" "), answer.slice(0, 300)),
              context: {
                ...(turn.repo ? { repo: turn.repo } : {}),
                stack: stackFromPaths(recentPaths),
                phase: "unknown",
              },
              options: info.options,
              ...(info.proposed ? { proposed: info.proposed } : {}),
              chosen,
              signal: "answer",
              outcome: { status: "kept" },
            });
          }
        }
        continue; // tool results do not close the window
      }

      const blocks = since;
      since = [];
      open = undefined;
      if (blocks.length === 0 || turn.text.length > MAX_ANSWER_LEN) continue;
      const last = blocks[blocks.length - 1];
      if (!last) continue;

      const base = {
        id: sha1(`${turn.sessionId}:${turn.uuid}`),
        userId,
        timestamp: turn.timestamp,
        source: "history" as const,
        agent: "claude_code" as const,
        chosenBy: "user" as const,
      };
      const baseContext = {
        ...(turn.repo ? { repo: turn.repo } : {}),
        stack: stackFromPaths(recentPaths),
        phase: "unknown" as const,
      };

      // Structured questions are answered via tool_result (handled above); never consume free text.
      if (last.toolUses.some((t) => isAskTool(t.name))) continue;

      // A) question -> answer (preferred)
      if (isQuestionBlock(last)) {
        if (turn.text.length > MAX_TEXT_ANSWER_LEN) continue;
        const info = askInfoFromBlock(last);
        const chosen = summarizeAnswer(turn.text, info);
        out.push({
          ...base,
          type: classify(info.question, info.options.join(" "), turn.text.slice(0, 300)),
          context: baseContext,
          options: info.options,
          ...(info.proposed ? { proposed: info.proposed } : {}),
          chosen,
          signal: "answer" as Signal,
          outcome: { status: "kept" },
        });
        continue;
      }

      // B) action -> correction
      if (!isCorrection(turn.text)) continue;
      const action = [...blocks].reverse().find((b) => b.toolUses.some((t) => !isAskTool(t.name)));
      if (!action) continue;
      const proposed = describeAction(action.toolUses);
      const signal: Signal = REVERT.test(turn.text) ? "revert" : "correction";
      out.push({
        ...base,
        type: classify(proposed, turn.text.slice(0, 300)),
        context: baseContext,
        options: [],
        ...(proposed ? { proposed } : {}),
        chosen: redactSummary(firstSentence(turn.text)),
        signal,
        outcome: { status: "reverted" },
      });
    }
  }
  return out;
}
