/**
 * Where personify looks and writes. Everything derives from one `home`, so tests can point
 * the whole CLI at a temp dir and never touch the real ~/.claude, ~/.cursor, ~/.codex or ~/.personify.
 */
import { homedir } from "node:os";
import { join } from "node:path";

export interface CliEnv {
  home: string;
  personifyDir: string;
  dbPath: string;
  auditPath: string;
  intentIgnorePath: string;
  claudeDir: string;
  claudeSettingsPath: string;
  claudeProjectsDir: string;
  cursorDir: string;
  cursorHooksPath: string;
  codexDir: string;
  port: number;
}

export function makeEnv(home: string = homedir(), port?: number): CliEnv {
  const personifyDir = join(home, ".personify");
  return {
    home,
    personifyDir,
    dbPath: join(personifyDir, "personify.db"),
    auditPath: join(personifyDir, "audit.log"),
    intentIgnorePath: join(personifyDir, "intentignore"),
    claudeDir: join(home, ".claude"),
    claudeSettingsPath: join(home, ".claude", "settings.json"),
    claudeProjectsDir: join(home, ".claude", "projects"),
    cursorDir: join(home, ".cursor"),
    cursorHooksPath: join(home, ".cursor", "hooks.json"),
    codexDir: join(home, ".codex"),
    port: port ?? Number(process.env.PERSONIFY_PORT ?? 47821),
  };
}
