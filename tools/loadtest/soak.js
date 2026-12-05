// 2-hour soak of the mixed workload (PRODUCT-V1 §8 #8): the same 20-user mix
// as mixed.js, held for DURATION (default 2h) with the same thresholds. What a
// soak adds is time: watch memory (docker stats samples in
// tools/loadtest/results/soak-*.stats.csv), Redis memory, DB connections and
// queue depth drift. The k6 thresholds catch latency/error regressions; a
// leak shows in the stats file, so read it (run-kvm8.sh summarises the trend).
import { mixedOptions, mixedSummary } from "./lib-mixed.js";

export { setup, browse, chat, gateway, syncCli, agents } from "./lib-mixed.js";

export const options = mixedOptions(__ENV.DURATION || "2h");

export const handleSummary = mixedSummary("soak");
