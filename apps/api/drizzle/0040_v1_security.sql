-- 0040_v1_security.sql
--
-- V1 security (D3): the remote terminal only sends a command to a device the
-- sender owns.
--
-- api_keys.created_by_user_id records who minted a key (dashboard or `lf
-- login`). A device is owned by the user whose key it polls with; the first
-- poll registers it in terminal_devices. Keys minted before this migration
-- have no creator, so their devices cannot be driven until the owner signs
-- the device in again. Nothing is backfilled on purpose: guessing an owner
-- would hand someone else's machine to the workspace owner.
--
-- AutoSubmit (D9) is deleted from the code; its tables (user_profiles,
-- autosubmit_*, form_submissions) are left in place for a later cleanup.

ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS created_by_user_id TEXT REFERENCES users (id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS terminal_devices (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS terminal_devices_workspace_device_uq ON terminal_devices (workspace_id, device_id);
CREATE INDEX IF NOT EXISTS terminal_devices_owner_idx ON terminal_devices (owner_user_id);
