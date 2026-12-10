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
2. **The Homebrew cask is retired** (`CLAUDE.md` scheduled it for ~2026-10-28; it was six weeks
   overdue). The release script no longer bumps it. **What a user who still runs
   `brew upgrade --cask` gets:** the cask in the tap still serves 8.1.0 (checked: signed, with the
   in-app update feed), so brew lands them there and the app updates itself from it; a `disable!`
   line in the tap closes the channel and is the one step that is not in this repository — it
   waits for the owner's go together with the tag.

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

**T — done.** T1 (the one door for a tool call, 32 KB for Edit/MultiEdit/Write) is merged
(#173). **T2a** (`messages.text_at`: each tool row remembers where in the turn's text it happened,
on every single-text path) is merged (#174). **T2b** draws it: a turn with calls is paragraphs with a
collapsed group between them (`Commands: 3 · Edits: 1`, a ✓ when it finished, the rows on a click), live
and after a reload, from the SAME pure `turnSegments()`. The live bubble is reconciled, not rebuilt — a
group the user opened stays open and a finished paragraph is not re-rendered at every tick. Coming back to
a tab mid-turn (a catch-up replaces the text) carries the offsets over by their position among the
non-blank characters (`_rebaseTimeline`); only a server text that is not an extension of ours falls back to
"all the text, then the calls". A chat from before 9.0, a mixed turn and an agent turn keep the counters
bar they had. Expanding a stored group reads its rows through the new bounded endpoint
`GET /api/sessions/:id/tool-inputs`. **Found only in the browser, not by any unit test:** the first version
degraded the timeline after a tab switch — which is what the rebase and its wiring pin are for.
**T3a — what a call ANSWERED, server side, no visible change yet.** Every transport now reads the `user`
record that answers a call (API and SSH through `onToolResult`, the subscription engine from the transcript)
and the answer is stored on the call's own row: `tool_error` (1 failed / 0 answered / NULL unknown) and, for a
FAILED call only, `tool_brief` — one line, ~160 characters, the exit-code line joined to the stderr line
(53% of real failures lead with a bare `Exit code N`; 7% arrive wrapped in `<tool_use_error>`). A success's
output is never previewed, so it is on no frame, in no row and in no export — the studio stored no tool output
at all before, and output is where secrets turn up. The new `tool_result` frame is additive (#178).
**T3b — the page draws it.** A group head says `· Errors: N` (five languages), a group with a failure shows `⚠`
instead of `✓`, a failed row says `failed` and shows the line that says what went wrong — in text, not by colour
alone. Only a call KNOWN to have failed counts, so an old chat shows nothing. Checked in a real browser: live,
a failure that arrives while the tab is in the background, Stop, reload, a language switch (Hebrew mirrors).
**Found by the parity test, not by looking:** reload drew a hidden tool (`ask_user` and friends) as a call of the
timeline while live never had, so its failure would have counted on one side only.
**T4 — diff cards.** An opened Edit / MultiEdit / Write row shows a diff card, and an opened group says
`Files: N · +x −y · Written: N` (`Label: N`, five languages). A pure `toolDiff` (800 generated edits checked
against an oracle) strips the trim marker so it is never drawn as a line, does not look for a shared end when a
side was trimmed, and treats a Write as "N lines written" — never as `+1001 −0`. A failed call is left out of the
summary and its card says `Not applied`. One row builder is shared with the merge review (R). Found while
checking in a browser, not by a test: the card for a FAILED Edit looked exactly like one that worked.

**R — review before merge: done** (#181). The session bar's git chip gets **Review changes**: the branch's diff
against the default branch (the same row builder as the T4 cards) and a conflict check by `git merge-tree`, before Merge is
pressed. A cap is announced; "could not check" (git older than 2.38, an error) is shown as such and never as "no
conflicts"; the prediction is checked against the real merge in a test on real repositories. **Moved to 9.x, as decided:**
"resolve with the agent" (a new execution path in its own worktree) and the same review on the Kanban board (a separate
page; the single-file rule forbids sharing the code).

**N — attention: done** (#183). Three signals, all fed by state that already existed. **The page title** says
`(N) Project` while N chats wait for an answer — only waiting (`tab.done` stays set until the next turn, so counting
it would never return to zero) and with one writer. **An OS notification** while the page is not being looked at
(hidden, or another window has the focus) when a turn finishes, fails, or needs an answer; it carries a fixed title and
the project and chat NAME, never a word the model wrote (the notification center keeps it), a click opens the chat, and a
control in the header's More menu switches it on — the permission is asked for there, from a click, and nowhere else
(the one place that used to ask from an event, the rate-limit alert, now goes through the same gate). Hidden where the
page is not a secure context (LAN http), because the browser offers no permission there. **The Activity panel** marks a
running chat that is blocked on the user (`waiting`: a question put to the user or an engine prompt), in the panel and
in the Global workspace row, in words as well as a colour; a waiting row is two lines, because on one the chat's name
shrank to 39 px (0 px with a longer project) at the sidebar's 223 px — found by measuring in a browser after the DOM
text test had passed. Checked on a real server with a fake `claude` that behaves like the MCP child, and in a real
browser (see the PR).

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
**⚡ Now** button (#176) that promotes it to a clarification of the running turn (`queue_send_now`, one server
step; a remote chat refuses without losing the message). Read against our code first: the studio already
had a persistent queue, edit, delete, a Clarify/Queue mode switch, an elapsed counter, a thinking chip and
a scroll-to-bottom button, so those are not repeated. **Taken into T2b/T3's design:** a group of calls
collapses to ONE line of `Label: N` counts (commands, files read, files changed, integrations, other) with
`· errors: N` from T3's `is_error` and a ✓ when it finished. `Label: N`, not a sentence — Ukrainian, Russian
and Hebrew need plural forms for "14 commands" and the label-then-number form needs none. **Deferred:** the
background-command chip (our debt counter means "launched, not read", not "still running" — it would state
something untrue), a host and folder line under the composer, inline thumbnails of attached images.

**Homebrew cask — retired (#182).** `npm run release:mac` ends at the upload, so a failure after a public release
can no longer be reported as a failed release. A user who still runs `brew upgrade --cask` lands on 8.1.0, a signed
build with the in-app updater, and updates itself from there (checked against the live cask and the 8.1.0 / 8.0.1
release assets). The `disable!` line in the TAP repository is a push to another repo and waits for the owner's go.

**H — cut from 9.0.0, decided 2026-12-10.** The plan called it droppable first, and it is the one item nothing in the
release depends on: it would add a column and a UI surface and a URL-parsing surface at the end of a release whose
point is the persisted chat model, and nobody asked for it. It moves to 9.x with its design intact (label from the URL
shape, no authentication, no tokens, no provider API). The CHANGELOG says so under "Not in 9.0".

**Release-candidate checks (2026-12-10).** (1) **Upgrade rehearsal, both halves.** A sanitised copy of the real
`chats.db` (11 261 messages) AND a copy of the real `config.json` (26 KB, three MCP servers, Telegram configured,
nine external agents) were booted on `v8.1.0` and on `main`, with a scratch `HOME`, `SESSION_TTL_DAYS=36500`, every
MCP server and Telegram switched off in the COPY (a server on an unsanitised copy would run expiry and the task queue
against the owner's real repositories). The Settings catalog is identical row by row — 46 rows, 10 set by the real file,
the only difference being the port I chose per run — the config file is byte-identical before and after (the
config/.env migration did not rewrite it), the MCP list, slash commands, external agents and the chat-defaults chain
load, and the database gained exactly three nullable columns (`text_at`, `tool_error`, `tool_brief`) with all 11 261
old rows `NULL`, `integrity_check` ok, WAL kept. (1b) **Downgrade:** `v8.1.0` booted on a database the candidate had
already migrated (a row with the new columns set) lists the sessions, opens the three heaviest chats, creates a session,
no errors, `integrity_check` ok. (1c) **One real `claude` turn** (haiku, API engine, real `HOME`, fresh database,
temporary repository: a failing Bash, a Write, an Edit, text between): the structure live and after a reload is
identical, the failed row says `Exit code 1 — ls: …`, the Write card shows `+alpha +beta`, the Edit card `−beta
+gamma`, `text_at` = 144 / 222 / 271 lands after the sentence before each call, `tool_error` = 1 / 0 / 0, no preview
stored for the successes. Every earlier gate had used a fake `claude`; this is the first run of the code against the
real pipe. **Not run for real:** the Subscription (tmux) engine (it would write into the real `~/.claude.json` and
spend subscription quota) and the notarization path. (2) **Packaging:** the new top-level modules ship — Electron packs
`**/*` minus an exclusion list, the Dockerfile does `COPY . .` — no dependency changed since 8.1.0, every new module
loads from a clean tree, and `mcp-ccs.js` requires only built-ins, as it claims. A dry run of the real packaging step
(`electron-builder --mac --dir --arm64`, signing off, in a scratch worktree at `main`) builds; the binary is arm64, all
new modules are inside `app.asar`, `better_sqlite3.node` is an arm64 bundle, no secret-looking path is in the bundle and
`homebrew-tap/` is gone. `test/` is packed into the app (165 entries, ~2 MB of 45 MB) exactly as in 8.1.0 — the `files:`
block differs from 8.1.0 only by the removed `!homebrew-tap/**` line; excluding it is a 9.x change. (3) CI of `main`
after each merge.

**An independent review of the release candidate (2026-12-10).** Two panels were asked the same four questions with the
same context and read-only access to the tree. Codex and agy answered with a usage-limit and a credit error, kimi with
"no access on this plan", opencode could not connect; **grok answered, with a FAIL and four ranked blockers.** What was
verified and what was done:
1. *"The notes are only on the docs branch."* True until the notes PR merges; the runbook below puts that first.
2. *"A public tag before a successful `release:mac` leaves installed macOS copies worse off."* True in one respect:
   until `latest-mac.yml` exists their update check fails (silently — only an error while an update is in flight is
   shown, `electron/main.js`), where before it said "up to date". It is the same window every release has, normally
   ~8 minutes; the new thing is the case where `release:mac` fails and stays failed. Nothing broken is ever offered
   (the upload follows `spctl` "Notarized Developer ID", and `latest-mac.yml` is uploaded last). The runbook has the
   way out. Reordering the pipeline so the Mac build exists before the release is public was **not** adopted:
   `release-mac.js` uploads into the published, non-draft release, so that is a redesign, not a fix.
3. *"The privacy paragraph is not on the release page; the live frame, the first line of a failed call and the CLI
   import are not described."* All true. The page body is generated from commit subjects (`release.yml`), as for
   8.1.0, so the runbook replaces it with the CHANGELOG section; the CHANGELOG now says that a failed call's first line
   is whatever the tool printed, that the same text reaches the live stream, and that a CLI import goes through the new
   limits.
4. *"Stale Homebrew wording in `MAC-SIGNING.md`."* True, fixed (the Intel section contradicted itself).
   *"A failed `ALTER` silently loses new tool rows."* **Refuted:** the statements that name the new columns are
   prepared when `server.js` loads, and `prepare()` throws `table messages has no column named text_at` on a table
   without them (shown with `better-sqlite3`), so the server would not start.

Not adopted, recorded for 9.x: making `release.js` verify that it runs on `main`, that HEAD equals `origin/main`, that the
CHANGELOG has the version and that the three banners carry it — the runbook states those as preconditions meanwhile.

## In scope, in this order

| # | Item | Size | Source | Notes |
|---|---|---|---|---|
| A | **Engine hardening pack** | S each | analysis 1, 2, 3, 4, 5, 12a, 13 | One PR per item. 1: false idle-timeout after laptop sleep (no gap check between ticks, `claude-interactive.js`). 2: stale worktree base — a `depends_on` task does not see the merged dependency. 3: `CLAUDE_CONFIG_DIR` ignored when locating the transcript (`claude-interactive.js:503`). 4: `_git` has no `timeout`. 5: WS data silently dropped over 4 MB, needs a resync. 12a: `C-u` before a paste into the interactive pane. 13: terminal modes on reattach (alt-screen, bracketed paste, mouse). |
| T | **The chat is a faithful timeline of the turn** — *the cardinal change* | M–L | chat section B | **T1** one `capToolInput` (~32 KB, Edit/MultiEdit/Write only) in the four places that cut at 500/600 (`server.js` ✔). **T2** keep text → tools → text order after `done` and a reload (today: one bubble plus counters; tool rows skipped at render ✔). **T3** a `tool_result` WS frame, additive, starting with `is_error` and a one-line preview (`claude-cli.js` does not parse `user` records; `claude-interactive.js` already pairs them by id ✔) — needs a browser check, the WS contract is load-bearing. **T4** diff cards for Edit/Write and a "Changed N files +x −y" summary; own XSS test (`xss.test.mjs` does not cover a new render path). T1 → T2 → T3 → T4, each depends on the last. |
| R | **Review before merge** | M | analysis 6, 8 (9 optional) | A diff view before Merge, sharing the renderer with T4; `merge-tree` conflict detection and "resolve with the agent" in its own worktree (today `mergeBranch` does `merge --abort`). `.worktreeinclude` and setup hooks (9) only if time allows. |
| N | **Attention** | S–M | analysis 11, A.1 | System notifications for a finished turn and a needed answer; a counter in `document.title`; an Activity row for "waiting" (needs server state: `/api/activity` knows nothing about `input_needed`). The tab dot is done (#168). |
| U | **Small UI wins** | S each | chat section B | Autoscroll detaches at 150 px and ignores wheel/touch, so a short scroll-up while streaming is pulled back (✔); digits 1–9 and arrows on question cards with the `isComposing`/`repeat`/editable guards; `.pre-header` without `user-select:none`; three CSS variables for width, code size and contrast. |
| H | **Host-agnostic reference links** — **CUT from 9.0.0 (2026-12-10)** | M | decision, 2026-12-10 | Attach a PR/MR/issue URL to a chat or task; label it `#123` / `!77` from the URL shape (GitHub, GitLab, Bitbucket, Gitea). **No authentication, no tokens, no provider APIs.** First item cut if the schedule slips. |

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

## How a PR is scored (the "10/10" the owner asked for, made checkable)

Ten criteria, one point each, written in the PR body with the evidence for every line. **A PR below 10 gets
its gaps worked off and is scored again** — it is not merged on 9/10, and a gap that cannot be closed is
named in the PR, not hidden.

1. **It does what the item says**, checked against `main` first — a report's `✔` is not a measurement.
2. **A test that fails without the change**, mutation-checked; every surviving mutant is fixed or shown to
   be equivalent. A test that passes first time is suspect until a mutant has been killed.
3. **A real-process test** for anything that crosses a boundary (fake `claude` → server → socket → SQLite → page).
4. **A real-browser check** for anything the user sees — including Stop, an error, a tab switch and a reload.
5. **A real-data gate** for a persistence or rendering change: a sanitised snapshot of a real `chats.db`,
   old chats render byte-identical to `main` (or the difference is explained).
6. **Old data and old clients keep working** — NULL rows, 500-character cut rows, mixed turns; each reader has
   a fallback and a test row for it.
7. **Untrusted text stays text** (tool names, briefs, model output are never markup); a new endpoint is
   authenticated, bounded and scoped.
8. **No new moving parts** — no dependency, no build step; where one fact has many writers, one door, pinned.
9. **`CLAUDE.md` and this plan are updated in the same PR**, the new test is in the `npm test` chain and the
   counts are right.
10. **CI is green on Node 20 and 24**, and what is NOT done is stated.

## Release gates

1. Items above merged to `main` with CI green on Node 20 and 24; no item without its own evidence.
2. Upgrade rehearsal, the v7.1.1 pattern: an old `chats.db` + old `config.json` (a real user's
   `userData`) against the new code; old chats render unchanged and new tool inputs store. **The
   `chats.db` half is done for T1, T2a and T2b** on a sanitised snapshot of the real database (11 261
   messages; the longest chat is 787 rows): the three heaviest chats render byte-identical to `main`. The
   `config.json` half is done too, against the release candidate (see "Release-candidate checks" above).
3. `CHANGELOG.md` 9.0.0 section and the `> **v9.0.0** —` line in all three READMEs, committed
   first — `scripts/release.js` refuses a dirty tree. The notes state what is *not* breaking. **Done in the
   release-notes PR.**
4. **Explicit go from the owner**, then `npm run release 9.0.0` (bump, tag, push → GitHub Release;
   CI builds Windows and Linux), then `npm run release:mac` on the Mac with the certificate.
   macOS is never built in CI.

## Release runbook

**Preconditions — check, do not assume.** On `main`; `git fetch` and `HEAD` equals `origin/main`; `git status
--porcelain` is empty (untracked files count, `release.js` refuses otherwise); `grep -n '^## 9.0.0' CHANGELOG.md` and
`grep -n 'v9.0.0' README*.md` find the notes; `npm ci` has been run in this checkout (`release:mac` calls
`npx electron-builder`, and without `node_modules` `npx` would fetch an unpinned one — `postinstall` only writes
`.claude/settings.json`, which is git-ignored); the three prerequisites of #182 (`electron-builder.env`, the Developer ID
identity, a working `notarytool` profile).

**Order.**
1. `npm run release 9.0.0`.
2. Straight away `npm run release:mac` and stay with it. Until it uploads `latest-mac.yml` (~8 minutes when all goes well)
   an installed Mac's update check fails quietly.
3. Replace the generated release notes with the CHANGELOG section, because the generated body lists commit subjects only:
   `awk '/^## 9\.0\.0/{p=1;next} /^## 8\.1\.0/{exit} p' CHANGELOG.md > /tmp/notes.md && gh release edit v9.0.0
   --notes-file /tmp/notes.md`.
4. The `disable!` line in the tap repository, by hand (`MAC-SIGNING.md`).

**If `release:mac` fails and is not fixed within the hour:** `gh release edit v9.0.0 --prerelease`. The updater's "latest"
is GitHub's `/releases/latest`, which never returns a prerelease (`electron-updater` 6.8.9, `GitHubProvider.getLatestTagName`;
the app never sets `allowPrerelease`), so every platform is offered nothing until `--prerelease=false` after
`latest-mac.yml` is uploaded. Copies that already updated stay on 9.0.0; the database only migrates forward, and 8.1.0
opens a migrated database (checked).

## Scorecard (the "10/10", item by item)

Each PR body carries its own table with the evidence behind every line. A criterion that does not apply to the
change is marked n/a there and is not counted; a criterion that applies and is only partly met is named.

| Item | PR | Applicable criteria met | What is stated as not done |
|---|---|---|---|
| T2b the turn as a timeline | #177 | 10 of 10 | a reload mid-turn shows none of that turn's calls; agent and bot turns have no timeline |
| T3a what a call answered (server) | #178 | 10 of 10 | the engine's catch-up parse stays NULL; multi-agent and bots stay NULL |
| T3b errors in a group (page) | #179 | 10 of 10 | no automated RTL test (checked by eye in Hebrew); the counters bar shows no errors |
| T4 diff cards | #180 | 10 of 10 | no line numbers, no word-level diff, no "copy diff" |
| R review before merge | #181 | 9 of 9 (criterion 5 n/a) | chat only; "resolve with the agent" and the Kanban review go to 9.x |
| Homebrew cask retired | #182 | 6 of 7 (4, 5, 7 n/a) | **criterion 3 is partial and cannot be closed before the release:** the full path notarize → verify → upload needs the Developer ID certificate and the notarytool profile; the script's own gate (nothing uploads until `spctl` says `Notarized Developer ID`) is what runs at the real release |
| N attention | #183 | 9 of 9 (criterion 5 n/a) | no counter for finished-but-unread replies; the notification never names the question; Kanban and Schedule have no title counter |

The earlier merges (#169–#176: pack A, T1, T2a, U, Q) were made before this written rubric existed; their bodies list
their evidence instead of a table. Read against it afterwards, each has a mutation-checked test, the real-process and
real-browser checks that applied to it (T1 and T2a also the real-data fingerprint), the documentation updated in the
same PR and CI green on both Node versions; U names U4 as not built on purpose and Q names "Send all", a queue panel and
the background-command chip. One thing in that group had no check of its own: T1 (#173) changed the live tool panel so
a row's detail is built when the row is first opened, and that was covered by the render of old chats on real data, not by
a browser run aimed at it.

**What this does not claim:** that nothing is wrong. Two limits are inherent rather than skipped: the macOS notarization
path can only be exercised by the release itself, and a reload in the middle of a turn cannot show calls that the live path
still owns.
