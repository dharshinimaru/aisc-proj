import Anthropic from "@anthropic-ai/sdk";

export interface EngineLlmResult {
  text: string;
  inputTokens: number; // uncached input tokens
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/** Seam so tests inject a fake. `schema` constrains the output (structured output). */
export interface EngineLlm {
  complete(args: { model: string; system: string; user: string; maxTokens: number; schema: Record<string, unknown> }): Promise<EngineLlmResult>;
}

export function createAnthropicEngineLlm(apiKey: string | undefined = process.env.ANTHROPIC_API_KEY): EngineLlm {
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
  const client = new Anthropic({ apiKey });
  return {
    async complete({ model, system, user, maxTokens, schema }) {
      // No temperature/top_p, prefill or forced tool_choice on these models. Thinking is off (allowed at
      // effort ≤ high on Haiku 5.5; no tools in this request) and effort is low: this is a scoring call, not reasoning.
      // The static system prompt is a cache breakpoint; per-request content goes after it.
      const res = await client.messages.create({
        model,
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        max_tokens: maxTokens,
        messages: [{ role: "user", content: user }],
        thinking: { type: "disabled" },
        output_config: { effort: "low", format: { type: "json_schema", schema } },
      } as Anthropic.MessageCreateParamsNonStreaming);
      const text = res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
      const u = res.usage as unknown as Record<string, number | undefined>;
      return {
        text,
        inputTokens: u.input_tokens ?? 0,
        outputTokens: u.output_tokens ?? 0,
        cacheReadTokens: u.cache_read_input_tokens ?? 0,
        cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
      };
    },
  };
}
