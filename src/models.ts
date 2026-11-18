// Model + provider registry and the client factory. The Anthropic API,
// local Ollama, and in-process ONNX are wired; Bedrock is listed but disabled.

import Anthropic from "@anthropic-ai/sdk";
import { resolveAuth } from "./auth.js";
import { OllamaClient } from "./ollama.js";
import { OnnxClient } from "./onnx.js";
import type { Config, OnnxDtype } from "./config.js";
export { ONNX_MODEL_REVISION } from "./config.js";

/**
 * The sliver of the Anthropic Messages surface the agent loop actually uses.
 * Any provider that can produce text + tool_use blocks can implement it —
 * the Anthropic client satisfies it structurally, OllamaClient adapts to it.
 */
export interface ModelClient {
  messages: {
    create(req: {
      model: string;
      max_tokens: number;
      system: string;
      tools: Anthropic.Messages.ToolUnion[];
      tool_choice?: Anthropic.Messages.ToolChoice;
      messages: Anthropic.MessageParam[];
    }): Promise<{ content: Anthropic.ContentBlock[] }>;
  };
  /**
   * Optional fast path: one system+user turn → one JSON object matching
   * `schema`, no tool loop. Local providers implement it natively (Ollama's
   * `format` grammar / a think-skipping prefill); clients without it get a
   * single forced tool call through `messages.create` instead.
   */
  structured?(req: StructuredRequest): Promise<Record<string, unknown> | undefined>;
}

export interface StructuredRequest {
  model: string;
  system: string;
  user: string;
  schema: Record<string, unknown>;
  max_tokens: number;
}

export interface ModelOption {
  id: string;
  label: string;
}
export const DEFAULT_MODEL = "claude-haiku-4-5";
export const MODELS: ModelOption[] = [
  { id: "claude-haiku-4-5", label: "Haiku — fast & cheap (recommended)" },
  { id: "claude-sonnet-4-6", label: "Sonnet — sharper, ~10× the cost" },
];

export const DEFAULT_OLLAMA_HOST = "http://127.0.0.1:11434";
/** LFM3-1.7B (QAD Q4_0): the fast pick from ~/github/local-model-evals
 *  (2026-11-17) – ~1 GB, think off, temp 0.1 / top_k 50 / repeat 1.1 baked
 *  into the Ollama tag. One-time setup: `ollama pull lfm3:1.7b-qad-q4_0`.
 *  `qwen3.5:4b` is the quality pick. Any other tool-calling model works too. */
export const DEFAULT_OLLAMA_MODEL = "lfm3:1.7b-qad-q4_0";
/** Local models measured on the brief task (scripts/bench-models.mjs, M1 Max).
 *  The verdict itself never depends on the model — only the sentence does. */
export const OLLAMA_MODELS: ModelOption[] = [
  { id: DEFAULT_OLLAMA_MODEL, label: "LFM3-1.7B QAD Q4_0 — fast pick, ~1 GB (recommended)" },
  { id: "qwen3.5:4b", label: "Qwen3.5 4B — quality pick, slower, 3.4 GB" },
];

/** In-process ONNX build of LFM3-1.7B — zero servers, zero keys.
 *  Needs `@huggingface/transformers@4.3.2` or later; ~1.4 GB at q4f16 on first run. */
export const DEFAULT_ONNX_MODEL = "LiquidAI/LFM3-1.7B-ONNX";
export const ONNX_DTYPES: readonly OnnxDtype[] = ["q4", "q4f16", "fp16", "q8"];
export const DEFAULT_ONNX_DTYPE: OnnxDtype = "q4f16";

export interface ProviderOption {
  id: string;
  label: string;
  enabled: boolean;
}
export const PROVIDERS: ProviderOption[] = [
  { id: "anthropic", label: "Anthropic API", enabled: true },
  { id: "ollama", label: "Local / Ollama (LFM3 default)", enabled: true },
  { id: "onnx", label: "Local / ONNX — LFM3 in-process, no server", enabled: true },
  { id: "bedrock", label: "AWS Bedrock", enabled: false },
];

export function makeClient(cfg: Config): ModelClient {
  if (cfg.provider === "ollama") return new OllamaClient(cfg.ollamaHost ?? DEFAULT_OLLAMA_HOST);
  if (cfg.provider === "onnx") return new OnnxClient(cfg.onnxDtype ?? DEFAULT_ONNX_DTYPE);
  const { apiKey } = resolveAuth(cfg);
  return new Anthropic({ apiKey });
}
