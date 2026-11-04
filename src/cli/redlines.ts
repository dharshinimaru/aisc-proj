/**
 * Step 5: red lines checklist. Red lines always escalate to the user, never auto-answer.
 *
 * Credential access is pre-checked and LOCKED: the engine gate (src/engine/redLines.ts)
 * enforces it unconditionally, so offering to uncheck it would be a lie. The shared RedLine
 * type has no credential kind, so it is not persisted; it is shown for transparency.
 */
import type { RedLine } from "../shared/schema.js";
import type { Prompter } from "./io.js";
import { parseSelection } from "./consent.js";

type ActionLine = Extract<RedLine, { kind: "action" }>["action"];

export interface RedLineChoice {
  label: string;
  action: ActionLine;
  /** Pre-checked in the UI. */
  defaultOn: boolean;
}

export const REDLINE_CHOICES: RedLineChoice[] = [
  { label: "Delete files", action: "delete_files", defaultOn: false },
  { label: "Force push", action: "force_push", defaultOn: false },
  { label: "Database migrations", action: "db_migration", defaultOn: false },
];

/** Cheap sanity check for a user-entered path glob. */
export function validGlob(g: string): boolean {
  // eslint-disable-next-line no-control-regex
  return g.length > 0 && g.length <= 200 && !/[\x00-\x1f\x7f]/.test(g);
}

export async function redLinesStep(io: Prompter): Promise<RedLine[]> {
  io.print("Step 5/7  Red lines: things personify must never decide for you");
  io.print("  [x]  1. Credential access (keychain, ~/.ssh, .env, tokens)   always on, built in");
  REDLINE_CHOICES.forEach((c, i) => io.print(`  [ ]  ${i + 2}. ${c.label}`));
  io.print(`  [ ]  ${REDLINE_CHOICES.length + 2}. Custom paths (you'll enter globs)`);
  io.print();

  const max = REDLINE_CHOICES.length + 2;
  let chosen: number[] = [];
  for (;;) {
    const ans = await io.ask("Numbers to add (e.g. 2 3, all, or Enter for none beyond credentials):");
    const sel = parseSelection(ans, max);
    if (sel) {
      chosen = sel.filter((i) => i !== 0); // credentials is always on
      break;
    }
    io.print("  Didn't understand that. Use numbers like \"2 3\", \"all\", or Enter.");
  }

  const lines: RedLine[] = [];
  for (const i of chosen) {
    if (i >= 1 && i <= REDLINE_CHOICES.length) lines.push({ kind: "action", action: REDLINE_CHOICES[i - 1]!.action });
  }
  if (chosen.includes(max - 1)) {
    io.print("  Enter path globs one per line (e.g. infra/**, **/migrations/**). Empty line to finish.");
    for (;;) {
      const g = await io.ask("  glob:");
      if (!g) break;
      if (!validGlob(g)) {
        io.print("  That doesn't look like a path glob; skipped.");
        continue;
      }
      if (!lines.some((l) => l.kind === "path" && l.glob === g)) lines.push({ kind: "path", glob: g });
    }
  }
  io.print(`  Red lines set: credential access${lines.length ? ", " + lines.map(describeRedLine).join(", ") : ""}.`);
  return lines;
}

export function describeRedLine(l: RedLine): string {
  if (l.kind === "path") return `path ${l.glob}`;
  return l.action.replace(/_/g, " ");
}
