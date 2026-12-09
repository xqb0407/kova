---
name: web-gui-tester
description: Use when the user asks to test a web page or frontend in a real GUI, reproduce a UI bug, or verify interaction and layout. Load control-browser first for the browser_* tool rules.
---

# Web UI testing

Use this skill when the user wants a web page or frontend checked through real
user interactions: clicking, typing, scrolling, navigating, and observing the
resulting UI.

Load the `control-browser` skill first. It defines how to navigate, read the
page, target elements, wait, and handle dialogs with Kova's `browser_*` tools.
If this skill and the browser tooling rules disagree, the browser tooling
rules win.

## What this skill adds

`control-browser` explains *how* to drive the browser. This skill explains
*how to test*: what to check, how to separate setup from verification, what
counts as evidence, and how to report results.

## Test plan

If the user supplied exact steps and expected results, run them directly.

If the user supplied a feature description or bug report, define the objective
and the pass/fail criteria before acting. Do not ask for confirmation unless
the page needs credentials or the test writes real data.

If the user only supplied a URL, first inspect the page to identify its main
flows, then pick test points:

- Main path: the primary user goal (submit, search, save, navigate).
- Feedback: loading, success, failure, disabled, empty and error states.
- Input boundaries: empty, long, special characters, duplicate submission.
- Layout: overflow, overlap, truncation, alignment, responsive behavior.

Start with the main path. State the plan briefly; the user can interrupt.

## Setup versus verification

Before verification starts, it is acceptable to prepare the environment:
start dev servers, seed test data, prepare test accounts, or set up login
state through supported tooling.

Once verification begins, keep the two phases separate:

- Do not use setup steps to pre-trigger the behavior under test.
- Do not jump back to setup to hide a failure. If the environment is broken,
  mark the test point invalid, repair the environment, and rerun the point
  from the beginning.
- Record what was preconfigured so the report distinguishes it from behavior
  produced by the test itself.

## Execution

For each test point:

1. Observe the starting state (page snapshot and/or screenshot).
2. Perform one visible user action.
3. Observe the result. Wait for a concrete element/state when possible; use a
   fixed delay only as a fallback.
4. Decide pass/fail and record the evidence.

Keep these boundaries:

- Locate elements only from observed page facts; never guess labels,
  selectors, or URLs.
- Do not inject JavaScript that changes state, dispatches events, or calls
  page APIs to bypass the UI.
- Do not rewrite URLs, force clicks, use keyboard escape hatches, refresh,
  go back, or resize the viewport to escape a failed interaction.
- If an action fails, re-observe first. Then classify it as a page bug, a
  genuinely missing element, or a locator that needs rebuilding.
- If the runtime does not support an operation (for example file upload),
  report it as unsupported and skip it. Never fake success.
- Ask before actions with real-world side effects: payment, order placement,
  deletion, sending messages, or logging in with real credentials.

## Evidence

A conclusion needs evidence that was actually observed:

- Read the page state from the tooling's structured output (snapshot,
  accessibility tree, element state, URL/title) rather than guessing.
- View screenshots when the test point concerns rendering, layout, visual
  feedback, or anything the DOM cannot describe. Capturing a screenshot
  without viewing it is not evidence.
- For transient states (toasts, tooltips, loading indicators), take a
  before/after screenshot around the action.
- When the tooling exposes an artifact path, reference the real path. When it
  only returns an image, use that image and state that no persistent path was
  exposed.
- If console or network error data is available read-only, include error-level
  entries in the report; otherwise report visible error evidence and say that
  console data was not available.

## Report

Report:

- Test points that passed.
- Failures with reproduction steps and screenshot evidence.
- Test points that were blocked, and why.
- Error logs or visible page errors, when available.

Every test point should reference the screenshot evidence that was viewed.
Follow the user's requested format or language; otherwise produce an
interleaved Markdown report with text and images.
