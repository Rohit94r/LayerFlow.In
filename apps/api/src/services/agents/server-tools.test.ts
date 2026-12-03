import { describe, expect, it, vi } from "vitest";

/**
 * D1: cloud agents get network/read-only tools — never a shell, file writes,
 * or reads of the server's filesystem.
 *
 * The old `shell` tool ran execSync in the worker behind a denylist that did
 * not stop `printenv`, `cat /proc/self/environ` or `node -e`. These tests pin
 * the removal so it cannot come back by accident.
 */

// The permission check reads stored overrides; return a client-sent
// allow_always for every key, which is exactly what must be ignored.
vi.mock("../../db/client", () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [{ mode: "allow_always" }] }) }),
    }),
  },
}));

// The registry entry point registers every tool family, as the worker does.
await import("../tools");
const { getToolCatalog, executeTool, registerTool, REMOVED_SERVER_TOOLS } = await import("./tools");
const { checkToolPermission, defaultPermissionsForRole } = await import("./permissions");

const ctx = { workspaceId: "ws_1", agentId: "ag_1", agentRunId: "run_1" };

describe("server tool registry (D1)", () => {
  it("has no shell, write, edit or server-filesystem tool", () => {
    const catalog = getToolCatalog();
    const names = catalog.map((t) => t.name);
    for (const removed of ["shell", "bash", "run_command", "write_file", "edit_file", "read_file", "search", "list_files"]) {
      expect(names).not.toContain(removed);
    }
    expect(catalog.filter((t) => t.risk === "execute" || t.risk === "write")).toEqual([]);
    // The network tools stay.
    expect(names).toContain("fetch_url");
  });

  it("refuses to register a removed tool or an execute-risk tool", () => {
    expect(() =>
      registerTool("shell", "x", async () => ({ ok: true, output: "" }), "execute"),
    ).toThrow(/cannot be registered/);
    expect(() =>
      registerTool("anything_exec", "x", async () => ({ ok: true, output: "" }), "execute"),
    ).toThrow(/cannot be registered/);
    expect(() => registerTool("write_file", "x", async () => ({ ok: true, output: "" }), "write")).toThrow();
  });

  it("ignores a removed tool named by a spec or a model, with a warning, without throwing", async () => {
    const { logger } = await import("../../config/logger");
    const warn = vi.spyOn(logger, "warn");
    for (const name of REMOVED_SERVER_TOOLS) {
      const result = await executeTool(ctx, { name, args: { command: "printenv" } });
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/not available to cloud agents/);
    }
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("blocks removed tools even when a stored permission says allow_always", async () => {
    for (const name of ["shell", "write_file", "edit_file", "read_file"]) {
      const perm = await checkToolPermission("ag_1", "ws_1", name);
      expect(perm).toMatchObject({ allowed: false, level: "blocked" });
    }
    // A real network tool still honours the stored override.
    expect(await checkToolPermission("ag_1", "ws_1", "fetch_url")).toMatchObject({ allowed: true });
  });

  it("offers no shell or file permissions in any role's defaults", () => {
    for (const role of ["implement", "custom", "review", "test", "research"]) {
      const keys = defaultPermissionsForRole(role).map((p) => p.key);
      for (const removed of REMOVED_SERVER_TOOLS) expect(keys).not.toContain(removed);
    }
  });
});
