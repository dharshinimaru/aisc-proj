import Anthropic from "@anthropic-ai/sdk";

export interface EngineLlmResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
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
      // No temperature/top_p, prefill or forced tool_choice on these models; effort kept low for latency.
      const res = await client.messages.create({
        model,
        system,
        max_tokens: maxTokens,
        messages: [{ role: "user", content: user }],
        output_config: { effort: "low", format: { type: "json_schema", schema } },
      } as Anthropic.MessageCreateParamsNonStreaming);
      const text = res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
      return { text, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens };
    },
  };
}
