# Terminal Layout Fixes

**Date:** 10 Oct 2026
**Method:** rendered the actual output and read it, rather than guessing.

---

## Why this doc exists

The previous pass added assertions but never *looked* at the screen. A layout
can satisfy every width and height check and still look wrong — bad rhythm,
a void where the input should be, text clipped mid-word.

So: `internal/tui/dump_test.go` renders every screen at every terminal size
with a column ruler and measured cell counts. Run it yourself:

```bash
LF_DUMP=1 go test ./internal/tui/ -run TestDumpLayout -v
```

It skips by default so it never pollutes CI.

---

## Three bugs found by looking

### 1. Placeholder clipped mid-word at 40 columns

```
│ Ask anything about your code,      │   ← cut off, trailing comma
```

Reads as a rendering fault, not as a short prompt.

**Fix** — `homePlaceholders` holds four prompts in descending length, and the
composer picks the longest that fits:

```go
func homePlaceholder(w int) string {
    for _, p := range homePlaceholders {
        if lipgloss.Width(p)+1 <= w { return p }
    }
    return "Ask a question"
}
```

The `+1` leaves room for the textarea cursor that sits after the text. At 40
columns it now reads *"Ask anything about your code"* — complete.

### 2. Six blank lines of dead space, content jammed against the status bar

The old render did this:

```go
top := (availableH - contentH) / 2
centered := ...MarginTop(top).Render(mainContent)
```

`MarginTop` pads the block but does not make it fill the window. On an 80x24
terminal that produced 18 lines in a 24-row frame — a 6-line void on top and
the composer sitting directly on the status bar.

**Fix, in two steps.**

First, plain centring via `Place()`. That filled the terminal but parked the
composer dead centre with a large void *beneath* it — still wrong.

The composer is the primary action. It belongs **below** centre, where the eye
settles and the hands already are. So the slack is split 55/45:

```go
above = slack * 55 / 100
below = slack - above
```

**Second bug found while fixing the first.** `lipgloss.Height(0).Render("")`
still emits one empty line — the content line — so padding blocks added two
phantom rows and pushed a full-height stack past the terminal it had just
been fitted to. The audit caught it immediately (`home/tiny-40x12: 14 lines,
terminal is 12 tall`). Padding is now skipped entirely when zero.

### 3. User and assistant messages had different rhythm

```
❯ You
Refactor the auth middleware          ← no gap
─────────────────────────────
◆ LayerFlow
                                   ← gap
I'll start by reading...
```

The user row butted its body against the header; the assistant row picked up a
leading newline from the markdown renderer. Two halves of the same conversation,
two different rhythms — the user's message looked cramped.

**Fix** — one explicit blank line after the role header in **both** cases.

---

## Before and after, 80x24

**Home, before** — 18 lines in a 24-row frame:

```
 1 │                     (blank)
 ...
 6 │                     (blank)
 7 │──── LayerFlow.dev ────│
 8 │    AI workspace for developers
 9 │                     (blank)
10 │ ╭──────────────────╮ │
11 │ │ Ask anything... │ │
12 │ ╰──────────────────╯ │
13 │                     (blank)
14 │  Enter to send  / commands
15 │                     (blank)
16 │  ● Tip Ctrl+P opens the palette
17 │─────────────────────────────│   ← status bar, crammed on
18 │ ● Model gpt-4o-mini
```

**Home, after** — fills all 24 rows, slack split evenly:

```
 1-6  │ (breathing room)
 7    │──── LayerFlow.dev ────│
 8    │    AI workspace for developers
 9    │ (blank)
10    │ ╭──────────────────╮ │
11    │ │ Ask anything... │ │
12    │ ╰──────────────────╯ │
13    │ (blank)
14    │  Enter to send  / commands
15    │ (blank)
16    │  ● Tip Type a question and press Enter
17-22 │ (breathing room)
23    │─────────────────────────────│
24    │ ● Model gpt-4o-mini
```

---

## Verification

| Check | Result |
|---|---|
| `go build ./...` | clean |
| `go vet ./...` | clean |
| `go test ./...` | **8 packages, all passing** |
| Audit tests | **13 passing** |
| Root typecheck | exit 0 |
| Root lint | 0 problems |
| API tests | **271 passing** |

The layout changes are guarded, not just correct: every fix above is covered
by an assertion that fails if the bug returns. A future restyle cannot
reintroduce a dead zone, a clipped placeholder or inconsistent message rhythm
without turning the suite red.

---

## Still yours to judge

Rhythm and density are taste. What I fixed was objective — clipped text,
unfilled frames, asymmetric spacing.

If it still reads wrong, the specific complaints worth naming are:

- **too much empty space** — the 55/45 split is a dial, not a constant
- **composer too wide** — `homeComposerBoxWidth` uses ~100% of usable width
- **too many hints** — the row grows to four entries at 86+ columns
- **colours too dim** — `theme.go` holds the whole palette
- **font/weight** — the `───` hero rules are decorative

Name one and I'll change it directly. The tests will hold the geometry
honest while I do.