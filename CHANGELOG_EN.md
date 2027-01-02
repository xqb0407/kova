# Changelog

This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and version numbers follow [SemVer](https://semver.org/). Starting with `v1.2.0`
the project is on a formal release track; earlier `v1.1.x-preview` iterations
are recorded in git tags and GitHub Releases.

Release process: [docs/versioning.md](docs/versioning.md).

## [1.3.13] - 2027-01-02

### Added

- Independent goal completion verification: `goal_complete` now runs a separate
  tool-less verifier, unsatisfied results come back with a nextAction and
  continue the run, and failures or malformed JSON are fail-open with an
  explicit record; new `goal_verification` transcript rows, an acceptance
  divider in the desktop timeline, and a verification history popover; forks
  inherit the goal snapshot and verification timeline (running goals degrade to
  paused, awaiting-confirmation goals keep their clock stopped)
- Remote gateway listen port can be random or fixed: random by default so dev
  and release builds can run side by side, fixed (8787 by default) to keep a
  memorable address for firewalls and tunnels. Changing the port while the
  gateway runs restarts it and reconnects tunnels automatically
- Text annotations with an empty body can queue or steer into a running turn;
  consecutive tool calls such as parallel image generation are grouped back
  into one work block, and generated images move into the "generate image" tool
  row's expanded area
- Remote access docs now cover listen ports, QR-code precedence, and tunnel
  origin relay

### Changed

- Stronger completion discipline: the system prompt adds wrap-up rules (do not
  hand back an unfinished task, do not keep asking) plus a long-session summary
  fallback; mid-turn compaction summaries now carry continue instructions
- Hidden system injections (goal continuation and friends) share one gate:
  projection / transcripts / search / ACP / forks / snapshots use the same
  check, so they no longer leak into user bubbles
- Artifact cards and tool-row action bars follow the checkpoint card design
  (collapsed by default, more-actions menu); folding no longer replays entrance
  animations

### Fixed

- macOS in-app update failing silently: after the handoff the app no longer
  force-quits after a fixed 1s, and instead waits for Squirrel to fetch,
  unarchive, and verify the package (native `update-downloaded`) before
  quitting, reporting a timeout instead of quitting blind. This broke all
  macOS in-app updates from 1.3.9 through 1.3.12
- Fixed injected bubbles leaking into user messages, duplicated checkpoint
  cards, and duplicated optimistic bubbles under tail-window paging
- Fixed goal-mode edge cases: zombie followUp continuations, `goal_clear`
  aborting an in-flight turn, repeated-loop / stall / evidence decisions, and a
  race where `agent_end` closed the run before the finish snapshot refreshed

## [1.3.12] - 2027-01-01

### Added

- First-token wait (TTFT) tracking: LLM trace spans record time to first token,
  the context panel shows average TTFT, and output speed is reported as pure
  generation speed with the wait excluded; the tooltip states which basis is used
- Review targets in the review panel: project / branch / worktree targets plus a
  findings store, with the changes, ownership, and attachments panels aggregating
  per target
- Reworked change summary and deliverable preview cards: checkpoint and artifact
  cards merged into one summary card listing only the files this turn owns, with
  the same card and undo path for non-git directories; deliverable previews now
  cover Markdown links, bare paths, file-citation directives, and localhost URLs
- Activity view regrouped: priority, pinned, and scheduled sections by default,
  recent sessions limited to the last 3 days (search stays unbounded), and both
  priority and date groups collapsible
- MCP tool search now tokenizes and scores queries, supports
  `select:<server__tool>` to pick a tool outright, and distinguishes "not found"
  from "ambiguous name" with the list of connected servers
- Browser device mode rasterizes by display scale and screen DPR so scaled-down
  pages stay sharp; the element picker moved from the secondary menu into the
  address bar

### Changed

- Pure tool execution moved to a utilityProcess tool host
  (`KOVA_TOOL_HOST=auto|utility|inproc`) that idles down and keeps cross-turn
  background tasks; main-process hot paths optimized (async rate-limited git
  search, SQLite WAL and common-query indexes, immutable static caching and V8
  code cache)
- Concurrency and rendering performance: incremental transcript scanning with an
  async append queue, tail-window snapshot paging, and prefix trimming for
  unwatched message updates; virtual scrolling for long lists, throttled
  streaming projection, and a shared 1s clock for running timers
- Turn folding now uses a CSS transition with a ResizeObserver, so panels no
  longer jump or flash when folded and expanded; nested thinking blocks and tool
  groups remember their state
- Knowledge prompt rewritten as trigger-based guidance (kb section 960 → 468
  chars); removed the tool profile setting (`pi.toolProfile`) so tool registration
  depends only on session / mode / project / skill conditions
- Panel dividers are visible by default; the file preview header now aligns with
  the file tree header

### Fixed

- Tool failure detection unified around the isError tri-state (text fallback only
  when it is missing): bash failures carry a structured isError, successful diffs
  containing `[exit code: 1]` are no longer flagged as failures, approval
  rejections no longer show a green check, and subagent activity reads the event's
  own isError
- Read-state truncation is distinguished from "never read" and persisted:
  truncated full reads no longer evict a usable view, writes are allowed after
  worker recycling, app restart, or ACP reconnects, and externally modified files
  still require a fresh read
- Browser parallel-guest isolation and tabId targeting: emulation is applied per
  target webview, tool ownership is stack-based, and unknown tabIds fall back with
  a note for a single tab or fail fast with the valid ids for multiple tabs
- Fixed the composer jumping up and back when the process panel collapses during
  streaming; the new-chat seat animation is capped so it no longer replays after
  dev HMR
- Fixed single-file snapshot rollbacks leaving the card expanded, and
  multi-segment runs losing earlier deliverables when ownership was merged by
  turnIds; partial rollbacks are now reported as partial

## [1.3.11] - 2026-12-28

### Added

- Sidebar Activity view and backend-synced unread state: filter active sessions by priority, pinned, and scheduled; unread state is persisted across restarts and devices
- Global search is now a centered modal dialog with all scope tabs and quick actions preserved
- Custom Cloudflare domain tunnels (named tunnels): bind a fixed domain with encrypted token storage and auto-restore; origin relay follows gateway port changes
- Side chats support rename, archive/restore, permanent delete, and pin; remote gateway and quick tunnel enabled state persist and auto-restore on launch

### Changed

- Upgraded vendored pi to 1.12.0; extracted Thread / Composer reuse boundaries with capability presets and input slots

### Fixed

- Fixed bell squeezing and unread badge distortion at narrow sidebar widths
- Fixed code comments and text annotations missing from the prompt queue bar; multiple pure comments now expand in full
- Fixed various UI details in side chats, checkpoints, and permission selectors

## [1.3.10] - 2026-12-22

### Added

- Agent Teams (Beta): a complete parallel development team loop — the
  `team` tool with full actions (delegate / spawn / wait / message / pause /
  resume / retry / stop / accept / merge / summary / done), each member in
  its own managed worktree and session, task dependency `dependsOn` gating,
  lifecycle reconciliation (completion / interruption / failure / stop sync
  task status), orphan worktree and session cleanup; desktop team panel with
  a lead card, indented member tree, task board (pending / in progress /
  completed groups), acceptance and merge bar, and a read-only pending
  approval banner; compact team cards in the chat stream; `/team` entry;
  after done the session returns to Agent mode for project checks
- Team collaboration enhancements and GA wrap-up: shared blackboard, worker
  auto-claim, peer messages, conflict policy, automatic PR, automatic
  worktree/snapshot cleanup and non-Git copy isolation; the team panel adds
  inline approvals, member bubble chips, blackboard/member message composers,
  rolling numbers and connection glow; hardened settle/urgent steer requestId
  correlation, host-session workspace binding lookup, copy symlink safety and
  rollback, and stale approval semantics for cold sessions, with multi-agent
  injection boundary docs and a real Electron team UI E2E
- Status capsules above the composer: the Progress / Background Tasks /
  Subagents sections of Quick View move into capsules above the composer —
  Progress stays separate while Background Tasks and Subagents merge into a
  Running / Finished capsule (first-level menu + secondary flyout, with
  groups that have running items expanded by default); the goal-mode running
  state folds into the Goal capsule (stop reason in the label + full text,
  counters and actions in the popover), the idle goal state becomes a
  "Goal · Not started" capsule + a single Goal config dialog, the pending
  acceptance-criteria bar stays, and the standalone Plan tab merges into the
  activity panel; history is rebuilt from the message stream after restart
- Consecutive subagent delegations collapse: adjacent Task calls separated
  only by reasoning/blank text join the same delegation group, while
  non-empty text, other tools and images remain boundaries; subagent panel
  avatars/layout plus delegation cards and tool rows get interaction polish
- Resource page: storage category map with one-click cleanup, visualized by
  category (transcripts / artifacts / checkpoints / caches) with per-category
  cleanup
- In-app upgrade now supports resume from breakpoint and automatic retry:
  interrupted downloads continue from where they left off, network jitter
  triggers automatic retry instead of restarting from scratch
- Theme wallpaper can be assigned per region (chat / sidebar / pages) with a
  preview, JSON schema and first-frame cache
- Connector marketplace grouped by category; management page width aligned
  with the main view
- Settings: subagent / skill / MCP scope tabbed with list interaction
  improvements
- Subagent avatar selector single-row album scroll with compact layout;
  inbox subagent rows use Aora avatars with status mapping

### Changed

- Status capsule performance and data flow: sidecar `data-todo` /
  `data-subagentDelegation` events now carry `sessionId`, fixing broken live
  refreshes, with an inflight mapping fallback at the desktop interceptor;
  `subagent-runs` gains a per-session ownership index, stable snapshots and an
  LRU cache, fixing two root causes of React Maximum update depth exceeded;
  long popover lists are virtualized (1500 entries render about 21 visible
  rows) with an end-of-turn history backfill; capsules sit just above the queue
  bar so the composer cluster stays connected
- Theme derivation: `--field` fixes invisible input backgrounds in light
  themes; chromatic accents pick contrast text so light-theme buttons are
  white again; non-transparent windows keep the base theme color where no
  wallpaper is painted
- Edits/writes now write atomically (temp file + rename, unified across local
  and SSH remote; falls back to in-place writes for non-regular files and
  multiply-linked files), and dangling symlinks are checked against their
  `readlink` target for escapes; Bash read parsing fixes backslash semantics
  inside double quotes (`$`, backticks, double quotes and backslashes escape;
  Windows paths keep literal backslashes)
- Reasoning bodies reserve the scrollbar gutter (`scrollbar-gutter: stable`)
  so expanding past max-h-64 no longer shifts text horizontally

### Fixed

- Automations title input focus hint changed to underline
- Sidebar no longer shows empty project cards named after deleted worktree
  directories (migration skip + startup sweep + removal-time cleanup)
- Fixed the blank Electron window on cold start: showing the window now waits
  for `ready-to-show` instead of `dom-ready` / `did-finish-load`, so the first
  frame is painted before reveal and Windows non-transparent windows no longer
  flash white
- Pure browser (Next dev / dev-preview) `pi_request` no longer waits 15 s
  for a timeout; it fails immediately with a clear error
- `lib/i18n.tsx` shadowing `lib/i18n/index.ts` caused project-wide
  typecheck / test hangs — moved to `locale-provider.tsx` and updated refs
- Editing/writing an existing file requires a current read state again: inspect
  it via `read` or a conservatively recognized single-file Bash read
  (`cat`/`head`/`tail`/`sed -n`/`grep`, auto-backfilled on success); if the
  file changed since, read it again; truncated or partial reads do not count
  as a complete read
- Fixed re-reading the same file after edit/write wrongly returning a Wasted
  call: only complete, untruncated `read` views are deduplicated; partial or
  truncated reads and reads after writes return content normally
- Trace panel now shows the open turn and tool spans while a turn is still
  running instead of waiting for the turn to finish, and its empty state
  distinguishes load failures, an in-flight run, and no runs yet
- Fixed dragging in-page icons such as subagent/team avatars wrongly triggering
  the full-window file upload overlay (in-page drags are distinguished from
  external file drops, and avatars no longer start native drags)
- The background capsule above the composer now shows only the first-level
  groups by default; clicking a group opens its secondary panel
- Checkpoint card per-file Open is now a split button: the main button opens the
  file in the right panel while the chevron opens the menu (Open with / Copy
  relative path); legacy records without an ownership list or settled snapshot
  keep only the header stats and no longer render an empty expandable panel
- Fixed two right-panel diff rendering issues: horizontal scrolling no longer
  lets code pass under the transparent sticky line-number column and overlap
  it, and the inline comment editor now uses the same translucent selection
  tint as the selected line instead of a solid bright blue block

## [1.3.8] - 2026-12-19

### Added

- Computer control (Beta) is now a complete loop: a settings switch and a
  Computer panel, with `computer_windows` / `computer_observe` /
  `computer_act` for window listing, single-frame observation and
  click/type/key/scroll; `act` asks for approval every time and writes an
  audit log, coordinates are bound to the observed frame size, and turning
  the master switch off hides the entry and closes open tabs
- Computer tools now sit behind a built-in `computer-use` skill gate: while
  the skill is active but has not been loaded with `use_skill` in the
  thread, `computer_*` is not exposed, so merely mentioning an app no longer
  opens a capture; missing, disabled or shadowed skills fall back to the old
  behavior; the black-screen window before the first frame shows a boot
  self-test sequence
- `run_code` supports PTC pending MCP namespaces: `expose: "direct"` servers
  that have not connected yet on a first session or reconnect are listed as
  pending under `mcp__<server>`; scripts can call them directly and the
  bridge waits up to 60 seconds for the handshake, while the tool table
  snapshot and prompt cache stay unchanged and discovery marks connecting
  servers
- Creating a worktree now creates a `kova/<slug>` task branch with a
  matching directory and numeric suffixes on collisions; "Create branch"
  renames the task branch, and a deleted branch or detached HEAD is rebuilt
  automatically
- Threads can be dragged across list sections: pinned, tasks and projects
  share one drag controller, and global threads without a cwd can be dropped
  on a project header to move them; remote projects and worktree sessions
  reject drops per the backend limits
- Chat numbers use odometer digit rolls: seconds and "N results" roll in
  place, file tool rows become chips, and new steps in the live group fade
  in with a small rise; reduced motion falls back to static text
- Terminal quick-command icons can search the full Lucide set: the common
  set is imported statically while the full set loads on demand, and the
  picker pages 64 icons at a time as you scroll
- Non-git workspaces get artifact cards from per-turn file deltas, and
  deliverables not owned by the checkpoint are merged in; the internal
  `.kova` directory is excluded so `runtime.json` is no longer treated as an
  artifact
- Short `bash` yields move to the background automatically: local commands
  wait 15 seconds by default before backgrounding without killing the
  process, `task_output` accepts `waitMs`, and background tasks no longer
  use the user's queue slots
- Upstream pi synced to 1.10.0: GPT-6.3 Astra reaches `openai` /
  `openai-codex`, the Qwen Token Plan thinking toggle is fixed, and the
  `radius` default model becomes `deepseek-v4.1-flash`

### Changed

- Artifact cards now contain deliverables only and leave source edits to
  checkpoint cards; engineering config files are excluded from deliverable
  types, and the message-flow fallback still applies when the ownership
  manifest has no deliverables
- Built-in managed skills are read-only: edit/delete are hidden, the toggle
  is disabled, and bulk toggles skip them
- Migrated the Monocode layout theme and trimmed the built-in presets; dark
  window material switches to flat layering, settings highlights use a
  foreground veil, `sm` buttons are 32px tall, titlebar combo buttons share
  the ButtonGroup form, and icon-button hover uses a foreground veil
- Badge icons render proportionally to their container, and the workspace
  icon picker aligns Bootstrap and Lucide glyph ratios and stroke weights
- Chat details: user message timestamps show on hover, image caption rows
  are removed, the code block body returns to 0.875rem, the fold throttle
  window extends to 560ms, and work-block header counts use rolling digits
- Long-session rendering cost is reduced: message windows mount on demand,
  streaming text uses rAF frame throttling, reasoning previews are clipped
  and pinned to the tail, and the answer surface is no longer remounted at
  turn end
- The terminal shows a single plus button when there are no quick commands;
  the file viewer's quote button gains a label; tag editing supports
  consecutive adds and backspace-delete on empty input; sticky note toolbars
  follow the window material and placeholders stay hidden during IME
  composition
- Dropdown menus cap their width and truncate long content instead of
  filling the panel
- IM sessions unarchive when new messages arrive and no longer disappear
  from the sidebar

### Fixed

- The computer control switch could never persist: `kv_set` over
  `host_query` can now write `pi.computer`, while direct renderer writes are
  still guarded
- Capture now draws to the panel canvas with device-pixel resampling, fixing
  blurry Retina output, missing redraws after layout changes and late frames
  reattaching; the window picker gains search, keyboard navigation and a
  count
- Closing the DevTools window clears the developer mode flag so it does not
  reopen on the next launch
- Non-git primary directories no longer produce empty checkpoint cards,
  while per-file rollback for extra roots (project virtual directories) is
  preserved
- The composer now slides straight to the bottom after sending in a new chat
  instead of moving in two steps
- Stream-break self-healing no longer emits a contract error event
  prematurely
- The ghost tool-group variant gets left padding

## [1.3.7] - 2026-12-17

### Added

- Task list is now full-replacement and persisted as session state: TodoWrite
  submits the complete list each time (stable ids, removed items disappear),
  and TodoRead returns the current list with priorities; the list is written
  to the transcript, hydrated per thread on restore with legacy results
  migrated; compaction summaries include Current Plan and restores inject the
  authoritative list; the desktop adds a Plan panel and a priority list card,
  and tool-row fallback rendering supports TodoWrite/TodoRead
- End-of-turn screenshot card for browser tasks: settled turns that used the
  browser capture the active tab; screenshots are stored per session (up to 12
  per session, cleaned up with deletion/archival); the card is a fixed 16:9
  image only, click to open the full-size preview, and the bottom-left badge
  opens the page in the browser panel
- Artifacts now use the checkpoint ownership manifest: artifact cards and the
  artifacts tab share per-turn file ownership with real line additions and
  deletions (+X -Y, hover note when inexact), removing the body-reference and
  extension heuristics; the artifacts tab shows only the latest turn instead
  of accumulating across turns
- Scroll anchoring is now a setting (Settings → General → Scroll): top
  anchoring and follow-bottom switch instantly, with follow-bottom as default
- Document attachment count is configurable via `PI_PROMPT_DOC_MAX_COUNT`
  (unlimited by default; 0 means unlimited)

### Changed

- Document attachment notices no longer appear in the user bubble: the
  renderer strips them and restores document attachment cards, and resend
  keeps the file reference; attachment cards use a fixed width, inline delete
  button, wrapped text and match image thumbnail height
- Checkpoint per-file Open is now a dropdown: open in panel, an Open with
  submenu (file manager and installed editors), copy relative path; row
  actions use bordered buttons sized to h-7
- Comment tool de-reviewed and renamed: `code_review_comment` →
  `code_comment`, described as inline line comments and omitted in ask mode;
  the desktop understands the legacy tool name in history and the summary
  reads "N comments"
- Plan mode tightened: `plan_enter` documents when to use it and when not,
  Plan mode adds discipline to explore before asking, not guess silently, and
  not end with "I'll plan first"; `plan_write` and `plan_exit` must be in
  separate batches; standalone has no desktop interaction surface and no
  longer exposes plan tools
- Browser tool labels completed: `open_tab` and other tool rows show readable
  names instead of raw tool names; tool-row status words and top-anchor copy
  are localized
- Fold jitter fixes wrapped up: scroll reserve matches the framework and uses
  the real content height, the duplicate reasoning scroll lock is removed,
  probe attribution separates user gestures from browser clamping; in-session
  find jumps are marked as user actions, and dev builds write per-frame probes
  to web.log
- Image generation works with gateways that reject `output_format`: on a 400
  mentioning that field it retries once without it (and the edits fallback
  keeps the omission)

### Fixed

- Opening/closing folds no longer makes the whole message jump: the reserve is
  updated before re-pinning, unreachable pin positions release the animation
  instead of writing a value the browser clamps away; fold panels use a
  stable marker to locate their content
- Checkpoint turnId for the current turn is taken from the `agent_start`
  frame, preventing stale client instances or multiple windows from assigning
  the previous turn's id to a new turn; polluted ledgers self-heal by keeping
  only the earliest entry
- Checkpoint settlement resolves cwd when the `agent_start` snapshot lacks a
  workspace path, so sessions without a workspace still persist their ledger
- Primary-directory rows in checkpoint cards no longer show the session
  directory UUID
- Active-turn turnId fallback in the artifacts tab is gated by running, so
  non-running turns no longer pick up the previous turn
- Document attachment notices are covered by the notice gate, so historical
  and pre-upgrade messages no longer leak raw paths either
- Plan approval cards and unapproved trace rows state that the session is
  still in Plan mode (read-only) and how to exit

## [1.3.6] - 2026-12-15

### Added

- Terminal quick actions: save frequently used commands (icon, name, command)
  into a global list; pick one from the header dropdown to run it in a new
  bottom terminal, with add/edit/delete plus icon and color selection
- Terminal split view and color themes: horizontal/vertical splits and tab
  rearrangement; themes follow the app, light, dark or a custom four-color
  palette (background, foreground, cursor, selection) with one-click reset
- Work blocks: a continuous stretch of reasoning + tool calls folds into a
  single block whose header summarizes what actually happened (e.g.
  "inspected 4, ran 3 commands"); pure-reasoning stretches no longer get an
  extra wrapper
- Thinking-depth slider uses a canvas cloud animation: an fbm noise veil and
  sparse stars tinted by the theme; reduced motion renders a static frame only
- The user bubble pins to the top instantly after sending: the first and second
  messages pin immediately; queued sends are not armed early, so the watchdog
  cannot expire while the item waits in the queue

### Changed

- Reasoning preview and timing: the collapsed preview scrolls by line (same-line
  appends do not scroll, new lines do) and very long lines are tail-truncated;
  "Thought for N s" is available even when the main chat is collapsed; the
  waiting row now reads "Waiting for reply"; tool-group labels switch between
  running and done wording with tighter spacing; the turn-end status row gets
  a full-width rule
- Folding toggles are throttled globally: only one height animation at a time
  (duration + 32 ms), so repeated clicks, cross-fold clicks and automatic
  collapses cannot stack; when reviewing older turns, scrollTop is compensated
  only when the fold sits above the viewport, folds inside the viewport open in
  place, and stream completion is judged by visible content, so no visible jump
- Terminal tool rows stay collapsed while running; opening them hands control to
  the user while output keeps following the latest line
- Composer: frosted background once a conversation has messages, solid
  background on the empty state; focus only shows the caret and no longer
  darkens the outline
- Handoff session titles get a "(handoff)" prefix; chained handoffs strip the
  old prefix instead of stacking
- The turn index is reused by structure: streaming no longer rebuilds it per
  token, keeping long conversations responsive

### Fixed

- The review summary card only collects settled tool calls: calls that errored,
  are still preliminary or lack file/title/body are rejected, and the card no
  longer appears early when an approval card lives in another part of the turn
- Running turn summaries show only the progress row: the non-functional fold
  arrow is gone; when duration is unknown the row is removed and the turn is
  temporarily expanded, then restored once timing is available
- Checkpoint cards with no session edits no longer take up the message stream
  (unattributed changes move to the Git panel); cards with owned paths keep
  their place with updated wording
- The terminal falls back to the home directory when no workspace is set and
  waits for the prompt before running a quick action
- Folding blocks no longer feel pinned after a turn ends (idle review no longer
  rewrites scrollTop every frame)

## [1.3.5] - 2026-12-12

### Added

- Voice input (dictation / speech-to-text): microphone button in the composer,
  live waveform and as-you-speak transcription with energy-based VAD sentence
  splitting; local open models (Qwen3-ASR / SenseVoice / Dolphin /
  Whisper Base+Tiny) or OpenAI-compatible remote endpoints (OpenAI / Groq /
  SiliconFlow / custom), with model download/selection, mirror, API key and
  test controls in Settings; microphone permission is limited to the app's own
  pages and remote keys use encrypted credential storage
- "Continue" badge in the sidebar for sessions with recoverable interruptions
  (queued input / pending approval, etc.), 30-day window; opening a session
  still uses the existing recovery path
- "Open with" button in the session header: opens the project or task-artifact
  directory using the last choice; the chevron lists file managers and installed
  editors; hidden for remote or unresolved workspaces
- Empty-state ink field: shared dynamic ink interaction across canvases, with
  tighter empty-session spacing
- Built-in browser panel gains day-to-day controls: a single "⋯" menu (find in
  page with ⌘F/⌘G, print, copy link, open in system browser, zoom, device
  toolbar, console, devtools, screenshot into the chat, clear browsing data),
  a Codex-style empty state and multi-tab switching
- New "Settings → Browser" page: site-authorization list (with per-session
  grants revocable separately), saved-password management, Cookie/password
  import from Chrome / Edge / Brave, and pixel-screenshot / browser-driver
  toggles
- Browser debugging surface: tab list/create/close/focus, console and network
  observation, and signing in with a password already stored in the system
  keychain

### Changed

- Upgraded Electron to 45.7.0 (Chromium 156 / Node 24.23): picks up upstream
  fixes from four Chromium majors and reduces IPC dispatch / native call
  overhead; the minimum OS remains macOS 13
- Credential storage now uses Electron's async safeStorage API: existing
  `master.key.safe` files remain readable and keychain key rotation is handled
  by re-wrapping the master key
- Composer visual refresh: 24px radius, hairline border, misty shimmer, muted
  placeholder and a round stop button; the subagent composer follows suit and
  the delegated model name moves to the run header
- Long tool commands collapse to 3 lines by default with expand/collapse; long
  heredocs no longer push output out of view
- Inbox bulk selection uses an inline 16px checkbox; type icons no longer shift
  when entering or leaving bulk mode
- Page screenshots from the browser panel now go straight into the composer as
  attachments instead of being downloaded
- `agent.evaluate` site authorization is no longer auto-granted while "an
  automation is running"; agent actions always ask per site
- `run_code` card folding reworked: it no longer auto-expands while running;
  script and output stay collapsed by default (multiple segments share one
  height-limited scroll box), and the composer's workspace bar regains its gray
  background
- Chat http(s) links open in a new built-in-browser tab by default
  (⌘/Ctrl/Shift/Alt or middle-click still hands off to the system browser);
  file previews, Markdown previews in Settings and non-chat views such as
  Inbox / Marketplace fall back to the system browser, so clicks are no longer
  dead when the panel is unavailable

### Fixed

- ACP `initialize` now reports the real app version in `agentInfo.version`
  instead of the stale `1.1.25-preview`, and logs the client protocol version;
  the protocol remains ACP v1
- Plugin MCP definitions with unexpanded placeholders (such as `${WORKSPACE}`
  without a workspace) no longer spawn servers using the literal path, avoiding
  pseudo runtime files under the sidecar directory
- Stale `plan_exit` approvals after a restart now persist their approve/reject
  decision as a toolResult: approve takes effect immediately, reject stays in
  plan revision, and no comment counts as stop; new turns / aborts settle
  leftover cards so incomplete sequences are not sent to the provider
- Clicks inside cross-origin iframes used to run in the top document (stale ref
  when the top document lacks it, wrong element when an identical one exists);
  the frame prefix is now kept and the click runs inside the frame
- Omitting `tabId` no longer jumps back to the first browser tab; the active
  tab is preferred
- Page alert/confirm no longer opens a native window while an agent is driving
  the page: the host answers it (confirm returns false) and leaves a note in
  `browser_state` and the snapshot header
- Site-permission writes made while the store was initializing were lost; the
  "ask every time" switch now also revokes session grants; a navigation during
  the auth prompt no longer applies the approval to a different origin
- Cookie/password import reads the keychain once and asynchronously, so the
  main process is no longer blocked by the system prompt; network/console/tab
  output truncates oversized URLs
- macOS in-app update could hang at "Starting installer" because the app never
  quit and Squirrel's ShipIt kept waiting; the app now quits 1s after the
  handoff and force-exits if it is still alive 12s later

## [1.3.4] - 2026-12-11

### Added

- `run_code` tool discovery (`api` / `searchTools` / `describeTool` /
  `describeNamespace`): the model can inspect tool signatures and docs before
  calling — read-only catalog, outside the approval chain, no sub-call budget
- Background tasks on by default: `Task` runs in the background unless the model
  decides otherwise per task; reports from the same turn are batched into one wake-up
- New model-request diagnostics (`provider-stream: first-delta` / `done`):
  first-delta latency, attempt count, last-attempt duration and text / thinking /
  tool-call output for reconciling "request hangs with zero output" session freezes

### Changed

- Long-session switching now mounts in windows: the latest 8 turns render first,
  older history backfills in 8→16→32 batches; scrolling, find and deep links still
  reach all history, and switching / typing feel snappier
- The waiting row upgrades from a fixed "Connecting..." to a ticking
  "Thinking for Ns..." — deep-thinking endpoints no longer look frozen during
  long silent periods
- Find jumps and deep links wait for mounting before locating (2s for find, 5s for
  deep links); when the target is already in view only the highlight is repaired,
  without yanking the viewport back
- Upstream pi synced to 1.9.0: 66 models added / 22 removed, Google AI Ultra
  provider data added (not registered yet)
- Bedrock requests work again: no custom fetch is injected for that channel
- worktree sandboxes can now write to the project's extra folders
- The full-access dialog can opt out of sandbox write limits (checked by default),
  matching what the dialog promises

### Fixed

- Find jumps no longer go silent when the target is not yet mounted: the wait
  window is deadline-based, resets per target, and timers are cleared on
  close / unmount
- Deep-link re-anchoring no longer yanks the viewport back once the user has
  scrolled the target into view; in-view targets only get their highlight replayed
- Fixed ModePicker's Shift+Tab hook order after an early threadId return (React #310)
- Fixed overlapping worktree / suspended badge icons in session rows; badge copy localized
- Fixed sandbox control visibility and copy when the environment forces
  `KOVA_SANDBOX=workspace` / `off`
- Checkpoint and artifact card borders unified to a lighter tier with equal
  header height, even without action buttons

## [1.3.3] - 2026-12-10

### Added

- Built-in subagent definitions are now editable: changes are stored as KV
  overrides and can be restored to factory defaults
- Subagent panels collapse by conversation turn: process folds away while the
  report stays visible, sharing the main chat's disclosure motion and summary copy

### Changed

- Delegated-session results return as an internal "Dispatched session <id> · status"
  report row, so the prompt queue no longer shows sentinel text meant for the model;
  session tool rows expand into structured details
- Running tool groups and thinking labels now sweep with the shimmer animation;
  spacing between process blocks in the same turn is tightened
- Worktree session rows now use a persistent icon instead of text WT markers

### Fixed

- `kb_write` is used only for explicit library intent; ordinary docs go to the
  workspace, and the design-theme tool gate now shares one switch with the prompt
- Inbox manual refresh now pulls external sources, reuses in-flight syncs with a
  15s cooldown, and tightens detail interactions
- Worktree session file trees can switch to the project's extra folders instead
  of staying pinned to a single root
- Canceling a `session_wait` now shows "wait canceled" instead of "waiting"

## [1.3.2] - 2026-12-09

### Added

- Streaming retry status: automatic retries now show "Retrying N/3" and clear
  once recovered

### Changed

- Stream-break self-healing moved into the harness: retries no longer depend on
  the pi-agent-core followUp patch, user messages can preempt a hung retry, and
  goal-mode error turns use the same path
- Automation task and run-history empty states now use the shared line-art
  illustrations

### Fixed

- Exhausted stream retries now settle as failures; automation and
  session-control no longer record them as successes
- Artifacts and checkpoints are isolated per session, preventing cross-session
  reuse and undo drift
- `see_image` is no longer registered when the main model accepts images,
  avoiding redundant image-helper calls
- `kb_write create` no longer writes notes to the library root and always lands
  in the target knowledge base
- Removed extra focus rings from the search and subagent input; tail-follow
  scrolling pauses while selecting text
- Hidden queue-row actions can no longer be clicked accidentally; promote now
  logs diagnostics

## [1.3.1] - 2026-12-08

### Added

- Automation run history is now a timeline with status filters
- Built-in control-browser skill gating and on-demand loading
- Average output speed in the context popover

### Changed

- UI compliance pass: restored information-text contrast, added keyboard
  focus, aria-label and aria-busy coverage; fixed px font sizes now use rem
  and follow the interface font-size setting

### Fixed

- Keep the project card when a single-session project is pinned
- Message cards use the theme card color and show git status letters
- Windows in-app upgrades show the NSIS installer progress page
- Right-panel drag handle color follows the theme
- Fix approval dropdown crash when MenuGroupLabel lacks context
- Agent verification prefers project checks to avoid building right after edits

## [1.3.0] - 2026-12-07

### Added

- Standalone mode: the same `kova-worker` binary can run without a desktop host
  via `--standalone`, with its own data directory; Ctrl-C / termination signals
  take the same graceful shutdown path, settling in-flight runs, reaping
  background tasks, and flushing output
- Open With: unified across projects, sessions, the file tree, file preview, and
  Settings; the main process probes installed editors by id at runtime and
  extracts icons at runtime (no bundled brand assets); menus use a second-level
  submenu and the toolbar uses a merged split button, remembering the last choice

### Changed

- The runtime is extracted into the `pi-harness` workspace package and the
  sidecar becomes a thin entry point; desktop host, ACP, and local direct-run
  behavior are unchanged
- Removed the unreferenced built-in design-theme assets (`design-md`)

### Fixed

- Fixed the running state being stuck on "Send" after an automatic resume
  following an app restart: `run_resume` now replays the authoritative snapshot,
  with a watermark guard preventing stale snapshots from rolling back streamed
  content (snapshots without a seq are no longer treated as stale)
- Fixed a race where a page alert fired right after the embedded browser guest
  attached could fall back to Chromium's native dialog: the main process now
  registers the dialog guest early on `did-attach-webview`
- Fixed duplicate installation of plugins with the same name from different
  marketplaces: sources are cross-checked and serialized before materialization,
  and catalog rows / primary preview actions are disabled when another source
  already provides the plugin
- Fixed the Git branch menu's repository section having no height limit: it now
  scrolls, and the check mark only renders for the current repository

## [1.2.15] - 2026-12-06

### Added

- Crash recovery: a durable run ledger (`run_state` phase records in the
  session JSONL) lets an interrupted model request retry automatically after a
  crash or abnormal exit, while an interrupted tool call keeps its interrupted
  result and waits for the user to press Continue; Settings → Agent → Agent
  configuration gains a three-mode Crash recovery control (Off / Prompt only /
  Auto)
- Recovery notice and manual continue: a notice above the composer reads
  "Resumed automatically" or offers a Continue button; side-effect tools are
  never replayed automatically, and no automatic recovery is offered for user
  Stop, superseded runs, archived or side-chat sessions, queued user input, or
  unsettled approvals; a normal app quit or an interrupted tool call offers a
  manual Continue
- File tree filenames scroll horizontally on hover: long names are no longer
  truncated with an ellipsis, and hovering reveals the full name; short names
  render exactly as before

### Changed

- Crash recovery defaults to Auto: only model requests from the last 30 minutes
  retry automatically; older interruptions offer a manual Continue instead.
  The restart limit is three, after which the user sends a new message or
  starts a new run
- The run ledger is cleared on transcript truncation and not inherited by
  forks; old sessions and future-version rows remain forward compatible
- macOS release pipeline hardened: packages are signed with a fixed
  certificate (falling back to ad-hoc when none is configured) and in-app
  updates go through electron-updater (ad-hoc packages fall back to the
  download page); the sidecar ships as arm64 / x64 binaries with the
  cross-compiled build smoke-tested under Rosetta
- The marketplace add dialog was tidied up: it now uses InputGroup and its
  title style matches the other dialogs

### Fixed

- Fixed Stop being swallowed during first-session materialization or turn
  preparation
- Fixed a completed run being marked interrupted after a normal app quit and
  showing an unusable Continue button
- Switching back to a loaded session now re-seeds the authoritative run
  snapshot, fixing the mismatch where the sidebar showed a running spinner
  while the composer still showed "Send"
- Queued user messages now take priority over auto-continuing a truncated run
- Fixed escaped Markdown (backticks turned into \` and trailing hard breaks)
  breaking code block rendering in generated wiki/docs content; `.knote` files
  self-repair and persist on open
- Thinking-level display now clamps to the model's supported set, fixing the
  mismatch where the picker showed "off" for an out-of-range default level
  while the actual request was clamped to the highest supported level

## [1.2.14] - 2026-12-05

### Added

- Cross-session control: the model can use `session_*` tools to list, read,
  create, send to, wait on, interrupt, fork, rename and archive standalone
  sessions; child sessions carry a source badge and a "dispatched by session X"
  hint, terminal reports are delivered back to the parent automatically when no
  wait is issued, nesting is capped at one level, and write operations go
  through approval
- Background subagents: Task supports `runInBackground` / `notify` /
  `timeoutMs`, keeps running past the parent turn and delivers its report back
  through the queue; a new "Background tasks" master switch lives in Settings,
  and the panel, quick-view row and `TaskStop` tool can stop a task immediately
- MCP Apps now open in the right panel: tool rows launch an app in place,
  switching tabs no longer unloads the iframe, and the modal and panel share one
  host bridge; theme sync, container resizing, CSP allowances and slow-load
  retry were hardened
- Opening a file tab auto-reveals it in the right-edge file tree: ancestors
  expand, the row scrolls into view and is highlighted (matching VS Code
  auto-reveal semantics)
- The inbox now uses a first-level list page with a second-level detail page

### Changed

- Approval modes were tidied up: auto-edit is hidden, "confirm before changes"
  became "ask proactively", and the permission dropdown, shortcut and settings
  only list visible modes
- Synced the pi upstream to 1.8.0: split OpenRouter image endpoints, richer retry
  patterns and SSE resume, refreshed provider data, with all Kova local patches
  replayed
- Automations page and run history were reworked: card grid on the first level,
  narrower editor column, and a table with a row-end action menu for runs
- Thread list timestamps now use one relative scale (just now / N hours / N
  days), and the running spinner moved to the row end next to the more button
- The add-model dialog was tidied up: the password field uses InputGroup, the
  dialog is height-capped and focus rings are no longer clipped
- Overlay and scrolling details were unified: dialogs and nested scrollers block
  scroll chaining, menu borders were consolidated, a `--ease-drawer` motion
  token was added, and sidebar navigation type and selected states now match
- The local plugin install dialog now uses InputGroup for the path field, with
  the browse button sharing the input's focus ring

### Fixed

- Interrupted streams now self-heal write tool calls: error turns drain followUp
  first, name the tools that did not run and force chunked writes; an explicit
  Stop does not resume
- Delegated models come only from the subagent definition: the Task `model`
  parameter was removed so the main model cannot override the user's choice;
  unavailable models now name the subagent and the fix entry point
- The multi-project file tree remembers its project root per session, the preview
  pane can switch project folders, and `file://` / `kova://` previews under
  additional roots no longer fail validation
- Git tags / pills no longer disappear in multi-folder projects: old sessions
  resolve their owning project by path and add the remaining folders to the repo
  scan
- Git branch dropdown readability: long names ellipsize with a full-name tooltip
  on hover, and the menu keeps a fixed shell with an independently scrolling list
- In-app update progress survives page switches, and repeated install requests
  return idempotently
- The IM channel sidebar thread list now refreshes immediately (broadcasts fixed
  for the first message, later turns and internal injections)
- Dragging the panel console with logs no longer stutters (pointer events merged
  with rAF, re-measurement skipped during the drag)
- "New chat" from a project returns to chat instead of staying on management
  pages, and closing the manage-models layer no longer leaves it over Settings
- Fixed the question tool calling `useT` after an early return, which broke hook
  order and triggered React 19's "Expected static flag was missing" error when
  results arrived

## [1.2.13] - 2026-12-03

### Added

- Multi-repository Git panel: projects / workspaces with several repos show a
  repository switcher at the top of the Git panel (name, branch, change count,
  ahead/behind); commit, stage and graph follow the active repo
- The Git branch pill is now always available in the header: search branches,
  see the current branch with its dirty-file count, switch or "create and
  checkout", and open the commit graph in place; checkout is disabled while a
  task is running
- Workspace-scoped configuration now resolves per project space: read-only
  layers from additional folders for MCP, subagents, custom commands and plugin
  MCP components are attributed to the selected project space, so project
  spaces sharing a primary folder no longer leak each other's config

### Changed

- The long-session anchor rail now measures in a viewport window: scroll frames
  only read the cached coordinates and a settle re-measures only nearby
  anchors, cutting scroll and tail long frames on 1000-round sessions
- Removed the "input capability undeclared / text-only model → fix" entry from
  the model picker
- "Save as note" and `kb_write` target the project knowledge base: project id
  first, then manually created libraries, lazily creating one when needed;
  exporting Markdown from the library now uses the system save dialog

### Fixed

- IM channels bound to a project space whose primary folder is shared no longer
  create sessions under the wrong project space (the channel persists
  projectId and passes it when creating sessions)
- IM channels no longer go dead when the project space is deleted or its
  folders change: sessions use the project's current primary folder first and
  fall back to the saved cwd when the project no longer exists
- Settings pages (MCP, subagents, commands) no longer read another project
  space's additional-folder configuration when primaries are shared
  (ambiguity is not guessed; an explicit projectId attributes exactly)
- Tool groups for uncategorized tools now have an icon and match the reasoning
  row typography
- Library note tag input no longer submits on IME Enter and accepts full-width
  commas

## [1.2.12] - 2026-12-03

### Added

- Code review comments: leave inline comments on file preview / review diff
  lines, and the agent can record structured per-line findings with the new
  read-only `code_review_comment` tool (P0–P3 severity). Each turn ends with a
  review summary card whose entries jump to the exact file and line
- Workspace references: right-click a file or folder in the file tree and "add
  to chat" as a compact reference chip; the agent reads the latest content on
  demand without consuming context
- Workspace DESIGN.md spec: before visual / frontend work the agent reads the
  project root DESIGN.md and follows its palette, typography, spacing and
  component rules; the same applies to delegated subagents

### Changed

- File tree interaction: single click only selects; double click / Enter opens
  the preview, so Shift / Cmd multi-select is no longer interrupted by previews
- The file tree "+" menu now targets the current selection: a selected folder
  creates inside it, a selected file creates next to it, and with no selection
  it creates at the root; creating also turns off the "changed only" filter
- "Save as note" now targets the project / global library: project sessions
  prefer the project knowledge base (lazily created and named after the
  project), global sessions land in the global library; legacy "default
  knowledge base" and "inbox" libraries are migrated and renamed, and the
  global library card is pinned on the library landing page
- Feedback and issue links now point to the new repository xqb0407/kova;
  internal dev-preview pages and measurement scripts were removed, keeping
  only a placeholder route

### Fixed

- Review severity P3 (low) now has its own highlight color instead of falling
  back to the default gray

## [1.2.11] - 2026-12-02

### Added

- Attachments now accept text, config and code files: JSON, YAML, TOML, XML, logs,
  SQL, Markdown and common source suffixes are passed to the agent as document
  paths. The format whitelist now lives in `pi-protocol` as the single source for
  the desktop picker and the sidecar gate
- Files can be dropped anywhere on the conversation page: a full-screen overlay
  appears while dragging and the drop adds files to the current composer. On
  desktop, real disk paths are used (large images are not read into the
  renderer), and in-page drop targets such as the file tree keep working
- Document attachments on queued messages are persisted with the queue snapshot:
  documents survive a sidecar restart, can be restored from queue-row edit /
  stop, and the queue bar shows a paperclip marker for documents

### Fixed

- Steering into the active turn is no longer silently rejected by the turn-id
  guard: the client only sends `expectedTurnId` once the current turn is known
  (the hand-off window used to send `null` or the previous turn's id, which never
  matched), the sidecar treats `null` / empty as unconstrained, and a successful
  injection settles as steered even if the queue entry was removed concurrently
- The "merged into current reply" badge now survives trimmed sentinel trailing
  whitespace and display-layer prefix stripping (image-only / quote-only steers)

### Changed

- Windows now supports in-app updates: "Download and install" in Settings → About
  downloads, verifies and silently installs inside the app, then relaunches
  automatically. macOS still opens the download page because the app is
  ad-hoc signed for now
- File preview in the right panel no longer mounts the Plate rich-text editor:
  the preview tab is read-only MarkdownText (the same renderer as the message
  stream), and editing stays in the Source tab; find-and-replace is only offered
  in the source view
- Inline document data queued from web clients is staged to disk on enqueue, so
  base64 no longer bloats the session state file on every queue mutation; remote
  sessions keep the data payload

## [1.2.10] - 2026-12-01

### Added

- Settings → Agent → Agent config adds "Question settings": choose Block / Skip /
  Auto separately for the global default, Goal mode and Plan mode to control
  whether the Question tool waits for an answer
- Goal-mode question cards now have a 60-second grace period: answer or choose
  "Keep waiting" during the countdown; on timeout, answered questions are kept
  and the rest continue with the recommended option or best assumption instead
  of replacing the whole answer set
- Markdown preview in the artifact / file panel now uses the library's rich-text
  editor: edit in place from the preview, switch to the line-numbered source with
  "Source", use Cmd/Ctrl+F find and replace, and insert images; content beyond the
  rich-text schema falls back to a read-only preview with a notice
- run_code scripts can call MCP: the `mcp` gateway and `mcp__*` direct tools are
  both available to scripts, with the same approval and audit chain as direct
  calls; gateway search / describe / status plus WebFetch / WebSearch also return
  structured `data`, so scripts no longer parse text
- The run_code card splits model-side output into text sections, console output,
  and externalized receipts; markers like `==> text` are no longer shown to users,
  and syntax colors follow the light and dark themes

### Changed

- With PTC enabled, the system prompt and the run_code description steer
  multi-step read / search work into a single script; child results stay with the
  script instead of entering the model context
- Tool artifact file names drop the internal `pi-` prefix; existing files are
  migrated once on upgrade and historical receipt / reference paths are rewritten
  (a failed migration writes no marker and retries idempotently on the next start)
- Backup packages now use `kova-backup-<time>.kovabk`; legacy `.piabk` files are
  still listed and restorable. Packing, upload and download are fully streamed, so
  multi-GB workspaces and libraries no longer load into memory
- The UHP settings "Available harnesses" section only appears while the server is
  enabled instead of always showing an empty block

### Fixed

- Steered (queued) messages keep their waiting row across session switches,
  timeouts and disconnects, and old-turn delivery state no longer leaks into a new
  steer; queue ordering still follows full FIFO indices
- MCP child calls inside run_code that fail (server error, approval / review
  rejection, invalid arguments, abort) now return an error to the script instead
  of looking successful; Ask / Plan modes reject MCP child calls and settle pending
  approvals, so scripts cannot bypass the read-only promise
- Task workspace migration and backup restore are hardened: the task root and
  library root are aligned to where files actually landed, so restoring on another
  machine no longer loses artifacts; busy detection includes background bash and
  terminals in the task root, and writer state is restored even when stopping
  throws
- The library / file viewer's sticky toolbar is opaque again; content no longer
  shows through while scrolling
- A backup restore that fails mid-swap now rolls back already-swapped entries and
  WAL/SHM in reverse order, leaving no half-old/half-new data; remote listing
  respects the Range probe limit, so a server that ignores Range no longer
  downloads the whole backup
- Backup "Test connection" probes writes for S3 too; the encrypt progress phase,
  same-second backup name collisions and partial files left by failed downloads
  are fixed

## [1.2.9] - 2026-12-01

### Added

- Settings → Backup & Storage adds a Storage page: disk usage by category, with cleanup
  for render cache, logs older than 7 days, crash reports, old database backups, MCP
  cache and audit, plugin source cache, and the worktree trash, plus a one-click "Clean
  all caches"; attachments and plugin sources keep the last hour, checkpoints keep the
  last 24 hours for "All", and shared directories only drop orphans
- The storage page adds "Clean up old sessions": batch delete sessions and their
  transcripts, traces, artifacts, and checkpoints by archived or inactive for N days,
  skipping running, currently open, and pinned sessions, then vacuum the database
- Missing project folders are detected and can be relocated: sidebar project rows,
  settings cards, and the edit dialog flag missing folders and re-check on window focus;
  pick a new location for the primary or extra folder, re-validate before saving, and
  migrate the project's sessions from the old path while the workspace follows
- The command icon picker becomes a dropdown grid backed by 212 lazily loaded Lucide icons
- The inbox detail and reading pane add a goal acceptance-criteria card: confirm and
  start, reject so the model revises, or skip

### Changed

- Empty states for search, file tree, plugins / skills / connectors, subagents / MCP /
  commands now share line-art illustrations; management page headers and content width
  align with Settings
- The MCP OAuth callback page is redesigned as an authorization handoff sheet with
  success / failure / 404 states, a conclusion on the left and a three-step track on the
  right; the cat mark is inlined as a data URI so the single file stays self-contained,
  and responses send `cache-control: no-store` and `nosniff`
- The Resource Manager storage page expands to 20 categories; personal content is
  view-only and never cleaned

### Fixed

- Goal mode: queued messages are honored at the turn boundary; after Stop, Continue
  restores the frozen queue and dispatches it first while manual pauses stay put; kick
  failures, repeated duration-budget pauses, context overflow, and terminal model errors
  settle as Paused instead of leaving the goal "running" with nothing running
- Goal acceptance: evidence checks no longer count timed-out / cancelled commands,
  Question tool calls, or remote file refs; tokens from a turn that completes or blocks
  the goal are counted; active goals awaiting confirmation survive a restart, and new
  messages after completion start a new goal
- Goal turn limit, duration, and acceptance-mode choices made during the draft are keyed
  per session, so they no longer get lost or leak into other sessions after the first
  message
- Plugin skills and subagent mirrors refresh immediately after install, uninstall, or
  enable/disable, so new skills show up in the composer `/` menu without a restart;
  skills not callable by the model are hidden from `/` and `+`, and same-named skills
  from different plugins are distinguished by their full `plugin:skill` name
- Installing a plugin now dereferences in-package symlinks (such as
  `AGENTS.md -> CLAUDE.md`) into regular files, fixing `EPERM` failures for Windows users
  without symlink privilege; link installs explain the permission requirement instead of
  surfacing a raw errno
- Plugin updates and uninstalls disconnect the plugin's own MCP servers first, preventing
  `EPERM` / `EBUSY` on Windows when a process cwd holds the plugin directory; directory
  replacement retries with backoff on Windows, and uninstall also handles dangling links
  left by a deleted link-install source
- Project relocation compares paths case-insensitively and normalizes trailing slashes,
  so sessions migrate correctly when drive letters or directory casing differ
- Artifact rows no longer repeat the relative path when it equals the file name

## [1.2.8] - 2026-11-30

### Added

- Inbox bulk actions: select multiple rows or all visible rows to mark read/unread,
  archive, restore, snooze, or delete. Actions follow the active tab, requests over 100
  items are split automatically, and mixed selection, Esc-to-exit, and focus restoration
  are supported
- Automation batch operations move to a top action bar consistent with the inbox: enable,
  pause, and delete in bulk, with a confirmation dialog for deletion
- The Help menu gains Check for Updates, Changelog, Developer Console, and Resource Manager
  entries without opening Settings or About; update checks run silently at startup or on
  demand, install in place when an update is available, and fall back to the download page
  on failure
- Window title bar rework: the chat and settings pages share the app-level title bar, and
  Windows / Linux panel toggles move into the title bar's top-right corner

### Changed

- Inbox external items now consider source state when deciding whether they still need
  attention: Jira Done, GitLab merged, Linear completed/canceled, and GitHub merged/closed
  no longer stay in Attention; read items move straight to History once settled, and status
  filters recognize localized statuses such as Done, merged, and not done
- Wallpaper mode visuals unified: content cards and window corners follow the current
  radius setting, fixing seams around session cards and multi-pane background offsets, and
  polishing the composer footer glass effect
- Composer trigger popovers migrated to upstream stable APIs (behavior unchanged)

### Fixed

- Opening an Attention session pins its row so the list no longer flashes empty
- The AI disclaimer moves outside the scroll viewport, fixing scroll-through under the
  translucent footer
- Inbox and automation bulk requests disable repeat submission while in flight, and focus
  stays usable after mode switches

## [1.2.7] - 2026-11-29

### Added

- Managed worktrees: new tasks can choose Local or Worktree as the execution location, run in
  an isolated checkout while still belonging to the original project, and optionally pick the
  starting branch and carry uncommitted changes. Creation, binding, and cleanup are protected
  throughout, interrupted runs are recovered by `requestId`, and half-initialized directories
  are never auto-deleted
- A Worktree section in quick view shows the checkout path and branch, restores trashed
  directories, opens the diff, or jumps to settings; Settings → Worktrees reports why a
  checkout is retained (creating, initialization failed, in use, uncommitted changes) and
  enables removal accordingly. Isolated sessions are marked WT in the task list, and terminals
  refuse to open in an unavailable directory
- Automations use a unified trigger model: schedules become one kind of trigger and tasks can
  run on events alone; triggers can subscribe to connector items, with source and subscription
  pickers in the form
- Built-in official plugin marketplace (`kova-plugins` main)
- Inbox supports PR/MR review and comment write-back to the source
- The file tree can show changed files only; note page icons support DiceBear selection and are
  persisted in metadata
- Task delegation results render as cards and show the model used
- Windows and Linux gain a custom title bar and native application menu (edit, quit, and more)

### Changed

- Inbox view switching uses a segmented control, sources move into the filter dropdown, the
  search row and empty states are unified, and loading transitions are smoother
- Font scale migrated to text-ui with a general typography sweep
- Thread list indentation and guide lines refined
- Upstream pi synced to 1.7.0

### Fixed

- Steered messages are confirmed per request id: repeated identical steers no longer overwrite
  each other, steers are rejected after a turn switch or during wrap-up, and steers still
  queued at a natural end are continued in one batch so the queue bar and transcript stay in
  sync
- Inbox detail loads discard stale responses in order; switching source or tab no longer flashes
  the previous list; fixed badge counts, sorting/pagination and filter interactions, one-shot
  keepRead, visible refresh feedback, and sidebar task selection
- Sub-agent reports preserve hard line breaks and scroll with the page instead of a fixed-height
  box
- The terminal dock renders only on the chat page, so management pages no longer keep an
  invisible terminal
- Historic browser tabs are no longer auto-loaded when the panel restores; console, viewport,
  download, and element picking are isolated per tab
- UHP settings cards, in-page tab underlines, and content alignment are unified; the command
  editor warns about unsaved changes
- Accessibility: minimum font size, landmarks, narrow-window breakpoints, and focus rings fixed;
  restored missing inbox/library copy keys
- Fixed SSR hydration mismatch for file icons and duplicate marketplace loading indicators

## [1.2.6] - 2026-11-26

### Added

- UHP (Unified Harness Protocol) integration in both directions: an in-process
  UHP server exposes pi-agent as a `2026-10-19` Core + Extended harness
  (discovery, SSE tasks, session continuation/cancellation, files/artifacts,
  session listing); Settings → Agent → UHP can start/stop it, rotate the API
  key, and configure the workspace/approval level
- Task sub-agents gain `backend: uhp`: delegate to an external HarnessRouter or
  compatible UHP server, map SSE events into the sub-agent activity panel, and
  support Stop cancellation and `previous_response_id` continuation
- `packages/uhp-protocol`, official conformance wrapper scripts, and
  [docs/uhp.md](docs/uhp.md) / [docs/uhp-conformance.md](docs/uhp-conformance.md) /
  [docs/uhp-roadmap.md](docs/uhp-roadmap.md)
- Inbox external sources: GitHub / GitLab / Jira / Linear connectors with
  encrypted token storage, per-source proxy sessions, 429 backoff, and
  401/403 reconnection states; sidecar incremental sync upserts stable IDs,
  never deletes on partial pagination, keeps tombstones across restarts, and
  preserves read state when content is unchanged
- Two-pane inbox and source settings: needs-attention / history / archived
  segments, per-source filters, on-demand external detail; items can be handed
  to the agent as chips (hidden context snapshot + session backlink) via an Ask
  comment or direct send; Settings → Inbox sources groups connect/check/pause/
  disconnect by provider
- Settings search and grouped navigation: ⌘K / Ctrl+K searches every settings
  page and row in English or Chinese and jumps straight to it; Models + Web
  Search, Access boost + Network proxy + SSH hosts, and Inbox sources + Webhooks
  are grouped behind one menu entry each with in-page tabs
- Codex plugin compatibility: support `.codex-plugin` / root Agent Plugins
  `plugin.json` / `.cursor-plugin` manifests; multi-path arrays for skills,
  hooks, and commands; inline `mcpServers` and bare server maps; `cwd`,
  `env_vars`, `http_headers`, `env_http_headers`, `bearer_token_env_var`,
  timeouts, and tool filters
- Codex plugin MCP servers default to the plugin root as cwd and support
  `${PLUGIN_ROOT}` / `${PLUGIN_DATA}`; `node` / `npx` fall back to the bundled
  runtime when missing from PATH; plugin tool catalogs are warmed after install
  or enable, and the `mcp` gateway accepts both `server.tool` and `server__tool`
- Codex personal marketplace sources resolve against the real marketplace root
  (`./plugins/x` under `$HOME/.agents/plugins` points to `$HOME/plugins/x`);
  marketplace entry names may differ from source directory names
- Marketplace sources support Codex `git` / `git-subdir` / `url`: shallow clone
  by `ref`/`sha` and materialize the repository subdirectory, with a shared
  install/preview cache that refreshes on update; `npm` sources and
  `policy.installation=NOT_AVAILABLE` produce explicit diagnostics/hiding
- Plugin skills are exposed as `plugin:skill` per Codex semantics: same-named
  skills from different plugins coexist, `use_skill` accepts the full name,
  falls back to a unique bare name, and reports ambiguity; the system prompt and
  settings page show the plugin-prefixed name. The skill catalog budget is now
  16KB and plugin descriptions allow 400 characters, so long plugin skills are
  less likely to be dropped
- Codex personal marketplace auto-discovery: when
  `$HOME/.agents/plugins/marketplace.json` exists, the marketplace page shows a
  read-only "personal" market without manual registration
- Plugin details now offer an "Install dependencies" action when `package.json`
  exists without `node_modules`: explicit npm ci/install with
  `--omit=dev --ignore-scripts`, falling back to the bundled runtime when npm is
  unavailable
- Codex hooks now support `commandWindows`, `onFailure`, `async`,
  `statusMessage`, plugin-root cwd, `PLUGIN_DATA` injection, and `turn_id` in
  the payload, with new `SessionEnd` / `PostCompact` / `Interrupt` /
  `SubagentStart` trigger points; plugin data directories are writable inside
  the sandbox while plugin install roots stay read-only
- Plugin skills read Codex `agents/openai.yaml`: `policy.allow_implicit_invocation:false`
  keeps the skill out of the model catalog, and `dependencies.tools` is surfaced
  as a diagnostic
- MCP Apps: `tool._meta.ui` (including the deprecated flat `ui/resourceUri`) is
  preserved, tools with `visibility:["app"]` stay out of the model catalog and
  search, and MCP tool results can open their `ui://` interface in a sandboxed
  iframe with initialize, tool-input/result, tools/call, resources/read,
  open-link, message, and size-changed bridging
- Codex hooks now include `PreModelRequest` / `PostModelRequest` and the common
  payload fields (`model`, `permission_mode`, `transcript_path`,
  `attempt_number`, `request_id`, `turn_id`, `status`, `token_usage`)
- Code views now support inline comments: hover a line and click "+" in the file
  source view or Git diff, comment on one or more selected lines in an inline
  editor below the code; submitted comments stay as a card under the code (delete
  also removes the composer chip), the chip opens a source + comment dialog, and
  sending expands it to a file line reference plus the comment
- Library notes upgrade to a native `.knote` format (JSON envelope): content is
  persisted as Plate blocks directly, while Markdown becomes an import/export and
  AI retrieval cache; new notes and "save as note" write `.knote` by default,
  and corrupted/unknown-version files open read-only and are never overwritten
- Notion-style block editor: tables support merging/splitting cells, column
  resize, row height, cell background and header-row toggle; adds callout,
  toggle blocks and two-column layout; page icon, cover and tags are editable
  inline; the content column widens to 64rem
- One-shot migration: existing `.md` files are fully backed up to
  `.kova/markdown-backup/` before per-note conversion, with resumable progress;
  notes incompatible with the rich editor stay as Markdown; old paths are
  recorded in the `library_note_aliases` table so historical chat references and
  AI reads resolve to the new file, with title/tag metadata and knowledge_refs
  migrated along
- Graceful Markdown export for advanced blocks: callout renders as a quote,
  toggle expands to title + body, columns flatten in reading order and merged
  cells merge their content; `.knote` notes can export a Markdown copy to
  `.kova/exports/`

### Changed

- Inbox toolbar reorganized: sources are now horizontally scrollable tabs with
  overflow arrows; search stays on its own row; view categories move into the
  filter popover, along with the source-management entry
- Inline code comment editor: adds a "Comment on line(s) …" heading, a shared
  selected-line background behind the code and editor, and moves the submit
  shortcut into the confirm button
- User system/workspace MCP definitions now win over same-named plugin servers
  instead of being overridden; conflicts surface in plugin diagnostics.
  Installed plugin scans skip materialization staging/backup directories

### Fixed

- Codex plugins installed from a GitHub zip (`<name>-main`) or an official
  symlinked plugin directory no longer fail because of a directory-name mismatch
  or `cpSync` `ENOTDIR` on a symlink
- Codex plugin `.mcp.json` relative `cwd`/`args`, `http_headers`, `env_vars`,
  `enabled:false`, and timeout settings are no longer silently dropped; plugin
  details now show MCP parse diagnostics
- Plugins shipping both `.codex-plugin` and `.claude-plugin` manifests now probe
  Codex first; ecosystem manifests missing `name` fall back to the directory name
- Codex MCP fields (plugin-root default cwd, `env_vars`, `http_headers`, etc.)
  only apply to Codex / Agent Plugins manifests, so Claude/Kova plugins keep
  their previous MCP behavior
- Plugins whose `package.json` has no runtime dependencies are no longer shown
  as missing dependencies, and dependency-install failure/timeout output is
  redacted consistently
- Codex plugin runtime diagnostics: missing `.mcp.json` launcher files are
  reported before install as an incomplete package; MCP handshake failures now
  include server stderr instead of only `Connection closed`
- Plugin update/reinstall now disconnects the old MCP connection and clears its
  tool cache, so an unchanged `.mcp.json` no longer keeps old processes/daemons
  alive; materialization uses staging + atomic rename and keeps the previous
  version when an update fails
- Windows prefers the plugin's `.mcp.windows.json`; hooks fall back to the
  bundled runtime when `node` is missing from PATH (process and shell forms);
  Agent Plugins' `extensions["com.openai"].interface` is normalized as display
  metadata
- External-source notifications now locate items with the sidecar
  `external:<provider>:<id>` key, so clicking a notification selects the matching
  inbox item again
- Stop is no longer held up by a provider summary request during pre-turn
  compaction: summarization now races the abort signal and no new agent turn
  starts after stopping; the already-sent user message is persisted immediately
  so it survives a reload, while the optimistic bubble waits for the snapshot or
  echo before being cleaned up
- Stop during attachment processing skips the SessionStart hook and persists
  the pending message
- Session-page loads and settings requests no longer time out at 20s behind a
  single long task: manual compaction and external-inbox sync run outside the
  management serial queue; compaction has a 300s hard timeout and gates new
  prompts on the same session; the manual-compaction client wait is raised to
  match, and queue-stall logs now name the occupying command
- Compaction summaries clamp their output budget to the actual input so
  `input + maxTokens` can no longer exceed the model window and trigger
  `ContextWindowExceededError`; trimmed retries no longer reuse the pre-trim
  provider usage to estimate input
- Read-only commands (thread snapshots/history/trace queries/project dirs, etc.)
  run outside the management serial queue, so a slow read no longer blocks
  credential writes or session materialization
- The queue bar no longer disappears on a fixed timer after "inject into current
  reply": the ghost stays until the injected message renders or returns to the
  queue; `runStatus` stays running while sub-agents converge, so the bar and the
  message no longer vanish together
- System notifications now switch sessions only when the user clicks the
  notification card; refocusing the window no longer jumps to another session
  that is waiting for approval or an answer
- The built-in browser no longer reuses one `<webview>` across conversations and
  hands its page to the next conversation's agent; switching conversations
  recreates the guest and the main process rejects cross-owner guest transfer
- Tool-result image cards no longer overflow narrow chat columns; they shrink to
  the message column and clip to their rounded card
- Opening a grouped inbox row, using "open session" in the reading pane, or opening
  an item from a system notification now marks every unread update of that task
  as read; older unread events have no separate entry, so the unread dot no
  longer requires archiving or "mark all read" to clear (unread items in the
  Archived tab clear on view too), while items that still need action stay in
  the Attention tab
- Inbox interaction fixes: approval/question actions now forward their payload
  (remember-for-scope and answers are no longer dropped); list load failures show
  an error bar; client-side filters can no longer dead-end pagination when the
  first page is filtered empty; notification deep links reset filters and locate
  the item from History/Archived; the search debounce no longer reverts to an
  older source; row archive/restore applies to the whole task group; bulk delete
  confirms with the group name and count; background tasks killed by a signal are
  treated as failed
- Inbox UI: visible Attention/History/Archived tabs and "mark all read" are
  restored, narrow windows and 200% zoom stack the panes vertically, timestamp
  and error text plus the focus ring meet contrast, rows support ↑/↓/j/k, and the
  filter menu uses radio semantics and exposes the active-filter count

## [1.2.5] - 2026-11-24

### Added

- Network proxy settings page: follow system / direct / custom proxy, custom
  bypass list and connectivity test; restart immediately after saving
- New lifecycle hook events `Notification` / `SubagentStop` / `PreCompact` with
  matchers; the PreToolUse approval gate now also applies to subagents, and
  `approve` no longer bypasses structural validation
- Image input capability is now tri-state (supported / explicitly unsupported /
  undeclared): custom endpoints with undeclared capability are no longer
  pre-stripped as text-only and are sent as-is, with endpoint rejection and the
  400/422 repair path as fallback
- The model picker now offers an input-capability fix entry, distinguishing
  "text-only" from "input capability undeclared"

### Changed

- Settings descriptions were condensed by roughly 46%; Projects / Memory /
  Backup channel controls now use the same segmented control, and Inbox tabs use
  the shared underline style
- sidecar and automation now follow the system proxy at startup; fixed long
  streams to overseas providers being reset because Bun ignores the system
  proxy, with NO_PROXY defaulting to loopback and RFC1918 ranges
- Hooks run with the session cwd, timeouts kill the whole process group, matching
  hooks run in parallel, Claude `hookSpecificOutput` / `continue` /
  `systemMessage` are supported, `set_hooks` failures surface errors, multiple
  windows sync `hooks_changed`, and hooks are disabled in remote mode
- Image downgrade placeholders are now neutral and include attachment identity,
  numbered per message; the OpenAI-compatible / Responses / Google / Mistral
  adapters all decide whether to carry images from the same tri-state capability
- The 400/422 rejection retry and local downgrade now share one explanation,
  with the same sticky-memory behavior

### Fixed

- Re-entering Settings could land on the previous jump target (such as the
  changelog) instead of General; jumps are now consumed once and no longer leak
- Network proxy: IPv6 host tests failed, NO_PROXY did not merge the bypass list,
  backup restore could keep the old proxy, and non-manual mode could persist
  invalid or credentialed proxy addresses
- Hook background timeouts did not take effect and only killed the direct child;
  the PreToolUse structural gate could be bypassed by `approve`; systemMessage
  toasts could flood the UI
- Custom endpoints with undeclared input capability were treated as text-only
  and their images silently stripped; the composer image gate also disabled the
  drag-and-drop attachment entry

## [1.2.4] - 2026-11-23

### Added

- AI personalization tools `personalization_get` / `personalization_update`: read and
  change global names, reply style, custom styles, the persona (soul.md) and custom
  instructions (rules.md) from a conversation; `update` requires approval each time and
  immediately re-renders the system prompt of every active session
- Built-in services accept manually entered model IDs outside the catalog: add with
  Enter, paste newline/comma/semicolon separated lists or JSON arrays, with invalid and
  duplicate checks; saved models inherit the service's auth and streaming
  implementation, preferring an OpenAI-compatible endpoint on multi-API services

### Changed

- The personalization settings page saves by field: only fields edited in this session
  are submitted, while unchanged soul.md / rules.md keep their on-disk content instead
  of being overwritten by a stale page snapshot
- Personalization is re-fetched when the settings page mounts and when the window
  regains focus, so persona/rules written by the AI or an external editor show up
- Title summarization sends the session-affinity header required by OpenCode and
  similar gateways, fixing `MissingSessionID`; OpenCode's `x-opencode-log-id` /
  `cf-ray` response headers are logged to help diagnose dropped streams
- The browser drag tool description now states that both endpoints must be visible in
  the current viewport (ref-based drags no longer scroll)

### Fixed

- Whole-payload saves from the settings/onboarding pages could overwrite rules the AI
  had just written; persistence failures no longer report success, and absent fields
  are no longer treated as clears
- Clearing a built-in service's model filter made manually added out-of-catalog models
  reappear in the full list; the last-used model could point at a removed entry
- Browser dialogs: `evaluate`, clicks and typing no longer wait 10 seconds when an
  alert/confirm opens; the dialog handler now bypasses the command queue, timeout
  detection uses an error type, and timers are cleared after normal returns
- Browser screenshots: out-of-viewport clips enable `captureBeyondViewport` (they
  previously came back blank); `maxDim` and the 16-megapixel budget are computed in
  physical pixels (excluding page zoom), so Retina no longer produces double-size
  edges; the `capturePage` fallback also honors `maxDim`
- Browser input: right/middle-click `buttons` bitmasks are correct (they used to
  include the left button); ref-based drags share one scroll state so resolving the
  target no longer moves the source; Shift+character types correctly and Cmd/Ctrl/Alt
  shortcuts no longer insert an extra character
- Share screenshots apply the device pixel ratio on Retina, avoiding 4× pixels,
  texture budget overruns, and false "content too long" errors

## [1.2.3] - 2026-11-22

### Added

- In-app release notes and upgrade dialog: an update timeline under Settings → About,
  with a post-upgrade summary; first installs and remote/web clients are not interrupted
- Manual stop and idle auto-reclaim for background tasks, with a Stop button on running
  rows in the quick view
- A self-diagnostic snapshot when PTY spawn fails, to trace rare startup failures on
  long-running instances
- "Fetch models" improvements for custom providers: pagination (up to 20 pages), a union
  across candidate endpoints, and support for `data` / `models` / `items` / `result` /
  `list` envelopes plus more ID aliases
- Batch paste into the model input via newlines, commas, semicolons, tabs, full-width
  separators, or JSON arrays

### Changed

- The changelog upgrade dialog now uses a flat, card-less list; the version and date
  are folded into the subtitle
- The Cmd+Q hold-to-confirm duration is shortened to 1.5 seconds
- Unified endpoint validation and normalization for model configuration: pasted
  `/v1/models` or `/chat/completions` URLs converge to the base URL, and save, fetch and
  test share one gate
- "Fetch models" now logs diagnostics (raw/parsed counts, pages, truncation; URL queries
  are redacted) and warns in the dialog when the 20-page cap is reached
- Auto-discovery still skips image/embedding models; the form now says so and the skipped
  IDs are logged

### Fixed

- A large skill bundle could exhaust the directory-signature budget, preventing later
  installed skills from hot-reloading
- The model input accepted invalid IDs with spaces/brackets and gave no duplicate
  feedback; an uncommitted draft could be silently dropped on save
- Fetch/save could proceed with an invalid URL, full endpoints could produce
  `/models/models`, and the first candidate endpoint could shadow a more complete list
- New chats no longer restore a deleted workspace after project deletion or the pill's ×
- Missing `key` warnings in the session context menu
- Missing execute permission on the packaged spawn-helper
- Background-task stop could hang or hold the management queue
- The inbox "Mark all as read" sweep could hang on failed reports left in the
  needs-attention state; failed reports are now marked read and archived, while
  unresolved approvals, questions and goals are only marked read
- Main-process builds failed because `logging` did not export `logErr`; switched to
  the existing `logError`
- Late frames written after stdout ended could trigger an uncaught `write after end`;
  task-session `project_dirs` lookups also spammed error logs

### Removed

- `apps/mobile` moved to its own repository (the desktop remote gateway and pairing are
  unaffected)

## [1.2.2] - 2026-11-21

### Added

- Custom search services now support **whole-JSON configuration** and
  **one-click cURL import** (with schema and parser unit tests)
- `resultsPath` for custom APIs now unwraps **stringified JSON arrays**
  (double decoding) — compatible with aggregator gateways such as deepcode
  that return `{"result":"[{…}]"}` (verified in practice)

### Changed

- The Key row now appears on demand and hints where the key is injected:
  credential input only shows when the template references `{{apiKey}}`,
  and the hint explains whether the key goes into the URL, headers, or body
- The request-body template and Headers input now have a fixed width;
  full-width punctuation is detected on validation failure with a dedicated message

### Fixed

- The parallel tool list in run_code's description is now generated from the
  tools actually available — it no longer claims WebSearch exists after it is disabled

## [1.2.1] - 2026-11-21

### Added

- Five Chinese-style themes (Blue-and-white porcelain / Ink wash / Lacquer with
  gold / Celadon crackle / Mòwén bamboo) and built-in wallpapers
- Theme import upgrades: JSON editor, `$schema` validation, one-click refill of
  the current theme
- **macOS Intel (x64) installer** — previously Apple Silicon only; the minimum
  system version is now explicitly macOS 13 Ventura (determined by Electron 44),
  distributed for both arm64 and x64

### Fixed

- Handles / inspiration panel / inbox actions now follow theme tokens

## [1.2.0] - 2026-11-21

First open-source stable release.

### Added

- Open-source launch: Apache-2.0 license, NOTICE and third-party dependency list
  (auto-generated, 1830 packages)
- Bilingual README / README_EN interface previews (10 real screenshots) and
  community entry points (Feishu group)
- CI gates: PR / push automatically runs typecheck and the full sidecar test suite
  (2772 cases)

### Changed

- Default web search now uses the official API that requires your own key; the
  built-in third-party proxy endpoint was removed
- GitHub access acceleration now defaults to the official source; acceleration is
  an explicit user choice (`PI_GITHUB_MIRROR` can set the distribution default)
- Repository renamed: `kova-electron` → `kova` (development and release repositories merged)

### Fixed

- Git history rewritten to remove a company email committer identity
- NOTICE now includes the MIT upstream attribution for the design-md theme directory
- README acknowledgements remove Univer / Leafer, which have moved to separate repositories
