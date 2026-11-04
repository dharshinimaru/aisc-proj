#!/usr/bin/env node
/**
 * personify-daemon start | stop | status | restart | launchd-plist
 */
import { daemonStatus, generateLaunchdPlist, launchdPlistPath, startDaemon, stopDaemon } from "./lifecycle.js";

const USAGE = "usage: personify-daemon <start|stop|restart|status|launchd-plist>";

export async function run(argv: string[], out: (s: string) => void = console.log): Promise<number> {
  const cmd = argv[0];
  switch (cmd) {
    case "start": {
      const r = await startDaemon();
      out(`personify-daemon: ${r.message}`);
      return r.ok ? 0 : 1;
    }
    case "stop": {
      const r = await stopDaemon();
      out(`personify-daemon: ${r.message}`);
      return r.ok ? 0 : 1;
    }
    case "restart": {
      const s = await stopDaemon();
      if (!s.ok) {
        out(`personify-daemon: ${s.message}`);
        return 1;
      }
      const r = await startDaemon();
      out(`personify-daemon: ${r.message}`);
      return r.ok ? 0 : 1;
    }
    case "status": {
      const s = await daemonStatus();
      if (s.running) {
        out(`running  pid=${s.pid}  127.0.0.1:${s.port}  ${s.health ? `healthy (v${s.health.version}, ${s.health.mode})` : "not answering /health"}`);
        out(`log: ${s.log}`);
        return 0;
      }
      out(`stopped${s.stalePidfile ? " (stale pidfile)" : ""}  port=${s.port}`);
      return 3; // conventional "not running" status code
    }
    case "launchd-plist": {
      // Print only. Installing is deliberately left to the user.
      out(generateLaunchdPlist({ home: process.env.PERSONIFY_HOME, port: process.env.PERSONIFY_PORT ? Number(process.env.PERSONIFY_PORT) : undefined }).trimEnd());
      console.error(`\n# Not installed. To install: save as ${launchdPlistPath()} then run:\n#   launchctl bootstrap gui/$(id -u) ${launchdPlistPath()}`);
      return 0;
    }
    default:
      console.error(USAGE);
      return 64;
  }
}

const isEntry = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isEntry) {
  run(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`personify-daemon: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
