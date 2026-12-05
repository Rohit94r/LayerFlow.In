# ADR 0001: Coding harness

Status: Accepted, 2026-12-05. PRODUCT-V1 §7 asks for exactly one engine and an ADR.

## Decision

Keep the Go `lf` agent loop (`terminal/internal/agent`, `terminal/internal/tools`) as the only coding harness. Do not add an OpenCode SDK harness in V1.

## What was and was not done

The time-boxed comparison PRODUCT-V1 §7 requires (Go loop vs the OpenCode SDK, same model, fixtures, budget and permissions) was **NOT RUN**. This decision is made on the engineering reasons below, not on benchmark evidence. No parity or superiority claim is made either way.

## Why

- One engine, already shipped as the default `lf`. The permission, confinement, checkpoint, audit and sync behaviours are implemented and tested in it (`terminal/internal/tools/*_test.go`, `terminal/internal/checkpoints`, `terminal/cmd/lf/audit_test.go`).
- V1 safety rules (approvals, destructive-command gating, test-weakening guard, project-root confinement) live in our code. Another harness would need each re-implemented or re-audited.
- Project sync, tasks and the gateway are built around our session and event format; the harness is replaceable behind them (PRODUCT-V1 §7 requires that independence).
- A second harness doubles the test and release surface for a small team.
- Licence and release-size questions for the SDK are unanswered, so adopting it now would add unknowns.

## Consequences

- We own loop quality: tool-call handling, compaction, repair loop. Quality against real models is unmeasured until `AUDIT/AI-BENCHMARK.md` is run.
- `tools/bench` uses its own minimal loop, so its numbers do not measure the `lf` loop. Closing that gap is part of the revisit.

## Revisit when

- The paid benchmark shows the `lf` loop clearly below the quality threshold and the model is not the cause.
- The comparison is run (same model, fixtures, budget, permissions) and a supported OpenCode SDK shows better pass rate or cost per success on the 15 tasks.
- Maintaining the loop (provider quirks, new tool formats) costs more than integrating an SDK.
- The SDK's licence, release size and event capture are confirmed acceptable.

Any switch needs parity on approvals, confinement, undo and sync before the Go loop is retired.
