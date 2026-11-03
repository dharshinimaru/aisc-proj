/**
 * Ingest + privacy pipeline. STUB — Track A (parsers) and Track C (privacy) own this folder.
 *
 * Build in this order:
 *  1. claudeTranscripts.ts  parse ~/.claude/projects/*\/*.jsonl into turns
 *  2. privacy.ts            slice → redact → extract. Output Decision records only, never raw text
 *  3. git.ts                agent commits (Co-Authored-By trailers) → kept / edited / reverted outcomes
 *  4. configs.ts            CLAUDE.md, AGENTS.md, .cursor/rules, settings allow/deny, lint configs → seed rules
 *
 * Never read: .env*, credentials, ~/.ssh, ~/.codex/auth.json, API tokens, shell history, browser data.
 * Respect .intentignore and UserSettings.includedRepos.
 */

export {};
