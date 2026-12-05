import { afterEach, describe, expect, it } from "vitest";
import { validateUrl } from "../services/agents/ssrf";

// The test-only E2E_SSRF_ALLOW_HOSTS knob must exempt exactly the listed
// ip:port pairs and nothing else (it exists so the native E2E stack can monitor
// a local test server; see tools/e2e/native-stack.sh).
describe("E2E_SSRF_ALLOW_HOSTS", () => {
  const prevHosts = process.env.E2E_SSRF_ALLOW_HOSTS;
  const prevEnv = process.env.NODE_ENV;
  afterEach(() => {
    if (prevHosts === undefined) delete process.env.E2E_SSRF_ALLOW_HOSTS;
    else process.env.E2E_SSRF_ALLOW_HOSTS = prevHosts;
    process.env.NODE_ENV = prevEnv;
  });

  it("is off by default", async () => {
    delete process.env.E2E_SSRF_ALLOW_HOSTS;
    expect((await validateUrl("http://127.0.0.1:4399/")).ok).toBe(false);
  });

  it("allows only the exact listed ip:port", async () => {
    process.env.E2E_SSRF_ALLOW_HOSTS = "127.0.0.1:4399";
    expect((await validateUrl("http://127.0.0.1:4399/x")).ok).toBe(true);
    expect((await validateUrl("http://127.0.0.1:4400/x")).ok).toBe(false);
    expect((await validateUrl("http://169.254.169.254/latest/meta-data")).ok).toBe(false);
    expect((await validateUrl("http://10.0.0.5:4399/")).ok).toBe(false);
    expect((await validateUrl("http://localhost:4399/")).ok).toBe(false);
  });

  it("is ignored when NODE_ENV=production", async () => {
    process.env.E2E_SSRF_ALLOW_HOSTS = "127.0.0.1:4399";
    process.env.NODE_ENV = "production";
    expect((await validateUrl("http://127.0.0.1:4399/")).ok).toBe(false);
  });
});
