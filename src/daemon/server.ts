#!/usr/bin/env node
/**
 * Local daemon (Track B). Watch-only for now: normalize -> store -> decide -> format.
 * Privacy: never log payloads or prompt text.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { DEFAULT_PORT, type EventRequest, type EventResponse, type HealthResponse } from "../shared/api.js";
import type { AgentEvent, HookAction } from "../shared/schema.js";
import { openStore, type Store } from "./store.js";
import { normalizeClaudeCode } from "./normalize/claudeCode.js";
import { formatClaudeCode } from "./format/claudeCode.js";
import { normalize as normalizeCursor } from "./normalize/cursor.js";
import { format as formatCursor } from "./format/cursor.js";
import { buildReinjectContext } from "./contextKeeper.js";

const VERSION = "0.0.1";
export const MAX_BODY_BYTES = 1024 * 1024;

const NOOP: EventResponse = { exitCode: 0 };

export interface StartServerOptions {
  port?: number;
  /** Injected store (tests). The server closes it when the server closes. */
  store?: Store;
  /** Path for the store when none is injected. Omit for the default path. */
  dbPath?: string;
}

class BodyTooLargeError extends Error {}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** SEAM: the engine plugs in here. Watch-only until then. */
export function decide(_event: AgentEvent): HookAction {
  return { action: "allow" };
}

/**
 * Cursor has no compact -> SessionStart path. preCompact sets a persisted flag;
 * the next postToolUse consumes it (exactly once) and injects re-anchoring context.
 */
function handleCursor(req: EventRequest, store?: Store): EventResponse {
  const event = normalizeCursor(req.nativeEvent, req.payload);
  if (!event) return NOOP;
  try {
    store?.insertEvent(event);
  } catch {
    // storage failure must not affect the response
  }
  try {
    if (store && event.kind === "pre_compact") store.setCompacted(event.sessionId, true);
  } catch {
    // flag failure must not affect the response
  }

  // Only postToolUse can carry additional_context; after* hooks cannot, so don't burn the flag.
  let consumed = false;
  try {
    if (store && event.kind === "post_tool" && req.nativeEvent === "postToolUse") {
      consumed = store.consumeCompacted(event.sessionId);
    }
  } catch {
    consumed = false;
  }
  if (!consumed) return formatCursor(req.nativeEvent, decide(event));

  let out: EventResponse = NOOP;
  try {
    out = formatCursor(req.nativeEvent, {
      action: "inject",
      context: buildReinjectContext(event.sessionId, store!),
    });
  } catch {
    out = NOOP;
  }
  if (!out.stdout) {
    // Inject was not actually produced: restore the flag so it fires later.
    try {
      store!.setCompacted(event.sessionId, true);
    } catch {
      /* ignore */
    }
  }
  return out;
}

/** Never throws; any failure yields an allow no-op. */
export function handleEvent(req: EventRequest, store?: Store): EventResponse {
  try {
    if (req && req.agent === "cursor" && typeof req.nativeEvent === "string") {
      return handleCursor(req, store);
    }
    if (!req || req.agent !== "claude_code" || typeof req.nativeEvent !== "string") return NOOP;
    const event = normalizeClaudeCode(req.nativeEvent, req.payload);
    if (!event) return NOOP;
    try {
      store?.insertEvent(event);
    } catch {
      // storage failure must not affect the response
    }
    const p = req.payload as Record<string, unknown> | null;
    const stopHookActive = p?.stop_hook_active === true;
    return formatClaudeCode(req.nativeEvent, decide(event), { stopHookActive });
  } catch {
    return NOOP;
  }
}

export function startServer(opts: StartServerOptions = {}): Server {
  const port = opts.port ?? Number(process.env.PERSONIFY_PORT ?? DEFAULT_PORT);
  let store: Store | undefined = opts.store;
  if (!store) {
    try {
      store = openStore(opts.dbPath);
    } catch {
      store = undefined; // run without persistence rather than fail
    }
  }

  const server = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/health") {
        const body: HealthResponse = { ok: true, version: VERSION, mode: "watch_only" };
        return send(res, 200, body);
      }
      if (req.method === "POST" && req.url === "/event") {
        let parsed: EventRequest;
        try {
          parsed = JSON.parse(await readBody(req)) as EventRequest;
        } catch (e) {
          if (e instanceof BodyTooLargeError) {
            res.writeHead(413, { "content-type": "application/json", connection: "close" });
            res.end(JSON.stringify({ error: "too large" }));
            return;
          }
          return send(res, 400, { error: "bad request" });
        }
        return send(res, 200, handleEvent(parsed, store));
      }
      send(res, 404, { error: "not found" });
    } catch {
      try {
        send(res, 500, { error: "internal" });
      } catch {
        /* ignore */
      }
    }
  });
  server.on("clientError", (_err, socket) => {
    socket.destroy();
  });
  server.on("close", () => {
    try {
      store?.close();
    } catch {
      /* ignore */
    }
  });
  // Bind to loopback only. Never expose this on the network.
  server.listen(port, "127.0.0.1");
  return server;
}

const isEntry = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isEntry) {
  startServer();
  console.error(`personify daemon listening on 127.0.0.1:${process.env.PERSONIFY_PORT ?? DEFAULT_PORT}`);
}
