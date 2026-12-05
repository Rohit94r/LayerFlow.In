"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type { GithubIntegrationStatus, GithubRepoListResponse } from "@layerflow/contracts";
import { AlertTriangle, Check, Github, Loader2 } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Field, Select } from "@/components/ui/input";
import { agentsService } from "@/lib/services/agents";

/**
 * Bind a project to the one GitHub repository its cloud agents may read.
 *
 * The agent never names a repository: the GitHub tools resolve it from the
 * agent's project on the server. So this picker binds the PROJECT, and the
 * choice applies to every agent on it.
 */
export function GithubRepoPicker({
  projectId,
  onBound,
}: {
  projectId: string;
  onBound?: (repo: string | null) => void;
}) {
  const [status, setStatus] = useState<GithubIntegrationStatus | null>(null);
  const [repos, setRepos] = useState<GithubRepoListResponse["repos"]>([]);
  const [bound, setBound] = useState<string | null>(null);
  const [choice, setChoice] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const [s, binding] = await Promise.all([
          agentsService.githubStatus(),
          agentsService.projectGithubRepo(projectId),
        ]);
        if (cancelled) return;
        setStatus(s);
        setBound(binding.githubRepo);
        setChoice(binding.githubRepo ?? "");
        if (s.connected) {
          const list = await agentsService.githubRepos().catch(() => ({ repos: [] }));
          if (!cancelled) setRepos(list.repos);
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "Could not load GitHub.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  async function bind(repo: string | null) {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const res = await agentsService.setProjectGithubRepo(projectId, { repo });
      setBound(res.githubRepo);
      setChoice(res.githubRepo ?? "");
      onBound?.(res.githubRepo);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not bind the repository.");
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <p className="flex items-center gap-2 text-xs text-muted">
        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Checking GitHub…
      </p>
    );
  }

  if (!status?.connected) {
    return (
      <p className="flex items-center gap-2 rounded-xl border border-amber-500/20 bg-amber-500/5 px-3 py-2.5 text-xs text-amber-600 dark:text-amber-400">
        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
        GitHub is not connected.{" "}
        <Link href="/settings/github" className="font-semibold underline-offset-2 hover:underline">
          Connect a read-only token
        </Link>{" "}
        first.
      </p>
    );
  }

  const options = repos.some((r) => r.fullName === bound) || !bound ? repos : [{ fullName: bound, defaultBranch: null, private: true }, ...repos];

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-60 flex-1">
          <Field label="Repository" hint="Every agent on this project reads only this repository, read-only.">
            <Select aria-label="GitHub repository" value={choice} onChange={(e) => setChoice(e.target.value)}>
              <option value="">Not bound</option>
              {options.map((r) => (
                <option key={r.fullName} value={r.fullName}>
                  {r.fullName}
                  {r.private ? " (private)" : ""}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => bind(choice || null)}
          disabled={saving || choice === (bound ?? "")}
          icon={saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Github className="h-3.5 w-3.5" />}
        >
          {choice ? "Bind repository" : "Unbind"}
        </Button>
      </div>
      {bound ? (
        <p className="flex items-center gap-1.5 text-[11px] text-emerald-500">
          <Check className="h-3 w-3" /> Bound to {bound}
        </p>
      ) : null}
      {error ? (
        <p className="text-[11px] text-rose-400" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
