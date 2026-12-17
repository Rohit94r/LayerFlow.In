import { resolveProvider, type Provider } from "@layerflow/model-registry";
import { AppError } from "../../../middleware/app-error";
import { anthropicAdapter } from "./anthropic";
import { deepseekAdapter } from "./deepseek";
import { googleAdapter } from "./google";
import { groqAdapter } from "./groq";
import { kimiAdapter } from "./kimi";
import { openaiAdapter } from "./openai";
import { nvidiaAdapter } from "./nvidia";
import { ollamaAdapter } from "./ollama";
import { openrouterAdapter } from "./openrouter";
import { xaiAdapter } from "./xai";
import type { ProviderAdapter } from "./types";
import { getPlatformModel } from "../../platform/models";

export type { ChatMessage, ChatCompletionRequest, ChatCompletionResult, ProviderAdapter } from "./types";
export {
  hasWorkspaceByokKey,
  loadProviderApiKey,
  type KeySource,
  type ResolvedProviderKey,
  resolveProviderApiKey,
} from "./keys";
export { resolvePlatformKey, type PlatformKey } from "../../platform/providers";
export {
  createProviderWatchdog,
  createNonStreamingWatchdog,
  providerTimeoutError,
  type ProviderWatchdog,
  type WatchdogConfig,
} from "./watchdog";

const ADAPTERS: Record<Provider, ProviderAdapter> = {
  openai: openaiAdapter,
  anthropic: anthropicAdapter,
  google: googleAdapter,
  deepseek: deepseekAdapter,
  groq: groqAdapter,
  xai: xaiAdapter,
  kimi: kimiAdapter,
  openrouter: openrouterAdapter,
  nvidia: nvidiaAdapter,
  ollama: ollamaAdapter,
};

/** Resolve the adapter for a known provider name. */
export function resolveAdapter(provider: Provider): ProviderAdapter {
  const adapter = ADAPTERS[provider];
  if (!adapter) {
    throw new AppError(400, "unsupported_provider", `No adapter for provider "${provider}"`);
  }
  return adapter;
}

/**
 * Resolve the provider for a model id, then return its adapter. Admin models
 * route through the provider on their row (any OpenRouter id, a custom id on
 * an OpenAI-compatible slot), then the registry catalog and prefix rules.
 */
export async function resolveProviderFromModel(
  model: string,
): Promise<{ provider: Provider; adapter: ProviderAdapter }> {
  const provider = (await getPlatformModel(model))?.provider ?? resolveProvider(model);
  if (!provider) {
    throw new AppError(
      400,
      "unknown_model",
      `Cannot determine provider for model "${model}". Use a catalog model or OpenRouter "vendor/model" id.`,
    );
  }
  return { provider, adapter: resolveAdapter(provider) };
}

/** Test seam: override an adapter (e.g. inject a mock in vitest). */
export function setAdapterForTests(provider: Provider, adapter: ProviderAdapter): void {
  ADAPTERS[provider] = adapter;
}

/** Restore the real adapter after a test override. */
export function resetAdapterForTests(provider: Provider): void {
  const originals: Record<Provider, ProviderAdapter> = {
    openai: openaiAdapter,
    anthropic: anthropicAdapter,
    google: googleAdapter,
    deepseek: deepseekAdapter,
    groq: groqAdapter,
    xai: xaiAdapter,
    kimi: kimiAdapter,
    openrouter: openrouterAdapter,
  nvidia: nvidiaAdapter,
    ollama: ollamaAdapter,
  };
  ADAPTERS[provider] = originals[provider];
}
