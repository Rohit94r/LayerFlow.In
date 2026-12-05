# LayerFlow Terminal (`lf`)

A coding agent for your terminal, connected to your LayerFlow projects.

## Features

- **Coding agent TUI** — streaming answers, tool-call cards, diffs for every edit
- **Approval before action** — reads inside the project run freely; every write
  (shown as a diff) and every command needs Allow / Allow for session / Deny
- **Plan and Build modes** — Plan mode is read-only: the agent only gets read
  tools (files, grep, `git_status` / `git_diff` / `git_log`) and answers with a
  plan (goal, affected files, steps, acceptance checks). Build mode (the
  default) applies approved edits. `shift+tab`, `/plan`, `/build` or
  `lf --plan` / `lf chat --plan`
- **Checkpoints and undo** — before every approved write the previous content
  is saved locally. `lf undo` (or `/undo` in the TUI) reverts the last run's
  file changes, `--all` the whole session. A file you edited since the agent
  wrote it is reported as a conflict and never overwritten. If a file changes
  while its diff waits for approval, the write is refused and the agent
  re-reads it. Changes made by shell commands (`run_command`) are not tracked.
- **Test and repair** — after a Build-mode run that changed files, the agent
  runs the project's tests (`test_command` in `.layerflow/config.yaml`, else
  detected: `npm`/`pnpm`/`yarn test` from package.json, `go test ./...`,
  `cargo test`, `pytest`). The test command is approved like any command
  (`--yes` lets it run). Failures go back to the model for up to 3 repair
  attempts (`test_max_attempts`), within the step budget. The run ends as
  `completed` (tests pass, or nothing to verify), `failed` (still failing),
  `blocked` (the tests could not run) or `cancelled`. Edits that delete test
  functions/cases or add skips to test files are flagged "weakens tests" in
  the approval prompt and are never auto-approved, not even with `--yes`.
  `--no-verify` turns the test run off.
- **Resume and run status** — each session records its last run's status
  (`running`, `awaiting_approval`, `completed`, `failed`, `cancelled`,
  `blocked`), shown by `lf sessions` and in the TUI session picker (`Ctrl+S`).
  `lf resume [id]` reopens a session in the TUI; `lf chat --continue "…"`
  continues the latest one headless.
- **Context compaction** — `/compact` (TUI) or `lf compact` asks the model for
  a structured summary (goal, decisions, constraints, files touched, open
  questions, next steps); later turns send the summary plus newer messages.
  The original request and every file path the tools touched are kept
  verbatim. Runs compact automatically once the history passes 70% of the
  model's context window (estimated at ~4 characters per token).
- **Confined to the project** — no tool can read or write outside the project
  folder (symlinks, `..`, absolute and Windows drive/UNC paths are rejected)
- **Project instructions** — `AGENTS.md`, `LAYERFLOW.md` and
  `.layerflow/instructions.md` in the project root are added to the agent's
  system prompt (up to 32 KB; files symlinked from outside the project are
  ignored). Reusable prompts: Markdown files in `.layerflow/commands/`
  (project) or `~/.config/layerflow/commands/` (user) appear in `Ctrl+K`;
  `$NAME` placeholders are asked for when you run one.
- **Project context** — `lf link` / `lf init` connect a folder to a LayerFlow
  project; its brief and memories are loaded into every session
- **Sync** — sessions and messages sync to the linked project
- **Remote commands** — `lf remote` runs commands sent from the dashboard,
  each one confirmed on this machine first
- **Headless mode** — `lf chat -n` for scripts and CI (never auto-approves
  without `--yes`)

## Installation

### macOS / Linux — Homebrew (Recommended on macOS)
```bash
brew install Rohit94r/tap/lf
```

### macOS / Linux — one line
```bash
curl -fsSL https://layerflow.dev/install | bash
```

### Windows — PowerShell one line
```powershell
powershell -ExecutionPolicy Bypass -c "irm https://layerflow.dev/install.ps1 | iex"
```

