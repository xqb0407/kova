# UPSTREAM — Kova modifications over the vendored pi source

This package is vendored from earendil-works/pi `v1.12.0` at
`145f6b3a1f9239e82e587ad60a17290227ae1b55` (2026-12-25). This file tracks every local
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

## Kova changes (1.12.0 base)

- 无。流中断自愈已收口到 `pi-harness`（`protocol/stream.ts` 置位 +
  `protocol/prompt-pipeline.ts` 的 `recoverStreamBreak` 重跑），不再改写
  `agent-loop.ts` 的 followUp 排空时序。

## Upstream 1.12.0 notes

- `packages/agent` source has no changes between v1.11.0 and v1.12.0; only the version bump
  (`pi-ai` / `pi-schema` → 1.12.0) and the CHANGELOG heading.

## Upstream 1.11.0 notes

- Added `AgentLoopConfig.missingToolError` (also on `Agent` and `runToolCall()` options):
  the error text for a call naming a tool the loop does not have. Kova keeps the upstream
  default text.
- `DEFAULT_AGENT_IDENTITY` now also sets `client: "pi-agent-core"`, appended to the
  `User-Agent` only for first-party (`*.pi.dev`) requests. Kova passes
  `KOVA_CLIENT_IDENTITY` on every Agent, so requests are unchanged.

## Upstream 1.10.0 notes

- `packages/agent` source has no changes between v1.9.0 and v1.10.0 (v1.9.1 included); only
  version bumps (`pi-ai` / `pi-schema` → 1.10.0) and the CHANGELOG headings.

## Upstream 1.9.0 notes

- `packages/agent` source has no changes between v1.8.0 and v1.9.0; only version bumps
  (`pi-ai` / `pi-schema` → 1.9.0) and the CHANGELOG heading.

## Upstream fixes Kova depends on (included in 1.7.0)

- `streamProxy()` splits only new chunks before reassembling a partial line, avoiding
  repeated full-line scans for large streaming events (#12224, added in 1.6.1).

- Aborted tool batches answer every tool call (#9986): without it the transcript keeps
  `tool_use` blocks with no `tool_result`, and the next request fails.
- `streamProxy()` forwards `disableContinuation`, which the sidecar's cache warmer needs
  so replays do not consume Anthropic message-thread state.
