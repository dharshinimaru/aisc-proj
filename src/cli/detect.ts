/**
 * Step 1: detect which agents are installed, how much Claude Code history exists, and which
 * git repos that history came from.
 *
 * Reads: directory listings, plus the first ~16KB of each Claude Code transcript to find its
 * working directory. Every transcript opened is written to the audit log first (which also
 * enforces the forbidden-path guard). Nothing is parsed into decisions here.
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { findTranscriptFiles } from "../ingest/claudeTranscripts.js";
import type { AuditLog } from "../ingest/privacy/audit.js";
import { tildify } from "../ingest/privacy/paths.js";
import type { CliEnv } from "./env.js";

export interface RepoInfo {
  /** Absolute git root (what includedRepos stores). */
  root: string;
  /** Display name. */
  name: string;
  transcripts: number;
}

export interface Detection {
  agents: { claudeCode: boolean; cursor: boolean; codex: boolean };
  claudeTranscripts: number;
  repos: RepoInfo[];
  /** Transcripts whose working directory is not inside a git repo (never ingested). */
  nonRepoTranscripts: number;
  /** Transcripts with no readable working directory. */
  unknownTranscripts: number;
  /** Transcript → git root mapping, reused by the scan so headers are not re-read. */
  mapped: TranscriptRepo[];
}

export function findGitRoot(dir: string): string | undefined {
  let cur = resolve(dir);
  const stop = parse(cur).root;
  for (;;) {
    if (existsSync(join(cur, ".git"))) return cur;
    if (cur === stop) return undefined;
    cur = dirname(cur);
  }
}

const HEAD_BYTES = 16 * 1024;

/** First `"cwd":"..."` in the head of a transcript, or undefined. */
export function readTranscriptCwd(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(Math.min(HEAD_BYTES, statSync(file).size));
    const n = readSync(fd, buf, 0, buf.length, 0);
    const m = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(buf.toString("utf8", 0, n));
    if (!m) return undefined;
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export interface TranscriptRepo {
  file: string;
  /** Git root, or undefined if not in a repo / unknown. */
  root?: string;
  cwd?: string;
}

/** Map every transcript to its git root. Audited, forbidden-path guarded (skips on throw). */
export async function mapTranscripts(env: CliEnv, audit: AuditLog): Promise<TranscriptRepo[]> {
  const files = await findTranscriptFiles(env.claudeProjectsDir);
  const rootCache = new Map<string, string | undefined>();
  const out: TranscriptRepo[] = [];
  for (const file of files) {
    try {
      audit.logFileRead(file, "detect: find transcript working directory");
    } catch {
      continue; // forbidden: skip, never read
    }
    const cwd = readTranscriptCwd(file);
    if (!cwd) {
      out.push({ file });
      continue;
    }
    if (!rootCache.has(cwd)) rootCache.set(cwd, existsSync(cwd) ? findGitRoot(cwd) : undefined);
    const root = rootCache.get(cwd);
    out.push({ file, cwd, ...(root ? { root } : {}) });
  }
  return out;
}

export async function detect(env: CliEnv, audit: AuditLog): Promise<Detection> {
  const mapped = await mapTranscripts(env, audit);
  const byRoot = new Map<string, number>();
  let nonRepo = 0;
  let unknown = 0;
  for (const t of mapped) {
    if (!t.cwd) unknown++;
    else if (!t.root) nonRepo++;
    else byRoot.set(t.root, (byRoot.get(t.root) ?? 0) + 1);
  }
  const repos = [...byRoot]
    .map(([root, transcripts]) => ({ root, name: parse(root).base, transcripts }))
    .sort((a, b) => b.transcripts - a.transcripts || a.root.localeCompare(b.root));
  return {
    agents: {
      claudeCode: existsSync(env.claudeDir),
      cursor: existsSync(env.cursorDir),
      codex: existsSync(env.codexDir),
    },
    claudeTranscripts: mapped.length,
    repos,
    nonRepoTranscripts: nonRepo,
    unknownTranscripts: unknown,
    mapped,
  };
}

export function renderDetection(d: Detection, env: CliEnv): string[] {
  const mark = (b: boolean): string => (b ? "found" : "not found");
  const lines = [
    "Step 1/7  Detect",
    "  (Lists transcript files and reads only the working-directory field at the start of each to",
    "   group them by repo. Nothing is parsed or stored. Each file touched is in the audit log.)",
    `  Claude Code  ${mark(d.agents.claudeCode)}   ${d.claudeTranscripts} transcript${d.claudeTranscripts === 1 ? "" : "s"} (history can be learned from)`,
    `  Cursor       ${mark(d.agents.cursor)}   (hooks only; history is not read)`,
    `  Codex        ${mark(d.agents.codex)}   (hooks only; history is not read)`,
    `  Git repos with Claude Code history: ${d.repos.length}`,
  ];
  for (const r of d.repos.slice(0, 15)) lines.push(`    ${tildify(r.root, env.home).padEnd(48)} ${r.transcripts} transcript${r.transcripts === 1 ? "" : "s"}`);
  if (d.repos.length > 15) lines.push(`    ...and ${d.repos.length - 15} more`);
  if (d.nonRepoTranscripts + d.unknownTranscripts > 0) {
    lines.push(`  ${d.nonRepoTranscripts + d.unknownTranscripts} transcript(s) are outside a git repo and will be skipped.`);
  }
  return lines;
}
