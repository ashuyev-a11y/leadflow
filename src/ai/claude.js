import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";

let client;
export function setClaude(c) {
  client = c;
}
function getClaude() {
  if (!client) client = new Anthropic({ timeout: 45000, maxRetries: 1 }); // a slow model must not hold up the lead
  return client;
}

/**
 * One structured call: returns the object matching `schema`.
 * Server-side fallback re-runs a declined request on another model by refusal category.
 */
export async function structured({ model, system, user, schema, effort = "low", maxTokens = 8000 }) {
  const res = await getClaude().beta.messages.parse({
    model,
    max_tokens: maxTokens,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system,
    output_config: { effort, format: betaZodOutputFormat(schema) },
    messages: [{ role: "user", content: user }],
  });
  if (res.stop_reason === "refusal") throw new Error(`Claude отказался (${res.stop_details?.category ?? "без категории"})`);
  if (res.stop_reason === "max_tokens") throw new Error("Ответ Claude обрезан по max_tokens");
  if (!res.parsed_output) throw new Error("Не удалось разобрать ответ Claude");
  return res.parsed_output;
}
