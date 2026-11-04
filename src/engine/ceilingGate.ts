/**
 * Consent gate for the ceiling test. That run sends UNREDACTED agent summaries, tool results and
 * first prompts to the Anthropic API (the user's own key), so it must never start without an
 * explicit flag.
 */
export const CONSENT_FLAG = "--i-understand-sends-unredacted";

export function consentGiven(argv: readonly string[]): boolean {
  return argv.includes(CONSENT_FLAG);
}
