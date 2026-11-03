#!/usr/bin/env node
/**
 * personify CLI. STUB — Track C owns this file.
 *
 * Commands to build: init, status, inbox, forget [--all], disconnect.
 */

const [command = "help"] = process.argv.slice(2);

const COMMANDS: Record<string, string> = {
  init: "detect agents, consent, scan history, confirm rules, red lines, backtest, connect hooks",
  status: "what I've learned + accuracy per decision type",
  inbox: "decisions made for you, escalations, drift caught",
  forget: "delete one rule, or --all to wipe everything",
  disconnect: "remove personify hooks and restore config backups",
};

if (command in COMMANDS) {
  console.log(`personify ${command}: not implemented yet (${COMMANDS[command]})`);
} else {
  console.log("usage: personify <command>\n");
  for (const [name, desc] of Object.entries(COMMANDS)) console.log(`  ${name.padEnd(11)} ${desc}`);
}
