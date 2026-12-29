# Installation

Monocode Native is the desktop app. Grab the installer for your platform from
[GitHub Releases](https://github.com/xqb0407/monocode/releases/latest), or build
[from source](building.md). Install and sign in to at least one
[supported provider](providers.md) before starting a session.

## macOS

Download the `.dmg` (Apple Silicon), open it, and drag **Monocode Native** to
Applications. The app also exists as a separate bundle ID from the retired
MonoCode desktop, so both can coexist during the transition.

## Windows

Download the `.exe` (NSIS) installer and run it. WebView2 ships with Windows 11;
on older builds the installer will prompt for the evergreen runtime.

## Linux

Native Linux packaging is not published yet — the preview ships as a standalone
executable built from source. See
[building from source](building.md) for the prerequisites (D-Bus headers,
pkg-config) and `npm run native:build`; the binary lands under
`crates/monocode-gpui/target/release/`.

## Updates

macOS and Windows installers cut from this repository are currently unsigned
preview builds; update by downloading the newer installer from
[GitHub Releases](https://github.com/xqb0407/monocode/releases/latest).

Return to the [README](../README.md).
