/**
 * Build-time feature flags (NEXT_PUBLIC_* is inlined into the client bundle).
 *
 * Remote terminal (dashboard → your machine) is OFF unless explicitly enabled
 * (decision D3). The server refuses it too; this only hides the UI.
 */
export const REMOTE_TERMINAL_ENABLED = process.env.NEXT_PUBLIC_REMOTE_TERMINAL_ENABLED === "true";
