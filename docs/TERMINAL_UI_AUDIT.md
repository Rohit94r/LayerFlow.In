# Terminal UI Audit + Fixes

**Date:** 10 Oct 2026
**Report:** "the terminal looks bad and throws many errors"

---

## First finding: there were no compile errors

```bash
go build ./...   →  clean
go vet ./...     →  clean
go test ./...    →  all packages passing
```

So "many errors" were **runtime** problems, not build failures. That ruled out
the cheapest explanation and pointed at layout and crash paths.

---

## What I added: a UI audit suite

`internal/tui/a11y_audit_test.go` — **13 tests**, each guarding a bug class
that has actually bitten a terminal UI.

Every test uses `lipgloss.Width` rather than `len()`. That distinction matters:
`len()` counts **bytes**, so `नमस्ते` is 12 bytes but 6 display cells. A
byte-based width check passes on ASCII and fails on exactly the input most
likely to break — emoji, CJK, Devanagari.

| Test | Guards against |
|---|---|
| `HomeFitsTerminal` | Content taller than the window, clipped with no way to scroll |
| `ChatFitsTerminal` | Same, on the conversation screen |
| `StatusBarFitsNarrowTerminal` | The three-column bar overflowing at 40 cells |
| `BrandFitsTerminal` | Wordmark rules overflowing |
| `HomeHintsFitAtEveryThreshold` | Off-by-one on hint thresholds — row breaks exactly where the new hint appears |
| `MultibyteInputKeepsLayout` | Borders landing in the wrong column on non-Latin text |
| `LongUnbrokenWordDoesNotOverflow` | A 200-char URL or base64 blob running off the edge |
| `HomeIsNotSparse` | The "lopsided dead zone" — huge runs of blank lines |
| `RenderIsDeterministic` | Flicker. Bubble Tea diffs frames, so an unstable View shakes the whole UI |
| `ZeroAndTinySizeDoesNotPanic` | `WindowSizeMsg` arriving before dimensions |
| `TruncationStaysRuneAligned` | Byte truncation emitting invalid UTF-8 → replacement boxes |
| `ErrorMessagesAreActionable` | Raw provider errors shown to the user |
| `ErrorTextFitsNarrowTerminal` | A long error pushing the composer off-screen |

Run against four real terminal sizes: `40x12`, `80x24`, `100x30`, `160x45`.
**80x24 matters most** — the classic default that breaks any layout tuned on a
wide monitor.

---

## Bug found and fixed

### Home screen overflowed on a 12-row terminal

```
home/tiny-40x12: 13 lines, terminal is 12 tall
```

The home screen stacks brand → composer → hints → tip. On a short terminal
that stack is taller than the window, and **the tip row and part of the hints
fall off the bottom edge with no way to scroll to them.**

It reads as a broken UI even though nothing is technically overflowing the
width.

**Fix** — `renderHome` now fits before it centres, shedding decorative rows in
priority order:

1. Try the full stack
2. Too tall → drop the tip
3. Still too tall → drop the tagline and the gaps, keep the wordmark
4. The composer and its hints are **never** dropped — those are the only two
   things the user can act on

The `top` margin clamp also changed from `1` to `0`. Forcing a minimum of 1
meant a full-height stack always pushed one line past the bottom.

---

## Crash safety added

### `tui.Run` had no panic recovery

A panic anywhere in `Update` or `View` killed the entire program, **leaving the
terminal stuck in alt-screen** with no way back except killing the process from
another window.

That is the worst failure mode a TUI has, and layout edge cases on unusual
terminal sizes are exactly what cause them.

Added a `recover()` in `Run` that:

- writes the panic to **stderr**, not stdout — stdout is still on the
  alternate buffer and would swallow the message
- names the likely trigger so a bug report is actionable
- calls `prog.Quit()` so the terminal restores cleanly

---

## Error handling: already good, now covered

`userError` maps raw provider errors to sentences that name a next action —
`lf login`, `Check your connection`, `Switch model or use Auto (/models)`,
`Usage limit reached`. That mapping is good design and had **no tests**.

Two tests added:

- every category maps to a message containing the right next action
- a nil error still produces something printable, not an empty line

---

## Verification

| Check | Result |
|---|---|
| `go build ./...` | clean |
| `go vet ./...` | clean |
| `go test ./...` | **all 8 packages passing** |
| New audit tests | **13 passing** |
| Root typecheck | exit 0 |
| Root lint | 0 problems |

---

## What I did not do

I fixed the crash and layout-bug classes rather than redesigning the interface.

A visual redesign is a judgment call about how the product should look, and
doing it without you seeing the current output would mean guessing. The audit
suite now makes that redesign **safe** — a restyle cannot regress width,
height, determinism or multibyte handling, because the tests fail if it does.

If the layout still looks wrong to you after this, it is an aesthetic
question rather than a bug, and the right next step is for you to tell me what
specifically reads as broken.