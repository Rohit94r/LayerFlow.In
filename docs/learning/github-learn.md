# GitHub & Git — daily reference

Everything here is verified against this repo. Commands are copy-pasteable.

You already have **`gh` 2.93.0** installed and authenticated as `Rohit94r`.
Everything else on this page is optional — install only what you end up using.

---

## 1. The 20 minutes that matter

If you read nothing else, read this. These are the commands that save the
most time per day.

```bash
# What state is my repo in, right now?
gh status                       # branches, PRs, issues, everything

# Ship a change without leaving the terminal
git add -A && git commit -m "fix: whatever this was"
git push

# Watch CI as it runs, without opening a browser
gh run watch                     # streams the latest run live
gh run view --log-failed         # only the failure output — the useful part

# Open a PR from your current branch
gh pr create --fill              # --fill takes the title/body from the commits

# Read CI output on a PR
gh pr checks                     # pass/fail per check
gh pr checks --watch             # live

# Merge it
gh pr merge --squash --delete-branch
```

`gh status` is the one to learn first. It answers "what is going on with my
work" in a single command.

---

## 2. `gh` — the essentials

### Your work

| Task | Command |
|---|---|
| Everything at a glance | `gh status` |
| List my PRs | `gh pr list --author @me` |
| List issues assigned to you | `gh issue list --assignee @me` |
| Search across all your repos | `gh search issues --owner @me --state open` |
| Create an issue | `gh issue create --title "..." --body "..."` |
| Comment on an issue/PR | `gh issue comment 42 --body "..."` |
| Close with a reason | `gh issue close 42 --reason "not planned" --comment "..."` |

### Pull requests

```bash
gh pr create                      # opens $EDITOR for title/body
gh pr create --fill               # derives both from commit messages
gh pr create --draft              # mark as draft
gh pr list --state open
gh pr view 42                     # opens in browser
gh pr view 42 --comments          # with comments
gh pr diff                        # current branch vs base
gh pr checkout 42                 # pull the branch locally

# Review
gh pr review 42 --approve
gh pr review 42 --request-changes --body "..."
gh pr merge 42 --squash --delete-branch
gh pr merge 42 --auto --squash    # merge when checks pass

gh pr revert 42                   # revert a merged PR
```

### Actions / CI

This is where `gh` beats the browser. Everything below avoids opening GitHub.

```bash
gh run list --limit 10
gh run list --workflow=CI --status failed
gh run watch                      # live tail of the most recent run
gh run view --log-failed          # ← use this when CI is red
gh run rerun --failed             # retry only what failed
gh run rerun 38138399638 --failed
gh run cancel
gh run download <id>              # artifacts
```

**`gh run view --log-failed` is the single most useful CI command.** The full
log is noise; the failure is four lines at the bottom.

### Code, search, and metadata

```bash
gh search code "budgetMicro" --owner Rohit94r
gh search repos "layerflow" --limit 5

gh api /repos/:owner/:repo          # raw REST
gh api graphql -f query='...'       # raw GraphQL

gh repo view                        # this repo
gh repo clone Rohit94r/LayerFlow.In
gh repo fork --clone
gh repo sync                        # update your fork
```

### Secrets — relevant to our VPS deploy

```bash
gh secret list                     # names only, never values
gh secret set VPS_SSH_KEY < deploy_key
gh secret set VPS_HOST --body "72.60.99.68"
gh secret set VPS_USER --body "rohit"
gh run view --log                   # see what a deploy actually printed
```

---

## 3. `git` beyond the basics

### The commands people forget exist

```bash
git restore --staged <file>        # unstage, keep changes  (not `git reset`)
git restore <file>                 # discard changes to a file
git switch -c <branch>             # create + switch (not checkout)

# See what changed, precisely
git diff --stat
git diff --staged
git log -p -3                      # last 3 commits WITH their diffs

# Undo a commit but keep the work staged
git reset --soft HEAD~1

# Find the commit that broke something
git log -S "reserveJobBudget" --oneline     # ← search history by content
git blame -L 40,60 path/to/file.ts
git log --oneline --since="2 days ago"
```

