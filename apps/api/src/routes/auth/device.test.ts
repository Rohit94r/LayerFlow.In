import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../redis/client", () => ({
  redis: {
    set: vi.fn(async () => "OK"),
    get: vi.fn(async () => null),
    del: vi.fn(async () => 1),
    keys: vi.fn(async () => []),
  },
}));

import { Hono } from "hono";
import type { AppEnv } from "../../types";
import { redis } from "../../redis/client";
import { deviceAuthRouter } from "./device";

describe("device auth (lf terminal)", () => {
  let app: Hono<AppEnv>;

  beforeAll(async () => {
    const { handleError } = await import("../../middleware/app-error");
    app = new Hono<AppEnv>();
    app.route("/auth", deviceAuthRouter);
    app.onError(handleError);
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  function api(
    method: string,
    path: string,
    body?: string,
    contentType?: string,
  /** Deliberate: response JSON is an untyped bag across several endpoints. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<{ status: number; json: any }> {
    const res = app.request(path, {
      method,
      headers: body !== undefined ? { "content-type": contentType ?? "application/json" } : {},
      ...(body !== undefined ? { body } : {}),
    });
    return Promise.resolve(res).then(async (r: Response) => {
      const text = await r.text();
      return { status: r.status, json: text ? JSON.parse(text) : undefined };
    });
  }

  it("POST /auth/device mints a device code", async () => {
    vi.mocked(redis.set).mockClear();
    const { status, json } = await api(
      "POST",
      "/auth/device",
      "client_id=layerflow-lf-cli",
      "application/x-www-form-urlencoded",
    );

    expect(status).toBe(200);
    expect(json.device_code).toMatch(/^[a-f0-9]{64}$/);
    expect(json.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    // The device record, plus the user_code → device_code index the browser page uses.
    expect(vi.mocked(redis.set)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(redis.set)).toHaveBeenCalledWith(`lf:device-uc:${json.user_code}`, json.device_code, "EX", 300);
  });

  it("POST /auth/token with a form-encoded body returns authorization_pending (not 500)", async () => {
    vi.mocked(redis.get).mockResolvedValueOnce(
      JSON.stringify({
        userCode: "ABC123",
        status: "pending",
        apiKeySecret: null,
      }),
    );
    const { status, json } = await api(
      "POST",
      "/auth/token",
      "grant_type=urn:ietf:params:oauth:grant-type:device_code&device_code=deadbeef",
      "application/x-www-form-urlencoded",
    );

    expect(status).toBe(400);
    expect(json.error).toBe("authorization_pending");
  });

  it("POST /auth/token returns the minted key when approved", async () => {
    vi.mocked(redis.get).mockResolvedValueOnce(
      JSON.stringify({
        userCode: "ABC123",
        status: "approved",
        apiKeySecret: "lf_live_minted_secret",
      }),
    );
    const { status, json } = await api(
      "POST",
      "/auth/token",
      "grant_type=urn:ietf:params:oauth:grant-type:device_code&device_code=deadbeef",
      "application/x-www-form-urlencoded",
    );

    expect(status).toBe(200);
    expect(json.access_token).toBe("lf_live_minted_secret");
  });

  it("POST /auth/token works with JSON bodies too", async () => {
    vi.mocked(redis.get).mockResolvedValueOnce(
      JSON.stringify({
        userCode: "ABC123",
        status: "pending",
        apiKeySecret: null,
      }),
    );
    const { status, json } = await api("POST", "/auth/token", JSON.stringify({ device_code: "deadbeef" }));

    expect(status).toBe(400);
    expect(json.error).toBe("authorization_pending");
  });
});