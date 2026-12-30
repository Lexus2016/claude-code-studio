# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**Claude Code Studio** — lightweight web UI for Claude Code. Express.js backend + vanilla JS frontend, no build tools required. Chat with Claude via WebSocket, with multi-agent orchestration, MCP server support, skills, and SQLite history.

## Commands

```bash
# Development (auto-reload)
npm run dev        # node --watch server.js

# Production
npm start          # node server.js

# Docker
docker compose up -d
docker compose logs -f claude-chat

# Desktop app (Electron)
npm run electron:dev   # run the desktop shell from the working tree
npm run dist:mac       # signed + notarized arm64 dmg/zip; needs the Developer ID cert and
                       # electron-builder.env on this Mac (docs/electron-desktop/MAC-SIGNING.md)

# Release: two steps, and macOS is NEVER built in CI
# 0. commit the CHANGELOG.md section and the `> **vX.Y.Z** —` line (inside the
#    "Release and upgrade notes" <details> block, ~line 158) of
#    README.md / README_UA.md / README_RU.md first: release.js refuses without them
#    (`npm run release 9.1.0 -- --skip-notes-check` to go without). It also refuses off main,
#    behind or ahead of origin/main, with anything uncommitted, for a version that is not higher
#    or a tag that exists — all problems at once, before anything is changed.
npm run release <patch|minor|major|x.y.z>  # bump, commit, tag, push → GitHub Release (its notes ARE
                                            # the CHANGELOG.md section); CI builds Windows/Linux
npm run release:mac                         # on the Mac with the cert: build, notarize, verify, upload
                                            # (waits up to 15 min for the Release: CI runs the tests first)
```

