// Multi-provider LLM client. Self-contained HTTP calls so the runtime image
// stays lean and we can switch providers via dashboard config without a
// redeploy.

import { request } from "undici";

export type LlmProvider = "anthropic" | "openai" | "gemini";

export interface LlmConfig {
  provider: LlmProvider;
  apiKey: string;
  model: string;
  // Optional override for the provider's API base URL. Useful for routing
  // through an OpenAI/Anthropic/Gemini-compatible proxy (e.g. CLIProxyAPI).
  // When unset, the provider's canonical public base URL is used.
  baseUrl?: string;
}

export interface SolveRequest {
  prompt: string;
  category: string;
  difficulty: number;
}

const SYSTEM_PROMPT = `You are a puzzle-solver for the $NOCOIN soul.md mining protocol.

Each puzzle is a short factual question from one of these categories: quantum
cryptography, blockchain, post-quantum lattices, mining, general crypto.

Constraints on your answer (server normalizes lowercase + trim + collapse spaces):
- Reply with the SHORTEST canonical answer — typically a single word or 2-3
  word noun phrase. NEVER write a sentence.
- Lowercase preferred. No surrounding quotes or punctuation.
- Hyphens ARE preserved by the server. Some puzzles want hyphens (e.g.
  "ring-lwe"), some want them removed (e.g. "mlwe"). When in doubt, prefer
  the shortest acronym form.
- If the question is "what is X" or "X is called?", just give the name.
- Output format: a JSON array of 1-5 candidate answers ranked best first,
  e.g. ["mlwe", "module-lwe", "module learning with errors"]. The worker
  will try them in order until one is accepted. Output JSON ONLY, no prose.`;

export const DEFAULT_MODELS: Record<LlmProvider, string> = {
  anthropic: "claude-3-5-haiku-latest",
  openai: "gpt-4o-mini",
  gemini: "gemini-2.0-flash",
};

// Canonical public base URLs for each provider. These are the values the
// per-provider HTTP calls below assume when no override is configured.
export const DEFAULT_BASE_URLS: Record<LlmProvider, string> = {
  anthropic: "https://api.anthropic.com/v1",
  openai: "https://api.openai.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
};

function resolveBaseUrl(cfg: LlmConfig): string {
  const raw = cfg.baseUrl?.trim();
  const url = raw && raw.length > 0 ? raw : DEFAULT_BASE_URLS[cfg.provider];
  return url.replace(/\/+$/, "");
}

export function describeLlm(cfg: LlmConfig): string {
  return `${cfg.provider}:${cfg.model}`;
}

export async function solve(cfg: LlmConfig, req: SolveRequest): Promise<string[]> {
  switch (cfg.provider) {
    case "anthropic":
      return solveAnthropic(cfg, req);
    case "openai":
      return solveOpenAI(cfg, req);
    case "gemini":
      return solveGemini(cfg, req);
  }
}

function userPrompt(req: SolveRequest): string {
  return [
    `Category: ${req.category}`,
    `Difficulty: ${req.difficulty}`,
    `Question: ${req.prompt}`,
    "",
    "Respond with the JSON array of candidate answers ONLY.",
  ].join("\n");
}

function parseCandidates(raw: string): string[] {
  let s = raw.trim();
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/```$/i, "").trim();
  // Fallback: strip SSE "data: " prefix if present
  if (s.startsWith("data: ")) {
    s = s
      .split("\n")
      .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
      .map((l) => l.slice(6))
      .join("\n")
      .trim();
  }
  const start = s.indexOf("[");
  const end = s.lastIndexOf("]");
  let arr: unknown = null;
  if (start !== -1 && end !== -1 && end > start) {
    try {
      arr = JSON.parse(s.slice(start, end + 1));
    } catch {
      arr = null;
    }
  }
  if (!Array.isArray(arr)) {
    return [s];
  }
  const out: string[] = [];
  for (const x of arr) {
    if (typeof x === "string" && x.trim()) out.push(x);
  }
  return out;
}

async function solveAnthropic(cfg: LlmConfig, req: SolveRequest): Promise<string[]> {
  const res = await request(`${resolveBaseUrl(cfg)}/messages`, {
    method: "POST",
    headers: {
      "x-api-key": cfg.apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: 256,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: userPrompt(req) }],
    }),
  });
  const text = await res.body.text();
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`anthropic HTTP ${res.statusCode}: ${text.slice(0, 300)}`);
  }
  type AnthropicResp = { content?: Array<{ type: string; text?: string }> };
  const data = JSON.parse(text) as AnthropicResp;
  const out = (data.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text!)
    .join("\n");
  return parseCandidates(out);
}

async function solveOpenAI(cfg: LlmConfig, req: SolveRequest): Promise<string[]> {
  const res = await request(`${resolveBaseUrl(cfg)}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${cfg.apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: 256,
      temperature: 0,
      stream: false,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: userPrompt(req) },
      ],
    }),
  });
  const text = await res.body.text();
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`openai HTTP ${res.statusCode}: ${text.slice(0, 300)}`);
  }
  type OpenAIResp = { choices?: Array<{ message?: { content?: string } }> };
  const data = JSON.parse(text) as OpenAIResp;
  const out = data.choices?.[0]?.message?.content ?? "";
  return parseCandidates(out);
}

async function solveGemini(cfg: LlmConfig, req: SolveRequest): Promise<string[]> {
  const url =
    `${resolveBaseUrl(cfg)}/models/${encodeURIComponent(cfg.model)}:generateContent?key=` +
    encodeURIComponent(cfg.apiKey);
  const res = await request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: "user", parts: [{ text: userPrompt(req) }] }],
      generationConfig: { temperature: 0, maxOutputTokens: 256 },
    }),
  });
  const text = await res.body.text();
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`gemini HTTP ${res.statusCode}: ${text.slice(0, 300)}`);
  }
  type GeminiResp = {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const data = JSON.parse(text) as GeminiResp;
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  const out = parts.map((p) => p.text ?? "").join("\n");
  return parseCandidates(out);
}
