/**
 * Append-only audit log of every file read and model call made by personify.
 * JSON Lines at ~/.personify/audit.log. Nothing in this module deletes,
 * truncates, or edits existing entries.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ForbiddenPathError, isForbiddenPath } from './forbidden.js';
import { redactText } from './redact.js';

export interface FileReadEntry {
  ts: string;
  kind: 'file_read';
  path: string;
  purpose: string;
}

export interface ModelCallEntry {
  ts: string;
  kind: 'model_call';
  model: string;
  purpose: string;
  /** Redacted payload exactly as sent. */
  payload: string;
  bytes: number;
  sha256: string;
}

export interface BlockedReadEntry {
  ts: string;
  kind: 'blocked_read';
  path: string;
  reason?: string;
}

export type AuditEntry = FileReadEntry | ModelCallEntry | BlockedReadEntry;

export interface AuditLog {
  /** Throws ForbiddenPathError (after logging a blocked_read) for forbidden paths. */
  logFileRead(path: string, purpose: string): void;
  logModelCall(info: { model: string; purpose: string; payload: string }): void;
  read(): AuditEntry[];
  /** Most recent I/O error swallowed by this log, if any. */
  readonly lastError: Error | undefined;
}

export function defaultAuditPath(): string {
  return path.join(os.homedir(), '.personify', 'audit.log');
}

export function createAuditLog(opts?: { path?: string; now?: () => Date }): AuditLog {
  const file = opts?.path ?? defaultAuditPath();
  const now = opts?.now ?? (() => new Date());
  let lastError: Error | undefined;

  const fail = (e: unknown): void => {
    lastError = e instanceof Error ? e : new Error(String(e));
  };

  const append = (entry: AuditEntry): void => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.appendFileSync(file, JSON.stringify(entry) + '\n', { flag: 'a', mode: 0o600 });
    } catch (e) {
      fail(e);
    }
  };

  return {
    get lastError() {
      return lastError;
    },

    logFileRead(p, purpose) {
      const check = isForbiddenPath(p);
      if (check.forbidden) {
        // Path only; never any content.
        append({ ts: now().toISOString(), kind: 'blocked_read', path: p, reason: check.reason });
        throw new ForbiddenPathError(p, check.reason ?? 'forbidden');
      }
      append({ ts: now().toISOString(), kind: 'file_read', path: p, purpose });
    },

    logModelCall({ model, purpose, payload }) {
      let redacted: string;
      try {
        redacted = redactText(payload);
      } catch (e) {
        // Never store an unredacted payload.
        fail(e);
        redacted = '[REDACTION_FAILED]';
      }
      append({
        ts: now().toISOString(),
        kind: 'model_call',
        model,
        purpose,
        payload: redacted,
        bytes: Buffer.byteLength(redacted, 'utf8'),
        sha256: createHash('sha256').update(redacted, 'utf8').digest('hex'),
      });
    },

    read() {
      let raw: string;
      try {
        raw = fs.readFileSync(file, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') fail(e);
        return [];
      }
      const out: AuditEntry[] = [];
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const v = JSON.parse(line) as AuditEntry;
          if (v && typeof v === 'object' && typeof v.kind === 'string') out.push(v);
        } catch {
          // corrupt line: skip
        }
      }
      return out;
    },
  };
}
