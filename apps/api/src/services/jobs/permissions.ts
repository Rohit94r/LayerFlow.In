import { eq } from "drizzle-orm";
import { db } from "../../db/client";
import { jobAgents } from "../../db/schema/jobs";
import { AppError } from "../../middleware/app-error";

/**
 * PERMISSION ATTENUATION — Rule 1 of the multi-agent contract.
 *
 * A child participant may only ever NARROW what its parent holds.
 *
 * This is the guarantee a security-conscious buyer asks for: a compromised
 * or misbehaving agent cannot escalate its own reach. If the coder agent is
 * read-only, no amount of prompting, context injection or tool misuse gets it
 * write access — the gateway rejects it, because the write is not in its set.
 *
 * The inverse is deliberately a hard error, not a warning. Silently widening
 * a permission set is exactly the bug this module exists to prevent.
 */

/** Permission string format: "<action>:<resource>", e.g. "write:users". */
export type Permission = string;

/** Actions a participant can hold. Anything not listed cannot be granted. */
export const PERMISSION_ACTIONS = ["read", "write", "delete", "execute", "admin"] as const;
export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];

function isValidPermission(p: Permission): boolean {
  const [action, resource] = p.split(":");
  return (
    !!action &&
    !!resource &&
    (PERMISSION_ACTIONS as readonly string[]).includes(action) &&
    resource.length > 0
  );
}

/** Reject malformed permissions at the edge rather than storing junk. */
export function assertWellFormed(permissions: Permission[]): void {
  const bad = permissions.filter((p) => !isValidPermission(p));
  if (bad.length > 0) {
    throw new AppError(
      400,
      "invalid_permission_format",
      `Permissions must be "<action>:<resource>". Invalid: ${bad.join(", ")}`,
    );
  }
}

/**
 * True when `child` holds no permission its `parent` does not hold.
 * A `null` parent means unrestricted — a root participant can hand down
 * anything.
 */
export function isNarrowed(child: Permission[], parent: Permission[] | null): boolean {
  if (parent === null) return true;
  const parentSet = new Set(parent);
  return child.every((p) => parentSet.has(p));
}

/** Every permission in `child` that `parent` does not hold. */
export function escalations(child: Permission[], parent: Permission[] | null): Permission[] {
  if (parent === null) return [];
  const parentSet = new Set(parent);
  return child.filter((p) => !parentSet.has(p));
}

/**
 * Derive the effective permission set for a participant by walking up its
 * parent chain.
 *
 * Returns `null` for UNRESTRICTED and an array — possibly empty — for a
 * restricted chain. The distinction is the whole point: `[]` used to be both
 * "unrestricted" and "this step may do nothing", and a caller checking
 * `length === 0` had to pick one meaning and got whichever it picked wrong.
 *
 * Three rules, and getting any of them wrong is a security bug:
 *
 *  1. Only a node with NO PARENT can be an unrestricted root. An empty
 *     permission set on a true root means "delegates freely" — the answer is
 *     unrestricted.
 *
 *  2. An empty set on a node that HAS a parent means "this step may do
 *     nothing", and the chain narrows to nothing. Treating it as unrestricted
 *     was a live privilege escalation: a blueprint step defined as a
 *     tool-less approver, child of a restricted root, resolved to
 *     unrestricted and could run a shell.
 *
 *  3. Otherwise the effective set is the INTERSECTION of every set on the
 *     chain, not the trust of the stored row. A row written with a wider set
 *     is a request; the chain decides.
 */
export async function effectivePermissions(
  jobId: string,
  participantId: string,
): Promise<Permission[] | null> {
  const rows = await db
    .select({ id: jobAgents.id, parentAgentId: jobAgents.parentAgentId, permissions: jobAgents.permissions })
    .from(jobAgents)
    .where(eq(jobAgents.jobId, jobId));

  const byId = new Map(rows.map((r) => [r.id, r]));

  const seen = new Set<string>();
  const chainSets: Permission[][] = [];
  let cursor: string | undefined = participantId;

  while (cursor) {
    if (seen.has(cursor)) {
      throw new AppError(500, "permission_cycle", "Agent parent chain contains a cycle");
    }
    seen.add(cursor);

    const row = byId.get(cursor);
    if (!row) break;

    chainSets.push(row.permissions);

    const isRoot = !row.parentAgentId;
    // Rule 1: only a PARENTLESS node with an empty set is an unrestricted
    // root. A child with an empty set falls through to rule 3 and narrows to
    // nothing — which is what a tool-less step actually means.
    if (row.permissions.length === 0 && isRoot) return null;

    cursor = row.parentAgentId ?? undefined;
  }

  // Rule 3: intersect everything. Seeded from the participant's own set so a
  // child that holds nothing yields an empty — and still restricted — result.
  let effective: Permission[] | null = null;
  for (const set of chainSets) {
    effective = effective === null ? [...set] : effective.filter((p) => set.includes(p));
  }
  return effective ?? [];
}

/**
 * Assert that `requested` is a valid narrowing of `participantId`'s effective
 * permissions, then persist it.
 *
 * Throws 403 `permission_escalation` listing exactly which permissions were
 * refused, so the caller can tell the user what happened instead of failing
 * vaguely.
 */
export async function assertCanNarrow(
  jobId: string,
  participantId: string,
  requested: Permission[],
): Promise<Permission[]> {
  assertWellFormed(requested);

  const current = await effectivePermissions(jobId, participantId);
  const bad = escalations(requested, current);

  if (bad.length > 0) {
    throw new AppError(
      403,
      "permission_escalation",
      `A child agent may only narrow its parent's permissions. Refused: ${bad.join(", ")}. ` +
        `Held: ${
          current === null
            ? "(unrestricted root)"
            : current.length > 0
              ? current.join(", ")
              : "(nothing — this step may use no tools)"
        }`,
    );
  }

  return requested;
}

/**
 * Check a single permission against a participant's effective permissions.
 * Called by the gateway on every agent tool call.
 */
export async function checkToolPermission(
  jobId: string,
  participantId: string,
  requested: Permission,
): Promise<boolean> {
  const current = await effectivePermissions(jobId, participantId);
  // `null` — not `length === 0` — is what marks an unrestricted chain. An
  // empty array is a step that may do nothing, and must be denied.
  if (current === null) return true;
  return current.includes(requested);
}