No linting and no build step configured. `npm test` chains 152 test files under `test/`: 27 DOM-less render/UI-logic tests (`test/render/*.test.mjs`, run through `node --test`) plus 125 plain-`node` suites in `test/` covering the focused workspace and its Back/Forward history (`focused-workspace.test.js`, `secondary-navigation.test.js` — see "Focused workspace navigation" below), the form workflows of every section (`settings-ux`, `team-forms-ux`, `section-controls-ux`, `page-forms-ux` — see docs/SECTION-CONTROLS-REVIEW.md), the sidebar rows and chat delete (`sidebar-ux.test.js` runs the real `delSess`/`delSelectedHist` in a `vm`: a 409 `UNMERGED_WORK` is asked about and resent with force, never swallowed — both doors used to close the tab and reload, so the chat came straight back; and it pins that hover-only row actions take no width on a mouse), the task delete's 409 `UNMERGED_WORK` on BOTH task screens (`task-delete-unmerged.test.js` runs the real `_taskDeleteRequest` of `kanban.html` and `schedule.html` in a `vm`: a refusal asks again naming the branch and the worktree, Cancel destroys nothing, a confirmed retry is the only request that carries `?force=1`, and a forced attempt refused again is reported rather than asked again — before #160 both screens surfaced the raw refusal and a task holding unmerged work could not be deleted there at all), the finished-task cleanup (`task-purge.test.js` pins the decision table — only `done`/`cancelled` cards are candidates, an unreadable tree reads as keep, a running card is never one — and drives the per-card merge/force-delete paths in a `vm`; `task-purge-e2e.test.js` boots a real server against a real repo: the bulk purge removes a clean card with its branch, hands back a card holding an unmerged commit in `review` instead of destroying it, and that card is then merged and deleted), the overload detector, env load order, multi-agent results, terminals, bots, telegram, updates, kanban scheduling, the Kanban card's run-settings badges (`kanban-run-badges.test.js` pins the card's model/effort/engine chain against the one `startTask` actually resolves — the two live in different files and the card silently lies when they drift), the board-only `create_task` status (`task-backlog.test.js`), session expiry (`session-expiry.test.js` boots a real server TWICE against one `APP_DIR`, ages sessions in SQLite between the boots, and pins that expiry removes the worktree, branch and queued messages of a clean session while keeping one with uncommitted work, its Kanban cards, and an orphan tree younger than an hour), the external agents' model/effort catalogs (`agent-catalog.test.js` — #123: the Settings form and `POST /api/external-agents` both carry them, and the browser's comma parser is RUN against the server sanitiser so the two cannot drift), the Kanban group form (`kanban-group-button.test.js` RUNS the real `buildChainForm` in a `vm` context so a stray free variable in its template throws there instead of silently killing the modal — see #115 — and parses every inline `<script>` of the board), the on-screen terminal keys (`terminal-keys.test.js` runs the real #117 block from `index.html` in a `vm`: the Esc/Tab/arrow bytes including SS3 under DECCKM, a ONE-SHOT Ctrl that applies to the next key from either the row or the phone keyboard, and that a tap never takes focus — a focused button closes Gboard on every key), the keyboard-aware app height (`mobile-keyboard-viewport.test.js` runs the real #164 block in a `vm`: a keyboard-sized shrink of `visualViewport` while a textarea, input or contenteditable has focus pins the body to exactly that height, a pinch-zoom and a toolbar-sized shrink without focus leave the page alone, and closing the keyboard drops the override instead of leaving a stale one), i18n completeness, the always-visible subscription usage chip (`usage-indicator.test.js` runs the real renderer in a `vm`: five_hour and seven_day keep separate slots so one event never erases the other, a window whose reset time passed is dropped instead of rendered as 0%, the chip stays neutral below 80% and follows the alert thresholds above it, and an `allowed` event below the threshold renders the chip instead of clearing it — #157), the config precedence resolver plus its secret masking, usage-limit detection, authentication-failure classification (`auth-errors.test.js`, which pins that the detector runs BEFORE the auto-continue in all three agent loops — a reorder there silently restores #86), the filesystem path guard (including the SVG sandbox header and the symlink rule on the `@`-mention search endpoints) plus the tunnel-blocks-terminal rule, WS session re-subscription, the SSH remote CLI-session import, the live engine pane / interactive-prompt watchdog, the subscription engine's spawn command (`engine-spawn-cmd.test.js` starts a real tmux session with a 40 KB system prompt and asserts the child's argv byte-identical — the tmux command may never carry the prompt inline, see #96), the opt-in idle reaper (`engine-idle-reaper.test.js` pins the decision table — a running turn, an attached viewer, a pending prompt and a spinner still animating all keep the pane, while a pane past `CCS_ENGINE_IDLE_KILL_MS` is killed, and an unknown clock is started instead of trusted — and drives a real tmux pane, where a control client must count as a viewer), the engine's busy detector (`pane-busy.test.js` — #130: a finished subagent's `Done (… · 8s)` line, a ticking statusline or a typed draft must NOT read as a running turn, while the spinner line still does), the replay of an open engine prompt to a reloaded page (`engine-prompts.test.js` drives the store and pins all three call sites; `engine-prompt-replay.test.js` boots a real server whose fake `claude` draws the trust screen and checks that a foreground subscribe gets the prompt while a `noCatchUp` one and a subscribe after the turn do not), the interactive TUI's first-run screens (`claude-firstrun.test.js` reads the theme picker, trust question and Bypass Permissions warning CAPTURED from CLI 2.1.288 in `test/fixtures/claude-tui/`, pins the config seed, and drives `runInteractiveSingle` against a fake `claude` drawing the trust screen to prove nothing is pasted into it), the cross-project global workspace aggregation, the full-text search over message bodies (`message-search.test.js` boots a real server TWICE against one `APP_DIR` and pins the upgrade path — messages written before the index existed are found after the fill, tool and thinking rows are not indexed, a deleted chat takes its rows out, a query full of FTS5 operators is searched for literally and never 500s, and the project filter neither widens nor leaks — see "Full-text search over message bodies"), the add-project-from-Git-URL endpoint (`git-clone.test.js` boots a server whose `PATH` holds a fake `git` and pins the transport allowlist, the `--` argv shape and the failure cleanup — see #94), the rule that an SSH credential never leaves the server process, the macOS release config (`mac-signing.test.js` — the Apple Events entitlement, arm64-only targets, and that CI never builds macOS) and the local mac release (`release-mac.test.js` — nothing is uploaded until spctl says `Notarized Developer ID` about the app and the app inside the dmg), the Windows command-quoting oracle, the auth token lifecycle, the multi-agent dependency scheduler (waves, plan sanitising, and the rule that a failure warning must survive dep-context truncation), the SSH stream parser's three guards, the SSH run's termination guarantee (`ssh-termination.test.js` drives `ClaudeSSH.send()` through a fake ssh2 `Client` in `require.cache` and asserts `onDone` fires EXACTLY once on every ending — a missed one hangs the chat forever, a doubled one re-emits stderr) and the recovery contract of "Restart Session" (`session-restart.test.js` boots a real server against a fake `claude` that never exits, then pins that a restart ABORTS that turn and releases the session instead of refusing), the remote non-interactive shell environment (`remote-env.test.js`, which runs the generated prelude through real `bash -lc`: it must parse, print nothing on stdout, and never end on a false test — the caller chains `&& claude …` behind it), the remote CLI-list framing parser, the bot inbox's SQL seam (`bot-inbox.test.js` pins that `from_bot AS "from"` keeps the exact key `planInboxDelivery` reads — rename one without the other and every letter is silently retired as malformed), the one-time config/.env migration onto CCS_CONFIG_PATH and the mid-task clarification delivery contract on the subscription engine (`interrupt-delivery.test.js` — pins that the tmux injection block sits BEFORE the poll loop's completion `break`, that draining does not imply delivery, that a failed paste is re-queued and warns non-terminally, and that the task runner passes the same callbacks the chat path does), the CLAUDE.md / AGENTS.md discovery rules (`agents-md.test.js`, which also pins that AGENTS.md reaches the subprocess as `--append-system-prompt` and never as `--system-prompt`), and the remote file browser's three guard layers (`remote-files.test.js` runs the generated POSIX script through a real `/bin/sh` against a temp tree that contains symlinks OUT of the project; `remote-files-api.test.js` boots a server against a fake remote via `CCS_REMOTE_EXEC_HOOK` and drives `/api/files` the way the SPA does), the editor deep links (`editor-links.test.js` pins the two URI shapes literally — the browser link puts `vscode-remote` in the AUTHORITY and the CLI argument puts it in the SCHEME, and collapsing the two silently breaks one path; `editor-open-api.test.js` boots a real server with `PATH` pointed at an EMPTY directory, which both makes the `opened:'client'` fallback deterministic and guarantees the suite never launches an editor window on a developer's desktop), and the new-chat defaults chain (`chat-defaults.test.js` pins the pure resolver — the built-ins are asserted to be exactly what the SPA hardcoded before #58, and the choice lists to be exactly the toolbar's `data-v` sets and `MODEL_MAP`'s aliases; `chat-defaults-api.test.js` boots a real server in a throwaway `APP_DIR` and pins that a project writes back a SPARSE override object — a five-key snapshot passes every other assertion in that file and still breaks the feature). Tool calls have ONE door (`tool-input.test.js` pins the cap, the valid-JSON and idempotence rules and COUNTS the places that write a tool row or build a tool frame; `tool-input-api.test.js` drives a real server against a fake `claude` that emits a 50 KB Write, an Edit with two 30 KB fields and a 2 KB Bash command, and reads the WebSocket frame and the SQLite row back — see "A tool call's stored size"; `tool-text-offsets.test.js` pins where in the turn's text each call is stored, on every path, by behaviour and by a per-call-site source pin — see "Where in the text a call happened"; `turn-timeline-api.test.js` drives a real server against a fake `claude` that plays three turns and asserts that the structure the page builds LIVE from the WebSocket frames equals the one it builds on RELOAD from the stored rows, plus every refusal of `GET /api/sessions/:id/tool-inputs`; `test/render/turn-timeline.test.mjs` runs the real segmenter, reconcile, rebase and the group rows on a small fake DOM — see "The turn as a timeline"; `tool-result-door.test.js` runs the real `addToolRow`/`saveToolResult` and their SQL on an in-memory database, `tool-result-api.test.js` drives a real server against a fake `claude` that answers calls with failures of every shape, and `ssh-tool-result.test.js` does the same through a fake ssh2 client — see "What a call answered"; `test/render/tool-diff.test.mjs` runs the real `toolDiff`, its DOM card and the group's summary — see "What a call changed"), the merge review (`git-review.test.js` parses literal `git diff` / `git merge-tree` output; `git-review-api.test.js` boots a real server against REAL repositories with a clean and a conflicting branch, merges to check the prediction, and uses a fake `git` on `PATH` for an old git and a failing `merge-tree`; `test/render/git-review-ui.test.mjs` runs the real dialog — see "Review before merge"), and three small interface fixes (`small-ui-wins.test.js` runs the real autoscroll listeners and the question-card keyboard handler in a `vm` — see "Autoscroll and question cards"). A queued message can be promoted to a clarification (`queue-send-now.test.js` boots a real server against a `claude` that never finishes and pins the frames, the queue, the persisted row and the two refusals, and runs the real pill builder and action in a `vm` — see "Send now on a queued message"), and the attention signals (`test/render/attention.test.mjs` runs the real title counter, permission gate and notification builder on a fake DOM and a fake `Notification`; `activity-waiting-api.test.js` boots a real server against a `claude` that asks the user a question and pins the Activity `waiting` mark — see "Attention"). On the render side, `tables.test.mjs` also pins the ReDoS bound in renderMd step 3.4, `xss.test.mjs` runs 24 adversarial payloads end-to-end, and `forged-tokens.test.mjs` covers the case where user text contains the renderer's own placeholder control bytes, and `pane-font.test.mjs` pins the clamp DIRECTION of `_fitEnginePaneFont` (a wide engine pane may only shrink; a narrow split pane must be allowed to grow), and `engine-default.test.mjs` pins three ways the UI and the chat disagreed about the engine: the mobile sheet's engine chips (the API chip ships `on`, so a sync that skips the group blanks both), `send()` waiting for `/api/version` to supply the configured default before it reads `curEngine`, and `checkVersion()` applying that default even when the last script block (home of `loadTerminalCapability`) has not been parsed yet. The third is the cause of the other two looking like they did nothing: that call threw a `ReferenceError` into `checkVersion`'s own `catch {}` and skipped the configured engine, the chat defaults and `loadBots()`. Three rules on the wait, each found by an independent review of the first version: it is bounded by `VERSION_WAIT_MS`, never indefinite; it never applies to a user who already clicked an engine chip (`_engineUserPicked` — set by `setOpt`/`setMobOpt`, cleared by `resolveEngineForView()`), whose pick neither the wait nor `checkVersion()`'s resolve may overwrite; and it waits on the LOCAL version reply only — the GitHub release lookup is `_checkLatestRelease`, deliberately not awaited, or a firewall that drops packets to GitHub would add the full bound to every send. Keep literal `<script>` tags out of comments in `index.html` — `script-scope.test.mjs` counts them as block boundaries. `script-scope.test.mjs` pins which `<script>` block a helper is declared in — declarations hoist only within their own block, so a helper used by `loadSess()` must not live in the terminal block at the bottom of the file. Note the glob: a file under `test/render/` whose name does not end in `.test.mjs` is NEVER run — `_load.selftest.mjs` sat there unexecuted until it was renamed to `loader.test.mjs`. It runs serially and aborts on the first failing file. `.github/workflows/ci.yml` runs it on every push and PR to `main` (tmux installed, so the five tmux-dependent suites do not self-skip).

## Architecture

**Single Node.js process** serves everything:

```
server.js          — Express HTTP + WebSocket server (main entry point)
auth.js            — Token/session auth (bcrypt, 30-day tokens, data/sessions-auth.json)
claude-cli.js      — Spawns `claude` CLI subprocess, parses newline-delimited JSON stream
public/index.html  — Single-file SPA (embedded CSS + JS, dark theme)
public/auth.html   — Login/setup page
config.json        — MCP server definitions + skills catalog
data/chats.db      — SQLite: sessions + messages tables
data/auth.json     — bcrypt password hash + display name
skills/*.md        — Skill files concatenated into Claude system prompts
workspace/         — Claude Code working directory (WORKDIR env var)
```

## Key Flows

**Chat request → response:**
1. Client sends WS message `{ type: 'chat', text, mode, model, mcpServers, skills }`
2. Server loads session from SQLite, builds system prompt from active skill `.md` files
3. Routes to `runCliSingle()` (spawns `claude` subprocess) or `runSshSingle()` (remote SSH)
4. Streams JSON chunks back to client via WebSocket as text blocks + tool_use blocks
5. Stores all messages in SQLite with `session_id`, `role`, `type`, `content`, `tool_name`, `agent_id`

**Multi-agent mode:**
- Orchestrator generates JSON plan (2-5 subtasks with `depends_on`)
- Each agent runs independently, results passed as context to dependents
- All messages tagged with `agent_id`

**Authentication (first-run setup):**
- `/api/auth/status` → redirects to `/setup` if `data/auth.json` absent
- Setup: bcrypt hash (12 rounds) saved to `data/auth.json`
- Login: 32-byte hex token, 30-day TTL, stored in `data/sessions-auth.json`
- Protected routes check cookie `httpOnly` or `x-auth-token` header

## SQLite Schema

```sql
sessions: id, title, created_at, updated_at, claude_session_id, active_mcp, active_skills, mode, agent_mode, model
messages: id, session_id, role, type, content, tool_name, agent_id, created_at
messages_fts: FTS5 (external content = messages, filtered: type='text' AND role IN user/assistant)
message_search_meta: key, value        -- 'fill' = 'done' once the first fill has run
chat_resumes: session_id (unique), resume_at, prompt, reason  -- #196: a chat waiting out an account usage limit
```

WAL mode enabled. `claude_session_id` enables Claude Code session resumption.

## Configuration

Environment (`.env`, see `.env.example`):
- `PORT` — default 3000
- `SESSION_SECRET` — auto-generated if empty
- `WORKDIR` — Claude working directory, default `./workspace`
- `TRUST_PROXY` — set `true` behind nginx/Caddy
- `MULTI_AGENT_MAX_PLAN` — max agents in one chat multi-agent plan, default 8. Also the
  schema's `maxItems`; the plan is re-capped after parsing because the regex-recovery path
  bypasses the schema.
- `MULTI_AGENT_CONCURRENCY` — max `claude` subprocesses alive at once inside one wave,
  default 3. A wave still runs every member; this only bounds how many at a time.

**Models** — the UI exposes four choices: `haiku`, `sonnet` (default), `opus`, `fable`. The short aliases are mapped in `claude-cli.js` (`MODEL_MAP`, lines 81-89) and passed to the `claude` CLI **as-is** (`opus`→`opus`, `sonnet`→`sonnet`, `haiku`→`haiku`, `fable`→`fable`); the CLI resolves each alias internally. `server.js` defines no model map — it defers to `claude-cli.js`. Dated model IDs are kept commented out in `MODEL_MAP` and are not used.

## MCP & Skills

- MCP servers defined in `config.json`, instantiated per-request (not persistent processes)
- Skills are `.md` files in `skills/` — contents concatenated into system prompt
- Both configurable via API (`/api/config`, `/api/mcp/*`, `/api/skills/*`) or config editor UI

## Docker

Node 20 Bookworm image. Named volumes: `data`, `workspace`, `skills`, `claude-home`. Healthcheck: `GET /api/health` every 30s.

---

## Project Conventions

### No-Build Philosophy
This is intentional — do not introduce build tools.
- **No webpack, vite, esbuild, rollup** — zero build step, ever
- **`public/index.html` is a single file** — embedded CSS + JS, dark theme. Do not split it into components or separate files.
- **No TypeScript** — vanilla JS throughout
- **No CSS frameworks** — vanilla CSS only

### Agent modes

`sessions.agent_mode`: `single` (default), `multi`, `dispatch`, `conversation`.

**`conversation` — a room of bots.** 2-6 of the project's bots take SERIAL turns on one
user message, for at most 3 rounds / 10 messages, then the room closes with ONE artifact.
`runConversationRoom` in server.js; the decision logic (`planRoom`, `parseRoomReply`,
`roomShouldContinue`) is pure and lives in `bots.js`, pinned by `test/bots.test.js`.

Three invariants — breaking any of them is what the design was built to prevent:
- **The room is the only dispatcher.** `_ccs_bots` is deliberately NOT injected, so no bot
  can call `message_bot` inside a room. Two dispatchers would give one bot two owners in
  one turn, and the UI's turn state is keyed by handle (one slot per bot) — the second run
  would overwrite the first's chip.
- **Serial, never parallel.** Two bots writing at once interleave into an unreadable
  transcript, and the room's value is that it reads as a conversation.
- **Never nested inside a multi/DAG wave.** It is a leaf that emits one artifact; that is
  what keeps "exactly one budget object per turn" true.

A `PASS` must OPEN a reply ("the tests pass now" is a contribution, not a decline).
`@user` escalates only as a standalone token — `@@handle` addresses a peer, and neither
`superuser` nor an email address reaches the human. Escalation outranks every other stop
condition: once a bot has asked the human something, more bot turns only bury the question.

Each round runs a FRESH CLI session per bot rather than resuming that bot's long-lived
chat session — a room turn carries its whole transcript in the prompt, and resuming would
splice the room's rounds into the thread the bot uses when mentioned normally.

Not built: the room's artifact is not yet consumed by a DAG node (roadmap item 6b).

### Engines
- `api` (default) — headless `claude -p` via `runCliSingle` in server.js
- `subscription` — persistent interactive tmux session (one per chat) via `claude-interactive.js`, billed on the Claude Max subscription (UI button "Subscription"). MCP servers passed via `--mcp-config` at spawn; systemPrompt via `--append-system-prompt` at spawn; config changes (skills/mode/MCP/model) auto-respawn the tmux session with `--resume` — verified to keep writing to the same transcript jsonl. Image attachments saved to temp files, paths appended to the prompt. maxTurns is not applicable. Choice persisted per session in `sessions.run_engine` (the `engine` column belongs to telegram-bot.js — do not reuse it).

**Interactive prompts (#20).** A subscription turn can stop on a blocking select
widget (permission question, plan approval, AskUserQuestion). `paneAwaitingInput()`
in `claude-interactive.js` recognises it structurally — ≥2 numbered option lines in
the last 24 pane rows AND a caret (`❯➤►▶›»>`) on one of them — checked only when the
spinner is stopped and no new transcript bytes arrived, confirmed over 2 polls (~3s).
The engine then emits `input_needed` / `input_resolved` on the chat socket (new
message types; the `chat`/`text`/`tool_use`/`done`/`error` shapes are untouched) and
widens its quiet-exit budget by `CLAUDE_PROMPT_GRACE_MS` (default 5 min) so the
watchdog stops declaring a blocked turn "done". The answer is typed through
`/ws/terminal?session=<id>&view=engine`, which ATTACHES a viewer to the engine's own
`ccs-<id>` pane — it never creates one, and ignores `resize`/`kill`.

**A draft in a named chat is not a widget.** `claude --name X` draws X into the input
box's top rule (`──── X ─`, captured in `test/fixtures/claude-tui/named-draft.txt`), and
`--resume` without `--name` draws whatever title an earlier `-p --name` run stored —
measured on 2.1.311, so studio panes were labeled before the engine passed a name. The
unlabeled `RULE_RE` did not see that box, so a numbered draft (`❯ 1. fix tests`) read as
a permission prompt: a false `input_needed`, a 5-minute grace, no clarification typed.
The engine now LAUNCHES with the chat's `--name` (`cleanSessionName`, shared with
`claude-cli.js`), records it as `CCS_NAME` in the tmux env, and every widget-detector
call passes it back as `{ boxLabel }`. A labeled rule is a box top ONLY when its label
equals that value — the chat's title, not TUI wording (residual: a chat titled exactly
like a labeled dialog header sitting right above its caret; none is known on 2.1.311);
no recorded name (an older pane, an untitled chat) is exactly the unlabeled rule. Two
more rules: the numbered detector skips only the box's OWN lines, before counting its
24-line tail, so no draft hides a widget above the box, however long; the unnumbered
one still stops at a box caret, because that is
its only defence against history (tool output indented under a past `❯ prompt` reads as
a sibling option). `pane-busy.test.js` pins the cases and every server.js engine door.

**Answer buttons on the banner (#131, proposal 8).** `input_needed` from the poll loop
now carries `options` and `promptKey` when `promptOptions()` finds ONE numbered widget
(the last run 1..k in the tail, exactly one caret, 2..9 options); the banner renders a
button per option. Measured on CLI 2.1.311 (`test/fixtures/claude-tui/askuserquestion-*.txt`):
a digit selects AND confirms, so one digit is a whole answer — a two-question
AskUserQuestion moves to question 2, then to a numbered "Submit answers" screen, all
without leaving the "awaiting" state. Hence the loop RE-ANNOUNCES when the key changes
in place. The key is the WHOLE widget as text (frame to the last option's own indented
description, untruncated labels, right-hand `│` border stripped), only the caret blanked —
but NOT the footer under it, whose wording changes while the same question waits
(`ctrl+g to edit in Vim` appears once "Type something." has focus) — a key of a
few context lines plus labels let two questions collide, which is a button answering the
wrong one. The `engine_prompt_answer` frame carries only `{promptKey, choice}`; the server
refuses it unless `enginePrompts.current()` holds that key on a live turn, and
`answerPrompt()` re-captures the pane through an EXACT tmux target (`=ccs-<id>:` — a bare
`-t` prefix-matches another session) and types one digit only if the same question is
still on screen. `advanced:false` (the widget did not move: "Type something." opens a
text field, a checkbox toggles) sends the user to the live pane. A digit that went in
CONSUMES the prompt (`enginePrompts.consume`, keyed): its options leave the stored frame,
so neither a reload nor a second window can redraw buttons and type into whatever the
pane shows next. The answered key is REMEMBERED for the live turn (`track()` returns the
frame it kept, and the engine sends that one): the engine emits `input_resolved` for a
transient blip and then announces the same question again, which would otherwise bring
the buttons back. Forgotten on the engine's turn-END edge (`onPromptState(null,
{turnEnded:true})` from its `finally`, distinct from a prompt closing) or when the turn
is seen dead; capped at 32 keys, and `engine_prompt_consumed` strips them from every watcher's banner and
tab state; replies carry `promptKey` so a late one never touches the next question's
card. Residuals, stated: the capture and the `send-keys` are two tmux calls, so a person
answering in the live pane in that same instant moves the digit to the next question;
two IDENTICAL prompts in a row share a key, so the second gets "Open pane" only. Startup screens carry
no options on purpose. Not behind the tunnel rule: that rule withholds a SHELL, and this
socket can already steer the same agent with a chat message. Residual: a pane launched
before #147 (no `CCS_NAME`) still reads a numbered draft as a widget, so it gets buttons
that would type a digit into the draft. Pinned by `test/prompt-answer.test.js` and
`test/render/prompt-buttons.test.mjs`.

**A false "busy" holds a finished turn open (#130).** Every exit of the poll loop except
the idle watchdog requires `!paneBusy()`, so a pane that reads busy forever ends a turn
the TUI finished long ago as a 10-minute timeout. When an input box is recognised
(`_conversationAboveInputBox`), both content signals look only at the conversation ABOVE
it — the box holds a human's draft and the statusline below it may tick on its own — and
the timer signal matches only a spinner-shaped line (`SPINNER_TIMER_RE`, a verb ending in
`…`) in the last few lines above the box, because CLI 2.1.311 also prints
`Done (3 tool uses · 12.4k tokens · 8s)` for a FINISHED subagent. No box recognised (a
dialog replaced it) → the whole pane is diffed as before, but the timer must STILL be
spinner-shaped: with the old regex a `Done (… 8s)` line above a permission dialog read
as busy, which forces `awaiting` false, so `input_needed` was never sent and the turn
hung on the question the user was meant to answer. Rules from two review rounds: the
box's lower rule must sit within `BOX_FOOTER_MAX_LINES` of the bottom, or a
rule/caret/rule block quoted in the history would truncate the pane and hide a live
spinner; the top rule is the NEAREST rule above it (three dashes suffice — a narrow pane
leaves few before a long label — and a mismatch returns null, never a search further up,
where a rule over an old `❯ prompt` would cut the spinner off); and the labeled top rule a
chat opened with `--name` draws (`──── <name> ─`) is accepted by `BOX_RULE_RE` ONLY —
`RULE_RE` stays unlabeled, because widening it lets a dialog under a labeled header read
as the input box and silences the #20 prompt detector. The idle-timeout error names the
signal that last held the pane busy.

**A quiet turn is not a finished one (#156, #154).** The chat is fed from the transcript,
which the CLI appends per COMPLETED message, so a long message or a silent command leaves
the chat with nothing new while the pane works. Three rules, measured on CLI 2.1.337:
- **The transcript says a command is still running: its `tool_use` has no `tool_result`.**
  Results live in `user` records, paired by `tool_use_id` (every result in a real
  transcript matched an earlier call, and an Esc interrupt is answered too).
  `trackToolCalls()` keeps the open set; `quietNetVerdict()` returns `hold`, not `finish`,
  while it is non-empty. Gating the net on "the pane reads idle" would have added nothing:
  `quietPolls` only climbs while the pane is NOT busy, so it always was — and a long
  foreground command is exactly where the busy detector can read idle. A dead tmux session
  releases the hold. The idle watchdog stays keyed to transcript bytes ALONE: letting a
  busy pane bump it is the #130 bug again, and `engine-turn-end.test.js` pins that. A
  command silent for longer than `CLAUDE_IDLE_TIMEOUT_MS` ends as an error that names the
  unanswered calls, not as a silent "Done".
- **A turn's messages are joined with a blank line, on the wire and in the row.**
  Each transcript record is a COMPLETE assistant message; concatenated bare, two of them
  read as one sentence and a clarification's reply vanished into the end of the answer
  before it (#192). `turnTextPiece()` uses the same `"\n\n"` the API engine puts between
  messages (`stream-events.js`), and `textAt` offsets stay on message boundaries.
- **The exit reason rides `resultMeta.exitReason`** into the existing `done` frame
  (`end_turn`, `quiet`, `aborted`, `idle_timeout`, `hard_cap`, `no_reply`). The default is
  `end_turn` and only the net overrides it, so the pinned completion statement
  (`interrupt-delivery.test.js`) is untouched. A turn closed by the net, or one that left
  a background shell running, appends a `---`-fenced status line to the text — a
  headless run loses a background shell with the turn, the TUI does not: the pane carries
  on by itself and that follow-up is not streamed. It is PULLED, not streamed: the
  session-bar **Catch up** button (`/api/sessions/:id/catch-up`) and, since #192, a 10 s
  watcher that reads the same body (`catchUpSession`) for every idle `ccs-*` pane whose
  cursor is already set and whose transcript grew, then tells the open pages
  (`caught_up`). Streaming it live would need a rule for which unsolicited turn a chat may
  adopt, and was not built. Every engine turn the server itself read moves the cursor
  (`syncTranscriptCursor`), or the watcher would import it a second time;
  `engine-auto-catch-up.test.js` pins the once-only import against a real pane.
- **`engine_alive` is state, not pane text** (the pane is never the primary signal; its
  wording changes between versions). One small frame every few polls, only once the chat
  has been silent ~9 s, only while the pane reads busy or a tool call is open, never
  while a prompt banner already explains the silence; `alive:false` clears it when the
  transcript grows or the turn ends. The SPA paints it for the visible tab and also clears
  it on `done`, `error`, a tab switch and after 20 s without a frame.
`CLAUDE_QUIET_POLLS` (default 12 polls, ~18 s) is a test hook, like `CCS_REMOTE_EXEC_HOOK`.

**The engine's clock and its place (`engine-sleep-gap.test.js`).** Two ways a healthy turn
ended as a timeout or a silent "went idle":
- **A suspended process is not a quiet agent.** The idle watchdog compares wall-clock times,
  so the first poll tick after a laptop woke read "no activity for N min" over a turn whose
  transcript was growing. `suspendedMs()` spots a tick that came more than `SUSPEND_GAP_MS`
  (30 s) later than it was due and the loop shifts the whole overrun out of the idle cursor,
  the chat's silence clock and the hard cap — BEFORE any of them is read, and before the
  transcript is, so a reply written meanwhile is still seen. A slow tick (a busy event loop,
  a slow tmux) stays under the bound; a clock stepped backwards shifts nothing. A real
  silence still times out: the test's control scenario would catch a watchdog that was
  simply switched off. A sleep that lands BEFORE the loop starts (the few seconds of spawn
  and paste) is not covered; the window is seconds, not a turn.
- **Every transcript reader goes through `claudeProjectsDir()` (`claude-firstrun.js`),**
  which is `$CLAUDE_CONFIG_DIR/projects`, else `~/.claude/projects`. Read from CLI 2.1.337's
  own code, not guessed — and not run: starting a `claude` against an empty config dir was
  refused here. The engine (`findTranscript`) and the four local readers in `server.js`
  (thinking enrichment, CLI session list, import, `enrich-thinking`) used a hardcoded
  `~/.claude/projects`, so under a custom config dir the engine waited for a reply that was
  already on disk elsewhere. The remote readers are a different machine's `$HOME` and stay as
  they are.

**An open prompt outlives the page, not the turn (`engine-prompts.js`).** The engine
announces `input_needed` once; a page RELOADED while the turn waits has neither the
frame nor the tab state that redraws the banner. Every `runInteractiveSingle` call site
passes `onPromptState`, fed from `wsSendAll` (the one place both edges go through), and
`subscribe_session` replays the open prompt — only WITHOUT `noCatchUp` (a background tab
that never reloaded still has it and would be notified twice) and only while
`isSessionLive()`, so a prompt left behind by a crash between the two edges is dropped
instead of shown. Note the foreground subscribe also takes the turn's stream over
(`proxy.attach`), so the end of the turn arrives on THAT socket.

**Why tmux (and not node-pty):** the engine needs a PTY that survives the Node process and is readable/writable from outside it. `tmux` delivers that as a plain binary — zero new npm deps, zero build step, matching the project philosophy. `node-pty` (the cross-platform alternative) is a native module requiring compilation — rejected for that reason.

**Dedicated tmux socket — do not move terminals back to the default one.** `terminal-bridge.js` runs every tmux command through `-L ccstudio` (`TMUX_SOCKET`). Reason, from a real failure: an agent working in this repo ran `tmux kill-server` before a test run and destroyed every live studio terminal mid-work. `kill-server` is server-wide (per socket) — the `ccsterm-` name prefix protects nothing. On its own socket, no tmux command typed in a shell can reach studio sessions. `claude-interactive.js` (`ccs-` prefix, subscription engine) imports the same `TMUX_SOCKET` and routes every invocation through its own `tmuxArgs()` — both modules share one tmux server, which is what lets a browser viewer attach to an engine pane at all. Sessions left on the default socket by older builds are reported by `listOrphanedDefaultSocketSessions()` at boot and never killed automatically.

**A SPLIT window is composited, not sampled (`tmux-composite.js`).** Claude Code's
agent-teams splits whatever tmux window it runs in, one pane per teammate. Measured on
a live studio session: window 155x39, the user's own `claude` squeezed into 46x38 on
the left, four teammates at 108x9 stacked down the right, `pane-border-status top`, each
teammate named by `#{pane_title}`. Control mode is not a renderer — it hands the client
`%output %<pane-id> <bytes>` per pane and leaves composition to whoever is drawing — so
the viewer used to pick ONE pane, drop every other pane's bytes, and tell the browser to
shrink its xterm to that pane. The user saw a 46-column strip and nothing else.

- **The raw streams cannot be merged, and that is why this is not three lines.** Every
  pane addresses cursor positions LOCAL to itself; four TUIs writing into one screen
  buffer scribble over each other, which is the bug the pick-one-pane filter was
  introduced to stop. Re-addressing a live stream needs a terminal emulator per pane.
  `buildFrame()` composes from `capture-pane` snapshots instead, which are positionable.
- **The captures ride the CONTROL CLIENT, not `spawnSync`.** A control client answers
  every command with a `%begin`/`%end` block, so the compositor asks the client it
  already has. A `spawnSync capture-pane` per pane per frame is ~15 ms of BLOCKED event
  loop — the whole server, not just this viewer.
- **A reply closes on the `%end` carrying its own command NUMBER.** Pane content sits
  inside the block, and a pane showing the literal text `%end 1 2 3` — which this
  repository's own test output prints — would otherwise truncate the capture and blank
  half the screen. For the FIFO to line up, EVERY write goes through `sendCmd`,
  `send-keys` included.
- **Only changed rows are sent.** A Claude TUI repaints for every spinner tick; measured
  on a live four-pane session, the row diff holds a working window at ~1 fps and
  2.2 KiB/s. `capture-pane -N` is NOT the way to pad a row to the pane width (measured on
  tmux 3.7c: a 2-character row in a 60-column pane comes back padded to 15), and `\x1b[K`
  would erase every pane to the right — so a row is blanked with its own width of spaces
  and then rewritten.
- **`geometry` now carries the WINDOW, and the browser must size its xterm to that.**
  The composed frame is addressed in window coordinates. Reporting the mirrored pane's
  width is exactly what produced the strip. A split window is still never resized from
  the browser — tmux redistributes panes on the way down AND up and never restores the
  layout.
- **The primary pane is `pane_index` 0, never the ACTIVE pane.** Splitting makes the NEW
  pane active, so a viewer that re-derived its pane on attach re-pinned itself to
  whichever teammate agent-teams had spawned last. Every reconnect took that path — a
  server restart, an idle proxy timeout, a laptop waking — and the user's own agent
  vanished from a terminal that had been showing it a second earlier.
- **Borders are drawn here because tmux draws them client-side.** Control mode carries
  not one byte of them, and without the T-junction cells a seam has a one-cell hole
  wherever a horizontal border meets the vertical one.
- **`p.stdin` needs an `'error'` listener.** The compositor writes a command per frame,
  so a session dying mid-repaint lands a write on a pipe that has gone. EPIPE arrives as
  an `'error'` EVENT, not as a throw from `write()` — a try/catch does not see it and an
  unhandled one takes down the whole studio process. Observed; the sibling guard
  (`sendCmd` settling its waiter instead of hanging) is what `tmux-composite.test.js`
  can pin deterministically.


**Platform support — capability-checked, not OS-sniffed.** `/api/version` returns `tmuxAvailable` (server runs `tmux -V` once at boot); the UI disables the "Subscription" button when false. Works on macOS / Linux / Docker (tmux in Dockerfile) / Windows-via-WSL or Git-Bash. Native Windows without tmux → button disabled, user stays on `api`. There is intentionally no Windows special-casing — the capability flag covers every case.

### WebSocket Protocol — Do Not Break
The entire UI depends on this exact message contract:
- Client → Server: `{ type: 'chat', text, mode, model, mcpServers, skills }`
- Server → Client: `{ type: 'text' | 'tool_use' | 'done' | 'error', ... }`

Changing these shapes silently breaks streaming — test in browser after any WS-related change.

### SQLite Rules
- WAL mode is on — never change the journal mode
- Schema changes: `ALTER TABLE` to add columns, or full migration with data preservation
- Never `DROP TABLE` without a migration plan

### Security Rules
- `data/auth.json` — never expose contents via any API endpoint
- All file read operations must stay within `WORKDIR` — path traversal protection is already in place, don't bypass it
- Auth tokens: 32-byte hex, stored httpOnly; accept both cookie and `x-auth-token` header

---

## Known Gotchas

### claude-cli.js — Critical Requirements
These are non-obvious bugs that caused real failures:

| Issue | Correct approach |
|-------|-----------------|
| Claude hangs forever | `--dangerously-skip-permissions` is **required** — without it Claude waits for interactive stdin (which is a closed pipe) |
| Session resume broken | Use `--resume <sessionId>` as one arg, NOT `--session-id X --resume` |
| Tool allow-list broken | `--allowedTools Bash View GlobTool` — variadic args, **not** comma-joined in a single string |
| Subprocess crashes in dev | `delete env.CLAUDECODE` before spawning — the parent Claude Code session sets this env var which confuses the child |
| Streaming not working | `--output-format stream-json` + `--include-partial-messages` are both needed, **and not sufficient**: the CLI wraps every partial event in `{"type":"stream_event","event":{…}}`, so a parser that looks for a top-level `content_block_delta` never sees one and the chat gets each message whole (9.1.0 — see "Text as it is written") |

### Model aliases (exact strings)
```
opus
sonnet
haiku
fable
```
These short aliases are exactly what `claude-cli.js` (`MODEL_MAP`) passes to the CLI — pass them through **as-is**; the `claude` binary resolves each one internally. Do not use dated model-ID suffixes in CLI flags (the dated IDs are kept commented out in `MODEL_MAP`).

### Remote shell environment (issue #59)

`bash -lc` is a **login** shell, not an **interactive** one. Every version manager —
mise, asdf, nvm, pyenv, rbenv, nodenv, fnm, sdkman — publishes its binaries from
`~/.bashrc`, and the stock Debian/Ubuntu `~/.bashrc` opens with
`case $- in *i*) ;; *) return;; esac`, so none of it runs for us. The symptom was a
SessionEnd hook dying with `/bin/sh: 1: node: not found` on a host where `which node`
answers instantly.

`remote-env.js` builds the prelude every remote run prepends. Three rules it exists to
keep:

- **PATH, never `. ~/.bashrc`.** That stdout is a stream-json pipe — one MOTD banner
  derails the parse — and the rc file that would need sourcing is exactly the one the
  `return` guards, so it would contribute nothing anyway.
- **Chain-safe.** The caller joins with ` && `, so a prelude ending on a false
  `[ -d … ]` test silently cancels the `claude` invocation behind it. Everything is one
  group ending in `|| true`, and the user's `$CCS_REMOTE_INIT` runs under `eval` so a
  syntax error in it stays a runtime failure instead of a parse error that takes the
  whole remote command down.
- **After the `cd`, not before.** mise and asdf pin a version per directory
  (`mise.toml`, `.tool-versions`); running from `$HOME` reports the global one.

`testSshConnection()` runs the same prelude and reports whether `node` and `claude`
resolve, so a broken PATH is visible on the host's Test button instead of surfacing
mid-turn as a hook failure that names the wrong problem.

### Remote file browser (issue #57)

`/api/files` answered `{type:'remote'}` for a remote SSH project and the UI said "file
browser not available". That refusal was correct while there was no remote read path —
the browser reads the LOCAL disk, so pointing it at `/home/user/project` from a Windows
client resolves to `C:\home\user\project`, the #53 failure family. `remote-files.js`
adds the read path.

**Read-only, deliberately.** List a directory, read a file. `/api/files/download` and
`/api/files/raw` still answer 400 for a remote project, so the SPA hides the download,
share, copy-image and image/PDF-preview affordances behind `_filesRemote` (set from the
`remote:true` flag on the response, never inferred from the project type) instead of
leaving them to fail under the user's finger. `closeFpv()` restores them — miss that and
one remote file hides the download button for every local file opened afterwards.

**The path guard is three layers, and it is not the local one.**

1. `resolveRemotePath()` resolves with `path.posix` whatever this server runs on.
   `path.resolve()` is exactly what produced `C:\home\user\project`.
2. The remote script re-checks containment against the **physical** path (`cd … &&
   pwd -P`), not the textual one. This process cannot `lstat` the remote tree, so a
   symlink at `<project>/node_modules/x -> /etc` satisfies layer 1 by construction —
   the string still starts with the project root. A symlink whose FINAL component is a
   file is refused outright (`SYMLINK` → 403) rather than followed: resolving one
   portably needs `readlink -f`, which macOS did not ship before 12.3.
3. `parseRemoteBrowse()` drops any row whose path is not under the base the remote
   echoed back. A FILENAME is attacker-controlled in the way that matters — `touch
   $'x\nCCS… E d - /etc'` inside a repo you cloned — which is also why every control
   line is framed by a per-request random nonce.

Everything after the `FILE` header is the file, scanned no further: a file that happens
to contain the nonce must not truncate itself.

**Caps are announced, never silent.** `CCS_REMOTE_FILES_MAX_ENTRIES` (2000) sets
`truncated` on the response and the tree renders a line saying so; `CCS_REMOTE_FILES_MAX_BYTES`
(2 MB) is enforced ON THE REMOTE, before `cat`, so an 8 GB log never crosses the link.

### AGENTS.md (issue #54)

The `claude` CLI discovers `CLAUDE.md` but **not** `AGENTS.md` — measured against
2.1.231: a directory holding only `AGENTS.md` gets no project instructions at all,
while the byte-identical file renamed `CLAUDE.md` loads. A project standardised on
`AGENTS.md` therefore ran with none of its conventions, silently. `agents-md.js`
closes that gap for **local** runs.

- **Precedence is `CLAUDE.md` → `AGENTS.md`, and it is exclusive.** When a
  `CLAUDE.md` exists, `agentsMdPreamble()` returns `''` and `AGENTS.md` is not read
  at all — the CLI already loaded `CLAUDE.md`, and appending the other on top would
  hand the model two sets of conventions to reconcile.
- **It is passed as `--append-system-prompt`, never `--system-prompt`.** The latter
  *replaces* the CLI's default prompt, and several callers (the task runner without
  a bot) pass no `systemPrompt` at all — switching it on for them would drop every
  default instruction. Same `!sessionId` guard as `--system-prompt`, for the same
  reason: changing the system prompt on `--resume` invalidates thinking-block
  signatures (API 400).
