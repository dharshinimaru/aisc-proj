/**
 * Local types for the privacy pipeline (Track C).
 *
 * TranscriptTurn is a PROVISIONAL shape for what Track A's transcript parser emits.
 * It lives here, not in src/shared/, until Track A confirms the real format.
 * Raw text appears in these types only as pipeline input; nothing downstream persists it.
 */

export type TurnRole = "user" | "assistant" | "tool_result";

export interface TranscriptTurn {
  index: number; // position within the session
  role: TurnRole;
  text: string; // raw; must be redacted before leaving the pipeline
  timestamp?: string; // ISO 8601
  /** assistant turns that invoked a tool */
  toolUse?: { name: string; input?: Record<string, unknown> };
  /** assistant turn is a question to the user (text ending in a question, or AskUserQuestion) */
  isQuestion?: boolean;
  /** tool_result turn whose result was a user-visible permission rejection (flag only; no source/content) */
  permissionReject?: boolean;
  /** working directory, home-scrubbed with tildify; pass-through metadata, never sliced */
  cwd?: string;
  /** repo identifier as given; pass-through metadata, never sliced */
  repo?: string;
}

/** A turn after slicing + redaction: safe to hand to extraction. */
export interface SlicedTurn {
  index: number;
  kind: "user_message" | "agent_question" | "agent_action_before_correction";
  text: string; // already redacted
}
