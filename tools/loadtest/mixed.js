// Mixed workload, 20 users, DURATION (default 10m). PRODUCT-V1 §8 #6.
// See lib-mixed.js for what runs. Knobs: USERS BROWSE_VUS CHAT_VUS GATEWAY_VUS
// SYNC_VUS AGENT_VUS TOKENS RUNS_PER_ITER HOLD_MS DURATION.
import { mixedOptions, mixedSummary } from "./lib-mixed.js";

export { setup, browse, chat, gateway, syncCli, agents } from "./lib-mixed.js";

export const options = mixedOptions(__ENV.DURATION || "10m");

export const handleSummary = mixedSummary("mixed");
