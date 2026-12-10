import { createOpenAICompatibleAdapter } from "./openai-compatible";

/**
 * NVIDIA NIM (build.nvidia.com): OpenAI-compatible chat API. Model ids look
 * like "meta/llama-3.3-70b-instruct" or "nvidia/llama-3.1-nemotron-70b-instruct";
 * add them in admin -> Models under the NVIDIA NIM provider.
 */
export const nvidiaAdapter = createOpenAICompatibleAdapter({
  provider: "nvidia",
  baseUrl: "https://integrate.api.nvidia.com/v1",
});
