/**
 * Ground-truth labels from the user's audit, stored at ~/.personify/audit/labels.json.
 * Decision ids only; no text is ever stored or logged.
 */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Decision } from "../shared/schema.js";

export interface Labels {
  version: 1;
  rejects: string[];
  accepts: string[];
  noise: string[];
  proceed: string[];
}

export const DEFAULT_LABELS_PATH = (): string => join(homedir(), ".personify", "audit", "labels.json");

const strArr = (v: unknown): string[] | undefined =>
  Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined;

export async function loadLabels(path: string = DEFAULT_LABELS_PATH()): Promise<Labels | undefined> {
  try {
    const o = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    if (!o || typeof o !== "object" || o.version !== 1) return undefined;
    const rejects = strArr(o.rejects);
    const accepts = strArr(o.accepts);
    const noise = strArr(o.noise);
    const proceed = strArr(o.proceed);
    if (!rejects || !accepts || !noise || !proceed) return undefined;
    return { version: 1, rejects, accepts, noise, proceed };
  } catch {
    return undefined;
  }
}

export function applyLabels<S extends { decisions: Decision[]; context?: Record<string, unknown> }>(
  sessions: S[],
  labels: Labels,
): S[] {
  const noise = new Set(labels.noise);
  const rejects = new Set(labels.rejects);
  const accepts = new Set([...labels.accepts, ...labels.proceed]);
  const out: S[] = [];
  for (const s of sessions) {
    const decisions: Decision[] = [];
    for (const d of s.decisions) {
      if (noise.has(d.id)) continue;
      if (rejects.has(d.id)) decisions.push({ ...d, signal: "correction", outcome: { status: "reverted" } });
      else if (accepts.has(d.id)) decisions.push({ ...d, signal: "accept", chosen: "accept" });
      else decisions.push(d);
    }
    if (decisions.length === 0) continue;
    const next: S = { ...s, decisions };
    if (s.context) {
      const ids = new Set(decisions.map((d) => d.id));
      next.context = Object.fromEntries(Object.entries(s.context).filter(([id]) => ids.has(id)));
    }
    out.push(next);
  }
  return out;
}

export function labelStats(labels: Labels): {
  rejects: number;
  accepts: number;
  noise: number;
  proceed: number;
  total: number;
} {
  const { rejects, accepts, noise, proceed } = labels;
  return {
    rejects: rejects.length,
    accepts: accepts.length,
    noise: noise.length,
    proceed: proceed.length,
    total: rejects.length + accepts.length + noise.length + proceed.length,
  };
}