All install the prebuilt `lf` binary for your OS/arch (checksum-verified).
The installers also add a `layerflow` alias, so `lf` and `layerflow` both
work. The source repo stays private — only prebuilt binaries are published
(see `Rohit94r/layerflow-releases`).

### Build from source (requires repo access)
```bash
git clone https://github.com/Rohit94r/LayerFlow.In
cd LayerFlow.In/terminal
make build
./bin/lf
```

### Building
```bash
go mod tidy   # generates go.sum (required once)
go build ./...
go vet ./...
go test ./...
```

## Quick Start

```bash
# Login — paste a LayerFlow platform key (lf_live_...)
# from the dashboard: API Keys → Platform keys.
# Alternative: `lf login --browser` for the browser device-code flow.
lf login

# Link this folder to a LayerFlow project (pick from a list) …
lf link
# … or create a project for it and link it in one step
lf init --brief "What we are building and the constraints"

# Start the coding agent in the project folder
lf

# One request, headless (writes and commands are confirmed on the terminal)
lf chat "add a --verbose flag to the CLI"

# Scripts/CI: never prompts; writes and commands are refused unless --yes
lf chat -n "summarize the failing tests"
lf chat -n --yes "fix the lint errors"
```

`lf` is a coding agent: it reads files, proposes edits and runs commands in
the project folder (the linked folder, else the current one). Reads inside the
folder run without asking; every write shows its diff and every command its
exact command line, and runs only after you choose **Allow (a)**, **Allow for
session (s)** or **Deny (d)**. No tool can reach outside the project folder.

When the folder is linked, each session starts with the project's shared
context (brief, memories, recent results from the web app and cloud agents),
the status bar shows the project, and conversations sync to that project.

Inside the TUI: `Enter` sends, `Esc` cancels a running turn, `Ctrl+K` opens
commands, `Ctrl+S` switches sessions, `Ctrl+O` switches models, `Ctrl+?`
shows every key binding.

## Keys

There are two kinds of LayerFlow API keys, managed in the dashboard under
**API Keys**:

- **Platform keys (`lf_live_…`)** — LayerFlow-hosted, billed through your plan,
  like opencode's own key. This is what the CLI authenticates with (`lf login`).
  No provider account needed; LayerFlow routes your requests to the best
  available model.
- **Private own keys (BYOK)** — your own provider accounts (OpenAI, Anthropic,
  Gemini…), encrypted at rest in your workspace vault. LayerFlow prefers these
  when they are configured, so you use your own quota and billing.

## Commands

| Command | Description |
|---------|-------------|
| `lf` | Coding agent TUI in the current project (`--plan` starts in Plan mode; `--no-verify` skips the test run) |
| `lf chat [message]` | No message: the TUI. With one: run the agent once (`-n` never prompts; `--yes` approves writes/commands; `--plan` read-only plan; `--verify`/`--no-verify` test-and-repair, on by default when a test command is found). Exits non-zero when the run ends `failed` or `blocked` |
| `lf link [projectId]` | Link this folder to a LayerFlow project (`.layerflow/project.json`) |
| `lf init [name]` | Create a project for this folder and link it |
| `lf index` | Index the linked project's files for search (`--dry-run` previews, `--yes` skips the consent question, `--max-upload-mb`); subcommands `status` and `clear` |
| `lf login` | Login — default pastes a platform key; `--browser` = device-code flow |
| `lf logout` | Revoke the key on the server and delete it locally |
| `lf sync` | Force push/pull sync |
| `lf doctor [--audit]` | Diagnostics; `--audit` verifies the tool-call audit log's hash chain |
| `lf cost` | Token & cost usage |
| `lf sessions [-l N]` | Recent sessions of this project: id, title, updated, last run status |
| `lf resume [id]` | Reopen a session in the TUI (default: the latest in this project) |
| `lf chat --continue "…"` | Continue the latest session of this project (`--id <id>` for a specific one) |
| `lf compact [--session id]` | Summarize a long session; later turns continue from the summary |
| `lf undo [--session id] [--all] [--dry-run] [--yes]` | Revert the agent's file changes from the last run (or the whole session); lists the files and asks first; refuses files you changed since |
| `lf tasks` | Tasks offered from the web chat for this project, plus the ones this device is working on (id, status, age, title) |
| `lf task show <id>` | A task's requirements, proposed files, acceptance tests and recent events |
| `lf task accept <id> [--yes] [-p/--headless]` | Confirm, accept on this device and run the agent on it in Build mode; progress is reported to the project page |
| `lf task cancel <id> [--reason "…"]` | Cancel a task |
| `lf task sync` | Send task events that could not be delivered while offline |
| `lf jobs [id]` | Show the open agent job — state, budget, blackboard, what's waiting on you |
| `lf approve [id]` | Approve a step waiting on you and continue the run |
| `lf reject [id] --note "…"` | Reject a step (a note is required) |
| `lf tell "<instruction>"` | Redirect a running job |
| `lf mcp list/add/remove/health` | MCP server management |
| `lf remote` | Run commands sent from the dashboard, each confirmed here |
| `lf content plan/draft/status/keywords/cron` | Content marketing automation (founder builds only) |