- **Remote SSH runs are not covered.** The file is on the other machine and the
  server cannot read it, so `claude-ssh.js` deliberately calls none of this.
- The instruction-file editor (`/api/claude-md`) uses the same discovery, so it
  edits the file the run actually uses instead of always opening `CLAUDE.md` and
  creating a duplicate next to a real `AGENTS.md`. `POST` accepts an optional
  `file` pin, whitelisted against the two literal names — never joined from free
  text, or the endpoint becomes an arbitrary-write primitive.
- `/api/config-files` still exposes a fixed `CLAUDE.md` key. That entry is dead in
  the current UI (the config editor reads `/api/claude-md`); its key name is part of
  the endpoint's allowlist contract, so it was left alone.

### New-chat defaults (issue #58)

Every new chat used to open on literals: `newTab()` assigned `curMode='auto'` /
`curAgent='single'`, the model carried over from whichever tab was open last, and
`#maxTurns` shipped `value="50"` in the markup. `chat-defaults.js` replaces that with a
two-link chain, and it is pure (no `fs`, no `require('./server.js')`) so the precedence
is testable without booting anything:

    project override  >  global default (config.json)  >  BUILTIN

- **The project link is SPARSE, and that is the feature.** A project stores only the
  dials it pinned. Store a full five-key snapshot instead and every project silently
  freezes at whatever the global happened to be the day it was created — the opposite
  of what was asked for. `test/chat-defaults-api.test.js` asserts the object written to
  `data/projects.json`, because a snapshot satisfies every other assertion in that file.
- **`BUILTIN` is the pre-#58 behaviour, not a fresh opinion.** Changing one of the five
  changes how every install that never opened the settings form behaves.
- **`effort: 'auto'` is a spelled-out sentinel** for "pass no `--effort` flag", which the
  SPA's `<select>` and the CLI both spell `''`. It has to be a real word: `loadMergedConfig()`
  resolves with `||`, so an empty string in a config file is indistinguishable from an
  unset key. `effortToFlag()` is the single translation point.
- **`loadMergedConfig()` sanitises each LAYER, then spreads — never the reverse.**
  Spreading `~/.claude/config.json` and `config.json` raw lets a local `model:""`
  mask a valid global `model:"opus"`; the merged empty string is then dropped and the
  answer falls all the way to `BUILTIN`, while the settings catalog — which walks the
  two files separately under `falsyFallsThrough` — keeps reporting `opus` as effective.
  Two answers for one key. Per-layer sanitising IS the `||` semantics the flag claims.
- **`sanitize()` is lenient on read, strict on write.** A typo in a hand-edited
  `config.json` drops that one key and leaves the other four alone; the same typo arriving
  at `PUT /api/projects/:id/defaults` is a 400 that names the key — silently dropping a dial
  the user just clicked reads as a save that worked.
- **The global half is a settings-catalog entry, not a bespoke form.** Five rows in
  `config-resolve.js` (`section: 'defaults'`) give the Settings UI its section, its source
  badges and its per-row Reset for free. `coerceValue()` gained optional `min`/`max` for
  `chatDefaults.turns` so the form cannot store a value its own `<input>` refuses to show,
  plus an opt-in `int: true` that parses with `Number` (so `'12px'` is refused rather than
  read as `12`) and truncates AFTER the range check — the same order `chat-defaults.coerce`
  uses. Settings and the toolbar must coerce one dial identically; without `int` the older
  `parseInt` behaviour of every pre-existing number row is untouched.
- **The `falsyFallsThrough` guard is behavioural for nested keys.** `test/config-resolve.test.js`
  reads the `||` / `??` operator straight out of `loadMergedConfig()` for FLAT keys; a key
  whose `path` contains a dot has no such line, so it is checked by running the resolver
  instead. Do not weaken the flat check to make a nested key pass.
- **Membership before the unpin sentinel.** `sanitize()` rejects an unknown key whatever
  its value, so `{notADial: null}` is a typo that 400s instead of an unpin that reports
  success. `PUT /api/projects/:id/defaults` likewise refuses a non-object body — a 200 on
  `{defaults: null}` reads exactly like the reset that DELETE actually performs. A wrong
  `projectId` is 404 on all three endpoints; only *no* id means "just the global row".
- **Only a chat with no session of its own is seeded.** `applyChatDefaults()` runs from
  `newTab()`, from `switchProject()` and at boot — always behind `if (!currentSessionId)`.
  An existing chat carries its own mode/model in SQLite and `loadSess()` must keep winning.
- **The chain governs chat CREATION; execution channels keep their own budget.**
  Both server-side doors to a new interactive chat resolve it via
  `chatDefaultsForWorkdir()` (sessions have no `project_id` column, so the project is
  matched by workdir the way `/api/activity` does): the WS `chat` frame and
  `POST /api/sessions`. Both used to carry a private literal set — `sonnet`/`auto`/
  `single`/`30` — so an API client or an older cached SPA created a chat on values
  nobody had configured while the browser's toolbar showed the resolved ones. `_cd` is
  hoisted ABOVE the `createSession` INSERT so the stored row and the run cannot disagree.
  `chatDefaultsForWorkdir()` returns the FLAT `.effective` row, not the
  `{effective, global, overridden}` envelope the REST endpoints hand the browser.
- **Telegram and the scheduler deliberately do NOT inherit it** — `UNATTENDED_MAX_TURNS`
  (30, declared once next to the `chat-defaults` require). A scheduled job that silently
  inherited someone's `turns: 200` would burn a budget nobody was watching, and every
  existing install would have jumped 30 → 50 on upgrade without being asked. The same
  constant names every task/chain creation default (REST, MCP `create_task`/`create_chain`,
  Kanban dispatch), so a bare `30` reappearing next to a runner is a review signal. If
  per-channel budgets are ever wanted they belong in their own setting, not in the chat
  dials. The `maxTurns || 30` floors inside the shared runners are left alone on purpose:
  they fire only when a caller passes nothing at all, which is a different concern from
  a channel policy. Pinned by `test/chat-defaults-api.test.js`.

### A chat's own dials (issue #81)

`sessions` persisted `mode`/`agent_mode`/`model` and **not** `max_turns`/`effort`, so
`loadSess()` had nothing to restore for those two: the turn budget fell back to the
markup's `value="50"` and effort carried over from the previously open tab. Reported as
"Kanban chats ignore the default" — incidental: a task's chat is an ordinary chat.
Two columns (`ALTER TABLE`), with the #58 chain as the fallback when a chat stored none.

- **The stored value and the CLI flag are different things.** `effort: 'auto'` means
  "pass no `--effort`" and must survive a round trip through SQLite as the literal word;
  `_effortFlag = chatDefaults.effortToFlag(effort) || null` is the single translation
  point into the run options. Store the flag instead and Auto becomes indistinguishable
  from unset, which is also what the client did until it started sending the sentinel.
- **Every door that creates or copies a chat carries both.** New chat, fork, compact,
  JSON import — plus the two REPLAY paths (idle-interrupt, `resume_interrupted`), which
  rebuild run options from scratch and clobbered the dials the chat had just stored.
- **Import sanitises; the others do not need to.** That JSON is a file the user picks,
  so `max_turns: 900` arrives as easily as a real export and would reach the engine
  verbatim. `chatDefaults.sanitize()`, lenient: a bad dial falls back to the default and
  the rest of the import still lands.
- **`loadSess()` has a safe zone, and it ends at the streaming-proxy reset.** The
  function copies a background tab's accumulated stream into locals and *then* wipes the
  proxy-backed state; only the restore block at the end puts it back. So an `await` added
  past that point turns a tab switch into data loss — the early return drops the locals
  on the floor. Both awaits (`_projectsReady`, `loadChatDefaults`) sit above it, each with
  its own `if (id !== activeTabId) return`, next to the two original guards.
- **An empty `projects` array is not "no project".** The boot fetch is fired without
  await, so the first `loadSess()` after a hard refresh could `find` nothing, resolve
  `_sessProj` to `null` and take the GLOBAL defaults row for a project-pinned chat —
  the reported symptom, once per page load. `_projectsReady` holds that promise.
- **One defaults cache, several callers → last caller wins.** `loadSess`,
  `switchProject`, `newTab` and boot all write `_chatDefaults`. Without `_cdSeq` a slow
  earlier response overwrites a newer one and tags the cache with a project that is no
  longer open — self-consistent and wrong, and it repaints the badges to match.

Pinned by `test/chat-defaults-api.test.js`. Two of those pins first passed **on a
comment**: a needle like `streaming.txt = ''` matched the prose explaining the rule
before it reached the statement. Structural pins there compare indices of the real
statement, and the comments no longer spell it.

### Populating the board without running it (issue #83)

`_ccs_task_manager.create_task` hardcoded `status:'todo'`, so the only thing an agent
could do to the Kanban board was START work on it. Turning an existing plan — a
`tasks/` folder, `.planning/`, a roadmap, a checklist — into cards therefore launched
one unattended `claude` per card at the moment of import, which is the opposite of an
import. `create_task` now takes an optional `status` of `todo`, `backlog` or `done`.

- **`todo` stays the default.** Every existing caller omits the key and expects the
  follow-up work it asked for to actually start; flipping the default would silence
  all of them.
- **`done` is in the list because `- [x]` is.** Half of "preserve the status from the
  checkboxes" is items the plan already marks finished; without it an import has to
  either lie about them (`backlog`) or RUN them (`todo`). A `done` row satisfies a
  `depends_on`, which is not an escalation: the run that creates the dependency also
  creates the dependant.
- **`in_progress` is the one deliberately missing.** It would put a row on the board
  that no worker owns and `getTodoTasks` will never select — a card that looks live
  and is not. A run that wants work started asks for `todo` and lets the queue own it.
- **The two child budgets are separate, and that is the point.**
  `MAX_TASK_CHILDREN_PER_RUN` (10) bounds RUNAWAY EXECUTION: a child that runs can
  create children of its own. A board row runs nothing, so it cannot recurse, and
  counting it against that budget is what made a ten-card import consume the run's
  entire ability to create real follow-up work. `MAX_BOARD_CHILDREN_PER_RUN` (100)
  bounds the rows instead. `countChildTasksRunnable` / `countChildTasksBoard` are two
  statements for that reason; the old catch-all `countChildTasks` is gone rather than
  left as a third answer to the same question. Both predicates read a status AFTER the
  fact, so a real child that COMPLETED moves between them and frees a runnable slot —
  a known, bounded leak, not worth a column: the child has to finish while its parent
  is still running and the parent's own `max_turns` is the backstop.
- **A board card does not wake `processQueue`.** The queue selects only `todo`, so the
  `setImmediate` would walk it for nothing — eighty times for an eighty-card import.
  The UI toast needed the SAME guard and did not have it: an import stacked one
  notification per card. Board rows are coalesced through `queueBoardCardNotice()`
  instead — one debounced notice per CALLER task carrying the total, timer `unref`'d so
  a pending notice cannot hold the process open. A queued task is still announced
  immediately: it is an event, where a board row is an artifact.
- **A `backlog` dependency BLOCKS, and blocking silently was the defect.**
  `processQueue`'s gate releases a task only when every dep is `done`, and
  cascade-cancels only on `cancelled` — a `backlog` dep is neither, so the dependent was
  `continue`d on every tick forever with no log and no notification. Cancelling it would
  be wrong (the card may be triaged tomorrow) and auto-promoting the dep to `todo` would
  run work the import deliberately did not start, so the fix is observability only: one
  `log.warn` + one UI notice per task, latched in `blockedOnBoardWarned`. That latch is
  RECONCILED from the queue on every pass, never deleted from at each exit: a point
  delete would have to be repeated at cancel, cascade-cancel, task delete, session
  delete, chain delete and a `PUT` that rewrites `depends_on`, and each site missed
  leaks an id AND silences the next warning for that task, which would find its own id
  already latched. `processQueue` is the one place that knows what is blocked right now,
  so the pass that decides it owns the set. The shape predates #83 through the REST/Kanban door; what
  #83 changed is that one `create_task` call now reaches it, because an imported plan
  lands as backlog cards already carrying `depends_on`.
- **The `CCS_TASK_MANAGER_SECRET` strength floor is conditional on the POSTURE.** The
  endpoint sits ABOVE `auth.authMiddleware` and mints tasks that run `claude` with an
  arbitrary prompt, so a short value there is an unauthenticated execution primitive on
  any host whose port is *reachable* — and that qualifier is the whole rule. This app is
  a local desktop tool first and a server second, and the two deserve different answers:
  a value under 32 chars is honoured when the studio is purely local, and refused
  otherwise. A 32-char-or-longer value is unaffected by all of it; it is guessed, not
  reached.
- **"Local" is four conditions, because a loopback BIND is not unreachability.** The
  first is decided at boot, the other three PER REQUEST — the posture changes while the
  process runs:
  - **HOST is a numeric loopback LITERAL** (`/^127\.\d+\.\d+\.\d+$/` or `::1`), NOT
    `auth.isLoopbackAddress(HOST)`. That helper classifies a REQUEST's remote address,
    which is always an IP; `HOST` is a config string `server.listen()` will resolve, so
    its `/^127\./` accepts `127.attacker.example` and its `localhost` accepts whatever
    the resolver says today. A carve-out may not rest on a name someone else controls.
    Refusal warns and falls back to the random per-process default, so the MCP child
    still gets a working secret.
  - **No tunnel has been ASKED FOR in this process** — `_tmWeakRevokedByTunnel`, a
    monotonic latch, not a live `isRunning()`. `tunnel-manager.js` starts cloudflared
    against `http://localhost:PORT`, so the studio publishes its own loopback port to
    the internet on a button press, long after the secret constant was computed. But
    `isRunning()` only turns true when cloudflared PRINTS its URL, up to 30s after the
    proxy began accepting connections, and there are two start doors (HTTP and Telegram)
    of which only one holds `_tunnelStartLock`. A latch set before each `start()` has no
    window to race; stopping the tunnel does not give the secret back, which is the safe
    direction for a dev convenience.
  - **`TRUST_PROXY` is unset AND no forwarding header is present.** The env var only
    helps an operator who remembered to set it; an nginx/Caddy/`ssh -L` in front makes
    every visitor arrive from `127.0.0.1` either way. So the mere PRESENCE of
    `X-Forwarded-For` / `X-Real-IP` / `Forwarded` is proof a hop happened — the identical
    rule `setupCallerIsLocal()` already applies a few thousand lines down, for the
    identical reason. A genuinely local CLI or MCP child sends none of them, so a forged
    header can only fail closed.
  - **The request carries no `Origin`, or a LITERAL loopback one.** A page on the
    internet reaches a loopback port through DNS rebinding, and `isCrossOrigin()`
    compares Origin against the request's own Host — after a rebind both are the
    attacker's name, so it passes BY CONSTRUCTION. A browser always sends `Origin` on a
    JSON POST, so requiring its absence makes a weak secret spendable by a CLI, a test
    or the MCP child and by nothing that renders HTML.
    **This check may not use `auth.isLoopbackAddress()` either, and that mistake shipped
    once.** An Origin hostname is a NAME: `/^127\./` accepts `127.attacker.example`,
    which anyone can register with an A record of `127.0.0.1` and then serve the page
    from — the exact bypass the rule exists to stop. Literals only, plus `localhost`,
    which is safe because a page cannot be served from a name nobody controls.
    `test/task-backlog.test.js` drives these through `http.request` rather than `fetch`,
    with Host and Origin set to the SAME attacker name; set them differently and the
    cross-origin guard 403s first and the gate under test never runs.
- **The residual is a raw TCP relay, and it is stated, not closed.** `ssh -R`, `socat`
  or any port forwarder carries an internet client to this listener with a loopback peer
  address, no forwarding header and no `Origin`. Nothing at the HTTP layer distinguishes
  that from a local `curl`, so a SHORT secret is spendable through one. That is the
  ceiling of loopback trust in this app rather than something this gate introduced —
  `setupCallerIsLocal()` guards account claim on a fresh install, which hands out a
  shell, on exactly the same evidence. Standing up such a relay AND choosing a guessable
  secret are two deliberate acts. Note also that the forwarding-header test is
  `'x-forwarded-for' in req.headers`, not a truthiness test: an empty header value is
  falsy and would otherwise read as absence.
  Refusing on loopback bought no security and cost the feature: a developer exporting a
  short secret to drive the endpoint from a test got a silent 401, on a machine where an
  attacker who could reach the port already had everything the endpoint would give them
  — the product's own job is to spawn `claude --dangerously-skip-permissions`.
  The header comparison goes through `timingSafeStrEq`, which already existed in the
  same file for `/api/internal/ask-user`. **The floor is not an entropy check and the
  comment says so**: `'a'.repeat(32)` passes, and no cheap test distinguishes a weak
  32-char string from a strong one. It closes the plausible-typo case (`secret`,
  `test123`); the supported configuration is still to leave the var unset. The refusal
  branch is tested by booting with `HOST=localhost` — loopback in fact, so the suite
  opens no port on any interface, and not a literal, so the boot check refuses.
- **`list_tasks` caps at `MAX_BOARD_CHILDREN_PER_RUN`, not at 50.** One run may write
  100 board rows; a 50-row answer hides the older half from exactly the dedup check
  `create_task`'s description tells an agent to run first. The cap is TWO statements of
  one number — the server's `Math.min` and the `limit` description in
  `mcp-task-manager.js`, which is the only one the agent ever reads. Raising the server
  alone leaves an agent obeying its own tool docs and never asking for the rows the fix
  exists to expose; `task-backlog.test.js` pins both. And `Math.min` alone is not a
  maximum: SQLite reads a NEGATIVE `LIMIT` as unbounded, so `limit: -1` walked the whole
  table through a cap that looked applied. The value is clamped into `[1, MAX]`, and a
  non-number falls back to the documented default instead of reaching the driver as NaN
  — it arrives from a model filling in a JSON schema, where a nonsense value is ordinary
  input rather than an attack.
- **`CCS_TASK_MANAGER_SECRET` exists so the internal endpoint is drivable from a
  test** — same class of hook as `CCS_REMOTE_EXEC_HOOK`. Opt-in; the default is still
  a fresh 16-byte random per process. `test/task-backlog.test.js` schedules every
  `todo` child a year out (`getTodoTasks` filters on `scheduled_at <= unixepoch()`) so
  the suite cannot spawn a real `claude`.
- **The deterministic folder→board importer in that issue was deliberately NOT
  built.** The parent link exists in the DATA — `tasks.parent_task_id`, written by
  this very endpoint and walked to `MAX_CHAIN_DEPTH` — but nothing DRAWS it:
  `public/kanban.html` never reads the field, the board is columns-by-status, and
  `list_tasks` returns the id without grouping on it. So the epic → subtask tree the
  issue asks for is a Kanban-UI change, not an import feature, and it would also have
  to answer to that depth cap. `POST /api/tasks` mints a git worktree per card
  (`setupUnitWorktree`), so bulk import through the REST door would be N
  `git worktree add` calls; and a regex over "common markdown formats" is wrong more
  often than an agent reading the same files is. The agent path covers it, and this
  status flag is the one thing it was missing.

### What a Kanban card says it will run (issue #84)

