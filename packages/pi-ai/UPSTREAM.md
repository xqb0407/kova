# UPSTREAM — Kova modifications over the vendored pi source

This package is vendored from earendil-works/pi `v1.12.0` at
`145f6b3a1f9239e82e587ad60a17290227ae1b55` (2026-12-25). This file tracks every local
change so a re-vendor can replay them, and so they can be turned into upstream PRs.

## How to re-vendor a newer upstream version

1. Export both the recorded upstream commit and the target tag/commit with
   `git -C <pi-checkout> archive <tag-or-commit> -- packages/ai` into separate temp dirs.
2. Three-way merge `src/`, `README.md`, and `CHANGELOG.md`, using the recorded upstream
   commit as the base and Kova's current files as the local side. Keep this `UPSTREAM.md`,
   `NOTICE.md`, `LICENSE`, and the Kova-written `package.json` (source exports).
3. Re-extract `src/providers/data/` from the **matching-version npm tarball**
   (`dist/providers/data/`, including `.manifest.json`) after verifying its integrity.
   These JSONs are gitignored upstream and not in git. The current code and model data
   both come from `1.12.0`; a checkout's HEAD can contain unreleased fixes with the same
   package version, so always pin the source commit explicitly. Verify every file against
   the manifest's SHA-256 before copying; the provider set did not change between 1.10.0
   and 1.12.0, so `src/models.generated.ts` needs no regeneration.
4. Compare the merged source against the target upstream tree and review every local
   difference, including changes not yet recorded below. Preserve the image capability
   and malformed-content guards; copying upstream over `src/` loses these changes.
   Upstream removed `src/providers/data-json.d.ts` in 1.12.0; Kova followed, and the
   `pi-harness` / sidecar tsconfigs still typecheck the JSON imports without it.
5. Update package versions and upstream runtime dependencies while keeping `workspace:*`
   links. Keep pi-schema, pi-telemetry, and pi-codemode aligned across the workspace,
   including automation-core. Update both `NOTICE.md` and `UPSTREAM.md`.
6. Run `bun install`, sidecar typecheck/tests, workspace typecheck, and
   `bun run build:sidecar` (includes binary smoke checks). Automation-core regression
   tests live in `packages/pi-harness/test/automation`, included in the sidecar suite;
   the automation-core package itself has no test files. Sidecar typechecking needs
   ES2023 library declarations for upstream's `Array.findLast` (Bun supports it).
   Restart the app to load the rebuilt worker.

## Kova changes (1.12.0 base)

### packages/pi-ai