### Tasks from the web chat (`lf tasks` / `lf task accept`)

Plan in the web chat, create a task from the plan and offer it to the
terminal. Nothing starts on its own: `lf` only prints a one-line hint
(`2 task(s) offered for this project, run lf tasks`) when you open a session.

```bash
lf tasks                    # offered tasks (and this device's open ones): id, status, age, title
lf task show <id>           # requirements, proposed files, acceptance tests, recent events
lf task accept <id>         # confirm [y/N], accept, then the agent works in Build mode (TUI)
lf task accept <id> -p      # same, headless: progress on the terminal, approvals asked there
lf task cancel <id>
```

`accept` sends the task's version, so two devices cannot both take it (the
server answers 409 `already_accepted`; `version_conflict` means the task
changed since you read it). The device is enrolled through the sync handshake
automatically; `device_not_enrolled` means run `lf sync` once. The agent's
first message holds the task's title, requirements, proposed files and
acceptance tests. Writes and commands are still approved by you. If the task
lists test commands (for example `` `go test ./...` ``) and `test_command` is not
configured, they become the verify command, run through the same approval.

While the run executes, the CLI reports to the project page: status
(`in_progress`, `awaiting_approval` while a prompt waits, and the final
`completed` / `failed` / `blocked` / `cancelled` with a summary), files changed
with diff stats, each test run, and tokens and cost. Every event carries an
idempotency key (`task id : local run id : sequence`), so a retry is harmless.
Events are written to the local database first (table `task_events_outbox`) and
removed once the server has them: with no network they wait, and are sent at
the start of the next task run, after any later chat turn, or by
`lf task sync`. If the task is cancelled in the web app mid-run, the run stops.

### Agents (`lf jobs` / `lf approve`)

The terminal is a second surface onto the **same job** the browser is running —
not a separate one. `lf chat` does not attach to it on its own any more (that
was a silent claim): pin one with `job_id` in config, or hand work over with a
task (below).

```bash
lf jobs                 # what is running, what it has spent, what is blocked
lf jobs --json          # same, machine-readable
lf approve              # clear the gate and let it continue
lf reject --note "…"    # stop it, with a reason
lf approve --no-resume  # clear the gate but do not pay for a run yet
```

`lf approve` and the **Approve** button in the browser hit the same endpoint, so
the job does not care which one you press. That is the point: start a run in the
browser, keep talking to it from a terminal over SSH, and close its human gates
from wherever you are, all on one timeline and one budget.

`lf reject` requires `--note`. A rejection nobody can act on is not a decision,
so it is refused rather than stored.

### Content automation (`lf content`)

Founder tooling, not part of release binaries: build it with
`go build -tags founder ./cmd/lf`.

A ranking-safe content-marketing workflow — plan a cadence, generate drafts
from real LayerFlow data (models, cost, version — never invented), analyze
Search Console keywords by opportunity, and get daily reminders via cron.