`git log -S "string"` is the one that changes how you debug. It finds the
commit that introduced or removed a piece of text, which answers "when did
this break" in one command.

### Rebasing without fear

```bash
git fetch origin
git rebase origin/main             # replay my commits on top of latest main
git rebase --continue              # after resolving a conflict
git rebase --abort                 # give up, back to where you were
```

Prefer rebase over merge for your own branches. It keeps history linear and
`git log` readable.

---

## 4. Third-party tools worth installing

### ⭐ `lazygit` — probably the "crazy" one your friend meant

A terminal UI for git. Replaces most of the porcelain you'd type blind:
staging hunks, rebasing, resolving conflicts, amending — all with arrow keys.

```bash
brew install lazygit
lazygit                            # run inside any repo
```

It is the tool that makes branching feel effortless. If your friend said "one
very good name, something crazy", this is the strongest candidate — it is
genuinely startling the first time you use it and people rarely go back.

### ⭐ `gh-dash` — a GitHub dashboard in your terminal

`gh` extension, **12.6k stars** — the most-installed `gh` extension there is.

```bash
gh extension install dlvhdr/gh-dash
gh dash                            # TUI: PRs, issues, runs, across repos
```

Shows every PR, issue and failing workflow across all your repos in one
keyboard-driven screen, with diffs inline. Another strong candidate for
"something crazy".

### `gh-copilot` — ask questions in the terminal

```bash
gh extension install github/gh-copilot
gh copilot suggest -f src/services/jobs/jobs.ts   # edits inline, you accept/reject
gh copilot suggest -c "why is the worker not consuming jobs?"
```

Useful for a quick second opinion on a file. It edits in place, so look at the
diff before you accept.

### `delta` — diffs you can actually read

```bash
brew install git-delta
git config --global core.pager delta
git config --global interactive.diffFilter "delta --dark --light"
```

Line numbers, word-level highlighting, side-by-side. Once set up you will
never want plain `git diff` again.

### `gh-poi` — delete stale branches safely

```bash
gh extension install seachicken/gh-poi
gh poi                             # safely clean up merged local branches
```

### `gh-signoff` — local CI before you push

```bash
gh extension install basecamp/gh-signoff
gh signoff                         # runs checks locally first
```

Catches the failure on your machine rather than in CI.

### `gh-stack` — stacked pull requests

```bash
gh extension install github/gh-stack
gh stack                           # manage a stack of dependent PRs
```

Only relevant once you need a PR to build on another PR. Not yet.

### `fzf` — fuzzy find everything

```bash
brew install fzf
fzf                                # pipe anything into it
git log --oneline | fzf            # search history
find . -type f | fzf               # fuzzy file finder
```

### `zoxide` — `cd` that remembers

```bash
brew install zoxide
eval "$(zoxide init zsh)"
z foo                              # jump to a dir you've been in
```

### `steampipe` — query GitHub with SQL *(genuinely mind-bending)*

```bash
brew install steampipe
steampipe query "select full_name, stargazers_count
from github_repository
order by stargazers_count desc limit 10"
```

SQL over GitHub's API. Audits, inventory and reporting become queries
instead of dashboards. This is the other candidate for "something crazy" —
it is the one that makes people stop and think.

---

## 5. `gh` extensions worth knowing exist

Not to install — just to recognise. Search any time:

```bash
gh extension search <keyword>
gh extension list
gh extension install owner/repo
gh extension remove owner/repo
```

Verified popular ones:

