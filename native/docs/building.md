# Build from source

MonoCode Native (Rust + GPUI) is the desktop app; it supports macOS, Linux, and
Windows. You need Node.js 22+ and a current stable Rust toolchain. Install and
sign in to at least one agent CLI using [provider setup](providers.md).

The former React/Tauri desktop has been retired: there is no `npm run tauri`
or web build anymore. `src/` remains as the shared TypeScript library for the
remote host runtime in `host/` (harness providers, session model, connection
protocol); its UI code is frozen and no longer built or shipped.

## Platform prerequisites

On Linux, install the native build dependencies (GL/X11/GTK stack, no WebView):

```bash
node scripts/native-dependencies.mjs print            # Debian/Ubuntu
node scripts/native-dependencies.mjs print --fedora   # Fedora / Enterprise Linux
```

On Windows, use the `stable-x86_64-pc-windows-msvc` toolchain.

## Run locally

Native commands do not need npm dependencies installed.

```bash
npm run native:dev     # launch with a separate development database
npm run native:build   # create an optimized app using installed MonoCode data
npm run native:check   # run native checks
```

Type `r` then Enter in the development terminal to rebuild and restart. There is
no hot reload or automatic rebuild on save. Ctrl+C stops the runner and app.

The build command does not launch the app. On macOS, open the result with:

```sh
open "crates/monocode-gpui/target/release/Monocode Native.app"
```

On Linux the build emits `monocode-native` (plus a `.desktop` entry) under
`crates/monocode-gpui/target/release/`; on Windows it emits
`monocode-native.exe`. See [Linux installation](install.md) for runtime
dependencies and package instructions.

The release app reads and writes your installed MonoCode data. macOS builds are
locally signed, without notarization or automatic updates.

## Packaging and releases

- `node scripts/package-native.mjs` produces the macOS `.app`/dmg and the
  Windows NSIS installer (it requires a Developer ID identity for the macOS
  path; `scripts/bundle-native-macos.sh` is the ad-hoc-signed fallback).
- The [native release workflow](../.github/workflows/native-release.yml)
  publishes tagged previews (`native-v*`); the fork's
  [fork-build workflow](../.github/workflows/fork-build.yml) builds unsigned
  artifacts for Windows and macOS.
- Artifacts are signed with `npx tauri signer` (minisign), which is why
  `@tauri-apps/cli` remains a devDependency — it is only a signing tool now.
- Packaging assets (icons, `Assets.car`, `Entitlements.plist`, `AppIcon.icon`)
  live in [`packaging/`](../packaging/).

Read [CONTRIBUTING.md](../CONTRIBUTING.md) for contribution guidelines and
checks. The experimental remote host has its own
[build and packaging instructions](remote-access.md#release-packaging).

## Upstream sync note

When merging upstream commits that touch the retired React/Tauri stack
(`src-tauri/`, the web build, updater feed), drop those parts; keep changes to
`crates/`, `host/`, `mobile/` and the shared `src/` TypeScript library.