```bash
# Generate the publishing calendar (3 posts/week: pillar + cluster + data/tutorial)
lf content plan --weeks 4 --per-week 3

# See the whole plan and what's due
lf content status

# Generate a draft from real product data (model registry, costs, version)
lf content draft <slug>
lf content draft --all

# Mark a post published
lf content publish <slug>

# Rank keywords from a Search Console CSV/TSV export by opportunity
lf content keywords --file search-console.csv       # or pipe: cat file | lf content keywords

# Install a daily reminder cron (macOS/Linux; scheduled task on Windows)
lf content cron install --at 09:00
lf content cron status
lf content cron uninstall

# What's due right now (cron invokes this with --quiet)
lf content remind
```

### Fully-automatic daily publishing

Point one daily cron at `lf content autopublish` and it generates, validates,
and (when configured) pushes + publishes the day's posts with **zero manual
steps**:

```bash
# One-time setup: write the config and install a daily autopublish cron.
# Defaults are safe: it stages drafts to content/blog and only marks posts
# published (live) when you pass --live.
lf content autopublish setup --at 09:00 --live

# Or drive it manually / test it:
lf content autopublish
```

The config lives at `~/.config/layerflow/content/config.yaml`:

```yaml
branch: main
auto_push: true        # commit + push automatically
max_per_run: 3         # safety cap so a backlog never floods the repo
repo: /path/to/blog    # optional separate blog repo; empty = LayerFlow content/
draft_dir: content/blog
live: true             # mark posts published after a successful push
```

Every run:

1. **Generates** any missing draft for a due, unpublished post from real
   LayerFlow data (model registry, cost, version — never invented).
2. **Quality-gates** it — a post under the minimum length, missing a required
   section, or containing a placeholder is **rejected and never pushed**.
3. **Writes** it into the configured blog dir.
4. **Pushes** (when `auto_push`) — commits to the branch and pushes to the
   remote, idempotently (re-runs don't fail on an unchanged tree).

A post is only marked **published** after a successful push when `live` is on;
otherwise it is staged for review. The daily cron runs `lf content
autopublish --quiet`, so a clean day emits no output.

> **Why the quality gate matters:** automatic publishing only helps if the
> content clears the bar. Google's spam systems demote sites that mass-publish
> thin, low-value AI content. Generating real, data-backed posts and refusing
> anything below standard is what makes this loop sustainable.

Drafts land in `~/.config/layerflow/content/drafts/<slug>.md`. Content state
lives in `~/.config/layerflow/content/` and is plain JSON — no database.

**Why 3 posts/week and not more:** Google's spam policies (scaled content
abuse, enforced by SpamBrain in the 2024→2026 updates) demote sites that mass
publish thin AI content. A small number of high-value, original, data-backed
posts with an experienced voice compounds authority; publishing thin ones at
volume gets a site deindexed.

## Keyboard Shortcuts