| Extension | What it does |
|---|---|
| `dlvhdr/gh-dash` | Terminal dashboard for all your GitHub work |
| `github/gh-stack` | Stacked PRs |
| `basecamp/gh-signoff` | Local CI before pushing |
| `seachicken/gh-poi` | Safe local branch cleanup |
| `github/gh-copilot` | Copilot in the terminal |
| `github/gh-skyline` | 3D print of your contribution graph |
| `github/gh-actions-importer` | Migrate CI from Jenkins/GitLab/Bamboo |
| `GitHubSecurityLab/gh-secure` | Turn on security best practices |
| `boostsecurityio/poutine` | Supply-chain scanner for pipelines |
| `jwu910/check-it-out` | See available branches before checking out |

---

## 6. Daily workflow for this repo

This is LayerFlow specifically — pnpm, not npm.

```bash
pnpm install                       # ALWAYS pnpm; npm cannot read the workspace
pnpm typecheck
pnpm lint
pnpm test:api                      # needs local Postgres + Redis
pnpm test                          # web unit tests

pnpm dev                           # web + api + worker together
pnpm clean                         # remove build output

git add -A && git commit -m "fix: what and why"
git push
gh run watch                       # watch CI

# After deploying, prove it works — this signs up for real:
cd apps/api && npx tsx scripts/verify-prod.ts
```

`verify-prod.ts` matters more than it looks. A `curl` returning 401 tells you
almost nothing; it signs up through the real auth endpoint and exercises every
endpoint with a real session. That is the check that caught the migrations
never being applied.

### Deploy to the VPS

See [`infra/README.md`](../../infra/README.md). Push to `main`; CI builds the
images and they deploy.

```bash
ssh lf-vps
cd ~/apps/layerflow
docker ps --filter name=lf-            # what is running
docker logs --tail 50 lf-web           # what it is doing
docker compose -f docker-compose.vps.yml up -d
```

---

## 7. Recipes

```bash
# Which of my PRs are waiting on someone else?
gh pr list --author @me --json number,title,reviewDecision \
  --jq '.[] | select(.reviewDecision != "APPROVED") | "\(.number) \(.title)"'

# Which of my repos have failing CI right now?
gh search prs --owner @me --state open --json repository,number \
  --jq '.[] | .repository.name + " #" + (.number|tostring)' | while read r; do
    repo=${r% *}; num=${r#* }
    gh pr checks "$r" 2>/dev/null | grep -q fail && echo "$r FAILING"
  done

# Undo the last commit but keep the changes
git reset --soft HEAD~1

# Find who changed a line, and when
git blame -w path/to/file.ts | grep "theThingYouAreLookingFor"

# Create a branch, commit, push and open a PR in one go
git switch -c fix/whatever && git add -A && git commit -m "fix: whatever" \
  && git push -u origin HEAD && gh pr create --fill
```

---

## 8. Things that will save you an hour each

**Read the failure, not the log.**
`gh run view --log-failed`. The interesting part is the bottom.

**Rebase before you push.**
`git fetch origin && git rebase origin/main`. Nobody wants to review a merge
commit.

**Write the commit message for someone who has never seen the code.**
What changed, and why. Not "fix stuff".

**`git log -S "string"` to answer "when did this break".**
Faster than bisect for most regressions.

**Never `git push --force` to a shared branch.**
`--force-with-lease` if you truly must, on your own branch.

**Commit before you experiment.**
`git stash` / `git switch -` gets you back. Trying something risky on a dirty
tree is how an afternoon disappears.

---

## 9. Install everything (5 minutes)

```bash
brew install lazygit git-delta fzf zoxide

gh extension install dlvhdr/gh-dash          # GitHub dashboard
gh extension install seachicken/gh-poi       # branch cleanup
gh extension install basecamp/gh-signoff     # local CI

git config --global core.pager delta
git config --global interactive.diffFilter "delta --dark --light"

echo 'eval "$(zoxide init zsh)"' >> ~/.zshrc
```

Restart your shell, or `source ~/.zshrc`.

---

## Related

- [`ARCHITECTURE.md`](../../ARCHITECTURE.md) — how this codebase is laid out
- [`infra/README.md`](../../infra/README.md) — deployment
- `gh help` and `gh <command> --help` are genuinely good. Better than this page
  for anything not listed here.
