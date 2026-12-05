"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { PUBLIC_PLAN_IDS, PLAN_LABELS, type AdminUser, type PublicPlanId } from "@layerflow/contracts";
import { ChevronLeft, ChevronRight, Search } from "@/components/ui/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { ErrorState } from "@/components/ui/error-state";
import { Field, Input, Select } from "@/components/ui/input";
import { Modal } from "@/components/ui/modal";
import { Panel } from "@/components/ui/panel";
import { SkeletonCard } from "@/components/ui/skeleton";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { formatMicroAsUsd } from "@/lib/api/money";
import { adminService } from "@/lib/services/admin";
import { adminErrorMessage, InlineStatus } from "./shared";

const fmtDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

/** Search, page, suspend and grant plans. */
export function AdminUsers() {
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState("");
  // cursors[i] is the cursor that loads page i (page 0 has none).
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [page, setPage] = useState(0);
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<{ tone: "error" | "success"; text: string } | null>(null);
  const [granting, setGranting] = useState<AdminUser | null>(null);
  const [suspending, setSuspending] = useState<AdminUser | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await adminService.listUsers({ q: query, cursor: cursors[page] });
      setUsers(res.users);
      setNextCursor(res.nextCursor);
      setError(null);
    } catch (err) {
      setError(adminErrorMessage(err, "Could not load users."));
    }
  }, [query, cursors, page]);

  useEffect(() => {
    void load();
  }, [load]);

  function search(e: FormEvent) {
    e.preventDefault();
    setStatus(null);
    setUsers(null);
    setCursors([null]);
    setPage(0);
    setQuery(draft.trim());
  }

  function goNext() {
    if (!nextCursor) return;
    setCursors((c) => [...c.slice(0, page + 1), nextCursor]);
    setPage((p) => p + 1);
  }

  async function toggleSuspended() {
    if (!suspending) return;
    const user = suspending;
    const suspend = !user.suspendedAt;
    setBusy(true);
    try {
      await adminService.updateUser(user.id, { suspended: suspend });
      setStatus({ tone: "success", text: `${user.email} ${suspend ? "suspended" : "reactivated"}.` });
      setSuspending(null);
      await load();
    } catch (err) {
      setSuspending(null);
      setStatus({ tone: "error", text: adminErrorMessage(err, "Could not update the user.") });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <form onSubmit={search} className="flex max-w-md gap-2" role="search">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-faint" />
          <Input
            type="search"
            aria-label="Search users by email or name"
            placeholder="Email or name…"
            className="pl-9"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
        </div>
        <Button type="submit" size="sm" variant="outline">
          Search
        </Button>
      </form>

      {status ? <InlineStatus tone={status.tone}>{status.text}</InlineStatus> : null}

      {error ? (
        <ErrorState title="Could not load users" description={error} onRetry={() => void load()} />
      ) : users === null ? (
        <SkeletonCard />
      ) : users.length === 0 ? (
        <EmptyState title={query ? `No users match “${query}”` : "No users yet"} />
      ) : (
        <Panel>
          <Table>
            <THead>
              <TR>
                <TH>User</TH>
                <TH>Plan</TH>
                <TH className="text-right">Spend this month</TH>
                <TH>Joined</TH>
                <TH>Status</TH>
                <TH>
                  <span className="sr-only">Actions</span>
                </TH>
              </TR>
            </THead>
            <TBody>
              {users.map((u) => (
                <TR key={u.id}>
                  <TD className="min-w-[14rem]">
                    <p className="flex items-center gap-1.5 font-medium text-ink">
                      {u.name || "—"}
                      {u.isAdmin ? <Badge tone="violet">admin</Badge> : null}
                    </p>
                    <p className="flex items-center gap-1.5 text-[11px] text-faint">
                      {u.email}
                      {u.emailVerified ? null : <Badge tone="amber">unverified</Badge>}
                    </p>
                  </TD>
                  <TD>
                    <p className="text-ink">{PLAN_LABELS[u.plan]}</p>
                    <p className="text-[11px] text-faint">
                      {u.planSource === "admin" ? "granted" : u.planSource === "dodo" ? "paid" : "default"}
                      {u.planExpiresAt ? ` · until ${fmtDate(u.planExpiresAt)}` : ""}
                    </p>
                  </TD>
                  <TD className="text-right tabular-nums">{formatMicroAsUsd(u.monthSpendMicro)}</TD>
                  <TD>{fmtDate(u.createdAt)}</TD>
                  <TD>{u.suspendedAt ? <Badge tone="red">suspended</Badge> : <Badge tone="green">active</Badge>}</TD>
                  <TD>
                    <span className="flex justify-end gap-1.5">
                      <Button size="sm" variant="outline" onClick={() => setGranting(u)}>
                        Grant plan
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className={u.suspendedAt ? "" : "text-rose-500 hover:text-rose-500"}
                        disabled={u.isAdmin && !u.suspendedAt}
                        title={u.isAdmin && !u.suspendedAt ? "Admins cannot be suspended here" : undefined}
                        onClick={() => setSuspending(u)}
                      >
                        {u.suspendedAt ? "Unsuspend" : "Suspend"}
                      </Button>
                    </span>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
          <div className="flex items-center justify-between border-t border-border px-4 py-2.5 text-xs text-muted">
            <span>Page {page + 1}</span>
            <span className="flex gap-1.5">
              <Button
                size="sm"
                variant="ghost"
                disabled={page === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                icon={<ChevronLeft className="h-3.5 w-3.5" />}
              >
                Previous
              </Button>
              <Button size="sm" variant="ghost" disabled={!nextCursor} onClick={goNext}>
                Next
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </span>
          </div>
        </Panel>
      )}

      {granting ? (
        <GrantPlanDialog
          user={granting}
          onClose={() => setGranting(null)}
          onDone={async (text) => {
            setGranting(null);
            setStatus({ tone: "success", text });
            await load();
          }}
        />
      ) : null}

      <ConfirmDialog
        open={suspending !== null}
        title={suspending?.suspendedAt ? `Reactivate ${suspending.email}?` : `Suspend ${suspending?.email ?? ""}?`}
        confirmLabel={suspending?.suspendedAt ? "Unsuspend" : "Suspend"}
        destructive={!suspending?.suspendedAt}
        busy={busy}
        onConfirm={() => void toggleSuspended()}
        onCancel={() => setSuspending(null)}
      >
        {suspending?.suspendedAt
          ? "They can sign in and use LayerFlow again."
          : "They are signed out of every surface: web, CLI keys and agents stop working until you unsuspend them."}
      </ConfirmDialog>
    </div>
  );
}

function GrantPlanDialog({
  user,
  onClose,
  onDone,
}: {
  user: AdminUser;
  onClose: () => void;
  onDone: (message: string) => void | Promise<void>;
}) {
  // Only plans on sale can be granted; a legacy Team user starts on Max.
  const [plan, setPlan] = useState<PublicPlanId>(
    user.plan === "free" ? "pro" : user.plan === "team" ? "max" : user.plan,
  );
  const [expires, setExpires] = useState(user.planExpiresAt ? user.planExpiresAt.slice(0, 10) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const today = new Date().toISOString().slice(0, 10);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (expires && expires < today) {
      setError("The expiry date is in the past.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await adminService.updateUser(user.id, {
        plan,
        // End of the chosen day, UTC. Blank = no expiry.
        planExpiresAt: expires ? new Date(`${expires}T23:59:59.000Z`).toISOString() : null,
      });
      await onDone(`${user.email} is now on ${PLAN_LABELS[plan]}${expires ? ` until ${fmtDate(`${expires}T23:59:59.000Z`)}` : ""}.`);
    } catch (err) {
      setError(adminErrorMessage(err, "Could not grant the plan."));
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={busy ? () => undefined : onClose} title={`Grant a plan to ${user.email}`} description="No payment is taken. Use for early customers or invoices paid offline.">
      <form onSubmit={submit} className="space-y-4">
        <Field label="Plan">
          <Select value={plan} onChange={(e) => setPlan(e.target.value as PublicPlanId)} autoFocus>
            {PUBLIC_PLAN_IDS.map((p) => (
              <option key={p} value={p}>
                {PLAN_LABELS[p]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Expires (optional)" hint="Leave blank for no expiry. Ends at 23:59 UTC on this day.">
          <Input type="date" min={today} value={expires} onChange={(e) => setExpires(e.target.value)} />
        </Field>
        {error ? <InlineStatus tone="error">{error}</InlineStatus> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" size="sm" loading={busy}>
            Grant plan
          </Button>
        </div>
      </form>
    </Modal>
  );
}
