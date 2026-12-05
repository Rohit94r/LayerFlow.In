# Security regression status (PRODUCT-V1 §6)

Last updated 2026-12-05, commit `e392764`. "Covered" means a repo test fails if the fix is reverted.
All tests run on in-memory Postgres and mocks. Nothing here was tested against a deployed system, and no
independent security review has happened (mandatory per PRODUCT-V1 §8). Unqualified `*.test.ts` names live in `apps/api/src/test/`.

| # | §6 finding | Status | Test file(s) |
|---|---|---|---|
| 1 | Untrusted MCP stdio on the API host | Fixed, covered | `v1-sec.test.ts` (D2), `apps/api/src/services/mcp/client.test.ts`, `ssrf.test.ts` |
| 2 | Cloud agent shell / shared files | Fixed, covered | `apps/api/src/services/agents/server-tools.test.ts`, `agents-runs.test.ts` (tool outside allowlist refused) |
| 3 | Remote terminal command authorization | Fixed, covered; off by default | `v1-sec.test.ts` (D3), `terminal-agent.test.ts`, `terminal/internal/remote/remote_test.go`, `terminal/cmd/lf/remote_test.go` |
| 4 | Mutable spend caps / free-metering paths | Fixed, covered | `managed-spend.test.ts`, `gateway-budget.test.ts`, `fail-open.test.ts` |
| 5 | Duplicate job fallback (API runs a queued job) | Fixed, covered | `agents-runs.test.ts` (no in-process run; atomic claim) |
| 6 | Unauthorized Zen managed inference | Removed, covered | `platform-admin.test.ts` (Zen is not a slot, cannot be enabled, stored rows ignored) |
| 7 | Unverified / default admin identity | Fixed, covered | `v1-sec.test.ts` (D6), `platform-admin.test.ts` |
| 8 | Shared VPS proxy exposure | Replaced by dedicated KVM 8 compose + Caddy; NOT verified | `infra/compose.kvm8.yml`, `infra/Caddyfile` (CI only checks they render and validate). Needs the VPS. |
| 9 | Unsafe AutoSubmit email path | Removed, covered | `v1-sec.test.ts` (D9: no route, schema export or Gmail sender). Existing data was not deleted. |
| 10 | Redis exhaustion / scheduler leaks | Partly covered | Device-code `SCAN` and rate limits: `v1-sec.test.ts`. Scheduler `removeOnComplete` / `removeJobScheduler`: no direct test. |
| 11 | Stuck jobs | Fixed, covered | `agents-runs.test.ts` (reaper, dead letter), `jobs.test.ts` |
| 12 | Missing backup/restore, migration drift | Scripts and a CI migration check exist; restore NOT RUN | CI `db:verify`; `scripts/backup.sh`, `scripts/restore.sh --drill` (never run) |
| 13 | PDF worker memory / runtime deps | Partly covered | `apps/api/src/services/agents/render.test.ts`, `agents-runs.test.ts` (missing PDF does not fail or retry). Chromium semaphore and image libraries not verified on the VPS. |
| 14 | Billing event ordering | Fixed, covered | `billing-plan.test.ts`, `billing-webhook.test.ts` (simulated events) |
| 15 | Broken sync | Fixed, covered | `sync.test.ts`, `sync-ordering.test.ts`, `project-context.test.ts`, `terminal/internal/sync/syncer_test.go` |
| 16 | Parallel tool-call indices / provider mapping | Fixed, covered | `managed-spend.test.ts` (indexed tool calls; tools refused for Anthropic/Gemini), `apps/api/src/services/ai/providers/streaming.test.ts` |
| 17 | CLI release / checksum / config safety | Partly covered | Project config cannot redirect keys or loosen permissions: `terminal/internal/config/config_test.go`. Path confinement: `terminal/internal/tools/confine_test.go`. Checksums are configured in `terminal/.goreleaser.yml`; the release workflow and installers were not exercised. Releases carry checksums, not signatures. |
| 18 | Weak RBAC | Fixed, covered | `v1-sec.test.ts` (`requireRole`), `team.test.ts`, `billing-portal.test.ts` |
| 19 | Frontend / event delivery gaps | Partly covered | `apps/web/lib/services/chat.stream.test.ts`, `apps/web/components/features/chat/chat-errors.test.ts`. Playwright specs in `apps/web/e2e/` are not run in CI. |

Other hardening with tests: WebSocket origin check and waitlist X-Forwarded-For (`v1-sec.test.ts`), KEK rotation and key scrubbing (`security-hardening.test.ts`), account export/delete (`account.test.ts`), runaway-loop kill switch (`kill-switch.test.ts`), destructive-command gating (`terminal/internal/tools/destructive_test.go`).

## Known gaps

- No dependency or secret scan in `.github/workflows/ci.yml`. A critical Next.js advisory was patched by hand in `0cf4c98`.
- No independent security review (launch gate, PRODUCT-V1 §8).
- Credential rotation and access-log review for the previously deployed box are incident handling outside this repo; not evidenced here.
- Rows 8, 12 and 13 need the VPS. Rows 10, 17 and 19 need more tests.

## Dependency audit remediation (2026-12-05)

`pnpm audit --prod --audit-level=high`: 15 findings (3 critical, 5 high, 7 moderate) before, exit 0 after (3 moderate remain, below the gate).

Why test tooling showed up in a `--prod` audit: `better-auth` declares `vitest` as an optional peer dependency. pnpm satisfies that peer from the workspace project's own `vitest` devDependency, so the resolved graph wires vitest (and its optional peers happy-dom and jsdom, which pulls ws) under `better-auth`. Nothing was misplaced in package.json, and none of it is installed or reachable at runtime in production images. Remediation: vitest bumped to ^4.1.10 in apps/web and packages/model-registry (brings patched tinypool), plus pnpm overrides `happy-dom ^21.0.4` and `ws@8 ^8.23.0` in pnpm-workspace.yaml (no parent release resolves these).

Go (`govulncheck ./...` in terminal/): 22 reachable findings before, 0 after. Go directive raised to 1.26.11 (stdlib fixes), `go get -u` for modules incl. golang.org/x/image 0.26.0 to 0.48.0, x/net to 0.63.0, x/text to 0.44.0, goldmark to 1.8.7. Dockerfile and CI setup-go now use go 1.26.11 / terminal/go.mod.
