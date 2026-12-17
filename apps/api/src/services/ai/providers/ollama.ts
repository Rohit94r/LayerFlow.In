import { capFreeMaxTokens, withFreeSlot } from "../../platform/free-load";
import { createOpenAICompatibleAdapter } from "./openai-compatible";
import type { ProviderAdapter } from "./types";

/**
 * Self-hosted Ollama through its OpenAI-compatible API (/v1). These are
 * LayerFlow's free models: the gateway charges no dollars for them and limits
 * them by the daily free-token allowance instead (services/platform/free-tier).
 *
 * The base URL comes from admin -> Providers (wins) or OLLAMA_BASE_URL, and is
 * passed on each request by the platform key (services/platform/providers).
 * Model ids are Ollama tags ("qwen2.5-coder:7b"); add them in admin -> Models
 * under the Ollama provider, or import them with "Import models".
 *
 * Every call, from any surface (gateway, web chat, agents, background work),
 * goes through the load guards in services/platform/free-load: per-account
 * rate and concurrency, a box-wide concurrency cap, and a reply-length cap.
 */
export const OLLAMA_DEFAULT_BASE_URL = "http://host.docker.internal:11434/v1";

const base = createOpenAICompatibleAdapter({
  provider: "ollama",
  baseUrl: OLLAMA_DEFAULT_BASE_URL,
});

export const ollamaAdapter: ProviderAdapter = {
  provider: "ollama",
  get baseUrl() {
    return base.baseUrl;
  },
  chatCompletion: (req) =>
    withFreeSlot(req.tenantId, req.signal, () =>
      base.chatCompletion({ ...req, maxTokens: capFreeMaxTokens(req.maxTokens) }),
    ),
  chatCompletionStream: (req, handlers) =>
    withFreeSlot(req.tenantId, req.signal, () =>
      base.chatCompletionStream!({ ...req, maxTokens: capFreeMaxTokens(req.maxTokens) }, handlers),
    ),
};
