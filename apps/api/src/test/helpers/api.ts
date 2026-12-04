import { expect } from "vitest";
import type { Hono } from "hono";
import type { AppEnv } from "../../types";

/**
 * Small HTTP harness for integration tests: a session user with an `lf_live_`
 * key, JSON calls with either credential, and CLI sync op builders.
 *
 * Import it only after `startTestDb()` (it pulls in the app lazily).
 */

export type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface Caller {
  cookie: string;
  key: string;
  workspaceId: string;
  userId: string;
}

export interface Auth {
  cookie?: string;
  key?: string;
  headers?: Record<string, string>;
}

export function apiHarness(getApp: () => Hono<AppEnv>) {
  async function call(
    method: string,
    path: string,
    auth: Auth,
    body?: unknown,
  ): Promise<{ status: number; json: Json; text: string }> {
    const headers: Record<string, string> = { ...(auth.headers ?? {}) };
    if (auth.cookie) headers.cookie = auth.cookie;
    if (auth.key) headers.authorization = `Bearer ${auth.key}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await getApp().request(path, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: Json;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text };
  }

  async function newCaller(name: string, keyBody: Record<string, unknown> = {}): Promise<Caller> {
    const { createTestSession } = await import("../auth");
    const session = await createTestSession({ name });
    const res = await call("POST", "/api/keys", { cookie: session.cookie }, { name: `${name}-cli`, ...keyBody });
    expect(res.status).toBe(201);
    return { cookie: session.cookie, key: res.json.secret, workspaceId: session.workspaceId, userId: session.userId };
  }

  async function quickProject(caller: Caller, name: string, brief?: string): Promise<Json> {
    const res = await call("POST", "/api/projects/quick", { cookie: caller.cookie }, { name, brief });
    expect(res.status).toBe(201);
    return res.json.project;
  }

  let opSeq = 0;
  function op(entity: string, entityId: string, payload: Record<string, unknown>, opId?: string) {
    opSeq += 1;
    return {
      op_id: opId ?? `op_test_${opSeq}_${Math.random().toString(36).slice(2, 10)}`,
      entity,
      entity_id: entityId,
      payload,
      device_id: "dev_test",
      op_tick: opSeq,
    };
  }

  async function push(caller: Caller, ops: unknown[]) {
    const res = await call("POST", "/api/v1/sync/push", { key: caller.key }, { ops });
    expect(res.status).toBe(200);
    return res.json as { accepted: string[]; rejected: Array<{ op_id: string; reason: string }> };
  }

  return { call, newCaller, quickProject, op, push };
}

/** Blank every provider key so no test can reach a paid LLM. */
export function blankProviderKeys(): void {
  for (const key of [
    "OPENAI_API_KEY",
    "GROQ_API_KEY",
    "GEMINI_API_KEY",
    "DEEPSEEK_API_KEY",
    "KIMI_API_KEY",
    "XAI_API_KEY",
    "OPENROUTER_API_KEY",
    "ANTHROPIC_API_KEY",
    "OPENCODE_API_KEY",
    "RESEND_API_KEY",
  ]) {
    process.env[key] = "";
  }
}
