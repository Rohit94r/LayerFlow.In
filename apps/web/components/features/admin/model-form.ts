import type { PlanId, PlatformModel, PlatformProviderId, UpsertPlatformModelRequest } from "@layerflow/contracts";
import { microToUsdInput, parseUsdToMicro } from "@/lib/api/money";

/** The admin model form keeps strings while typing; prices are $ per 1M tokens. */
export type ModelFormState = {
  id: string;
  provider: PlatformProviderId;
  displayName: string;
  input: string;
  output: string;
  cached: string;
  contextWindow: string;
  maxOutputTokens: string;
  toolCalling: boolean;
  vision: boolean;
  minPlan: PlanId;
  enabled: boolean;
  isDefault: boolean;
};

export function initialModelForm(model: PlatformModel | null): ModelFormState {
  if (!model) {
    return {
      id: "",
      provider: "deepseek",
      displayName: "",
      input: "",
      output: "",
      cached: "",
      contextWindow: "128000",
      maxOutputTokens: "",
      toolCalling: true,
      vision: false,
      minPlan: "free",
      enabled: true,
      isDefault: false,
    };
  }
  return {
    id: model.id,
    provider: model.provider,
    displayName: model.displayName,
    input: microToUsdInput(model.inputPricePerMTokMicro),
    output: microToUsdInput(model.outputPricePerMTokMicro),
    cached: model.cachedInputPricePerMTokMicro === null ? "" : microToUsdInput(model.cachedInputPricePerMTokMicro),
    contextWindow: String(model.contextWindow),
    maxOutputTokens: model.maxOutputTokens === null ? "" : String(model.maxOutputTokens),
    toolCalling: model.toolCalling,
    vision: model.vision,
    minPlan: model.minPlan,
    enabled: model.enabled,
    isDefault: model.isDefault,
  };
}

/** Turns the form strings into a contract request, or a list of problems. */
export function buildModelRequest(f: ModelFormState): { ok: true; value: UpsertPlatformModelRequest } | { ok: false; error: string } {
  const id = f.id.trim();
  const displayName = f.displayName.trim();
  if (!id) return { ok: false, error: "Model id is required." };
  if (!displayName) return { ok: false, error: "Display name is required." };
  const input = parseUsdToMicro(f.input);
  const output = parseUsdToMicro(f.output);
  if (input === null || output === null) return { ok: false, error: "Input and output prices are required, in $ per 1M tokens." };
  const cached = f.cached.trim() ? parseUsdToMicro(f.cached) : null;
  if (f.cached.trim() && cached === null) return { ok: false, error: "Cached input price must be a dollar amount." };
  const contextWindow = Number(f.contextWindow);
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) return { ok: false, error: "Context window must be a whole number of tokens." };
  const maxOut = f.maxOutputTokens.trim() ? Number(f.maxOutputTokens) : null;
  if (maxOut !== null && (!Number.isInteger(maxOut) || maxOut <= 0)) {
    return { ok: false, error: "Max output tokens must be a whole number." };
  }
  return {
    ok: true,
    value: {
      id,
      provider: f.provider,
      displayName,
      inputPricePerMTokMicro: input,
      outputPricePerMTokMicro: output,
      cachedInputPricePerMTokMicro: cached,
      contextWindow,
      maxOutputTokens: maxOut,
      toolCalling: f.toolCalling,
      vision: f.vision,
      minPlan: f.minPlan,
      enabled: f.enabled,
      isDefault: f.isDefault,
    },
  };
}
