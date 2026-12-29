# Contributing

MonoCode is early and I’m the only maintainer, so small and focused lands much faster than large and ambitious. Past that, the door is open - bug reports and fixes are genuinely welcome.

Please don’t open PRs that add a new provider right now. The existing harnesses still need to agree on a few patterns, and a new adapter would copy whatever is there today. See [New providers](#new-providers).

## PR policy after the Native cutover

The Rust + GPUI app is the production desktop. The React/Tauri desktop was
retired; the remote host runtime still builds from this repository.

- Bug fixes, security fixes, documentation improvements, and changes to the shared `crates/` core or the host runtime are welcome on `main`.
- Target GPUI contributions at `main`. See [the native guide](docs/native/README.md) for setup and checks.

Before starting a larger change, open an issue so we can agree on the scope and target branch and avoid duplicated work. Existing PRs will be reviewed individually.

## Get it running

You need Node.js 20+, a current stable Rust toolchain, and at least one provider CLI installed and logged in. See [provider setup](docs/providers.md) for installation and login instructions.

macOS, Linux, and Windows are supported targets. See [building from source](docs/building.md) for platform prerequisites and packaging commands.

```bash
npm install
npm run native:dev
```

## Where things live

- `crates/monocode-core/` - provider transports, persistence, accounts, git/files, remote connections and shared services
- `crates/monocode-gpui/` - the native desktop UI: shell, composer, transcript, editor, settings
- `crates/monocode-cli/` - release binary entry points
- `crates/mobile-link/` - phone pairing relay and signing
- `host/` - the remote host runtime (TypeScript, bundled with esbuild)
- `src/` - frozen shared TypeScript library used by `host/`; the retired desktop UI in it is never bundled or shipped
- `packaging/` - icons and platform signing assets

`src/integrations/harness/` is the most useful place to start if you want to fix something real. Each folder under `providers/` has an adapter (`claudeAdapter.ts`) that implements the shared `HarnessAdapter` lifecycle from `core/registry.ts`, and a protocol module (`claudeProtocol.ts`) that translates the CLI’s output into MonoCode’s own event types. The protocol modules are pure functions with unit tests beside them, so you can fix a Codex parsing bug with only Claude Code installed. That’s for the providers we already ship - please don’t add a new one yet.

## Native development

Native work lives in `crates/monocode-core` and `crates/monocode-gpui`, with an
independent Cargo workspace and lockfile. Use `npm run native:dev` to develop,
`npm run native:build` to package an optimized build, and
`npm run native:check` for its checks. See the
[native guide](docs/native/README.md) and [architecture](docs/native/migration.md).

## Before you push

```bash
npm run native:check
cargo check --workspace --all-targets
npm run test:host
```

That runs what CI runs: the native script tests, Rust formatting, strict Clippy and native tests, the root Rust workspace (core + mobile-link), and the host runtime tests. If it’s green locally it should be green on GitHub.

## New providers

I’m pausing new harnesses until the current ones share the same patterns - session lifecycle, catalog probes, usage, approvals, and how slash commands and skills are wired. A PR that adds another provider will be closed for now, even if the work is good. Fixes, tests, and protocol bugs on Claude, Codex, Cursor, Grok, OpenCode, Antigravity, Pi, omp, fx, Hermes Agent, and Devin are still the best kind of contribution.

When the pause lifts, this section goes away.

## Pull requests

Keep a PR to one thing, and say what changed and why. The [PR template](.github/pull_request_template.md) covers the rest. If it changes the UI, a before/after screenshot helps a lot.

For anything that moves product direction - a new surface, new provider behavior, a refactor that changes the shape of the app - open an issue first. That’s not gatekeeping, I’d just rather you hear “I’m already halfway through that” before you write it than after. New providers are the exception: don’t send the adapter, even from an issue, until the pause above is gone.

I might close a PR, ask you to shrink it, or end up implementing the idea differently. That’s a call about scope and timing, not about you or the quality of your work.

Be kind: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Security reports: [SECURITY.md](SECURITY.md).
