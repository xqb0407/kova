---
name: computer-use
description: Use only when the user explicitly asks to look at or operate a native desktop app window on their machine. Load before computer_* tools. Not for web pages (use Browser Use) or files (use read).
---

# Built-in computer control

This skill covers Kova's computer control tools (`computer_*`). They can
capture one window of the user's machine into the panel they can see, and —
with permission — drive its mouse and keyboard.

## When to use

Load this skill only when the user explicitly asks to look at or operate a
native app window:

- The user asks to see what is in a specific desktop app window ("看一下我的
  XX 窗口") or to watch it while you work.
- The user asks you to click, type, or navigate inside a native app's UI
  ("帮我在 XX 里点…", "把 XX 里的设置改掉").
- The task cannot be done any other way and the user agreed to use the window.

## When not to use

- Anything inside a web page → `browser_*` (Browser Use), even if the browser
  window itself is a desktop window.
- Reading or writing files → `read` / `edit`.
- The task merely mentions an app, a file in one, or "the desktop" — mention
  is not consent. If the request can be done with `read` / `edit` / `bash` /
  `browser_*`, do it there and do not load this skill.
- Never load it proactively "to understand the user's screen", to explore, or
  to demonstrate.

## Prerequisites (all in 设置 → 智能体 → 电脑控制)

- 电脑控制 (master switch): off → the tools are not in your tool list at all.
- 允许前台控制: off → `computer_act` returns a notice instead of acting; the
  user must turn it on for real input. Do not retry around it.
- 允许看图: off → `computer_observe` returns text only; do not guess what the
  window shows.

If a tool result says computer control is disabled, tell the user where the
switch is and stop. Do not look for other automation tools as a workaround.

## Tool surface

- `computer_windows`: list capturable windows (title + `rootId`).
- `computer_observe`: capture one frame of a window. The result reports the
  frame pixel size — click coordinates live in exactly that pixel space.
- `computer_act`: click / typeText / keypress / scroll. Pass the
  `frameWidth`/`frameHeight` from the observe result you are acting on.

## Core workflow

1. `computer_windows` to find the window; pick by exact title, do not guess.
2. `computer_observe` that window. Read the frame from the result.
3. `computer_act` with coordinates from **that** frame. The gate rejects
   coordinates whose frame size does not match the last observe — re-observe
   instead of reusing an old frame after the window changed.
4. Observe again to verify. A success receipt is not proof the UI changed.
5. One action per call unless the steps in between need no observation.

## Safety

- `computer_act` moves the user's real pointer and brings the window to the
  front. Every call is shown in the panel and written to the audit log.
- Confirm with the user before irreversible actions: sending messages,
  deleting data, purchases, submitting forms.
- Do not use AppleScript / osascript / PowerShell SendKeys or any other UI
  automation to bypass a refused action; if access is refused, report it.
- Screenshots may show the user's private data. Describe only what the task
  needs; do not echo unrelated on-screen content.
