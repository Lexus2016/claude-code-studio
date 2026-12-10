# Release 9.0.0 — scope and order

Frozen 2026-12-10 from an analysis of `stablyai/orca` (30 items plus a chat-rendering section).
Marks: **✔** checked against our code by the analysis session, **◦** taken from the Orca side and
unchecked. Neither is a promise: every item is re-verified against `main` before any code is
written, and that has already changed an item's shape twice (#153 turned out to be two paste bugs,
not "paste does not work"; #157's subscription half turned out to have only `seven_day` data).

## Why 9.0.0 and not 8.2.0

Nothing in the first batch breaks anything. The major number is earned by two changes:

1. **The persisted chat model changes** (track T below): tool inputs are stored up to ~32 KB
   instead of 500 characters, and a turn keeps its text → tools → text order. Old chats must keep
   rendering unchanged; the database grows. This needs an upgrade rehearsal against an old
   `chats.db` before the tag.
2. **The Homebrew cask is retired** (`CLAUDE.md` schedules it for ~2026-10-28 and points to
   `docs/electron-desktop/MAC-SIGNING.md` for the steps; it is overdue). Pre-signing installs
   update in-app instead. **To confirm** before it goes in the notes: read those steps and what
   happens to a user who still runs `brew upgrade --cask`.

## Already on `main` since v8.1.0 (ships with 9.0.0)

#143 #144 #147 #148 (engine prompts and busy detection) · #150/#151 token-authenticated MCP surface
for outside agents · #152/#159 live pane keeps its history across a refresh · #155/#158 composer
draft survives opening the pane · #157/#163 usage chip always visible (API engine) · #160/#161/#162
no discarding unmerged worktree work · #153/#166 terminal copy and paste · #154/#156/#167 a silent
tool call no longer ends the turn, and a quiet turn says it is alive · #164/#165 composer above the
on-screen keyboard · **#168 a tab shows when its chat waits for you; "Go to…" finds chats and takes
the keyboard** · #169–#172 engine hardening pack · #173/#174 the one door for a tool call and where in the
turn's text it happened · #175 small UI wins (autoscroll, digits on question cards, code headers).

## Status (updated with each PR)

**A — engine hardening pack: done.** #169 (items 1 and 3: a suspended process is not a quiet
agent; transcripts are read from `CLAUDE_CONFIG_DIR`), #170 (4: every git call has a time budget),
#171 (2: a dependent task starts on the code its dependency produced), #172 (5 and 13: output
dropped for a slow browser is repaired by a full repaint; a late viewer gets the modes tmux can
report; a keyboard paste is bracketed by the pane). **12a is declined**, with measurements: on CLI
2.1.337 one `C-u` clears a one-line draft but only the LAST line of a multi-line one, nothing in the
repository or the issues reports a leftover draft, the engine does not create one, and a blind
`C-u` would silently destroy text a person typed into the engine's pane.

Two things the pack taught that the rest of the plan must respect: **a test that reads tmux must
be written against the OLDEST tmux we run on** (`ubuntu-latest` has 3.4, the Debian image 3.3a — #172
failed six checks on CI that passed on a 3.8 laptop), and **a report's `✔` is not a measurement**
(three items changed shape when read against `main`).

