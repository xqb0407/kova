# UPSTREAM — Kova modifications over the vendored pi source

This package is vendored from earendil-works/pi `v1.8.0` at
`867444aa64f64a5dd69efe74a620530fa5fd37ea` (2026-12-03). This file tracks every local
change so a re-vendor can replay them, and so they can be turned into upstream PRs.

## How to re-vendor a newer upstream version

1. Export the recorded upstream commit and the target tag/commit with
   `git -C <pi-checkout> archive <tag-or-commit> -- packages/agent` into separate temp dirs.
2. Three-way merge `src/`, `README.md`, and `CHANGELOG.md` against the recorded base.
   Keep this `UPSTREAM.md`, `NOTICE.md`, `LICENSE`, and the Kova-written `package.json`
   (source exports and the `workspace:*` pi-ai dependency).
3. Review the resulting diff against the target upstream tree for every local change,
   including changes not yet recorded here.
4. Align versions and pi-schema with the pi-ai upgrade, update the tag/commit in both
   tracking documents, run `bun install`, sidecar typecheck/tests, workspace typecheck,
   and `bun run build:sidecar`. Automation-core tests are under the sidecar's
   `test/automation` directory and included in its test suite.

## Kova changes (1.8.0 base)

- `agent-loop.ts`（1.7.0 引入，1.8.0 上游未改 `src/`，原样保留）: after an assistant response with `stopReason: "error"`, drain
  `getFollowUpMessages()` before emitting `agent_end` and ending the run. Kova's
  turn_end listener queues an auto-continue message to self-heal retryable provider
  stream breaks (including incomplete write tool calls cut off by upstream timeouts).
  The previous early return discarded that queued message; aborted turns keep the
  old behaviour and return immediately.

## Upstream fixes Kova depends on (included in 1.7.0)

- `streamProxy()` splits only new chunks before reassembling a partial line, avoiding
  repeated full-line scans for large streaming events (#12224, added in 1.6.1).

- Aborted tool batches answer every tool call (#9986): without it the transcript keeps
  `tool_use` blocks with no `tool_result`, and the next request fails.
- `streamProxy()` forwards `disableContinuation`, which the sidecar's cache warmer needs
  so replays do not consume Anthropic message-thread state.
