// Pure summary builder (no k6 imports, so `node` can import it in a unit test).
// Turns the object k6 hands to handleSummary() into the JSON written to
// tools/loadtest/results/<scenario>-<timestamp>.json, and a short text report.

const TREND_KEYS = { p50: "med", p90: "p(90)", p95: "p(95)", p99: "p(99)", avg: "avg", min: "min", max: "max" };

function round(n) {
  return typeof n === "number" && Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function trend(values) {
  const out = {};
  for (const [name, key] of Object.entries(TREND_KEYS)) out[name] = round(values[key]);
  if (typeof values.count === "number") out.count = values.count;
  return out;
}

function thresholdResults(metrics) {
  const results = [];
  for (const [metric, m] of Object.entries(metrics)) {
    for (const [expr, t] of Object.entries(m.thresholds || {})) {
      const ok = typeof t === "boolean" ? !t : Boolean(t && t.ok); // older k6: true = failed
      results.push({ metric, threshold: expr, ok });
    }
  }
  return results;
}

/** Counters, rates, gauges and trends, keyed by metric name. */
export function collectMetrics(metrics) {
  const out = { trends: {}, counters: {}, rates: {}, gauges: {} };
  for (const [name, m] of Object.entries(metrics)) {
    const v = m.values || {};
    if (m.type === "trend") out.trends[name] = trend(v);
    else if (m.type === "counter") out.counters[name] = { count: v.count, rate: round(v.rate) };
    else if (m.type === "rate") out.rates[name] = { rate: round(v.rate), passes: v.passes, fails: v.fails };
    else if (m.type === "gauge") out.gauges[name] = { value: v.value, min: v.min, max: v.max };
  }
  return out;
}

/**
 * @param {string} scenario
 * @param {object} data      k6's handleSummary argument
 * @param {object} [extra]   scenario-specific facts to record (e.g. peak active runs)
 */
export function buildSummary(scenario, data, extra = {}) {
  const m = collectMetrics(data.metrics);
  const thresholds = thresholdResults(data.metrics);
  const failed = thresholds.filter((t) => !t.ok);
  const count = (n) => (m.counters[n] ? m.counters[n].count : 0);
  const checks = m.rates.checks || { rate: null, passes: 0, fails: 0 };
  return {
    scenario,
    finishedAt: new Date().toISOString(),
    durationMs: data.state ? Math.round(data.state.testRunDurationMs) : null,
    passed: failed.length === 0,
    failedThresholds: failed.map((t) => `${t.metric}: ${t.threshold}`),
    thresholds,
    errors: {
      httpReqFailedRate: m.rates.http_req_failed ? m.rates.http_req_failed.rate : null,
      unexpected5xx: count("unexpected_5xx"),
      crossTenantErrors: count("cross_tenant_errors"),
      checkFailures: checks.fails,
      checkPassRate: checks.rate,
    },
    latencyMs: {
      http_req_duration: m.trends.http_req_duration || null,
      apiReads: m.trends["http_req_duration{kind:api}"] || null,
      pages: m.trends["http_req_duration{kind:page}"] || null,
    },
    ttftMs: m.trends.chat_ttft || null,
    ttfbMs: m.trends.chat_ttfb || null,
    queueWaitMs: m.trends.queue_wait || null,
    requests: count("http_reqs"),
    iterations: count("iterations"),
    extra,
    metrics: m,
  };
}

export function toText(s) {
  const f = (t) => (t ? `p50 ${t.p50} p95 ${t.p95} p99 ${t.p99} max ${t.max}` : "n/a");
  const lines = [
    "",
    `== ${s.scenario}: ${s.passed ? "PASS" : "FAIL"} (${s.durationMs} ms, ${s.requests} requests, ${s.iterations} iterations)`,
    `   errors: http_req_failed ${s.errors.httpReqFailedRate}, unexpected 5xx ${s.errors.unexpected5xx}, cross-tenant ${s.errors.crossTenantErrors}, check failures ${s.errors.checkFailures}`,
    `   all requests (ms): ${f(s.latencyMs.http_req_duration)}`,
    `   API reads    (ms): ${f(s.latencyMs.apiReads)}`,
    `   chat TTFT    (ms): ${f(s.ttftMs)}`,
    `   queue wait   (ms): ${f(s.queueWaitMs)}`,
  ];
  for (const [k, v] of Object.entries(s.extra)) lines.push(`   ${k}: ${JSON.stringify(v)}`);
  for (const t of s.thresholds) lines.push(`   ${t.ok ? "ok  " : "FAIL"} ${t.metric}  ${t.threshold}`);
  lines.push("");
  return lines.join("\n");
}
