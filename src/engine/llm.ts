/**
 * Tiny LLM seam. Everything in the engine takes an LlmClient so tests can inject a mock.
 *
 * API constraints for these models: never send temperature/top_p/top_k, assistant prefill,
 * forced tool_choice, or thinking:{type:"disabled"} (all 400). `thinking` is omitted.
 * Retries are left to the SDK defaults; callers catch errors.
 */
import Anthropic from "@anthropic-ai/sdk";

export interface LlmClient {
  complete(args: { model: string; system: string; user: string; maxTokens: number }): Promise<string>;
}

export const MODELS = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5" } as const;

function effortFor(model: string): "low" | "medium" | undefined {
  if (model === MODELS.haiku) return "low";
  if (model === MODELS.sonnet) return "medium";
  return undefined;
}

export function createAnthropicLlm(apiKey: string | undefined = process.env.ANTHROPIC_API_KEY): LlmClient {
  if (!apiKey) {
    throw new Error("ANTHROPIC_API_KEY is not set; personify needs your own Anthropic API key");
  }
  const client = new Anthropic({ apiKey });
  return {
    async complete({ model, system, user, maxTokens }) {
      const effort = effortFor(model);
      const res = await client.messages.create({
        model,
        system,
        max_tokens: maxTokens,
        messages: [{ role: "user", content: user }],
        ...(effort ? { output_config: { effort } } : {}),
      });
      return res.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("");
    },
  };
}

/** Extract JSON from model text: strips ```json fences, takes first balanced {...} or [...]. Never throws. */
export function parseJsonLoose(text: string): unknown {
  try {
    if (typeof text !== "string") return undefined;
    let s = text.trim();
    const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
    if (fence?.[1]) s = fence[1].trim();
    try {
      return JSON.parse(s);
    } catch {
      /* fall through to block search */
    }
    for (let start = s.search(/[[{]/); start >= 0; ) {
      const end = balancedEnd(s, start);
      if (end > 0) {
        try {
          return JSON.parse(s.slice(start, end + 1));
        } catch {
          /* not JSON (e.g. a bracketed aside); try the next candidate */
        }
      }
      const next = s.slice(start + 1).search(/[[{]/);
      start = next < 0 ? -1 : start + 1 + next;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Index of the bracket closing the one at `start` (string-aware), or -1. */
function balancedEnd(s: string, start: number): number {
  const open = s[start]!;
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return i;
  }
  return -1;
}