A card rendered one badge, `tk.sess_model`, and it was wrong twice: blank on a task
that had never run — so a board of freshly created cards said nothing about dials the
user had just picked in the modal — and silent about a bot's model, which OVERRIDES
the session's inside the runner. `kbRunBadges()` in `public/kanban.html` replaces it.

- **The card mirrors `startTask`, it does not re-derive.** Model is
  `taskBot?.model || session?.model || task.model || 'sonnet'`; effort and engine come
  off the TASK row (`task.effort`, `task.run_engine`), which is the #79 rule that those
  dials drive every run regardless of which session the task uses. The two live in
  different files, so `test/kanban-run-badges.test.js` pins the runner's expression as
  source text as well as the helper's behaviour — a reorder there makes the card lie
  and nothing else notices.
- **`bot_model` is joined in `getTasks`, not looked up in `kbBots`.** The board loads
  its bot roster only when a modal opens, so `kbBots` is `[]` at first paint and a
  client-side lookup would render one model before the user touched anything and a
  different one afterwards. The join carries `AND b.deleted_at IS NULL` because
  `stmts.getBot` does: without it a card advertises the model of a bot the runner will
  refuse to load.
- **Effort and engine render only when they are NOT the default.** `auto` effort and
  the `api` engine are what nearly every card carries; a badge on all of them is noise
  in a footer already holding the project, schedule, session and retry badges. An
  UNKNOWN effort is shown verbatim rather than dropped — a bad stored dial reaching the
  run is exactly the thing a silent badge would hide.
- **The chain card (`renderChainCard`) still shows `chain.model` alone.** Deliberately
  out of scope; a chain has no bot and no per-task engine.
- **Choosing a non-Claude PROVIDER per task is NOT this.** The Kanban worker parses
  `claude`'s `stream-json`, and external agents (`config.externalAgents`) reach the
  studio only through `/api/delegate` and the terminal, which is fire-and-forget with
  no turn budget, no retry and no session resume. Wiring one into `taskWorker` is a new
  execution backend, not a dropdown.

### Full-text search over message bodies (issue #190)

`message-search.js` owns an FTS5 mirror of `messages.content`, and `GET /api/search/messages`
is its only reader. The global search panel in `public/index.html` calls it alongside
`/api/global/search` and renders the hits under the task/chat rows.

- **External content, filtered.** `content='messages'`, `content_rowid='id'` — the text is
  stored once. Only `type='text'` rows of role user/assistant are indexed; a tool row's
  output is not conversation (and can hold a credential the 9.0 privacy rule keeps out of
  briefs). Because the mirror is PARTIAL, the first fill is a filtered `INSERT … SELECT`;
  FTS5's `'rebuild'` command must never be used here — it would index every row in `messages`.
- **Sync is triggers, not call sites.** `messages_fts_ai/_ad/_au` cover every writer (chat,
  task runner, import, telegram) including a door added later. Deletion feeds FTS5 the OLD
  text through the `'delete'` command, which is what an external-content table requires;
  a bare `DELETE FROM messages_fts WHERE rowid=…` corrupts its counts. A session teardown
  deletes messages through the FK cascade and the DELETE trigger still fires (checked on
  SQLite 3.49 and 3.51); the search query also joins `sessions`, so an orphan row could not
  surface anyway.
- **The fill runs once.** Guarded by `message_search_meta('fill')='done'`, written in the
  SAME transaction as the rows it describes, in 5 000-row slices. Re-running `install()` is
  a no-op. Measured on a synthetic 100 k-message database: 363 ms to fill, 0.6 ms for a
  rare term, 20 ms worst case for a term matching 21 667 rows.
- **The query is never FTS5 syntax.** `matchQuery()` splits on whitespace, strips only `"`
  and control bytes, and quotes each term as a phrase with a trailing `*` on the last one.
  So `NEAR(`, `-`, `:`, `*` and a stray `"` are searched for as characters. A genuine FTS5
  refusal is answered `200 {results: [], badQuery: true}` — a search box must not turn a
  typo into a red failure.
- **Ordering is `rank` (bm25), not the message id.** Measured on that same 100 k database
  where the term matched 21 667 rows: rank 20 ms, id ascending 10 ms, id DESCENDING 69 ms —
  a descending sort cannot be cut by LIMIT until every joined match is looked up.
- **Optional, never fatal.** A SQLite built without FTS5 returns `ready:false`, the server
  logs it and starts anyway; the endpoint answers `{results: [], enabled: false}`.
- **Not anchored.** A hit carries `session_id` and `snippet` but a message has no DOM anchor
  in the transcript, so the row opens the chat and the snippet says why it matched. Adding
  the scroll is a UI change on top of this, not part of it.

### Scheduled resume after an account usage limit (issue #196)

A quota stop ends the CLI turn with `subtype: 'success'`, and the banner IS that turn's
whole output, so both chat loops used to treat it as a finished answer. `chat-resume.js`
turns the stop into a durable row and a 15 s tick dispatches it as a normal chat turn.

- **Detected before the success break.** `detectChatUsageStop()` runs right after the auth stop
  and before `subtype === 'success'` in `runCliSingle` and `runSshSingle`, on the tail of the
  run only. The subscription engine has no structured result, so `processChat` scans its
  transcript text after the turn.
- **A mention is not the banner.** The broad `detectUsageLimit()` matched any answer whose tail
  said "rate limit exceeded" or "quota exceeded", and a chat then resumed by itself up to the
  whole budget. On a successful turn the banner must be the turn's LAST line, at most 200
  characters, START with the banner wording, and be the only line or carry a reset time. A
  failed turn gets the same rule. A banner naming a weekly or 7-day limit is skipped by
  `planResume` itself, since the plain-text stop carries no `rateLimitType`. Residual: a
  one-line answer that opens with the wording still counts. A new CLI banner form belongs in
  `test/chat-resume.test.js`.
- **A far reset is no longer a dead end.** The in-memory wait still holds a near structured
  `rate_limit_event` (30 min cap, unchanged); a reset beyond it, or a `seven_day` limit,
  used to print "retry manually later" and leave nothing behind. A quota stop now writes
  `chat_resumes` and says when it will resume. `seven_day` is skipped (Kanban precedent):
  a turn days later is a surprise, not a rescue.
- **The row outlives the process.** One row per chat (`UNIQUE(session_id)`), `resume_at` in
  unix seconds, the continuation prompt, and the banner as `reason`. The tick deletes the
  row BEFORE dispatching (the `queued_messages` invariant: re-running a chat turn bills
  again and can edit files twice). Dispatching needs a socket that owns `processChat`, so
  the row waits for the next tick after the chat is opened again — that waiting is the
  point: the old wait died with the process.
- **Rebuilt from the session row.** Model, mode, agent mode, max turns, effort, workdir,
  skills and MCP list come from `sessions`, exactly like `resume_interrupted`; a stored chat
  must not come back on another model than the one it was cut off in.
