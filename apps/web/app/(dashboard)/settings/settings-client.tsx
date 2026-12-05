"use client";

import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { User, Palette, CreditCard, Check, Loader2, KeyRound } from "@/components/ui/icons";
import { Panel, PanelBody, PanelHeader } from "@/components/ui/panel";
import { Button, buttonClassName } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { ThemeToggle } from "@/components/ui/theme-toggle";
import { DangerZone } from "@/components/settings/danger-zone";
import { useSession, signOut } from "@/lib/auth-client";
import { apiFetch } from "@/lib/api/client";
import { profileResponseSchema } from "@layerflow/contracts";

/**
 * Settings → General. Only controls that do something: the display name is
 * saved to the API, the theme toggle applies immediately, and sign-out is
 * real. Selects that changed nothing (language, density, a default model that
 * was never sent, notification switches that were never stored) are gone.
 */
export default function SettingsClient() {
  const session = useSession();
  const user = session.data?.user;
  const router = useRouter();
  /** null until edited, so the field follows the session once it loads. */
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const name = nameDraft ?? user?.name ?? "";
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  async function saveProfile() {
    if (!name.trim()) return;
    setSaving(true);
    setSaveError(null);
    setSaved(false);
    try {
      await apiFetch("/api/profiles/me", { method: "PATCH", body: { displayName: name.trim() } }, profileResponseSchema);
      setSaved(true);
      window.setTimeout(() => setSaved(false), 1800);
    } catch {
      setSaveError("Could not save your profile. Try again.");
    } finally {
      setSaving(false);
    }
  }

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await signOut();
      router.push("/sign-in");
      router.refresh();
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <div className="space-y-5">
      <Panel>
        <PanelHeader title="Profile" description="Shown across your workspace" action={<User className="h-4 w-4 text-faint" />} />
        <PanelBody className="grid gap-4 sm:grid-cols-2">
          <Field label="Name">
            <Input value={name} onChange={(e) => setNameDraft(e.target.value)} />
          </Field>
          <Field label="Email">
            <Input value={user?.email ?? ""} readOnly disabled />
          </Field>
          <div className="sm:col-span-2">
            <Button
              size="sm"
              disabled={saving || !name.trim()}
              onClick={saveProfile}
              icon={
                saving ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : saved ? (
                  <Check className="h-3.5 w-3.5" />
                ) : undefined
              }
            >
              {saving ? "Saving…" : saved ? "Saved" : "Save profile"}
            </Button>
            {saveError ? <p className="mt-2 text-[11px] text-rose-400">{saveError}</p> : null}
          </div>
        </PanelBody>
      </Panel>

      <Panel>
        <PanelHeader title="Appearance" action={<Palette className="h-4 w-4 text-faint" />} />
        <PanelBody className="flex items-center justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-ink">Theme</p>
            <p className="mt-0.5 text-[12px] text-muted">Switch between light and dark. Saved on this device.</p>
          </div>
          <ThemeToggle />
        </PanelBody>
      </Panel>

      <Panel>
        <PanelHeader
          title="Plan"
          description="Your plan, invoices and payment method"
          action={<CreditCard className="h-4 w-4 text-faint" />}
        />
        <PanelBody className="flex flex-wrap items-center justify-between gap-4">
          <p className="text-sm text-muted">See your current plan, limits and invoices under Usage.</p>
          <Link href="/billing" className={buttonClassName("outline", "sm")}>
            Plan &amp; billing
          </Link>
        </PanelBody>
      </Panel>

      <Panel className="border-rose-500/20">
        <PanelHeader title="Account" description="End your session on this device" action={<KeyRound className="h-4 w-4 text-faint" />} />
        <PanelBody>
          <p className="text-sm text-muted">
            Signing out ends your LayerFlow session on this device. Your chats, projects and agents stay in your
            account.
          </p>
          <div className="mt-4 flex gap-2">
            <Button variant="danger" size="sm" disabled={signingOut} onClick={handleSignOut}>
              {signingOut ? "Signing out…" : "Sign out"}
            </Button>
          </div>
        </PanelBody>
      </Panel>

      {user?.email ? <DangerZone email={user.email} /> : null}
    </div>
  );
}