1. **`src/utils/retry.ts`** — `NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN`: added
   Zhipu/Z.ai error code **1310** (weekly/monthly usage limit, sent as HTTP 429 with a
   reset timestamp) next to the existing 1308 entry, plus the Chinese reset-timing
   sentence (`使用上限`) as a message-shape fallback. Without it, Kova's provider-retry
   loop burns its full retry budget on a terminal quota error. Marked `// KOVA:`.
   *(Candidate for upstream PR — extends #11537 which only covered 1308.)*

2. **`src/utils/estimate.ts`** — `estimateTokens()` / `estimateMessageTokens()`: guard
   `block.text` / `block.thinking` / `block.name` with `typeof … === "string"` before
   reading `.length`. Rationale: a `{type:"text"}` block whose `text` was `undefined`
   serializes to JSON without the field (see `packages/pi-harness/src/sessions/transcript.ts`
   "内容块形状归一" comment); the unguarded `.length` threw a TypeError on every subsequent
   request and permanently poisoned the session. Marked `// KOVA:`.
   *(Candidate for upstream PR — upstream issue likely nonexistent yet.)*

3. **`src/api/anthropic-messages.ts`** — guard text and thinking values before calling
   `.trim()`, so malformed assistant blocks cannot crash request serialization. Signed
   thinking blocks retain the upstream replay behavior. Marked `// KOVA:`.

4. **`src/api/openai-completions.ts`** — text/thinking type predicates require string
   values before assistant or tool-result serialization; thinking and tool-result text
   checks also retain their defensive guards. Marked `// KOVA:`.

5. **`src/types.ts`, `src/api/transform-messages.ts`, `src/api/google-shared.ts`,
   `src/api/mistral-conversations.ts`, `src/api/openai-completions.ts`, and
   `src/api/openai-responses-shared.ts`** — `Model.supportsImage` has three states:
   `true` supports images, `false` explicitly rejects them, and `null` is unknown.
   An absent field falls back to `model.input`. `resolveImageCapability()` preserves
   images for unknown custom endpoints; explicitly unsupported images become stable,
   labeled text placeholders using `MEDIA_OMITTED_NOTE`, only in provider requests.
   The provider-specific tool-result conversions use the same capability check.

> The local changes span nine source files. Between the 1.10.0 and 1.12.0 vendor bases
> upstream changed three of them: `src/api/anthropic-messages.ts` (strict-tool rejection
> handling and the `schema_enforcement_failed` stop reason), `src/api/google-shared.ts`
> (the `requiresToolCallId(model)` signature and catalog-driven Gemini flags), and
> `src/utils/retry.ts` (`schema_enforcement_failed` added to the retryable patterns).
> Three-way merges were clean for retry and anthropic-messages; google-shared conflicted
> only on its import block, resolved by keeping both `resolveImageCapability` and the new
> `google-model-id.ts` imports. The other six files are unchanged upstream and carried
> over verbatim. Sidecar regression coverage includes
> `test/api/transform-images.test.ts`, `test/api/malformed-content.test.ts`, and
> `test/agent/agent-errors.test.ts`.

### packages/pi-agent-core

None yet.

## Upstream fixes Kova depends on (already in 1.6.0, for reference)

- Streaming tool-call arguments parsed incrementally (O(n²) CPU/memory fix, #9265)
- Anthropic tool schemas keep root `$defs` (#9557) and non-strict root `additionalProperties`
- OpenRouter output-limit margin (no more spurious context-overflow compaction, #10497)
- Zhipu usage-limit 1308 no longer retried as transient 429 (#11537)
- HTTP 413 treated as context overflow (#11016)
- Retry recognition widened (upstream_error / stream_read_error / HTTP2 stream failed);
  1.5.1+ also covers Node socket codes (`ECONNRESET`/`EPIPE`/`ETIMEDOUT`), "Connection
  closed.", and streams cut short after the reply began
- `StreamOptions.disableContinuation` and `cleanupSessionResources()`, required because
  1.5.1 turns Anthropic message threads on by default when `sessionId` is present
- Strict tool-limit rejections remembered per session; `strict: "prefer"` falls back
  instead of paying one 400 per turn
- `openai-completions` omits `tools: []` when the history has tool calls (vLLM ≥0.20 /
  LiteLLM 400); older LiteLLM-in-front-of-Anthropic needs
  `compat.requiresToolsWithToolHistory: true`
- 1.6.0: `developer` role only for `api.openai.com` by default (Groq/Qwen 400s, #10741);
  Anthropic message threads follow an `api.anthropic.com` baseUrl (#11987); Codex sends
  the system prompt as the leading `developer` item (#12273), thinking-level changes as
  `configuration_update` (#12269), honors `maxTokens`, and reconnects at the 60-minute
  WebSocket limit (#12124); Mistral strict tools are opt-in (#12148); both providers
  expose `openai_input_transformations` diagnostics for replayed reasoning items

## Upstream 1.12.0 notes

- Added `providers/preferred` (`PREFERRED_PROVIDER_IDS`, `isPreferredProvider()`,
  `compareProviders()`); Kova does not use it.
- Device-code login events carry the optional `verificationUriComplete`.
- Google AI Ultra sign-in errors say "Please sign in again" instead of naming pi's `/login`.

## Upstream 1.11.0 notes

- Claude Opus 5.6 / Sonnet 5.6: strict tools whose schema uses keywords outside JSON Schema
  are retried non-strict, and `schema_enforcement_failed` is now a retryable stop reason.
  `api/strict-tool-limits.ts` became `api/strict-tool-rejections.ts` (session-scoped memory
  widened beyond per-turn limit errors).
- Gemini: `thinkingConfig`, `requiresToolCallId` and `supportsStrictMode` now come from the
  model catalog's `compat` fields, with model-ID detection only as fallback. This is why
  code and model data must be re-vendored together.
- OAuth: `AuthInteraction.catchRedirect`, a `default` option for `select` prompts, `source`
  on store entries, Radius credentials/catalog bound to their issuing gateway, and a
  `product` option on the Radius provider. Kova has no Radius OAuth wiring (generic API-key
  login only), so these stay unused.
- `Models.checkAuth()` / `getAvailable()` no longer refresh an expired OAuth token (#11692).
  Kova checks auth through `getAuth()`; no behavior change expected.
- Added the classifier API registry; Kova does not use classifier models.
- The `User-Agent` client token is appended only for first-party (`*.pi.dev`) requests.
  Kova sends a custom UA (`KOVA_CLIENT_IDENTITY`), so requests are unchanged.
- Model data refreshed from the 1.12.0 npm tarball: 44 provider files, 181 models added,
  85 removed, 209 entries changed. Claude Opus/Sonnet 5.6, Gemini Helium and the Radius
  additions land automatically; OpenAI/Azure drop the `gpt-5`/`o3` families and z.ai drops
  several GLM ids, which rely on Kova's existing missing-model fallback.

## Upstream 1.10.0 notes

- Added the `claudeCodeToolNames` option: with an Anthropic OAuth token, tools keep their
  request names instead of Claude Code's (`read` instead of `Read`). Default stays renamed,
  so Kova's behavior is unchanged. Exposable per provider (`anthropicProvider(settings?)`,
  `anthropicMessagesApi(settings?)`) or per request; `AnthropicMessagesSettings` is exported.
  **Kova deliberately does not wire it yet**: `credentialStore` persists API keys only and
  there is no Anthropic OAuth login, so the option stays at the upstream default. Revisit
  when Claude Pro/Max OAuth login (equivalent to `pi`'s `/login anthropic`) is implemented.
- Added `gpt-6.3-astra` to the OpenAI and OpenAI Codex catalog entries; it rejects reasoning
  effort `none`/`minimal`, so thinking `off` is unavailable. Model data carries it to the
  same providers.
- Fixed Qwen Token Plan thinking toggles: `off` is no longer clamped to `low`, and
  toggle-only models are capped with `thinking_budget` instead of `reasoning_effort`.
- Model data refreshed from the 1.10.0 npm tarball: 19 provider files updated, no provider
  file added or removed, 33 models added and 41 removed. Radius now defaults to
  `deepseek-v4.1-flash` (the `balanced`/`cheap`/`precise` virtual models retired); the
  `gpt-6.3-astra` entries land in `openai`, `azure`, `openai-codex`, `opencode`,
  `openrouter`, and `vercel-ai-gateway`.
- `packages/agent` (pi-agent-core) has no source changes between 1.9.0 and 1.10.0.

## Upstream 1.9.0 notes

- Added the Google AI Ultra plan provider on a new `google-interactions` API. It is **not**
  in `builtinProviders()`: Google approves each app's OAuth client separately, so a host must
  register `googleAiUltraProvider({ clientId, clientSecret })` itself. Kova does not ship a
  Google client, so the provider stays out of `list_models` until one is configured.
- Added optional `Model.rank` / `Model.label` for demoting secondary entries and labeling
  where a model comes from; purely additive for Kova.
- Added `OAuthAuth.signedInLabel`; only the new provider sets it.
- Bedrock now rejects a custom (`options.fetch`) stream option with an error instead of
  silently ignoring it; Kova's harness therefore skips its retry-capture fetch wrapper for
  `bedrock-converse-stream` (`providerFetchForApi` in `packages/pi-harness/src/model/provider-retry.ts`),
  since the AWS SDK never called that wrapper in the first place.
- Retry recognition adds Google AI Ultra allowance/quota sentences (monthly allowance,
  model not included in the plan); kept alongside Kova's Zhipu 1310 patterns.
- `packages/ai/catalog/` is not vendored (Kova consumes generated model data only); the
  new `google-ai-ultra` catalog entry needs no local counterpart.
- Model data refreshed from the 1.9.0 npm tarball: new `google-ai-ultra.json` plus 23
  updated provider files.

## Upstream 1.8.0 notes

- Breaking: OpenRouter's chat-completions image API renamed `openrouter-images` →
  `openrouter-chat-images`; `openrouter-images` now targets OpenRouter's `/images` endpoint.
  Contained inside pi-ai (model data selects the API per model); Kova has no direct references.
- Retryable patterns widened (Bedrock throttling prefix, upstream SSE stream failed,
  Gemini MALFORMED_RESPONSE); OpenCode Go 48MiB body limit is now context overflow;
  URL-safe base64 Google thought signatures accepted; DeepSeek prompt placement and
  Groq strict-tool fixes; model data refreshed from the 1.8.0 npm tarball.