| Key | Action |
|-----|--------|
| `Enter` | Send the message (end a line with `\` for a newline) |
| `Esc` | Cancel the running turn / close a dialog |
| `a` / `s` / `d` | In an approval: allow once / allow for session / deny |
| `Ctrl+N` | New session |
| `Ctrl+S` | Switch session |
| `Ctrl+K` | Commands |
| `Shift+Tab` | Toggle Plan (read-only) / Build mode — shown in the status bar |
| `Ctrl+O` | Switch model |
| `Ctrl+T` | Switch theme |
| `Ctrl+E` | Write the message in `$EDITOR` |
| `PgUp` / `PgDn`, `End` | Scroll the conversation / jump to the bottom |
| `Ctrl+?` | All key bindings |
| `Ctrl+C` | Quit |

Commands can also be typed in the message box: `/plan`, `/build`, `/mode`
(toggle), `/undo` (`/undo all` for the whole session) and `/compact`.

## Configuration

- **Default**: built-in values
- **User**: `~/.config/layerflow/config.yaml` (API URL, key fallback, model,
  tool permissions)
- **Project**: `.layerflow/config.yaml` — may only choose the model and make
  tool permissions stricter. It cannot set the API URL or key, or allow a
  tool, because it comes with the repository you cloned.

`.layerflow/config.yaml` may also set `test_command` (e.g. `make test`) and
`test_max_attempts`. The test command never runs without approval (or
`--yes`), like any command the agent proposes.

Permissions (`permissions:` in the user config) map a tool name, or `all`, to
`allow`, `ask` or `deny`. `allow` only skips the prompt in an interactive
session; non-interactive runs (`-n`) still refuse writes and commands unless
you pass `--yes`. Destructive actions — a forced `git_push` (which uses
`--force-with-lease`) and `run_command` lines such as `rm -rf`, `git reset
--hard`, `git clean -f`, `git push --force`, `find -delete`, `sudo` or
`DROP TABLE` — are never covered by `allow` (including `run_command: allow`)
or by "allow for session": the TUI and `lf chat` ask every time, and
`lf chat -n` refuses them unless you pass `--yes` explicitly. Detecting
destructive command lines is a heuristic over the words of the command; it
cannot see inside scripts it runs.

Every tool call the agent executes (or that is refused) is appended to the
local hash-chained audit log (`tool_run` / `tool_deny`, with the session, the
tool, its path and its arguments, capped at 4 KB). `lf doctor --audit` checks
the chain.
- **Link**: `.layerflow/project.json` — written by `lf link` / `lf init`
  (project id, workspace id, name; never secrets).

## Repository indexing

`lf index` scans the linked folder locally and uploads a redacted, chunked
index so LayerFlow chat and agents can search your code. It reads only what
you authorize:

- **Ignore rules**: `.gitignore` (nested files, negation) and
  `.layerflowignore`, plus a default deny list (`.git`, `node_modules`,
  `vendor`, `dist`, `build`, `.next`, `target`, `coverage`). Binaries (NUL
  sniff), minified files and oversized lockfiles are skipped. Symlinks are
  never followed, so nothing outside the project root is read.
- **Secrets**: `.env*`, `*.pem`, `*.key`, `id_rsa*`, `*.p12`, `credentials*`,
  `.npmrc`, `.pypirc` and `secrets.*` are never read. Inside other files, AWS
  keys, GitHub tokens, `sk-` style API keys, private key blocks and
  `password=`/`secret=`/`token=` values are replaced by `[REDACTED]` before
  upload.
- **Caps**: 256 KB per file, 5,000 files, 50 MB per run (`index.max_upload_mb`
  or `--max-upload-mb`).
- **Incremental**: files are identified by the sha256 of their original
  content. Only new or changed files are uploaded, vanished files are deleted
  on the server, and batches stay under the request limits (a 413 splits the
  batch). The git HEAD commit (read from `.git`, no `git` process) is sent as
  the revision.
- **Consent**: the first time per project `lf index` shows the file count and
  the excluded categories and asks `y/N` (`--yes` skips it). Consent is kept in
  `~/.config/layerflow/index-consent.json`, never in the repository.
  `lf index --dry-run` lists every file that would be sent and uploads nothing.
- **Auto-index**: `lf link` offers to index after linking, and a session in a
  consented project re-indexes incrementally when it ends. Turn this off with
  `index: { auto: false }` in the config (a repo's `.layerflow/config.yaml` can
  disable it but never enable it).

`lf index status` shows what the server holds; `lf index clear` removes the
local-source index.

## Architecture

```
lf (Go binary)
├── cmd/lf          Cobra commands (lf, chat, link, init, login, remote, sync…)
└── internal/
    ├── agent       The coding-agent loop shared by the TUI and lf chat
    ├── tools       Tools, project-root confinement, approval policy
    ├── ui          Bubble Tea TUI (ported from opencode, MIT — see NOTICE)
    ├── cloud       LayerFlow API client (gateway, projects, keys)
    ├── link        .layerflow/project.json
    ├── repoindex   Local repo scan, redaction, chunking, incremental upload
    ├── session     Local sessions and messages (SQLite)
    ├── sync        Journal + push/pull sync
    ├── remote      Dashboard → device commands (confirmed locally)
    ├── auth        Keyring + device-code login
    ├── config      Layered config
    ├── storage     SQLite storage
    ├── mcp         MCP client
    └── audit       Audit log
```

## License

MIT
