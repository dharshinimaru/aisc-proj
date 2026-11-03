#!/usr/bin/env node
/**
 * Local daemon. STUB — Track B owns this file.
 *
 * Current behavior: accepts every event, allows everything (watch-only).
 * Track B replaces the handler with: normalize → engine → format, plus SQLite storage.
 * Keep the request/response shapes from src/shared/api.ts.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { DEFAULT_PORT, type EventRequest, type EventResponse, type HealthResponse } from "../shared/api.js";

const VERSION = "0.0.1";

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** TODO(Track B): normalize → engine → format. For now: allow everything. */
export async function handleEvent(_req: EventRequest): Promise<EventResponse> {
  return { exitCode: 0 };
}

export function startServer(port = Number(process.env.PERSONIFY_PORT ?? DEFAULT_PORT)) {
  const server = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/health") {
        const body: HealthResponse = { ok: true, version: VERSION, mode: "watch_only" };
        return send(res, 200, body);
      }
      if (req.method === "POST" && req.url === "/event") {
        const parsed = JSON.parse(await readBody(req)) as EventRequest;
        return send(res, 200, await handleEvent(parsed));
      }
      send(res, 404, { error: "not found" });
    } catch {
      // Never surface errors to the agent; the shim fails open on non-200 anyway.
      send(res, 500, { error: "internal" });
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