- **Bounded, and the user always wins.** `sessions.usage_limit_pauses` caps a chat at
  `MAX_USAGE_LIMIT_PAUSES` (8, the task worker's number) so a misparsed reset cannot loop.
  A typed message deletes the row and resets the budget; `GET`/`DELETE
  /api/sessions/:id/chat-resume` is the explicit read/cancel path for the UI, and session
  teardown removes the row (no FK).

### Add project from a Git URL (issue #94)

`POST /api/projects/clone` runs `git clone <url>` into `<parentDir>/<repo>` and
registers the result through the same `registerLocalProject()` the plain create uses.
The SPA exposes it as one extra row in the New-project modal: the folder the user
browsed to is the PARENT, and a non-empty URL turns "Add project" into a clone.
`git-clone.js` holds the pure half; `test/git-clone.test.js` drives the endpoint
against a real server whose `PATH` holds a fake `git`.

- **Transports are an allowlist, enforced twice.** `parseCloneUrl()` accepts
  `http(s)://`, `ssh://`, `git://` and `user@host:path` — `ext::` executes an arbitrary
  command and `file://` / a bare path clone anything this process can read. The same
  list rides as `GIT_ALLOW_PROTOCOL` so a redirect or submodule cannot widen it.
- **Nothing user-supplied may look like an option.** URL and target follow `--`;
  `--branch <b>` cannot, so a branch starting with `-` is refused before git sees it.
  The directory name is one path segment (`DIR_NAME_RE`), joined onto a parent that
  passed `isPathAllowed()` — a registered workdir widens that allowlist, which is why
  the gate cannot be skipped here any more than in `POST /api/projects`.
- **The AUTHORITY is user-supplied too, and the leading-`-` check does not see it.**
  `ssh://-oProxyCommand=id/x` and `git@-oProxyCommand=id:a/b` are URLs whose HOST is
  an ssh option (CVE-2017-1000117) — the option sits behind the scheme or the `@`.
  `authorityIsSafe()` drops the `:<port>` and refuses any `@`-part opening with `-`.
  Modern git passes `--` to ssh itself, so this is a belt on a brace; the rule that
  nothing handed to git may look like an option may not hold only on a patched binary.
- **The parent is re-checked after `realpath`, and the target is `lstat`ed.**
  `isPathAllowed()` reads a STRING, so a symlink inside an allowed root is a legal
  path pointing anywhere on disk — the same layer-2 reasoning as `pwd -P` in the
  remote file browser. And `existsSync()` is false for a DANGLING symlink, which git
  would happily follow and populate; `lstat` sees the link itself.
- **The timeout kills the process GROUP, and two clones run at a time.** `git clone`
  is a parent to `git-remote-https` / `ssh` / `index-pack`; killing the `git` pid
  alone leaves those writing into the tree the handler is about to `rmSync`. The
  child is `detached` on POSIX for that reason (not on Windows, where it opens a
  console). `MAX_CONCURRENT_CLONES` is 2 — each clone holds its request open for as
  long as it runs, so an unbounded one is a disk-filling primitive behind one button.
- **The HOST is not filtered, deliberately.** Any reachable `http(s)`/`ssh`/`git`
  host is clonable, including RFC1918 and loopback — cloning from an internal GitLab
  is the feature. The endpoint sits BELOW `auth.authMiddleware`, so this is a
  logged-in user's own fetch, not an open proxy.
- **It must fail, not wait.** stdin is closed, `GIT_TERMINAL_PROMPT=0`, no TTY: a
  credential or host-key question fails at once (measured: a private/nonexistent GitHub
  URL answers in ~0.4 s with git's own line). `CCS_GIT_CLONE_TIMEOUT_MS` (10 min) is the
  backstop, and a SIGKILLed clone does NOT clean up after itself the way a failed one
  does, so the endpoint removes the target on any non-zero exit.
- **Local projects only.** A clone on a remote host would run over SSH; the remote flow
  already takes an existing path.

### Open in VS Code (issue #63)

`editor-links.js` builds the links; `POST /api/editor/open` decides which of the two
ways to launch is right for THIS deployment. Both exist because the studio is not
always running on the machine the browser is on.

- **The two URI shapes are not the same string.** The browser deep link is
  `vscode://vscode-remote/ssh-remote+user@host/srv/app` — the editor's scheme, with
  `vscode-remote` as the URI AUTHORITY, which is how the desktop URL handler routes
  it. The CLI argument is `--folder-uri vscode-remote://ssh-remote+user@host/srv/app`
  — there `vscode-remote` IS the scheme, because the editor is already running.
  Collapse the two and one path silently stops working.
- **The server prefers its own CLI, and falls back to the deep link.** A resolvable
  `code` binary means the server is a workstation, so it opens the window itself and
  can report failure honestly. No binary means Docker, a headless host or Windows —
  and there the browser follows `vscode://`, which lands on the machine with the
  screen. That is one rule, no `process.platform` test, correct in every deployment.
- **Nothing about the deep-link outcome is detectable.** No browser reports whether a
  protocol handler exists or ran. So the SPA states the condition every time it takes
  that path ("if nothing opened, …") instead of claiming an error it cannot observe.
- **`$PATH` is walked in-process, never through `which`/`where`.** A subprocess would
  need a shell on Windows, and the value being launched is a user-chosen filesystem
  path — the BatBadBut re-parse `delegate-terminal.js` already had to work around.
  `_EXEC_EXTS` therefore excludes `.CMD`: VS Code puts `code.cmd` on PATH and Node
  refuses to spawn one without `shell: true`, so accepting it would turn every Windows
  launch into a throw instead of the deep-link fallback that works there.
- **Authorisation is the file browser's resolver, not a second guard.**
  `resolveFilesWorkdir()` gives "you may open in an editor whatever you may browse",
  plus the default-`WORKDIR` fallback and — critically — `isRemote` from the PROJECT
  RECORD. Inferring remoteness from the path would hand a local POSIX-looking workdir
  to Remote-SSH.
- **A `~/project` remote workdir is refused by name.** It is legal everywhere else in
  this app because the remote *shell* expands it; a URI has no shell, and Remote-SSH
  would look for a directory literally called `~`. Resolving it would need an SSH
  round trip, which is not something a link builder should do.
- **Per-FILE open is local-only, and not for the #57 reason.** The remote folder link
  works; VS Code's URL handler opens a remote FILE uri as a folder
  (microsoft/vscode-remote-release#4333). So `fpvEditorBtn` hides for a remote file
  while the project row keeps opening the remote workspace.
- **The editor is a fixed catalog, not a binary name field.** The value becomes both a
  URI scheme and an `argv[0]`. `EDITORS` covers VS Code, Insiders, VSCodium, Cursor and
  Windsurf — all VS Code forks, so `vscode-remote://` means the same thing in each —
  and the settings row (`config-resolve.js`, `section: 'ui'`) reads its choices from
  there rather than restating them.

### A run that strands a background task (run-continuation.js)

`subtype:'success'` is the ONE rung the auto-continue ladder does not cover, and that
is where turns were being lost. A run that started something with `run_in_background`
and then ended saying it would wait and continue reports a clean `end_turn` — so the
ladder, which fires only on NON-success, never saw it. Nothing else resumes a headless
`claude -p`: the process exits and takes the background shell with it. The chat printed
`✅ Done` over work that had not happened.

- **Detection is structural, never textual.** `isBackgroundLaunch()` matches a `Bash`
  call whose input carries `run_in_background: true` — the same JSON on every install.
  User-facing prose is written in the UI language (`buildSystemPrompt` pins that
  explicitly), so a regex over English phrases like "I'll check back" is dead on a
  French or Ukrainian install.
- **The flag is read off a PARSED object, not matched as a substring.** `grep -rn
  '"run_in_background": true' *.js` is a real command to run in this repo, and an
  unanchored regex counted it as a launch. The regex survives only as a fallback for
  input that does not parse at all (a truncated object), because a missed launch
  strands the task, which is the failure the module exists to stop.
- **The debt is INCREMENTAL and TURN-level, and the whole rule lives in the module.**
  Four earlier shapes were wrong, which is why the current one looks over-built — every
  one of them shipped green:
  a one-way `bgLaunched` latch charged an extra run to every agent that OBEYED
  `BACKGROUND_TASK_INSTRUCTION`; PER-RUN counters made the rescue run start from zero,
  so a second walk-away that touched no tool reported nothing owed and the turn said
  "Done" one run later — the same bug the bound existed to close; raw CALL counts let
  two polls of one job cancel a second, genuinely abandoned launch; and a BATCH total
  (`max(0, launches - harvests)`) BANKED a harvest with no launch behind it, so reading
  a leftover `tasks/<id>.output` from an earlier turn — often the first thing a resumed
  session does — paid for a launch that came afterwards. `applyBackgroundTool()` folds
  each tool call into `{debt, seen}`: a harvest decrements only an EXISTING debt, once
  per shell id, and a surplus is dropped rather than banked. The loops call that one
  function instead of open-coding it, because an open-coded copy is how the local and
  remote paths drift apart. Verified live on all four shapes.
- **The harvest side cannot key on `BashOutput` alone.** Measured on CLI 2.1.231, a
  background launch answers `Output is being written to: <hash>/<uuid>/tasks/<id>.output`
  and the agent collects by READING that file — `BashOutput` is never called.
  `backgroundHarvestId()` therefore also matches a `Read`/`View` of a
  `/tasks/<id>.output` path and returns the id out of it (`BG_OUTPUT_PATH_RE`), which is
  what makes repeated polling safe. A harvest whose id cannot be read returns `null` and
  does NOT pay the debt: `bash_id` is a required parameter, so that only happens on a
  malformed payload, and crediting it would let two such calls cancel a real launch —
  one extra rescue run is the cheaper mistake. Verified live: an obedient agent ends at
  `debt=0` and is not nudged; one that launches two and collects one ends at `debt=1`
  and is.
- **The detector sits ABOVE the MCP early-return in `onTool`.** A background launch is a
  fact about the run, not about how one tool is rendered.
- **`MAX_BACKGROUND_NUDGES` is 1**, so a false positive costs one short run.
- **A bounded nudge needs an honest ending.** When the harvest run ALSO walks away,
  `describeStrandedBackgroundTask()` says what was left running. The notice is written
  as a real status line (`\n\n---\n⚠️ …`) because `statusLineKind()`
  (public/index.html:7215) requires the `---` fence — without it the SPA stamps its own
  `✅ Done` badge on top of the warning.
- **It does NOT flip the returned `completed` flag, and that was tried.** `completed`
  has no consumer that would do the right thing with it: the chat path discards it, and
  the only reader (server.js:1865) is the SUBSCRIPTION branch consuming
  `runInteractiveSingle`. The API Kanban worker has its own `while (true)` that breaks
  on `subtype === 'success'` and never calls these functions at all. Worse, that one
  reader turns `completed:false` into `{subtype:'error'}` → `taskStatusForStop` →
  `'failed'`, which auto-retries a chain and re-runs every side effect. "Not marked
  done" is not "failed, retry the chain".
- **Coverage is uneven, and each path takes the channel that actually reaches it.**
  The harvest rescue lives in `runCliSingle`/`runSshSingle` only — the chat and Telegram
  paths. `taskWorker` (Kanban/scheduled, API engine), the multi-agent DAG members and
  the bots/dispatch path each run their own `cli.send` loop and build their own system
  prompt, so they got neither half; duplicating the debt accounting into a third and
  fourth loop is exactly how the local and remote paths would drift apart, so they get
  the instruction only. An UNATTENDED task walking away from a background job is the
  worst version of this bug — nobody is reading that chat — which is why it was worth
  wiring even where the rescue is not.
  **Which channel matters, and appending to the system prompt is usually the wrong
  one.** `claude-cli.js:252` drops `--system-prompt` whenever there is a session to
  resume. A multi-agent worker starts from the orchestrator's session id, and a bot
  keeps a persistent session per chat — so for those two the system prompt is dead on
  arrival, and the instruction rides the USER turn instead (`agentPrompt`, and the
  `standing` block the bots path already re-sends its roster in). `taskWorker` is the
  same story for two reasons at once — `taskBotSp` is `undefined` for a task with no
  bot, and dropped outright when the task resumes a session — so there too it rides the
  task prompt, next to `TASK_VERIFICATION_SUFFIX`, which sits in that channel for
  exactly the same reason. Chat and Telegram get it as a system prompt through
  `buildSystemPrompt`; a bot on a FRESH session gets it that way too, via `botSp`, and
  falls back to the `standing` user block once it has a session to resume.
  Putting it in the task prompt also covers a Kanban task on the `subscription`
  engine for free: that path passes `systemPrompt: ''` (server.js:1829) but
  `runInteractiveSingle` types the prompt itself into the tmux pane
  (claude-interactive.js:441), so the user-turn channel reaches it like every other.
- **The system prompt is the first line of defence, the harvest run the second.**
  `BACKGROUND_TASK_INSTRUCTION` says plainly that the turn does not resume, and is
  phrased as "anything that keeps running after the call returns" rather than one tool
  field — which is what covers the two KNOWN LIMITS, both stated in the module header.
  A process backgrounded with shell syntax (`cmd &`, `nohup`, `tmux new -d`) inside a
  FOREGROUND `Bash` call is not detected: telling `a && b`, `2>&1` and a trailing `&`
  apart needs a shell parser, and the false positives would land on ordinary commands.
  And a harvest is not PAIRED to a launch — the shell id exists only in the tool
  RESULT, while `onTool` sees tool_use blocks — so a read of some OTHER
  `tasks/<id>.output` after a launch pays that launch's debt. The mirror case, a
  leftover read BEFORE the launch, is closed by the no-banking rule; closing this one
  means threading tool_result through both transports and changing the stream contract.
- **`test/ask-user-question.test.js` extracts that `onTool` handler as source text** and
  runs it through `new Function`, so its parameter list must carry every closure the
  handler touches — `runContinuation` and `bgState` are passed in there deliberately
  rather than stubbed, to keep the real module in the path.

**`describeTurnBudgetAnomaly()` — when "raise Max turns" is the wrong advice.** Measured
against CLI 2.1.231, a run capped at N reports `num_turns === N + 1`, so a genuine
exhaustion lands AT the cap. `error_max_turns` after 3 turns against a 50-turn dial means
the cap came from somewhere else — a different CLI version, a `settings.json`, a hook on
the machine the agent runs on. Half the budget is the threshold, not "anything below the
cap": a run can stop one or two turns short for ordinary reasons, and warning on those
would be noise on every long chat. It is applied to the FIRST retry notice as well as the
exhausted one — `hit the 50-turn limit (used 3)` contradicts itself, and a user who stops
reading after the first retry never reaches the corrected sentence.

### A stop that retrying cannot fix (issue #86, auth-errors.js)

`"Failed to authenticate: OAuth session expired and could not be refreshed"` is the
THIRD way a turn stops through no fault of the agent, and the retry machinery handled
it worst. The two in `rate-limit-utils.js` both clear on their own — an overload after a
backoff, a quota at `resetsAt`. An auth failure never does; a human must re-authenticate
the CLI. But it is not `subtype:'success'`, so all three agent loops AUTO-CONTINUED it:
each retry failed instantly with the identical error, the whole `MAX_AUTO_CONTINUES`
budget emptied in seconds, and a chain task then retried twice more — ending as a generic
`agent_incomplete` that named nothing. The report was "work stops and I am not told why";
the burnt budget was the part nobody could see.

- **This module refreshes nothing, and cannot.** The OAuth tokens belong to the `claude`
  CLI's own credentials store; the refresh exchange needs a refresh token and client
  credentials this server has never held and must not hold. "Refresh automatically" is
  the CLI's job — when it reports that the refresh FAILED, the only correct move here is
  to stop at once and name the action. Detecting it precisely and REFUSING to retry is
  the fix, not a lesser version of one.
- **The clean-success guard is what keeps it usable in this repo.** These are English
  CLI strings, and issue #86, `auth-errors.js` and its own test all contain the phrase
  "OAuth session expired" — an agent asked to read any of them reproduces it in a turn
  that SUCCEEDED. `detectAuthError()` returns null for `subtype:'success'` with no error
  flag, exactly as `shouldRetryOverload()` does. A turn that ended well was not blocked
  by authentication, whatever its text says.
- **Anchors are CLI/API-internal wording, never keywords.** A bare `/login` or
  `unauthorized` is excluded deliberately: this project serves its own `/login` route and
  answers `{error:'unauthorized'}` from its own middleware, so either would fire on a run
  that merely reads `server.js`. The set is also DISJOINT from `rate-limit-utils.js` in
  both directions — reading a quota banner as an auth stop would strand work that would
  have resumed by itself.
- **The ordering is the fix, so the test pins indices.** `auth-errors.test.js` compares
  the position of the detector against the success break and `taskContinueCount++` in
  `server.js`. Moving the block below the auto-continue restores the bug while every
  behavioural assertion still passes — verified by mutation.
- **The card has to say it.** `failure_reason` carries `auth_error:<kind> <line>`, mirroring
  the parseable `usage_limit:<unix> …` prefix, and `kbAuthStop()` renders a 🔐 badge.
  Without it an auth stop is indistinguishable from an ordinary failure on the board,
  which is the "nothing tells me why" half of the report.
- **`claudeCliStatus().authenticated` does NOT cover this, by construction.** It tests
  that `~/.claude/.credentials.json` EXISTS — an expired token's file exists too. Telling
  a live token from a dead one needs a network round trip, so the preflight flag stays a
  cheap "is anything configured" check and the stop is caught reactively, mid-turn.

### A spawn command tmux refuses to carry (issue #96)

A tmux COMMAND travels to the tmux server over its imsg socket, which caps the whole
message at ~16 KB. Measured on tmux 3.7c: a 16 300-byte `new-session` command starts,
16 340 answers `failed to send command`, 20 000 `command too long`. The subscription
engine put the entire system prompt inside that command, so a project with a 25 KB
`AGENTS.md` — legal, `agents-md.MAX_BYTES` is 64 KB — could never start an interactive
session.

- **The prompt travels as a FILE PATH, never inline.** `tmuxLaunchCommand()` writes the
  whole invocation to a script and hands tmux `sh <path>`: ~60 bytes whatever the prompt
  weighs. The ceiling that then applies is ARG_MAX (~1 MB macOS, ~2 MB Linux), which is
  what `agents-md.MAX_BYTES` was always sized against.
- **A script, not `--append-system-prompt "$(cat file)"`.** tmux runs the command through
  `default-shell` — the user's LOGIN shell. `$( )` is a syntax error in csh/tcsh, and
  everywhere else it strips trailing newlines. `sh <path>` is plain words in every shell,
  and the script's own interpreter is one we choose. The script `exec`s, so the pane's
  process is still `claude`.
- **The scripts live in a per-process 0700 `mkdtemp` directory, not on a shared /tmp
  path.** They are content-addressed and reused on respawn, and this file is EXECUTED —
  a predictable name in a world-writable directory is pre-creatable by another local
  user, which would run their script instead. `mcpConfigPath()` is data, not code, which
  is why it can stay where it is.
- **Failing to write the script falls back to the pre-#96 inline command.** A read-only
  tmpdir then behaves exactly as before rather than losing the engine entirely.
- **tmux stderr is PIPED, not ignored.** `command too long` was the entire content of the
  bug and it was discarded at the spawn, leaving one generic line on screen. It is now
  appended to the `error` frame.

### First-run screens of the interactive TUI (claude-firstrun.js)

Measured on CLI 2.1.288 with an empty HOME: an interactive `claude
--dangerously-skip-permissions` stops on up to three screens before its input box —
the theme picker, "do you trust this folder?" and the Bypass Permissions warning. The
subscription engine pasted the user's message into whichever was up; two open with the
caret on **"No, exit"**, so Enter quit `claude`, the message was lost, and the chat
said only "failed to start" or "went idle". Every fresh Docker container hit it, which
is how a third-party image found it (it pre-seeds the keys in its entrypoint).

- **None of the three is numbered, so the #20 detector never saw them.**
  `paneAwaitingSelection()` adds the unnumbered select, still without matching any
  wording: in a usable pane the LAST caret line is inside the input box; a dialog
  replaces the box, so its last caret line has text and a sibling option indented
  deeper. `_inInputBox()` is the one definition of "the input box", and both branches
  (numbered and not) consult it, so a draft the user typed — `1. fix tests`, or one
  quoting `❯ npm test` — never reads as a widget. The box is a region between two
  horizontal rules whose FIRST line is the caret. "Between two rules" alone is wrong,
  and a review proposed exactly that: the real AskUserQuestion widget
  (`test/fixtures/claude-tui/askuserquestion.txt`) is rule-framed too, but its first
  framed line is a header. The frame is searched over the whole capture, never the
  24-line tail — a long draft pushes its top rule out of any window. Past prompts in
  the history also render as `❯ text` (measured); they are harmless because the box is
  below them. The fixtures in
  `test/fixtures/claude-tui/` are the real screens — re-capture them when the TUI
  changes rather than editing them by hand.
- **The answers are the consent `claude -p` never asks for.** The API engine runs
  `-p --dangerously-skip-permissions` in the same directories, and `-p` skips the trust
  dialog by documented design. So screen 3 is answered by `--settings
  {"skipDangerousModePermissionPrompt":true}` on the spawn command — no file written —
  and screens 1 and 2, which have no flag, by `seedClaudeFirstRun()` writing
  `hasCompletedOnboarding` / `theme` / `projects[<dir>].hasTrustDialogAccepted` into
  `$CLAUDE_CONFIG_DIR/.claude.json` or `~/.claude.json`.
- **Trust is decided by the dir's OWN key, never an ancestor's.** The CLI does inherit
  trust from a parent — but its walk stops at a git root (measured: a trusted parent
  did not cover a child that is its own repository), and every session worktree is a
  git root. Reading ancestors here skipped the seed in exactly the case that needs it.
  Like the CLI's own writer, the key is the realpath AND its NFC form.
- **That write is the user's own CLI config, and an adversarial review found five ways
  the first version could hurt it.** Each rule below is pinned in
  `claude-firstrun.test.js`: nothing is written when nothing is missing; a file that
  does not parse, or is EMPTY (what a writer caught mid-save looks like), is left as
  found; the temp file goes next to the REALPATH, so a symlinked config keeps its link,
  and a DANGLING link is refused rather than replaced;
  mode is `chmod`ed after the write because the umask filtered it, owner copied best
  effort; the file is re-read just before the rename and the plan redone if a live
  `claude` saved in between (a running `claude` merges on its own next save — measured
  — so only that window needs care); a single-file bind mount (EBUSY on rename) is
  backed up beside itself under a UNIQUE name (an earlier recovery copy is never
  overwritten), re-planned from the content as it is at that moment, written in a loop
  until every byte is out (`writeSync` may write less than asked), fsynced, and restored
  if any of that fails. `CLAUDE_CONFIG_DIR` is resolved to an absolute path once, for
  the seed and the pane alike. `CCS_CLAUDE_FIRSTRUN_SEED=0` opts out.
- **What is NOT closed, stated rather than hidden:** a live `claude` saving in the gap
  between the final re-read and the rename — two consecutive syscalls — loses that
  save. Closing it needs the CLI's own config lock, which is not a public contract.
  The seed writes only when a key is missing, which is the first start in a directory.
- **The pane is pinned to the config that was seeded.** It inherits the TMUX SERVER's
  environment, which outlives a studio restart, so `buildInteractiveCommand()` puts
  `HOME=` and `CLAUDE_CONFIG_DIR=` (or `-u CLAUDE_CONFIG_DIR`) on the command itself.
- **Do not use `CLAUDE_CODE_SANDBOXED` to skip the trust screen.** It does, but it is
  undocumented and flips at least five unrelated gates in the CLI.
- **A screen still up after `CLAUDE_STARTUP_PROMPT_WAIT_MS` is reported, never pasted
  into.** The pre-#20 fall-through ("a false positive costs a delay, never a lost
  message") was wrong for a TRUE positive: pasting answered "No, exit". The turn now
  ends with the screen excerpt in the `error` frame, and Stop pressed DURING the wait
  returns before the paste (it used to fall through and send message + Enter into the
  dialog). `0` still skips the check.

### Composer geometry and terminal-pane control

Four reports that all reduce to "the UI moved or stopped listening". Pinned by
`test/composer-terminal.test.js`.

- **The interrupt pill lives DOWNSTREAM of the textarea.** `.iw` is a flex row, so
  every earlier sibling owns the text's left edge. Upstream, the pill shoved the
  placeholder ~70px right the instant a turn started and narrowed the box enough to
  re-wrap the hint — one report, two symptoms.
- **`autosizeInput()` is the only place that reads `inEl.scrollHeight`.** The height
  of a `rows="1"` textarea is JS-owned and has to be recomputed whenever the WRAPPED
  LINE COUNT can change, which is not only when the value changes: boot, `setLang()`
  (a longer translation wraps differently), a sidebar toggle, a window resize, fonts
  landing after first paint, and the pill entering the row. The earlier fix was
  correct and ran from `restoreComposerState()` alone, so every one of those paths
  left the second line of the hint clipped. Open-coding the two lines again is the
  regression; the test counts the reads.
- **Focus, not the socket, is why a pane "needs a tab switch".** xterm routes
  keystrokes through a hidden textarea. A reconnect swaps `entry.ws` but leaves focus
  wherever it drifted while the socket died, so the pane looks live and swallows every
  key; switching tabs away and back works only because `showTerminalView()` ends on
  `term.focus()`. `ws.onopen` and a `mouseup` on the host now do the same — the latter
  skipped while a selection is being dragged out. The server-side heartbeat (v7.6.0)
  is the other half and only the other half: it reaps a dead TCP path within ~60s.
- **A stale `onclose` may not repaint the live pane.** The staleness test
  (`_terms.get(sessionId) === entry && entry.ws === ws`) used to guard only the
  reconnect, while the "disconnected" paint above it ran unconditionally. Since
  `refreshTerminalSession()` deliberately detaches before it closes, the old socket's
  close event lands *after* the new one is ready and marked a working pane dead, with
  nothing to repaint it until the next state change. The guard is now the first line
  of the handler.
- **The composer is watched by a `ResizeObserver`, not only by `toggle()`.** Both
  panels animate `width .25s`, so measuring from the click measures the box the user
  is leaving. The observer compares `clientWidth` before re-measuring — the callback
  sets the height, so an unguarded one re-enters forever.
- **Touching a pane is itself a reconnect trigger (`_reviveTerminal`).** Every
  automatic path is conditional on a state a half-dead socket does not report, so all
  three interaction paths used to give up instead: `term.onData` dropped the keystroke
  SILENTLY (the pane renders locally, so it looks alive — this is the "terminal froze
  until I reloaded the page" report), while paste and the send line toasted "not
  connected" and returned, naming the problem on the very controls that exist because
  a pane went unresponsive. They now revive and carry the frame. Only the LAST frame
  is queued — a queue of stale keystrokes replayed into a TUI is worse than a dropped
  one — a socket already CONNECTING is not raced with a second one, and `_pending` is
  cleared BEFORE the send so a failure cannot replay it on the next open too.
- **A close code is the only evidence of WHY a pane died.** `ws.onclose` took no
  argument and there was no `onerror` at all, so a terminal socket failure left no
  trace on either end — which is why "it freezes sometimes" stayed unexplained. Both
  exist now; the log sits AFTER the staleness guard, because a superseded socket
  closing is routine and would bury the closes that mean something. 1006 is an
  abnormal close with no FIN, 1009 a frame over `maxPayload`, 1011 a server error.
- **`sendToTerminal()` has no emptiness guard, on purpose.** A bare Return is the most
  useful thing this line can send: it accepts a prompt's default (`[Y/n]`, "press enter
  to continue"). `showTerminalView()` clears the box, because one send line serves every
  pane and a draft must not follow the user to a different terminal.
- **`refreshTerminalSession()` reconnects unconditionally.** Every automatic path is
  conditional on a state a half-dead socket does not report. It clears the latched
  `exited` flag first, then nulls `entry.ws` BEFORE closing the old socket — `onclose`
  compares `entry.ws === ws`, so detaching first is what stops the dying socket from
  racing a second reconnect against the new one.
- **The `.term-send` line exists because the composer is hidden.**
  `.center.term-mode > .ia` is `display: none`, so a terminal tab had no input surface
  except the pane itself — precisely what a stale socket takes away. It writes the same
  `{type:'input'}` frame `term.onData()` writes, which is why it also works on the
  subscription engine's pane (a `view=engine` viewer may only send `input`) and is a
  way to answer a blocking permission prompt. `\r`, never `\n`: a PTY needs the Return
  key, and the text and the CR go in ONE frame so a prompt that echoes and submits on
  the same tick cannot split them.
- **The paste chord does nothing but return `false` (#153).** Returning `false` from
  `attachCustomKeyEventHandler` stops xterm sending `^V`; it does NOT cancel the browser's
  default action, so the `paste` event still fires on xterm's textarea and xterm turns it
  into input — over plain http, in Firefox, without the clipboard permission. The handler
  used to call `_pasteFromClipboard()` as well. Measured in Chromium against the vendored
  xterm 5.3.0: `http://<LAN-IP>` pasted once and then toasted "the browser refused
  clipboard access" over a paste that had worked; `http://localhost` with the permission
  pasted TWICE. Never add `preventDefault()` there — it cancels the event that carries the
  text. The context-menu Paste is a click, fires no paste event, and keeps the `readText`
  path (so it still needs a secure context; the send line is its fallback).
  `localhost` and `127.0.0.1` ARE secure contexts and hide this whole family — reproduce
  against the LAN IP.
- **A keyboard paste is taken from the browser's `paste` event and sent as ONE server-side
  paste.** Left to xterm, the text is wrapped in bracketed-paste markers only if xterm itself saw
  the pane turn that mode on, and a viewer that attached after the program started (any reload,
  any reconnect) never did: `line one⏎line two` arrived as two Enters and the TUI submitted the
  first line. A capture-phase `paste` listener on the pane's host reads `clipboardData`
  (no secure context needed), calls `preventDefault()` + `stopPropagation()` so xterm's own
  listener never runs (no double paste) and hands the text to `pasteToTerminal(…, { sessionId })`,
  i.e. the `paste` frame → `paste-buffer -p`, which brackets by what the PANE asked for. This is
  the part that works on EVERY tmux; the mode replay on attach is the best-effort half (see "Terminal
  MODES"). A paste with no text (an image, files) is not ours and is left alone. `preventDefault()`
  belongs on THIS event and nowhere on the keydown that precedes it. Pinned by
  `terminal-clipboard.test.js` (listener registered in the capture phase, CRLF normalised, an empty
  clipboard untouched, the pane that was pasted into is the one that receives it) and, against a real
  pane, by `terminal-bridge.integration.test.js` ("paste frame").
- **"Copy last lines" reads xterm's buffer, not a selection (#153).** `termBufferTail()`
  is the pure half: soft-wrapped rows are joined into one logical line (a long command
  copies back as one command), trailing whitespace is trimmed only where a line really
  ends, blank rows under the prompt are dropped, and the cap counts logical lines. It sits
  in the pure `#131` block, so it may not touch the DOM. The entry is both a context-menu
  item and a visible button (`#termCopyBtn`) beside the send line — iOS Safari does not
  reliably fire `contextmenu` on a long press, so a menu-only entry leaves a phone with no
  way in. A click is a user gesture, which is what lets `copyText()`'s `execCommand`
  fallback work over http. Not solved, on purpose: touch SELECTION inside xterm.js (the
  library has none) and `navigator.clipboard.readText()` over http (the browser does not
  expose it).
- **`copyText()`'s fallback hands the focus back.** It focuses its own textarea, and a
  pane that loses focus looks alive and swallows every key. The textarea is `readonly`
  (no soft keyboard) with an explicit selection range (iOS ignores `select()` alone), and
  is removed in a `finally`.
- **A viewer that falls behind is repainted, not skipped (`ws-backpressure.js`).** A terminal
  stream is STATEFUL — cursor moves, colours, mode switches — so "most of it" is not slightly
  behind, it is wrong, and a TUI that only repaints what changed never fixes it. Both terminal
  sockets used to drop each chunk once `ws.bufferedAmount` passed 4 MB and carry on; the hole was
  never filled. The sink drops while the browser is behind and, once the buffer has drained to
  512 KB, asks the bridge handle for `resync()` — a full repaint from tmux's own copy of the
  screen — then resumes. Rules the test pins: **while a gap is open EVERYTHING is dropped**, not
  just chunks over the limit (what follows a hole is not interpretable, and the repaint replaces
  it); **the gap is closed BEFORE the repaint is requested**, because the repaint comes back
  through the same `onData` and a sink that still believed it was in a gap would drop it; a
  repaint that cannot be issued yet (handle not assigned, pane not booted) or throws is retried;
  a socket that closed is not repaired; `dispose()` on close, or a leaked interval repaints a
  dead viewer forever. The interval is `unref`'d. `resync()` on a split (composited) window resets
  the compositor's row baseline instead, so the next frame is a full one.
- **Terminal MODES are re-sent on attach (`modeSequences`, `replayBytes`).** `capture-pane`
  carries text and colours, never modes. Claude Code turns bracketed paste (`?2004`) and focus
  events (`?1004`) on once, at startup — a viewer that attaches later never saw it, so its xterm
  pasted a multi-line block as bare lines and every newline was an Enter: the TUI submitted the
  first line and the rest arrived as separate messages. The old comment said "the agent's next
  redraw fixes those"; a redraw repaints cells, it does not re-send `?2004h`. tmux IS the terminal
  emulator in between, so it knows every mode: `paneModes()` reads them (`display-message` with
  one format string) and `modeSequences()` turns them into escapes. Rules: **a mode this tmux does
  not report is left alone** — an empty expansion is "unknown", never "off". Read from tmux's own
  `format.c`: `bracket_paste_flag` exists from **3.7**, `focus_flag` never did, and
  `pane_private_modes` (the only carrier of `?1004`) from **3.8** — so on `ubuntu-latest`'s 3.4 and
  the Debian image's 3.3a both are unknown and not replayed, while mouse, cursor keys and keypad
  are reported everywhere. The first version of the integration test assumed the newest tmux and
  failed six checks on CI that passed locally; `terminal-bridge.integration.test.js` now PROBES the
  tmux it runs under (`#{bracket_paste_flag}` non-empty = supported) and asserts the honest
  contract on each: `true` where reportable, `null` where not, never a guessed `false`. Reproduce
  CI by building the old tmux out of tree (`../src/configure --disable-utf8proc`) and putting it
  first on `PATH`. **The buffer switch goes BEFORE the repaint** (entering the alternate screen clears
  it) and always normalises first (`?1049l` then, if the pane is on it, `?1049h`), so the result is
  the same whichever buffer the viewer was in; mouse tracking levels are exclusive, so all three
  are reset and the one tmux reports is set (`1003` > `1002` > `1000`), with the SGR/UTF-8
  encodings as independent flags; a **split (composited) window** gets only the modes that change
  what the viewer SENDS, taken from the PRIMARY pane (no buffer switch, no cursor — the frame
  carries its own). One builder, `replayBytes()`, serves the first attach, leaving a split and
  `resync()`. The real-tmux half is in `terminal-bridge.integration.test.js`.

### One session teardown (session expiry leaked worktrees)

Three doors delete sessions — `DELETE /api/sessions/:id`, bulk delete and expiry
(`cleanOldSessions`, `SESSION_TTL_DAYS`) — and each carried its own copy. Expiry's was
a bare `DELETE FROM sessions`: every expired session's worktree and `ccs/session-*`
branch stayed in `data/worktrees` with no row to own it, and its `queued_messages`
(no FK) came back at boot. Found by a third-party Docker image that had to prune the
trees in its entrypoint. The single delete had drifted too: it never killed the
terminal pane.

- **`teardownSessions(rows, { deleteTasks })` is the only thing that deletes a session.**
  Callers decide WHETHER a session may go; it decides what deleting one means. A new
  door that open-codes `deleteSession.run` is the regression —
  `worktree-manager.test.js` counts the doors.
- **`deleteTasks` is a policy, not a shortcut.** A user-confirmed delete removes the
  chat's one-off tasks (the UI asks via `/tasks-count` first); expiry is unattended
  and must not empty Kanban columns because a chat went quiet, so it passes `false`
  and the FK unlinks the cards.
- **Expiry skips what a user would have been asked about:** a running session, a live
  terminal pane, and a worktree with unmerged or uncommitted work. Those keep their
  row — which keeps an owner for the tree — and an unreadable tree counts as work
  (`sessionHasUnmergedWork(row, { failSafe: true })`): nobody is there to retry.
- **`WM.pruneOrphanWorktrees()` reconciles what earlier versions leaked**, on every
  maintenance pass. It is more cautious than `removeWorktree(force:true)`: a tree
  younger than an hour is kept (creation writes the tree before its row), so is one
  with work or one whose repository cannot be read, and the removal runs WITHOUT
  `--force`. It checks for `data/worktrees` before probing git, so an install that
  never minted a worktree spawns nothing at boot (`git-clone.test.js` counts every
  `git` call its fake binary sees).
- **`removeWorktree()` refuses a project or a main worktree, whatever the caller says.**
  Rows exist whose `workdir` IS `git_root` — one found on a real install, created
  2026-09-02; its origin was not traced, and `setupUnitWorktree()` never returns one — and the
  `force:true` fallback after a failed `git worktree remove` is an `rm -rf` — git always
  refuses a main worktree, so that row reached the fallback with the project root.
  `_isProtectedDir()` covers the project, any directory containing it, and any dir whose
  `.git` is a DIRECTORY. `hasUnmergedWork()` treats such a row as owning no tree: the
  root's dirty files are the project's, and only its own branch can hold its work —
  before, `rev-list main..<absent branch>` threw and the chat could never be deleted.
- **Two owners are easy to miss, and a review caught both.** A CHAIN owns its tree
  before any member carries it, so `_worktreeStillInUseExcluding` counts `task_chains`
  too. And the owner list is compared through `fs.realpathSync.native`: the JS
  `realpathSync` keeps the caller's letter case, so on macOS/Windows a row spelled
  `/Users/x` and a scan of `/users/x` are one directory that compares unequal — and an
  owned tree reads as an orphan.
- **Every git call here has a time budget, because every one is synchronous.** `_git` is
  `execFileSync`: while it runs the whole studio — every chat, every socket — is stopped, so a
  git that never returned (a hook waiting on the network, a lock held by a dead editor, a
  stalled network mount) stopped the process until it was restarted. Two budgets, from the
  subcommand (`_gitSubcommand` skips the `-c` identity pairs that precede it): **light**
  reads and bookkeeping 60 s (`CCS_GIT_TIMEOUT_MS`), **heavy** — `add`, `commit`, `merge`,
  `checkout`, `init`, `worktree add/remove` — 10 min (`CCS_GIT_HEAVY_TIMEOUT_MS`), because a
  big checkout or a slow pre-commit hook is legitimate work. `0` turns a budget off; a bad
  value falls back to the default rather than becoming 0 or NaN. SIGTERM, not SIGKILL: git
  removes its own lock files on it and forwards it to the hooks it started. A timeout reads
  as "could not read", the direction every caller already takes (`hasUnmergedWork` answers
  true and the tree is kept), and its message names the command, the budget and the knob
  instead of Node's bare `spawnSync git ETIMEDOUT`. `GIT_TERMINAL_PROMPT=0` goes with it:
  nobody is there to answer a credential question. Known limit: a grandchild that holds the
  stdout pipe can keep a synchronous call waiting; git forwards SIGTERM to the hooks it
  starts, which is why this was not built around a process group. Not covered: the two bare
  `git init` calls in `server.js` project creation (local, no hooks) — the Telegram `git
  diff`/`git log` calls already carry their own 5 s timeout.
- **A dependent task starts on the code its dependency produced (`syncWorktreeToDefault`).**
  A task's worktree is cut when its CARD is created, from the project root's HEAD at that
  moment. A task that depends on another is created BEFORE that one runs and merges, so when
  the gate finally releases it the dependency's work is on the default branch but not in the
  tree the agent stands in. `startTask` now fast-forwards the tree first — after the task is
  marked running, before the prompt is built — through `syncDependentWorktree()`. Three
  guards, each pinned: **only a task with `depends_on`** (a plain task keeps the base it was
  cut on; moving that too is a behaviour change nobody asked for); **only when it cannot cost
  anything** — the tree is on the task's own branch, is clean, and the branch holds no commit
  of its own, otherwise it is left exactly as it is (a retry that already committed is
  reconciled by the later merge; a merge INTO work in progress is the thing to avoid);
  **never a chain member** — members share one tree and one session, so the previous task's
  work is already in it. Fast-forward only, so the worst case is "nothing moved". It never
  throws: a failure is a log warning and the old behaviour, not a failed task. If the
  dependency did NOT merge into the default branch (a conflict flagged it `purple`), there is
  nothing to catch up to — that is a different problem and this does not hide it.

### A remote run must always end (issue #67)

`runSshSingle()` awaits a promise that resolves **only** from `onDone`. `ClaudeSSH.send()`
therefore has one hard rule: every way a run can end goes through `finish()`. Four paths
did not, and each one hung the caller forever.

The consequence is out of proportion to the cause, which is why this is written down.
A pending await keeps the session's `activeTasks` entry alive, and **nothing reaps that
entry** — the 15s orphan sweeper opens with `if (activeTasks.has(sid)) continue`. So one
missed `onDone` means: the chat refuses every new message, the spinner never stops, and
"Restart Session" answers *"Task is still running"*. Only a server restart clears it.

- **`conn.on('close')` is the backstop, and it is not redundant.** A cleanly closed socket
  emits **no** `'error'`: sshd's `ClientAliveCountMax`/`LoginGraceTime` drop, a NAT idle-reap
  and our own `conn.end()` from the watchdogs all land there only. With a channel open ssh2
  closes it too and `stream 'close'` calls `finish()` first — on the nextTick queue, so it
  wins the `setImmediate` and the run still reports its real exit code. With no channel open
  (still handshaking, or between `'ready'` and `exec`) this is the only thing left.
- **`conn.end()` is not a way to end a run.** It settles one only when a channel exists for
  ssh2 to tear down with it. Both watchdogs call `finish()` after it, for that reason.
- **The abort listener is registered at `send()` entry, not inside the `conn.exec` callback.**
  There, a Stop pressed during the handshake had no listener at all — it neither stopped the
  run nor settled the promise. `sshStream` is handed to it once the channel opens.
- **`conn.on('error')` goes through `finish()` too.** A bare `h.onDone()` left `finished`
  false, so the socket close behind the error re-emitted the stderr block and fired `onDone`
  a second time.

**"Restart Session" is a recovery action, so it aborts rather than refuses.** It used to
open by returning *"Task is still running"* whenever the session had an `activeTasks`
entry — useless in the one situation the button exists for. It now aborts the turn (the
same signal Stop sends), waits up to 5s for that turn's own `finally` to release the
session (that path also flushes partial output to SQLite, which a forced delete skips),
identity-compares before reaping so a NEW turn's entry is never the one removed, and drops
`activeChatSessions` + every socket's `_tabBusy` with it — otherwise the next message is
queued instead of run and the chat still looks dead after a restart that worked.

**The button has to be reachable without a working turn.** The in-message restart button
only renders when the server got a `session_restart_available` frame out, and the run that
needs recovering is precisely the one that never sends one. Hence `#sessBarRestartBtn` in
the session bar, shown whenever the session has a `claude_session_id`. Clearing that id is
the whole fix: `shouldReplaySessionHistory` is `!!existSess && !localClaudeId`, so the next
message replays the chat's history into a fresh Claude session rather than losing it.

### macOS desktop release (docs/electron-desktop/MAC-SIGNING.md)

Developer ID signed, notarized, **arm64 only**. Pinned by `test/mac-signing.test.js`.

- **`com.apple.security.automation.apple-events` is load-bearing.** Under the hardened
  runtime, `osascript`'s events to Terminal.app are checked against THIS app, the
  responsible process. Without the key they are refused (-1743) with no prompt at all.
  The same file is `entitlementsInherit`, because the server runs in a Helper
  (`utilityProcess`).
- **Notarization is skipped silently, not failed.** electron-builder notarizes only
  after a successful signature and only with `APPLE_*` credentials in the env; otherwise
  it logs `skipped macOS notarization` and carries on — see the release bullet below.
- **Local credentials live in the keychain** (a `notarytool` profile), named by
  `APPLE_KEYCHAIN_PROFILE` in the gitignored `electron-builder.env`. That file is also
  excluded from the bundle.
- **macOS is released from the Mac, never from CI.** The certificate and the notarytool
  profile exist only in that Mac's keychain, and an unsigned mac build would break every
  installed copy (Squirrel.Mac refuses an update not signed by the same Developer ID).
  `npm run release:mac` (`scripts/release-mac.js`) builds with `--publish never` and
  uploads only after spctl says `Notarized Developer ID` — electron-builder skips
  notarization SILENTLY when the profile is missing, so `--publish always` would have
  published that build. `release-desktop.yml` builds Windows/Linux only.
- **The in-app updater has three traps, all pinned by `test/update-flow.test.js`.**
  Squirrel closes every window BEFORE quitting, so `before-quit-for-update` must set
  `app.isQuiting` or close-to-tray cancels the quit and the update never lands. The
  bundle is swapped in place, so a dmg mount or an App-Translocated copy is refused up
  front (`installBlocker`) with "move the app to Applications" — on `EROFS` only; a
  permission denial (`EACCES`) belongs to Squirrel. And `electron-updater`
  emits `error` for a failed CHECK too (`latest-mac.yml` lands ~8 min after the
  release), so only an error while `upd.inFlight` may show "Update failed".
- **`npm run release` refuses before it changes anything (`scripts/release-guards.js`, 9.1.0).** Until then the
  only check was a clean tree, and `git push origin main` pushed LOCAL main whatever branch was checked out — a
  release started on a feature branch tagged a commit that was never on main. The rules are pure functions of facts
  the script reads from git (`test/release-guards.test.js` runs them one at a time, then runs the REAL script against
  a scratch repository with a bare `origin`: every refusal leaves HEAD, `package.json` and the tags exactly as they
  were). **A git read that fails is a refusal, never "fine"** — the old code wrapped the check in an empty `catch`.
  "Current version" is `package.json` AT HEAD, so a run that stopped after the bump can be repeated (`patch` must not
  bump twice). Untracked files count, and the only tolerated change is the two version files, modified.
- **The release page is the CHANGELOG section, not a list of commit subjects.** `scripts/changelog-section.js` prints
  the `## X.Y.Z` section (fence-aware, capped below GitHub's 125 000 characters) and the Release workflow uses it as
  the notes; no section → the commit subjects, as before. For 9.0.0 the page had to be rewritten by hand to carry the
  privacy note. The multi-line output uses a delimiter the text cannot contain (a fixed `EOF` ends early on a
  changelog line that says EOF), the version reaches the script through `env:` not `${{ }}` (a tag name is
  attacker-chosen text), and the previous tag is matched EXACTLY (`grep -vx`: `v1.0.1-rc1` contains `v1.0.1`). The
  test executes that step's own script in bash. **Not exercised before a real tag:** the workflow's wiring in
  GitHub's runner (`github-script` reading the output) — everything up to the output file is.
- **`release:mac` waits for the Release for up to 15 minutes** (`waitForRelease`, injectable clock). `release.yml`
  creates it only after its `verify` job — the whole test suite — passed, which took 5–6 minutes for 9.0.0, and the
  old 3-minute wait made the first `release:mac` of 9.0.0 die in preflight (nothing built, nothing uploaded). A `gh`
  failure that is not "not found" (logged out, offline) ends the wait at once instead of being waited out.
- **`test/` is not in the desktop bundle** (`!test/**`; 2 MB of a ~45 MB app). `asar-helpers.test.js` pins the
  exclusion and that no shipped file reads `test/`. `scripts/` stays: `api-token.js` is named in user-facing text.
- **The Homebrew cask is retired (9.0.0).** It existed only so pre-signing installs, whose
  update button ran `brew upgrade --cask`, could reach the signed release. `release-mac.js`
  no longer has the step (`release-mac.test.js` pins that it stays gone, and that the upload is
  the LAST thing the release path does — a step after it that fails reports a public release
  as failed). The tap repository is a separate repo: its cask still serves 8.1.0 and gets one
  `disable!` line by hand (MAC-SIGNING.md has it). Do not build new features on brew.

### Focused workspace navigation (docs/FOCUSED-WORKSPACE.md)

The SPA records an explicit project/chat choice as a browser-history entry
(`initWorkspaceNavigation` in `public/index.html`); Kanban, Schedule and Dashboard keep
a small `pageNavigation` snapshot per history entry. Pinned by `focused-workspace.test.js`
and `secondary-navigation.test.js`; four rules there were found by live QA, not by the
VM tests, and each now has a test that fails when its guard is removed.

- **The current entry follows the screen (`syncWorkspaceEntry`), with three exceptions.**
  A send from a project's welcome screen opens a chat without a click, so the entry
  recorded at the click still said "no chat" and Forward landed on an empty project. The
  sync must NOT run before boot has read the entry (`_workspaceNavReady`), during a
  restore (`_workspaceHistoryRestoring`, set by `popstate` BEFORE overlays close — closing
  one re-renders the tabs), or while a click is pending (`_workspaceIntentPending`):
  `openTab()` re-renders inside the click, and a sync there makes `finishIntent` see no
  change and push nothing. It writes only on a real change — Safari throws after ~100
  `replaceState` calls in 30s.
- **A pushed entry carries `scrollTop: null`.** At push time `msgsEl` still holds the chat
  being LEFT; only the departed entry keeps a reading position. `loadSess` treats a
  non-finite `scrollTop` as "open at the bottom".
- **A restore that starts at boot waits for `DOMContentLoaded`.** Reload, or Back across a
  page boundary, restores from boot; `/api/projects` can answer before the last script
  block is parsed, and the no-chat branch calls `hideTerminalView()` from that block.
  Observed live as `ReferenceError: hideTerminalView is not defined` — the #127 class.
- **Kanban/Schedule/Dashboard take a project ONLY from their own history entry.** The
  `sessionStorage` copy is the tab's LAST visit; letting it win on a fresh click reopened
  the board on a project the chat had already left, breaking the `cc_ui_state` sync the
  chat and these pages share. A fresh visit takes scroll/search from it only for the same
  project.

- **A tab's dot says "waiting for you" before it says "working" (`tabDotKind`).** A chat
  blocked on a human is also generating — its turn is open — so a spinner hid the one fact
  that needs the user, and `renderTabs()` never read the state the banner and the background
  notification already use: `_inputNeeded` (an engine prompt) and `_pendingAskUser` (a
  question queued for a tab that was in the background). The bar reads `tabState[id]`
  WITHOUT creating it (`getTS()` would mint an entry per tab) and is repainted from the five
  places that set or clear that state; `tab-waiting-goto.test.js` pins all five, because a
  missed one leaves a stale orange dot that no other test notices.
- **"Go to…" lists this project's chats and is driven from the keyboard.** Chats come from
  the sidebar's own endpoint, fetched when the dialog opens; the pages render first and the
  chats are merged in when they land, so the dialog never waits on the network. Rules:
  a chat matches on its TITLE, not on the `Chats /` prefix of its label (typing "chat" must
  not list every chat); before anything is typed only the newest 8 chats appear, so the page
  list stays on screen; arrows wrap, Enter opens the highlighted row, and an Enter that
  confirms an IME composition is ignored. A reply from an older opening is dropped by its
  TOKEN — the "dialog is hidden" check alone does not cover close → reopen → the first
  answer lands, which is the case the test drives with a deferred fetch.

### A tool call's stored size (release 9.0.0, tool-input.js)

A tool call used to be cut by sixteen hand-written copies of `.substring(0, 500)` (the SQLite row) and
`.substring(0, 600)` (the WebSocket frame). A cut like that lands inside a JSON string, so the stored
row was invalid JSON as often as not, and an Edit's `old_string` / `new_string` — the only thing a
diff card can be drawn from — was gone. `tool-input.js` is now the only place that decides, and
`addToolRow()` / `toolFrame()` in `server.js` are the only places that use it
(`tool-input.test.js` counts them, so a seventeenth fails the build).

- **Edit, MultiEdit and Write keep up to 32 KB; every other tool keeps EXACTLY the old cut.**
  Measured on this machine's own transcripts (5 553 inputs): Edit p50 608 B, p99 5.4 KB; Write
  p50 5 KB, p99 32 KB, max 51 KB. 500 characters kept 28% of them whole, 32 KB keeps 99.7%. A
  Bash command or a Grep pattern is its own brief; the big payloads are file content.
- **What comes out is valid JSON.** A field over the limit is trimmed and ends with
  `\n…[+N chars not stored]`, the serialized text is never cut. Every long field gets the SAME
  limit (a bisection on the limit, re-measured because escapes make serialized text longer than the
  string), so an Edit's two fields are trimmed alike and a short `file_path` is never touched. A
  field is cut on a code-point boundary. If thousands of small fields still do not fit, the result
  is `{"_truncated":true,"file_path":…}` — bounded, JSON, and says so.
- **Idempotent and never throws.** The subscription engine caps an event when it reads the
  transcript and the server caps it again when it stores it; the second pass changes nothing.
  The input arrives from a model: undefined, a number, a circular object or text that is not JSON
  are all ordinary and all return a string.
- **Old rows stay as they are, permanently.** Rows written before 9.0 are 500-character cuts and
  mostly do not parse. Every reader of a stored tool row — the brief, the reload interleave, a diff
  card — must fall back cleanly when `JSON.parse` fails, and its test must include an old cut row.
- **The session load ships no tool content.** `getMsgsLite` blanks `content` for `type='tool'`, so
  32 KB per row costs opening a chat nothing; a diff card after a reload needs a lazy per-row
  fetch. Readers that DO see full tool content: the JSON export (grows) and the import round trip.
  Delegation context, compact and history replay all filter tool rows out.
- **The CLI-transcript import was the one site with NO cap** (`parseCliTranscript` stored the whole
  `JSON.stringify(block.input)`); it goes through the same door now, which also bounds the other
  tools to 500 there, as everywhere.
- **The live tool panel builds a row's detail text when the row is first opened**, not for every
  row: a turn can hold a hundred Edits of up to 32 KB each. `.tl-detail` scrolls at 200 px.
- **Rehearse against real data, but never boot a server on an unsanitised copy of it.** Take a
  read-only snapshot (`sqlite3 'file:…?mode=ro' ".backup '<scratch>/chats.db'"`), then in the COPY
  null `workdir`/`git_root`/`git_branch`/`remote_*`/`claude_session_id` and delete `tasks`,
  `task_chains`, `queued_messages`, `bots`/`bot_*` and `telegram_devices`, and start the server with
  a scratch `HOME` (no `claude` on it) and `SESSION_TTL_DAYS=36500`. Otherwise the boot runs session
  expiry and the task queue against the user's REAL worktrees and repositories. Compare a
  fingerprint (text hash, message classes, tool counts) of the longest chats between `origin/main`
  and the branch; the longest real chat is 787 rows, 785 of them tool calls — it renders as 2 bubbles.

### Where in the text a call happened (release 9.0.0, `messages.text_at`)

The chat is a timeline — text, a call, text, two calls, text — but what was STORED was "tool rows,
then ONE text row", so a reload could not say which words came before which call. `messages.text_at`
(nullable `INTEGER`, an `ALTER TABLE`) is the length of the turn's text at the moment the call was
made. This is the persistence half; reading it back to draw the timeline is the next step.

- **One text row stays one text row, and the offset is an index into it.** Splitting the text into a
  row per segment would change what every reader of "the assistant's answer" sees — Telegram takes the
  last assistant text row as the reply — so the segments are recovered from `text.slice(prev, text_at)`
  instead. A reader that ignores the column sees exactly what it saw before.
- **`NULL` means "render as today", and that is the answer for every old row.** Rows written before
  9.0, imports of files that carry none, and the paths below all stay `NULL`.
- **Only a path that keeps ONE append-only text and saves it as ONE row passes an offset:** API,
  SSH, Kanban's API loop, and the two consumers of the subscription engine. The engine records
  `textAt` per event relative to ITS run's text; `startTask` appends one engine run per iteration, so it
  shifts each event by what the turn already held, through `toolInput.textOffset()`. `fullText` is never
  reassigned anywhere (checked: no `fullText =`, only `+=`), which is what makes an offset taken
  mid-turn still correct when the row is saved at the end. **Multi-agent and bots pass none:** their
  rows carry an agent id and belong to that agent's own text, not the turn's.
  `tool-text-offsets.test.js` pins this per CALL SITE by source — the turns it drives exercise one
  path, and a site that forgets the offset degrades silently to "as before". Dropping any one of the
  ten fails it; a first version of the test let two such mutations through.
- **`textOffset(base, at)` returns `null` for anything that is not a non-negative safe integer**, or
  whose sum leaves the safe range. A bad value costs placement and nothing else.
- **The separator between two messages' text is the parser's, and differs by path.** Complete
  messages are joined with `"\n\n"`; a streamed turn gets none, because `message_start` resets
  `_hasEmittedText` at every turn (older than this change, untouched). The offset lands on the
  boundary whatever was put there, so a reader must never assume a separator.
- **The JSON import sanitises `text_at`** to a non-negative safe integer or `NULL` — it is a file the
  user picks — and caps a tool row like a live one (it used to store `content` as it came). Fork and
  compact do not copy tool rows' offsets and fall back to `NULL`.
- **The session load carries `text_at` while `content` of a tool row stays blank** (`getMsgsLite`).

### The turn as a timeline (release 9.0.0, T2b)

A turn with tool calls is drawn as paragraphs with a collapsed group between them, live and after a
reload, instead of "one bubble, then a counters bar". One pure function, `turnSegments(text, calls)`, turns
the turn's text and its calls (each with `at`, an index into that text) into `[{text} | {calls:[…]}]`; both
the live path and the reload path draw from it, so they cannot disagree about the layout.

- **Every call appears exactly once, in order.** A call with no usable offset (`null`, negative, NaN, a
  string) goes LAST — that is today's layout, which is also what every row from before 9.0 gets; an offset
  past the text clamps; one going backwards is held at the previous. Two groups separated only by whitespace
  are one group (the `\n\n` the parser puts between messages is not a paragraph). Pinned by 800 generated turns.
- **A turn draws as a timeline only when EVERY call of it carries an offset** (`_hasTimeline`, `_grouped` on
  the live log). A chat from before 9.0, a mixed turn and a multi-agent / bot turn (calls carry an agent id
  and no offset) keep the counters bar and the live panel they had, so an old chat renders **byte-identical**
  to 8.x — checked on a sanitised snapshot of a real database (the 787-row chat, the 332-call chat, the
  5-answer chat), after normalising only the clock and the random id of a code block.
- **The two sides use different offset bases and are never mixed.** Live: the client's `streaming.txt.length`
  at the moment of the tool frame (and `ts.curTxt.length` in the background log). Reload: the server's
  `fullText.length` stored in `text_at`. Applying a server offset to client text drifts, because the page
  inserts a paragraph break after a tool call. `turn-timeline-api.test.js` is the only thing that can tell the
  two apart: it plays a real turn and compares the structure built both ways, and PINS the page's offset rule
  and the reload scan-back as source text so the test's model of the page cannot drift quietly.
- **A catch-up carries the offsets over; it does not drop them.** Coming back to a tab mid-turn (or any
  reconnect) replaces the turn's text with the server's, whose spacing differs from what the page inserted.
  `_rebaseTimeline(log, oldText, newText)` maps each offset by its position among the NON-BLANK characters
  when those of the old text are a prefix of the new one's — exact, linear (a `Uint32Array` prefix count, 785
  calls over 300 000 characters in a few ms) and independent of the spacing. Only a server text that is NOT
  an extension of ours falls back to `_markTimelineStale` ("all the text, then the calls"; `stale` lives on
  the array so a new turn starts clean). **The first version dropped to the trailing layout on every catch-up
  and no unit test noticed — a browser check of "switch tab mid-turn, come back" did.** Both catch-up sites
  are pinned by source (rebase, THEN replace the text; `handleWsMsg` never marks stale by hand).
- **The live bubble is reconciled, not rebuilt.** The throttled tick used to rewrite the whole `.msg`; with
  groups that would collapse everything the user opened and re-render every finished paragraph (785 on the
  longest chat). `syncTurnBody` keeps nodes by index, repaints a paragraph only when its source changed and
  streams only the LAST one; a group updates its pills and appends only new rows. An identical repaint writes
  nothing (pinned by counting renderer calls).
- **The body of an assistant bubble has ONE writer.** `done`, error, Stop, a tab switch and a reconnect each
  used to write `.msg.innerHTML` themselves; one missed wipes the groups. They all go through
  `paintTurnBody` → `syncTurnBody`, and a source pin fails if `renderStreaming` is called anywhere else or the
  live element's `innerHTML` is assigned. (Left on purpose: the error bubble, the style sample and the
  stored partial text of an interrupted turn — none is a streaming bubble.)
- **The status pill belongs to the END of the turn's text, and only there.** `renderMd` turns a trailing
  `---` + `<emoji> Label — …` into a pill, and a timeline renders each paragraph on its own, so a paragraph in
  the MIDDLE of a turn that happens to end in `---\n✅ Done — step one` became a pill — which the same words
  never are in a flat bubble, where that line is not at the end. `renderMd(text, { status: false })` keeps it
  plain; `syncTurnBody` passes it for every text segment but the last TEXT one (a group may follow it: a call
  made at the very end), and `pill` is part of the reconcile cache key, so a paragraph that stops being last is
  repainted once, without its pill. What the SPA concludes about a turn ("done", "pending", the `✅ Done`
  suppression) still reads the WHOLE text, never a segment; the footer is a sibling of `.msg`, so segmenting
  cannot move it. Pinned by `status-pill.test.mjs` on the real `renderMd` (mutation-checked: every segment
  pilling, `pill` missing from the cache key, the opt-out ignored, the opt-out inverted).
- **A reload can only attach a tool row that was saved BEFORE the turn's text row.** The scan walks back from
  the text row and stops at the first row that is not an own tool row (a thinking row is skipped). A path that
  saved its text first would draw a timeline LIVE and a flat bubble after a reload — silently, every row still
  there. Verified for every path and pinned by source in `turn-timeline-api.test.js` (API, SSH, `startTask` for
  both its loops, the Telegram engine consumer, the chat engine branch); Stop saves its partial text in the
  same function after the tool rows, and a Stop followed by a reload was checked in a browser against a `claude`
  that never finishes (same structure before and after).
- **The fake `claude` of that test counts only REAL turns** (`--output-format stream-json`). Title generation
  and any boot-time probe are not turns; a counted probe shifts every scripted turn after it, which passes on a
  developer machine and misdraws turn 1 on an image that probes the CLI at boot. The test spawns the fake with
  `--version`, `mcp list` and a title call and asserts the counter did not move.
- **A group shows `Label: N · Label: N`, never a sentence.** Five categories in a fixed order (commands,
  reads, edits, integrations, other); a plural-form sentence ("14 commands") needs per-language forms
  Ukrainian, Russian and Hebrew do not share with English. `toolCategory` is a `switch`, not a lookup
  object: a tool name arrives from a model or an MCP server and `({})['constructor']` is a function. The
  head's `Errors: N` slot is filled from T3 (see "What a call answered").
- **Expanding a stored group reads its rows lazily.** The session load blanks tool `content`, so a group
  opened after a reload fetches just its own rows from `GET /api/sessions/:id/tool-inputs?ids=…`: at most 50
  ids, positive integers only, scoped to the session AND to `type='tool'` (a text row, a user row or another
  chat's row is never returned even when asked for by id), below the auth middleware. The page builds the
  one-line brief from the raw content itself (`_toolInputBrief`), so there is one implementation; a row from
  before 9.0 is a 500-character cut that does not parse and falls back to its raw start. A failed fetch
  leaves the names and a reopen tries again. T4's diff cards reuse this endpoint.
- **Everything a model can name is text.** Tool names and briefs go in with `textContent`; the summary is
  built from labels and counts only. `turn-timeline.test.mjs` feeds `<img onerror>`, `<script>`, a name that
  looks like our own markup and `&lt;` through the real builder and asserts no foreign element and no forged
  second group (`xss.test.mjs` does not cover this path).
- **Readers of the bubble's DOM text no longer see the groups.** Copy, reply, "use as input", fork and the
  in-chat search go through `_bubbleText` / `_mwSearchText`; otherwise "Commands: 14" would leak into what a
  user copies, and a search for "edits" would match every answer that ran an Edit. A timeline's paragraphs
  are joined with a blank line, not concatenated.
- **Not built, stated:** a reload in the MIDDLE of a turn still shows none of that turn's calls (the turn's
  rows are written as it runs but the live path owns the bubble until it ends); multi-agent and bot turns
  are not timelines; and there is no booted-server test of
  the SUBSCRIPTION engine's reload — its offsets are pinned at the engine (`tool-text-offsets.test.js` drives
  `runInteractiveSingle` against a fake `claude` in tmux) and its write order by source, but the two halves are
  not run together.

### What a call answered (release 9.0.0, T3a)

The studio used to know that a tool was CALLED and nothing about how it went. The CLI answers every `tool_use`
with a `tool_result` block in a `user` record (`{ tool_use_id, is_error, content }`) — the same shape out of the
`stream-json` pipe (API and SSH) and out of the interactive TUI's transcript file, so ONE reader
(`toolResultsOf()` in `tool-input.js`) serves all three transports. T3a is the server half, T3b draws it.

- **What is kept is deliberately small, and that is a privacy decision.** Until now no tool OUTPUT was stored,
  and output is where secrets turn up (`env`, `cat .env`, a `curl` that echoes its headers). So whether a call
  failed is kept for every call (`messages.tool_error`: 1 failed, 0 answered, NULL unknown), and a one-line
  preview (`messages.tool_brief`) only for a FAILED one — the line that says what went wrong. A preview of a
  success is never built (`toolResultSummary` returns `''` for one), so it cannot be sent, stored or exported;
  `tool-result-door.test.js` hands the door a preview for a success on purpose and asserts it is dropped, because
  the engine happens to send `''` today and nothing else would notice the guard going. **An error's first line IS
  now stored with its call and goes into the JSON export** (and back out through the import, sanitised).
- **The preview of a failure reads what real failures look like.** Measured on this machine's own 144 449
  results (2 336 errors, all strings): 53% lead with a bare `Exit code N` line, so a naive "first line" would read
  "Exit code 1" for every failed command — it is joined to the next line (`Exit code 2 — ls: …`); 7% arrive wrapped
  in `<tool_use_error>…</tool_use_error>` (stripped); 68% span several lines. A block array contributes its text
  blocks only (images carry none). ANSI and control characters are removed, the line is cut on a code-point boundary
  at ~160 characters, only the first 4 000 characters of a result are ever read, and the function never throws.
- **A call and its answer are paired by the CLI's own id** (`cleanToolUseId`: a bounded string, no control
  characters, or null). `onTool(name, input, id)` gained an additive THIRD argument and the parsers gained
  `onToolResult({ id, isError, brief })`; `claude-ssh.js` has a parser of its own and is wired separately. An id the
  run never announced, or a stale answer from a later turn, is ignored.
- **Two doors, both in `server.js`.** `addToolRow(…, result)` takes an answer that is already known at insert time —
  the subscription engine reads a whole turn's transcript before anything is written. A streamed path writes the row
  when the call is announced and attaches the answer later: `noteToolCall()` remembers `id -> { row, shown }` for the
  turn, `saveToolResult()` is the ONE statement that writes an answer
  (`UPDATE … WHERE id=? AND session_id=? AND type='tool'` — an id from another chat or a text row changes nothing)
  and the ONE place that builds the frame. A hidden tool (the studio's own helper tools, see "The studio's own helper tools" below) is stored but its answer is never
  sent, the same rule as its call.
- **Wired on the single-agent paths only:** `runCliSingle`, `runSshSingle`, `startTask` (both loops) and the two
  consumers of the subscription engine. Multi-agent and bots stay NULL, like `text_at`. The engine's catch-up parse
  stays NULL too: it rebuilds a turn from the transcript long after the fact and was never asked to carry answers.
- **The wire is additive.** `{ type: 'tool_result', id, isError, brief }` is a new frame type, and a tool frame
  carries `id` when the CLI gave one. A page that does not know the frame ignores it. `getMsgsLite` carries
  `tool_error` only; `tool_brief` comes through the lazy endpoint (`/tool-inputs`) with the input, so opening a chat
  stays as light as T1 made it.
- **Now closable, not closed:** `run-continuation`'s documented residual — a harvest is not PAIRED to a launch because
  the shell id exists only in the tool RESULT — can be fixed now that results are threaded. It is not part of T3.
- **Rehearsal:** every existing row is NULL, so an old chat renders exactly as before — the real-data fingerprint of
  the longest chats is the gate, not a new one.

**T3b — the page.** A group head says `· Errors: N` after its `Label: N` parts, a group with a failure shows `⚠`
instead of `✓`, and a failed row says `failed` and shows the line that says what went wrong.
- **A failure is said in TEXT, never by colour alone.** The head's count is a word and a number (`Errors: 2`, in five
  languages — `Помилки`, `Ошибки`, `Erreurs`, `שגיאות`), the row carries a `failed` label, and the red is
  decoration. A group that finished with a failure never shows the tick: "finished" and "went well" are different
  claims. The Hebrew layout mirrors correctly (checked in a browser; there is no automated RTL test).
- **Only a call KNOWN to have failed counts** (`toolGroupErrors`: `err === true`). `err` is true / false / null; a call
  whose answer never came, a row from before 9.0 and an agent turn are null and count for nothing, so a mixed turn
  counts exactly the failures it has evidence for. An old chat shows no count at all.
- **The page keeps the CLI's id of every call it records (`useId`) and a `tool_result` frame lands on the call with that
  id, in THAT tab's log.** `streaming.toolLog` is the active tab's `_toolLog`, so the visible and the background paths
  are one array and one handler; it reads `tabState[tabId]` without minting a state, and a frame for a call the page
  never recorded — a hidden tool, an older turn, another client — finds nothing and is dropped. A tab in the background
  records the answer too: a failure that arrives while the tab is away shows on its first paint after the return
  (checked in a browser; the first version of that sentence would have been a guess). The row is marked at once and the
  head repainted through the throttled tick, so an answer that arrives while a group is still running shows without
  waiting for the turn to end.
- **A success's preview is never kept, even in memory.** The entry holds `errBrief` only when `err === true`; opening a
  stored group fetches `tool_brief` with the input and keeps it for a failed call only, and the display guard is a second
  line, not the only one (`turn-timeline.test.mjs` asserts the entry, because a mutant that kept it was invisible at
  the DOM level).
- **Reload reads `tool_error` from the lite load**, so the head's count needs no fetch; the reason is read lazily with the
  input. **A hidden tool (the studio's own helper tools) is not a call of the timeline on reload** (`_HIDDEN_TOOLS`): the server
  stores it but never showed it live, so reload drew a call — and would have counted its failure — that live never had.
  The page's list is pinned to the server's single list by `turn-timeline-api.test.js`. (The counters bar of an old
  turn still counts a row from before 9.0, as it always did.)
- **Parity is the gate.** A fourth scripted turn in `turn-timeline-api.test.js` has a failing Bash, a successful Edit, a
  failing HIDDEN tool and an unanswered Read, and asserts the group — its call names AND its error count — is the same
  built live from the frames and on reload from the rows (one failure: the Bash).
- **Not built:** the legacy counters bar and the agent panel do not show errors (their turns carry no answers by
  design); a reload in the middle of a turn still shows no calls.

### The studio's own helper tools (found after 9.0.0, `isHiddenTool`)

The studio injects four MCP servers so the agent can ask a question (`ask_user`), notify (`notify_user`), switch the UI
mode (`set_ui_state`) and poll for the user's clarifications (`check_user_messages`). A chat neither shows nor counts them:
the question card, the mode chip and the queue already say what they do. **Released 9.0.0 did not hide them at all**, and no
test could have said so.

- **The CLI names an MCP tool `mcp__<server>__<tool>`, and our servers are called `_ccs_*`** — so the name that really arrives
  is `mcp___ccs_set_ui_state__set_ui_state`, with THREE underscores after `mcp`. Every hidden-tool check compared against the bare
  name (`ask_user`), which no run ever produces. Measured on this machine's own 1 307 transcripts: `mcp___ccs_user_interrupt__
  check_user_messages` 35 times, `mcp___ccs_set_ui_state__set_ui_state` 10, a bare name never. The visible damage on a real turn:
  an `Integrations: 1` in four of the six groups of a timeline, and a group made of nothing else.
- **Why every test passed:** the fake `claude` of `turn-timeline-api.test.js` emitted `ask_user`, so the page's list, the server's
  list and the fake all agreed with each other and with nothing real. **A fake is a model of the CLI, not the CLI.** One real turn
  through the studio (haiku, API engine, a scratch app dir and project, ~30 s) shows it; so does one real subscription-engine turn
  (7 tool frames before the fix, 3 of them the studio's own; 4 after).
- **One list, one function.** `isHiddenTool(name)` and `HIDDEN_TOOLS` live in `tool-input.js`; the five streamed paths of
  `server.js` (the Kanban API loop, `runCliSingle`, `runSshSingle`, bots, multi-agent) and the engine ask it, and the page's
  `_HIDDEN_TOOLS` mirrors it. The list holds both spellings, because a path that strips the prefix would still send the bare one.
  A third party's `mcp__foo__notify_user` is NOT ours and is not hidden. `tool-input.test.js` pins the list against the four
  `mcp-*.js` files (the server name and the tool each registers) and against the allow-list `server.js` hands the CLI, so the three
  cannot drift apart, and fails if a hand-written comparison against a bare name comes back.
- **The engine neither shows the call nor answers it** (`claude-interactive.js`): the row is stored with its answer, so a reload hides
  it by name, but no `tool` and no `tool_result` frame is sent. `engine-turn-end.test.js` drives a helper call through a real tmux pane.
- **Old rows are not rewritten, and an old chat renders exactly as it did.** A row from before 9.0 has no offset; the live panel DID
  show it then (the bare-name check never matched), so the counters bar keeps counting it. A row written by 9.0.0 or later carries an
  offset and its call was never meant to be shown, so the bar skips it — pinned by source order in `turn-timeline.test.mjs`, because
  `loadSess` is too large to run in a test and the real-data fingerprint is the behavioural gate.

### What a call changed (release 9.0.0, T4)

An opened Edit / MultiEdit / Write row shows a diff card instead of pretty-printed JSON, and an opened group says
`Files: 3 · +12 −4 · Written: 1`. T1 stored up to 32 KB of an Edit's fields precisely so this could be drawn.

- **`toolDiff(toolName, inputStr)` is pure, and its limits live inside the functions.** `test/render` loads
  functions, not constants, so a `const` the test must restate is a second source of truth. It returns rows
  (`{k:'+'|'-'|' '|'more', t}`), counts and flags; nothing touches the DOM, so the row cap (400 per card, then a
  `More lines: N` row) is applied before a single node exists. Each side of an Edit is trimmed of the lines the two
  share at the start and the end (two kept as context); the rest is `-` then `+`. CRLF is normalised, a trailing
  newline is not a line, `old === new` is `null` (the raw input is the honest view), `replace_all` counts only as a
  literal `true`, MultiEdit is one hunk per edit. 800 generated edits are checked against a brute-force oracle.
- **The trim marker is a note about the DATA, never a line of the file.** `tool-input.js` ends a field it trimmed with
  `\n…[+N chars not stored]`; a plain split would draw that as an added line. It is stripped, the hunk says it is
  partial (`≥` before the counts, a `The rest of this change was not stored` note), and **the shared END is not looked
  for when a side was trimmed** — it ends somewhere nobody can see. The marker only counts at the END of the field.
- **A Write is not a diff.** Its old content is unknown, so an overwrite of a 1000-line file would read `+1001 −0`.
  It is drawn as `Written · Lines: N` (`+` rows only) and kept out of the `+x −y` totals; the summary gives it its
  own part. A `Label: N` form throughout — "Changed 3 files" would be the plural sentence the group head already
  refuses (Ukrainian, Russian and Hebrew do not share English plural forms).
- **A call that FAILED changed nothing.** It is left out of the summary, and its card says `Not applied` with the
  path struck through — the card shows what the call tried, and a red `+/−` block that never happened would lie.
  An answer that arrives after the card was drawn redraws it (`_toolRowMark`, which every answer and every language
  switch already goes through), and only a card — a raw detail is not redrawn (a counter test, because the text would
  be the same).
- **Nothing is parsed until it is needed.** A card is built when its row is first opened; the group's summary is
  computed only while the group is open and parses each input ONCE (`c._diffIn` is the cache key), so a repaint every
  100 ms of an open group with a hundred 32 KB Edits costs nothing. A group opened after a reload shows its summary
  once the lazy `/tool-inputs` read lands, and a row opened before its input arrived is filled the moment it does.
- **A row stored before 9.0 is a 500-character cut that does not parse** — `toolDiff` returns `null` and the row keeps
  the raw start, exactly as before; it is not counted in the summary. The state that says "this row is drawn"
  (`_row.built`) belongs to the ROW, not the entry: a group that clears and redraws its rows for the same entries
  would otherwise show an empty detail.
- **One row builder, shared.** `_diffRowEl` / `_diffRowsEl` turn rows into DOM; the card is built from them, and the
  merge review (R) is meant to use the same ones for `git diff`. A line of a file is whatever a model or a repository
  contains, so it goes in with `textContent` only — the sign is a character as well as a colour, and a test pins by
  source that none of the diff functions writes markup. `tool-diff.test.mjs` feeds `<img onerror>`, `<script>`, a line
  that looks like our own `df-card` markup and an RTL override through the real builder (`xss.test.mjs` does not cover
  this path).
- **Parity is checked where it can be:** the frame and the stored row come from two functions in `tool-input.js`
  (`toolFrameInput`, `toolRowContent`); the test runs both over an Edit with two trimmed 40 KB fields, a 1500-line
  Write and a MultiEdit and asserts `toolDiff` of each is deep-equal — live and reload draw the same card. Checked
  in a browser too: the same five rows give the same summary and the same cards live and after a reload.
- **Not in the answer text.** The card lives inside the group, which copy, reply and the in-chat search already skip
  (`_bubbleText` reads the paragraphs, `_mwSearchText` removes the groups); a test pins both against a diff full of
  searchable words.
- **Not built, stated:** line numbers (the stored fields carry no file offsets), a word-level diff inside a changed
  line, a "copy diff" button, and a turn-wide "Changed N files" (it is per group). The legacy live panel
  (`.tool-live`, used for agent frames) keeps pretty-printed JSON — its turns carry no offsets and are not timelines.
- **Rehearsal:** a card exists only inside a group, and a group exists only for a turn whose every call carries an
  offset, so every pre-9.0 chat renders exactly as before; the real-data fingerprint is the gate.

### Review before merge (release 9.0.0, track R)

The session bar's git chip has a **Review changes** entry beside Commit and Merge: what this chat's branch changes against
the default branch, and whether merging it would conflict, before Merge is pressed. `GET /api/sessions/:id/git-review`
(read-only) feeds a dialog; the dialog's Merge is the chip's Merge, unchanged.

- **The request chooses nothing.** The project directory, the branch and the base come from the session's own row
  (`git_root`, `git_branch`, `WM.getDefaultBranch`); extra query parameters change nothing (a test sends `branch=`, `base=`,
  `dir=` and a `--output=` ref and asserts the answer is the same). A branch name is refused if it starts with `-` or holds
  whitespace, and the trailing `--` keeps it from being read as a path. The review changes nothing: same HEAD, same refs,
  same status in the project and in the worktree (`diff` and `merge-tree` read commits, never the index).
- **`default...branch` (three dots).** What the BRANCH changed since it forked, not "the difference between two tips":
  with two dots a default branch that moved on shows its own commits reversed. Uncommitted work in the worktree is not
  in it, and the dialog says so in words when the chip is red.
- **A cap is announced, never silent** (`git-review.js`, `LIMITS`): 300 files listed, 400 rows per file, 3 000 rows in
  all, 2 000 characters per line (a minified bundle is one line), and a diff text over 2 MB is cut at a line end — each
  with a `more` row, a `truncated` flag or a `cut` / `omitted` mark the dialog turns into a sentence. The TOTALS always
  count everything (they come from `--numstat`, not from the rows). A binary file says it is binary; a rename is shown
  as a delete and an add (`--no-renames`) rather than guessed at.
- **"Could not check" is never "no conflicts".** `git merge-tree --write-tree` needs git 2.38 (the Debian bookworm
  image ships 2.39, `ubuntu-latest` newer). `classifyMergeTree` has three outcomes: exit 0 is `clean`, exit 1 is `conflict`
  (the conflicted paths, once each), and ANYTHING else — an old git, a missing ref, a killed process, no exit code at all —
  is `unknown` with the first line git said. The dialog shows `unknown` as "Conflict check unavailable" and Merge behaves
  exactly as before; it also shows an unrecognised or missing state that way, never as clean. A test fakes an old `git`
  and a `merge-tree` that exits 2 and asserts `unknown` with the diff still present.
- **The prediction is checked against the real thing.** `git-review-api.test.js` merges both branches afterwards: the
  one predicted to conflict is refused and leaves the project as it was (no `MERGE_HEAD`, same HEAD), the one predicted
  clean merges. The prediction cannot see uncommitted work in the PROJECT root, which `mergeBranch` merges into.
- **The dialog is text and built lazily.** A path, a branch name, a line of a file and git's own error go in with
  `textContent` (a source pin fails if a review function writes markup); the file rows are the same `_diffRowsEl` the
  tool diff cards use. A file's body is built when it is first opened (300 files cost 300 headers), and a language
  switch repaints without collapsing what was opened. A reply for an older opening is dropped by token, Retry restarts
  the read without opening a second overlay, and Merge from the dialog refuses when the chat on screen is not the one
  that was reviewed.
- **`_git` has an untrimmed twin, `_gitRun`.** `_git` trims, which is right for a branch name and wrong for a diff
  (a blank context line IS `" "`) or a NUL-separated list; `_git` is `_gitRun(...).trim()` and nothing else changed.
- **Chat only, and not built, stated:** the diff view is in the chat's session bar. The Kanban board is a separate
  page and cannot share this code under the single-file rule, so a task's merge has no review (its conflict check could
  use the same endpoint's logic server-side — not done). **"Resolve with the agent" moves to 9.x:** it is a new execution
  path in its own worktree, too large for this release. Line numbers in the review come from the hunk header only.

### Autoscroll and question cards (release 9.0.0, track U)

- **Autoscroll follows the GESTURE, not the distance.** It used to detach only when a scroll EVENT
  ended more than 150 px from the bottom, so one wheel notch (~100 px) read as "still following" and
  the next streamed chunk pulled the page back under the reader's hands. Reproduced in Chromium
  against `main` before the fix: after one wheel notch up the stream moved the page from `top 8423`
  to `9167` and `userScrolled` stayed `false`; with it, the page stays at `8323` through 24 more
  chunks. `autoscrollNext(fromBottom, wasAway, gestureActive)` is the whole decision: within 24 px of
  the bottom → follow; a live gesture or more than 150 px → detach; in the band between, the last
  decision stands. A gesture is a wheel toward the past, a finger dragging down, PageUp / Home /
  ArrowUp outside a text field, or a press on the scroller itself (its scrollbar — everything else is
  a child). **`_autoscrollGesture()` sets `userScrolled` synchronously**, not at the scroll event: the
  browser fires that a frame later, and a chunk landing in between would call `scrollBottom()` with
  the flag still false and undo the gesture before any scroll event existed. And **it does nothing on a
  chat that has nothing above the viewport** (`autoscrollCanLeave`): a wheel-up there would detach for
  good, because no scroll event would ever come to re-attach it. A scroll that ends at the bottom puts
  the flag right back, so a 3 px nudge does not strand the page.
- **A question card is answerable from the keyboard.** A digit 1–9 chooses that option (a
  multi-select page toggles it), and Enter from a chosen option submits. The guards are the point:
  no modifier, no key repeat, no IME composition (`1` typed to compose a character is not an answer), no
  dialog open on top, and never when a TEXT field has the focus — a digit typed in the free-text row is
  typed (a radio, a checkbox and a button are controls, not places to type, so a digit there is exactly
  when the shortcut is wanted). Enter inside a text row stays that row's own handler (no double
  submit), and Enter with nothing chosen is not a submit. A tool card with options used to put the
  focus in the free-text row, where a digit is typed, so it now focuses its first option — which also
  gives the arrow keys for free, since the radio group is native; a `change` listener keeps the
  `.selected` highlight in step with it. The number hint beside each option is `aria-hidden` (the
  native control already carries the label). Arrow-key navigation beyond that is NOT built.
- **A code block's header is chrome, not content.** `.pre-header` is `user-select: none`, so a drag
  over a snippet no longer copies "javascript Copy" with it; its buttons stay clickable.
- **Not built, on purpose: three CSS variables for chat width, code size and contrast.** Nothing sets
  them — there is no setting to feed them — so they would be inert code; a setting is its own item.

### Send now on a queued message (release 9.0.0, `queue_send_now`)

A message queued behind a running turn waits for the turn to END. "Send now" (⚡ on the queued
bubble) promotes it to a clarification of the running turn instead — the same thing the composer's
Clarify mode does for a message sent that way in the first place. Suggested by another agent UI's
queue panel; what is built is the action, not the panel: the studio already draws a queued message
as a bubble with edit and delete, and a second list of the same items would be a second source of
truth for the same state.

- **One frame, one server step.** `queue_send_now {queueId, tabId}` takes the item out of the
  session's shared queue array (and deletes its persisted `queued_messages` row, or it would run a
  second time after a restart) and re-dispatches it as an `interrupt` through `ws.emit('message', …)`,
  the way `_dequeue_next` already does. Done from the page as `queue_remove` + `interrupt` it is two
  frames, and a socket that drops between them loses the message: gone from the queue, never delivered.
  Going through the existing `interrupt` handler keeps every rule it has — an idle session runs the
  text as a normal message, the 10-item cap hands the text back, attachments are saved, the DB row is
  written.
- **The answer is a separate frame, `queue_send_now_result {ok, reason}`.** `gone` (not in the queue
  any more: the turn just ended and it started as a normal one, or it was deleted or the chat stopped),
  `unsupported` (see below) and `bad_request`. The page undoes what the click drew on any failure.
- **A remote (SSH) chat refuses with `unsupported`, BEFORE the item leaves the queue.** A remote run
  cannot take a mid-turn clarification — the composer hides its Clarify pill for the same reason, and
  the page hides the button — so refusing after the splice would lose the message. Pinned by an index
  comparison in the source and by a behaviour test that checks the item is still queued in memory and on
  disk afterwards.
- **`data-queue-id` stays on the bubble until the server confirms**, and `data-queue-now` marks it.
  Dropping the id at click time lets a `queue_update` that arrives first find an item with no bubble and
  draw a duplicate. The three queue handlers (`queue_removed`, and both repair branches of
  `queue_update`) read the mark: a bubble that was sent now is not faded out — it IS the clarification —
  and is not given a queue pill back. The badge it carries is the one Clarify mode draws, and
  `interrupt_queued` matches it first-in-first-out like any other.
- **The pill has ONE builder, `queuedPillHtml()`.** `send()` and both `queue_update` repaints drew it by
  hand, three copies of one string; a fourth button added to one of them would have been missing from the
  others. The test counts the call sites and that the edit button's markup occurs once.
- **Not built, and why.** "Send all" (the studio dequeues by itself when the turn ends), a separate queue
  panel above the composer (see above), and reordering. A background-command chip like the one in the
  same screenshots is deferred: the engine's debt counter means "launched and not yet read", not "still
  running", so a chip built on it would state something untrue.

### Attention (release 9.0.0, track N)

Three ways the studio says "a chat needs you", all fed by state that already existed. Pinned by
`test/render/attention.test.mjs` (the real functions on a fake DOM and a fake `Notification`, 16 mutants checked) and
`test/activity-waiting-api.test.js` (a real server and a fake `claude` that behaves like the MCP child: it reads the
`--mcp-config` file, takes the ask_user secret out of it and blocks on `/api/internal/ask-user`).

- **The page title counts chats that WAIT, and has ONE writer.** `updateDocTitle()` writes `(N) <project or product>`
  where N is the number of tabs `tabDotKind()` calls `waiting` (an engine prompt, or an ask_user queued for a background
  tab). It does NOT count `done`: `tab.done` is set when a turn ends and cleared only when the next one starts, so it is
  "finished", not "unread", and counting it would never fall back to zero. It runs from `renderTabs()` and
  `renderProjects()`, writes only on a change, swallows an error (a cosmetic feature must not break the tab bar during
  boot), and a source pin fails on a second `document.title =`.
- **An OS notification only for a page nobody is looking at** (`_pageUnseen()`: hidden, or another window has the
  focus). A page the user is in already has the in-page rail (`_bgNotify`, unchanged), and a second signal on top of it
  is noise. Five call sites — `done` (not a Kanban subtask frame), `error`, `input_needed`, `ask_user`, `ask_tool` — all
  through `attentionNotify(kind, tabId, found, '')`, and **the last argument is always `''`**: the notification centre keeps
  what it shows (on screen, in a history, on a lock screen), so it carries a fixed title and the project and chat NAME,
  never a word the model wrote; a click opens the chat (`activityOpen`, the rail card's own path). The test pins that
  every call site passes `''`. The kind is looked up with `hasOwnProperty` — it is ours, but `constructor` is a function
  and a title lookup on a plain object would have accepted it. One `tag` per chat and kind, so a repeat replaces.
- **The permission is asked for in ONE place, from a click.** `toggleSysNotify()` is the only caller of
  `Notification.requestPermission()` (a source pin counts it, and `new Notification(` once, in `sysNotify`). Current
  Chrome and Firefox ignore or block a request that comes from an event, and the rate-limit alert used to make exactly
  that call, then showed its notification whatever the user had chosen — it now goes through the same gate.
  `sysNotifyState()` has five answers: `unsupported` (no API, or not a secure context — LAN http, where the browser
  offers no permission, so the control is HIDDEN instead of promising one), `denied` (only the browser's own settings
  can undo it; the click explains where), `ask`, `on`, `off`. **An unset switch counts as on**, so a permission granted
  before the switch existed keeps working; a browser that blocks storage cannot turn notifications off. The state is
  shown in WORDS (`Desktop notifications: on`), with `aria-pressed`, not only a colour; the label repaints on a
  language switch (`I18N_RERENDER`) and when the window regains focus, because the user can change the permission in
  the browser while the page is open. Electron does not override the permission handler, so notifications work there.
- **Activity says which chat waits** (`chatWaitingKind(sid)` in `server.js`). A running chat is `waiting: 'question'`
  when `pendingAskUser` holds a question for that session, `'prompt'` when `enginePrompts.current(sid, isSessionLive(sid))`
  has one (the liveness argument is what drops a prompt left behind by a dead turn). The field is ADDITIVE: absent, not
  `null`, when nothing waits, so an older page sees the row it always did. The panel shows an amber dot and the words
  `waiting for you` (the dot is decoration), the Global workspace row shows the same words instead of `Live`, and a
  `recovering` run is not relabelled. A throwing store cannot take `/api/activity` down.
- **A waiting row is TWO lines, because on one the chat's name vanished.** The first version put the label beside the
  source, project and timer, all `flex-shrink:0`; the row is `display:flex` and the name is the only item that gives way,
  so at the sidebar's 223 px the name of a waiting chat got **39 px, and 0 px** with a longer project name — the one row
  that must be recognisable lost its name. The unit test on the DOM text could not see it (the text was all there); a
  browser measurement did. Now a waiting row is `dot + name` on line one and a `.act-second` block (source, project,
  time, label) on line two (`.act-item-wait` wraps; the name is 195 px in the same panel). Rows that are NOT waiting are
  byte-identical to `main`: `attention.test.mjs` compares five of them (plain, timed, recovering, without a session, with
  bots) with literals rendered by the page as it was before this change. A non-waiting row can still starve its name next
  to a long project name — that is older than this change and was left alone.
- **Not built, stated:** a counter for FINISHED-but-unread replies (it needs its own `unseen` flag, cleared when the chat
  is looked at — `done` is not that); the notification does not name the question (deliberately, see above); no sound; the
  Kanban board and Schedule pages have no title counter; the subscription engine's prompt is covered by the function's
  unit checks and by the engine tests, not by a booted tmux in this test.

### Text as it is written (release 9.1.0, `stream-events.js`)

The chat is built to show an answer as it is written: a 100 ms throttled renderer, a streaming-fence repair, a
"first words arrive while the rest is still being thought" design. **None of it had ever run.** The CLI (2.1.341,
measured) wraps every partial-message event as `{"type":"stream_event","event":{"type":"content_block_delta",…},
"parent_tool_use_id":null,"api_message_id":"msg_…"}`, and both parsers (`claude-cli.js`, `claude-ssh.js`) listened for
the same event at the TOP level — the shape of the Anthropic API's own stream. So the whole streaming branch was dead
code and a message reached the page whole, when the CLI had finished writing it. `git log -S` puts the unwrapped
handler in v5.1.0 and v5.15.0, so it may once have matched an older CLI; whether a still-older CLI sends it is not known,
which is why `partialEvent()` accepts BOTH shapes. Every test passed because every fake `claude` in this repository
spoke the same wrong shape as the parser: **a fake is a model of the CLI, not the CLI** (the same lesson as the helper
tools above). The scrubbed captures that now pin it are `test/fixtures/claude-stream/` (a real turn with thinking, text,
a Bash call and text after it; a real turn that runs a subagent), made with `scrub.js` beside them.

`stream-events.js` is the one reader for both transports. Rules, each pinned by `test/stream-events.test.js` against the
captures, by a replay through the real `_handle` of each parser, and by 800 generated streams:
- **Only the TOP-LEVEL agent's events are unwrapped** (`parent_tool_use_id` empty). A subagent's `message_start`,
  unwrapped, resets the main message's state in the middle of its stream. The CLI sends a subagent's work as complete
  `assistant` / `user` records only (measured), which keep the complete-record path they always had.
- **A complete `assistant` record repeats text the stream already delivered, and is matched to it by MESSAGE ID, never by
  block index.** A record carries ONE block (index 0 of its own array) while the stream numbers the blocks of the whole
  message, so with thinking + text + a tool call the indices simply do not line up: an index-based check emitted a
  message's text twice.
- **"Has text been emitted" belongs to the RUN, not the message.** The separator between two messages' text (`"\n\n"`)
  is exactly this flag, and resetting it at every `message_start` is what would glue one message's last word to the next
  message's first (`…the file.Found it`) the moment `message_start` started to fire.
- **Only a block that really emitted text counts as streamed.** Thinking arrives as `thinking_delta`s with an EMPTY
  string (it is summarised; only a token estimate travels), so a block that streamed nothing must not swallow its record
  — and thinking is therefore NOT streamed, it still arrives with its record.
- A CLI that does not stream at all leaves every counter at zero and the records are emitted whole, as before.
- **The replay gate** compares the stream path with the records-only path: the same text, once, in the same order;
  `onTool` order and ids unchanged; `fullText.length` at each `onTool` identical, so the T2 offsets (`text_at`) cannot
  shift; and strictly MORE `onText` calls than messages.

Everything downstream used to receive a few calls a turn and now receives a few thousand, so each consumer was read for
per-call side effects. The three runners that carry state (`runCliSingle`, `runSshSingle`, the Kanban API loop) and the
bot/multi-agent ones only accumulate and forward; none edits a message or writes a row per call. What did need a change:
- **`sessions.partial_text` is written on a TIMER** (`PARTIAL_TEXT_EVERY_MS`, 1.5 s), not every fifth call. Every fifth
  call was a few times a MINUTE while a call was a whole message, and it would have been an UPDATE per five words.
- **A stopped turn says nothing more, on both sides.** Stop kills the CLI, but what it had already written is still in
  the pipe and is still read — with text arriving a few words at a time that is dozens of frames. The server's `onText` /
  `onThinking` return once the run's abort signal is set (nothing sent, accumulated, buffered for a reconnect or stored:
  the stored row must equal what the page showed), and the page latches the tab at Stop (`_stopLatch`,
  `stopLatchVerdict`): a `text` / `thinking` / `tool` / `tool_result` frame of the stopped turn is dropped, a frame that
  BEGINS or ENDS a turn (`status`, `done`, `error`, `task_started`, `task_resumed`) clears the latch. Without it each late
  frame found no streaming element and opened a bubble of its own under the "Stopped" one. `stream-stop.test.js` drives
  a real server against a fake that keeps writing after SIGTERM and found this; `stop-latch.test.mjs` runs the real
  `doStop` and the verdict.

Checked on a real turn through the studio (haiku, API engine, scratch app dir and project): 54 text frames spread over 13 s
(the first at 10 s, `done` at 23.5 s), the stored text row equal to the concatenated frames, every `text_at` inside the
text and non-decreasing, four `tool_result` frames with the failing `ls` marked and its first line kept, and the studio's own
helper tools not on the wire. In a browser the bubble's text grew in steps (114 → 245 → 545 characters) and the live and the
reloaded timelines were identical (`paragraph, Commands: 1 · Errors: 1 ⚠, paragraph, Edits: 1 ✓, paragraph`).

**Not covered:** the subscription engine reads the transcript file, not this pipe, so it does not stream and is unchanged; a
CLI older than the captures was not tried; thinking is not streamed (see above); and a remote (SSH) run is covered by the
shared module and a replay through its parser, not by a real remote `claude`.

### Form workflows (docs/SECTION-CONTROLS-REVIEW.md)

Dialogs guard against double submit, stale replies and unsaved-change loss. Five rules
there were found in a live browser after the VM tests passed; each now has a test that
fails without it.

- **A dialog's list gives way, never its footer.** `.modal` is `max-height:86vh;
  overflow:hidden`, so anything that grows a dialog clips its footer instead of
  scrolling. The New project dialog lost its Add button at 1366x768 and 1440x900 that
  way: `#projLocalSection` (the folder list's parent) is now a shrinkable flex column.
  Check the primary button is on screen at 768px height after adding rows to a dialog.
- **Release a save guard when the write lands, not after the refresh.** The Kanban and
  Schedule saves end in `await refresh()`; a guard held through it swallowed the next
  Save silently.
- **Compare raw config text with normalised line breaks (`cfgFileChanged`).** A textarea
  returns LF, so a CRLF file looked edited as soon as its tab was shown.
- **A refused write is not an uncertain one.** `settingsRejected()` marks a definite
  server answer ("Invalid JSON") and `settingsFailureText()` shows its reason;
  `settings.uncertain` is for timeouts, aborts and lost connections only.
- **A dropped (stale) reply must still clear its "Loading…" / "Connecting…".** Reopening
  the New project dialog reloads a list still marked `aria-busy`.

### Markdown Rendering in SPA
- During streaming: `renderStreaming()` handles unclosed code fences
- On `done` event: re-render with full `renderMd()` for proper final formatting
- Code blocks have copy button + language label — preserve this behavior

---

## How to Verify Changes

`npm test` runs 152 test files under `test/` (27 `test/render/*.test.mjs` + 125 `test/*.test.js`), and `.github/workflows/ci.yml` runs the same command on every push and PR to `main`. Nothing covers the live browser/WebSocket path, so also verify that manually:

```bash
# 1. Start server
npm run dev

# 2. Open browser → http://localhost:PORT
# - Send a chat message
# - Check streaming works (text appears progressively)
# - Check multi-agent mode produces multiple agents in sidebar

# 3. Check database state
sqlite3 data/chats.db "SELECT id, title FROM sessions ORDER BY id DESC LIMIT 5;"
sqlite3 data/chats.db "SELECT role, type, substr(content,1,80) FROM messages WHERE session_id=X;"

# 4. Auth flow
# - Visit /setup on fresh install
# - Login / logout cycle
# - Check token cookie is httpOnly
```

---

## Planning Artifacts

Milestone plans, requirements and research live in `.planning/` (tracked in git):

- `.planning/PROJECT.md` — scope, core value, constraints, key decisions
- `.planning/ROADMAP.md`, `.planning/STATE.md` — phases and current status
- `.planning/research/*.md` — background research behind past decisions

These are internal planning documents, not build requirements. You do not need to
read them to build, run, test or contribute to this project.