**T — in progress.** T1 (the one door for a tool call, 32 KB for Edit/MultiEdit/Write) is merged
(#173). **T2a** (`messages.text_at`: each tool row remembers where in the turn's text it happened,
on every single-text path) is merged (#174); T2b reads it back and builds the timeline.

**U — done (#175).** U1 (autoscroll follows the gesture), U2 (digits and Enter on question cards) and
U3 (`.pre-header` not selectable). **U4 (three CSS variables) is not built, on purpose:**
nothing would set them, so they would be inert; a setting that feeds them is its own item. Facts it established for T2–T4: `getMsgsLite` already blanks `content` for tool rows, so a
bigger cap costs opening a chat nothing, but a diff card after a reload needs a lazy per-row fetch;
the CLI-transcript import stored tool input with no cap at all; and the real data is overwhelmingly
tool calls — the longest local chat is 787 rows, 785 of them tool calls, and renders as TWO bubbles
(the most text-rich one is 8 messages and 332 tool calls). Readers of an assistant `text` row that
take "the last one" as the answer exist (Telegram), so T2 stores text offsets on the tool rows as an
additive nullable column instead of splitting the text row.

**Q — added 2026-12-10 from the owner's screenshots of another agent UI.** A queued message gets a
**⚡ Now** button that promotes it to a clarification of the running turn (`queue_send_now`, one server
step; a remote chat refuses without losing the message). Read against our code first: the studio already
had a persistent queue, edit, delete, a Clarify/Queue mode switch, an elapsed counter, a thinking chip and
a scroll-to-bottom button, so those are not repeated. **Taken into T2b/T3's design:** a group of calls
collapses to ONE line of `Label: N` counts (commands, files read, files changed, integrations, other) with
`· errors: N` from T3's `is_error` and a ✓ when it finished. `Label: N`, not a sentence — Ukrainian, Russian
and Hebrew need plural forms for "14 commands" and the label-then-number form needs none. **Deferred:** the
background-command chip (our debt counter means "launched, not read", not "still running" — it would state
something untrue), a host and folder line under the composer, inline thumbnails of attached images.

## In scope, in this order

| # | Item | Size | Source | Notes |
|---|---|---|---|---|
| A | **Engine hardening pack** | S each | analysis 1, 2, 3, 4, 5, 12a, 13 | One PR per item. 1: false idle-timeout after laptop sleep (no gap check between ticks, `claude-interactive.js`). 2: stale worktree base — a `depends_on` task does not see the merged dependency. 3: `CLAUDE_CONFIG_DIR` ignored when locating the transcript (`claude-interactive.js:503`). 4: `_git` has no `timeout`. 5: WS data silently dropped over 4 MB, needs a resync. 12a: `C-u` before a paste into the interactive pane. 13: terminal modes on reattach (alt-screen, bracketed paste, mouse). |
| T | **The chat is a faithful timeline of the turn** — *the cardinal change* | M–L | chat section B | **T1** one `capToolInput` (~32 KB, Edit/MultiEdit/Write only) in the four places that cut at 500/600 (`server.js` ✔). **T2** keep text → tools → text order after `done` and a reload (today: one bubble plus counters; tool rows skipped at render ✔). **T3** a `tool_result` WS frame, additive, starting with `is_error` and a one-line preview (`claude-cli.js` does not parse `user` records; `claude-interactive.js` already pairs them by id ✔) — needs a browser check, the WS contract is load-bearing. **T4** diff cards for Edit/Write and a "Changed N files +x −y" summary; own XSS test (`xss.test.mjs` does not cover a new render path). T1 → T2 → T3 → T4, each depends on the last. |
| R | **Review before merge** | M | analysis 6, 8 (9 optional) | A diff view before Merge, sharing the renderer with T4; `merge-tree` conflict detection and "resolve with the agent" in its own worktree (today `mergeBranch` does `merge --abort`). `.worktreeinclude` and setup hooks (9) only if time allows. |
| N | **Attention** | S–M | analysis 11, A.1 | System notifications for a finished turn and a needed answer; a counter in `document.title`; an Activity row for "waiting" (needs server state: `/api/activity` knows nothing about `input_needed`). The tab dot is done (#168). |
| U | **Small UI wins** | S each | chat section B | Autoscroll detaches at 150 px and ignores wheel/touch, so a short scroll-up while streaming is pulled back (✔); digits 1–9 and arrows on question cards with the `isComposing`/`repeat`/editable guards; `.pre-header` without `user-select:none`; three CSS variables for width, code size and contrast. |
| H | **Host-agnostic reference links** — droppable | M | decision, 2026-12-10 | Attach a PR/MR/issue URL to a chat or task; label it `#123` / `!77` from the URL shape (GitHub, GitLab, Bitbucket, Gitea). **No authentication, no tokens, no provider APIs.** First item cut if the schedule slips. |

## Deferred to 9.x

7 hooks as the primary state signal of the subscription engine (M, version gating; #167 meets the
near-term need) · 10 FTS5 over message bodies · 14 faster `decodeOutputPayload` · 12c Claude's own
config lock · 15–17, 19–30 (scheduler `precheck`, multiple Claude accounts, bot memory, git
checkpoints, event-loop watchdog, instance lock, `/api/doctor`, `ssh -G`/`ProxyJump`, persistent
stream-json API engine, `outcome` in `report_result`, …) · quote-selection-to-composer and
clickable file paths (the latter needs a new `exists` endpoint with a realpath guard) · cheaper
streaming render.

**Authenticated hosting integrations** (importing issues into Kanban through `gh`/`glab`) wait for
a real request: a credential surface, CLIs missing in Docker, and one API per provider.

**Subscription usage (analysis 18)** is settled by measurement, not by the report: on CLI 2.1.337
the status-line payload carries `rate_limits.seven_day` only, after the first reply; not wired
(see the closing comment on #157).

## Rejected

shiki, KaTeX, mermaid, tanstack-virtual, word-fade, scripted `::orca-visual`, a revision journal,
subagent panels, dictation, and Orca's tiling/split panes (L for a single-file SPA; terminals
already split through the tmux compositor).

## Release gates

1. Items above merged to `main` with CI green on Node 20 and 24; no item without its own evidence.
2. Upgrade rehearsal, the v7.1.1 pattern: an old `chats.db` + old `config.json` (a real user's
   `userData`) against the new code; old chats render unchanged and new tool inputs store.
3. `CHANGELOG.md` 9.0.0 section and the `> **v9.0.0** —` line in all three READMEs, committed
   first — `scripts/release.js` refuses a dirty tree. The notes state what is *not* breaking.
4. **Explicit go from the owner**, then `npm run release 9.0.0` (bump, tag, push → GitHub Release;
   CI builds Windows and Linux), then `npm run release:mac` on the Mac with the certificate.
   macOS is never built in CI.
