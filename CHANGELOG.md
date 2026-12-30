# Changelog

## 9.1.0

### Text appears as it is written

The chat has always been built to show an answer a few words at a time, and it never did. The CLI sends its
partial output wrapped in an envelope that neither of the studio's two readers (the local one and the SSH one)
recognised, so every message arrived whole, after the CLI had finished writing it. Both now read the real format.
Nothing to do when upgrading: on the first start the server builds the message search index and adds one table
for scheduled resumes by itself, and no stored message is changed.

- **The words arrive while they are being written.** Checked on a real turn (haiku, API engine, a scratch
  project): 54 pieces of text over 13 seconds, the first one ten seconds in and the turn finished at 23.5 s. The
  stored answer is exactly what was shown, and the groups of calls between the paragraphs look the same live and
  after a reload. It applies to everything that goes through those readers: chats on the API and SSH engines,
  Kanban and scheduled tasks, bots and multi-agent runs. The **Subscription** engine reads the CLI's transcript
  file, which the CLI writes one finished message at a time, so it does not stream and is unchanged. Thinking is
  not streamed either: the CLI sends only a summary of it.
- **Stop is clean.** Stop kills the CLI, but what it had already written was still in the pipe. With whole
  messages that was a sentence; with text arriving a few words at a time it is dozens of pieces, each of which
  opened a bubble of its own under "Stopped" and was saved with the answer. A stopped turn now says nothing more,
  on the server and on the page.
- **An interrupted turn keeps what was said.** The text so far is saved at most every 1.5 seconds. It used to be
  every fifth piece, which was a few times a minute while a piece was a whole message and would have been a write
  per five words now.
- **Two copies of the reader became one**, checked against captured real streams, including a run in which a
  subagent works and a message that starts with a tool call.

Known limits: a remote (SSH) run is covered by the shared reader and a replay through its parser, not by a real
remote CLI, and a CLI older than 2.1.341 was not tried (a stream that does not arrive in the new envelope is still
read the way it was).

### Search finds words inside messages

The global search used to look at chat titles and task text only, so a word that appeared in a reply and nowhere
else could not be found. It now also searches what you and the agent wrote, with the matched line shown under the
result; opening it opens the chat. Tool input and output are not indexed.

### A chat stopped by the usage limit resumes by itself

A quota stop used to end the turn as if it were a finished answer. The chat now says when the limit resets and
continues the work at that time, also after a restart of the studio, up to 8 times per chat. Send a message to
take over instead. The 7-day limit is reported and not resumed. Only the CLI's own banner counts: an answer that
merely mentions a rate limit or an exceeded quota does not start anything.

### Subscription engine and phones

- A turn the pane ran on its own, after a background agent or command finished, now appears in the chat without
  pressing **Catch up**.
- Two messages of one turn are separated by a blank line instead of running into one sentence.
- On a phone the prompt field keeps the full width while a turn runs; the buttons sit on a row below it.

### Also in this release: the studio's own helper calls stop showing up as "Integrations", and a release is refused before it goes wrong

Two things found by running real turns and by shipping 9.0.0. They were prepared as a 9.0.1 patch and ship here
instead, so installed copies are asked to update once.

- **The helper tools the studio gives the agent are hidden again.** The question tool, the notification
  tool, the UI-state tool and the clarification check were meant to be stored but never drawn: the question
  card, the mode chip and the queue already say what they do. In 9.0.0 they were drawn anyway, as
  `Integrations: 1` inside most groups of a turn and sometimes as a group of their own. The cause was a name:
  the CLI calls an MCP tool `mcp__<server>__<tool>` and the studio's servers are `_ccs_*`, so the name that
  really arrives is `mcp___ccs_set_ui_state__set_ui_state`, while every check looked for `set_ui_state`. There is
  now one list, asked by every path and by the Subscription engine, and a third party's tool that merely ends in
  the same word is not hidden. Chats from before 9.0 look exactly as before (checked on a sanitised copy of a
  real database); a chat written while you ran 9.0.0 stops showing those calls when it is reloaded. Checked
  on a real API turn and a real Subscription turn, not only on the test doubles that missed it.
- **Releasing refuses before it changes anything.** `npm run release` stops on the wrong branch, a checkout that
  is behind or ahead of `origin/main`, a missing CHANGELOG section or README banner, or a tag that already
  exists, and lists every problem at once. The GitHub Release page is now built from the CHANGELOG section instead
  of an auto-generated list of commit titles, and `npm run release:mac` waits up to 15 minutes for the Release that
  CI creates after its tests (it gave up after about three, which is shorter than the tests take).
- **The desktop app no longer carries the test suite** (about 2 MB that nothing reads at runtime).

## 9.0.0

### The chat shows the whole turn: the words, the calls between them, what they changed and what failed

The major number is earned by two changes, not by anything that breaks. The stored chat model grew:
a turn now remembers where in its text each tool call happened, and an Edit or a Write keeps up to
32 KB of its input instead of 500 characters. And the Homebrew cask is retired from the release
process. Old chats render exactly as before; that was checked against a sanitised copy of a real
11 261-message database, and the release was rehearsed against a copy of a real `config.json` as well
(no setting changed, the file was not rewritten). Upgrading needs nothing: three nullable columns are
added to `messages` on the first start and no existing row is touched.

#### The turn as it happened

- **A turn with tool calls is drawn as a timeline.** The answer's paragraphs with a collapsed group of
  calls between them (`Commands: 3 · Edits: 1`, a tick when the group finished), live and after a
  reload, built from one function so the two cannot disagree. The live bubble is updated, not rebuilt:
  a group you opened stays open and a finished paragraph is not redrawn at every tick. Copy, reply,
  fork and the in-chat search skip the groups, so "Commands: 14" never lands in what you copy.
  A chat from before 9.0, a turn where some call has no recorded position and a multi-agent or bot
  turn keep the counters bar they had.
- **A group says what failed.** `Errors: 2` after the counts, `⚠` instead of the tick, and a failed
  row says `failed` and shows the line that says why (`Exit code 2 — make: *** [all] Error 1`).
  A failure is always said in words, never by colour alone. **Output of a call that worked is kept
  nowhere**; for a failed one only its first line is stored with the call, and it goes into the JSON
  export. That line is whatever the tool printed first (a path, a URL, a message), so a secret the tool
  printed there is kept too. Until now the studio stored no tool output at all.
- **An opened Edit, MultiEdit or Write shows a diff card** instead of pretty-printed JSON, and an
  opened group says `Files: 3 · +12 −4 · Written: 1`. A Write is shown as lines written, not as a diff
  against a file nobody saved; a call that failed says `Not applied`; a row stored before 9.0 keeps its
  raw text.
- **Edit, MultiEdit and Write keep up to 32 KB of their input** as valid JSON (500 characters before,
  cut in the middle of a string). Every other tool keeps exactly what it kept. **The database and the
  JSON export grow** by what the calls carried; measured on one machine's transcripts, 99.7% of such
  inputs now fit whole. **This is a privacy change, not only a size one:** the input of a Write or an
  Edit is file content, so a file the agent wrote (a `.env`, a config with a key in it) is now kept in
  the database on your machine, and in any JSON export you make, where before only its first 500
  characters were. The same text also reaches your own browser in the live stream (up to 32 KB per call
  instead of 600 characters). If you share exports, read them first. Old rows are not rewritten.
- **Not in 9.0:** a reload in the middle of a turn still shows none of that turn's calls until it
  ends, and multi-agent and bot turns have no timeline.

#### Review before Merge

- **Review changes** in the session bar's git chip shows what the chat's branch changes against the
  default branch (files, `+x −y`, the diff) and whether merging it would conflict, before Merge is
  pressed. The conflict check needs git 2.38 or newer; with an older git, or when the check itself
  fails, the dialog says "Conflict check unavailable" and Merge behaves as before: "could not check" is
  never shown as "no conflicts". Large diffs are capped and the cap is announced. It reads commits
  only; it changes nothing in the project. Chat only: the Kanban board has no review, and "resolve
  with the agent" is not part of this release.

#### Telling you what waits for you

- **A tab shows when its chat is waiting for you** (an orange dot, in words for a screen reader) before
  it shows that the chat is working, and **the page title counts waiting chats**: `(2) My project`.
- **A background tab can raise a desktop notification** when a chat finishes, fails or needs an answer.
  It is opt-in (a switch whose state is written out), the permission is asked only from your click, it
  is never raised while you are looking at the page, and it carries the chat's name, never a word the
  model wrote. It is hidden on a plain-http LAN address, where the browser offers no permission.
  **Behaviour change:** the rate-limit alert used to ask for the permission by itself and then show its
  notification whatever you had chosen; it now goes through the same switch.
- **Activity says which chat waits** (`waiting for you`: a question, or a prompt in the Subscription
  engine) and **Go to… (Ctrl/Cmd+K) finds this project's chats** and is driven from the keyboard.

#### Sending, scrolling, answering

- **A queued message can be sent now.** The ⚡ on a queued bubble promotes it to a clarification of the
  running turn instead of waiting for the turn to end; it is refused for a remote (SSH) chat, which
  cannot take one, and the message is not lost when it is.
- **Autoscroll follows your hand, not a distance.** One wheel notch up while an answer streams used to
  be pulled straight back; now the page stays where you put it and re-attaches when you reach the
  bottom. **Behaviour change** for anyone used to the old pull.
- **Question cards answer to the keyboard:** a digit 1–9 chooses that option, Enter submits; never
  while you are typing in a text field. A code block's header is no longer selected with the code.
- **The composer stays above the on-screen keyboard** on a phone (#164).
- **The subscription usage chip is always shown** for the API engine (`5h 43% · 7d 12%`) instead of
  only after a warning threshold (#157).

#### The Subscription engine and the terminal pane

- **A silent command no longer ends a turn.** A foreground command that prints nothing used to look
  like a finished turn after ~18 s; the transcript says the call is still open and the turn now waits for
  it. A quiet turn says it is still working, and the `done` frame names why a turn ended (#156, #154).
- **A finished turn no longer reads busy for ten minutes** (#143); **a reloaded page is told about a
  prompt the turn is still waiting on** (#144); **a numbered draft in a named chat is not a permission
  prompt** (#147); **a prompt's options are buttons on the banner**, one click being the whole answer (#148).
- **A suspended laptop is not a quiet agent**, and transcripts are read from `CLAUDE_CONFIG_DIR` when
  it is set (#169).
- **A viewer that fell behind is repainted** instead of left with a hole in the screen, a late viewer is
  told the terminal modes tmux can report, and **a multi-line paste is bracketed by what the pane
  asked for**, so a pasted block is no longer submitted line by line (#172). `Copy last lines` copies
  the pane without a selection, and the paste chord no longer pastes twice (#153).
- **The live pane keeps its history and its place across a refresh** (#152), and **an unsent composer
  draft survives opening the pane** (#155).

#### Tasks, worktrees and git

- **A task whose worktree holds unmerged work asks before it is deleted**, on both the Kanban and
  Schedule screens (they used to show a raw error and keep the card), and **finished tasks can be
  cleaned up in one action** that never discards unmerged work: such a card comes back for a Merge or
  Delete decision (#160).
- **A task that depends on another starts on the code that dependency produced** (#171).
- **Every git call has a time budget**, so a hung git (a hook waiting on the network, a stale lock)
  can no longer freeze the whole studio (#170).

#### For integrators

- **A token-authenticated MCP surface for outside agents** (`mcp-ccs.js`, `/api/external/v1/*`):
  list projects and tasks, create, read and cancel a task. Tokens are separate from the login, shown
  once, stored hashed, scoped `read` or `full`, and revocable (`node scripts/api-token.js`) (#150).
- **WebSocket frames are additive.** New: `tool_result`, `engine_alive`, `queue_send_now` and its
  result; a `tool` frame may carry `id`. A page that does not know one ignores it. New endpoints:
  `GET /api/sessions/:id/tool-inputs` (bounded, scoped to the session's own tool rows) and
  `GET /api/sessions/:id/git-review`.

#### Release process

- **The Homebrew cask is retired.** `npm run release:mac` now ends at the upload, so a failure after a
  public release can no longer be reported as a failed release. Someone who still runs
  `brew upgrade --cask claude-code-studio` lands on 8.1.0, a signed build with the in-app updater, and
  updates itself from there.

#### Upgrading

- Nothing to do. On the first start `messages` gains `text_at`, `tool_error` and `tool_brief`
  (nullable, `ALTER TABLE`, no row rewritten); every existing row keeps `NULL`, which renders as it did.
- Chats that already exist keep their 500-character tool rows. Only new calls store more. Importing a CLI
  session goes through the same limits now (it used to keep a call's whole input, uncapped), and an
  imported chat has no recorded positions, so it keeps the counters bar instead of a timeline.
- `config.json` and `.env` are not touched.

#### Not in 9.0

Host-agnostic links to a pull request, merge request or issue (a label like `#123` or `!77` from the
URL) were cut from this release; authenticated importers (issues into Kanban through `gh` / `glab`)
wait for a real request. Also deferred: "resolve with the agent" and a review on the Kanban board,
hooks as the Subscription engine's state signal, full-text search over messages, and a
background-command chip.

## 8.1.0

### Copy and find in the terminal pane, task prompts that keep their ending

Seven fixes and additions from the issue tracker (#129, #131, #135, #136, #137, #141),
plus a documentation pass for people arriving from GitHub.

- **A task description is no longer cut at 2000 characters.** The textarea and every
  server write truncated the end of a long prompt without a message, so the worker
  received a task with its last instructions missing. One limit of 20000 characters now
  applies everywhere a task's text is written (REST, the MCP tools an agent calls, the
  Kanban and Schedule forms). The description and notes fields show a counter that turns
  red at the limit, and a schedule card shows three lines of the description instead of
  one. The server still truncates at the limit rather than answering 400, so an API
  caller that sends more than 20000 characters still loses the tail; that is unchanged.
- **Copy and paste work in the live terminal pane.** `Ctrl+Shift+C` / `Ctrl+Shift+V` on
  Linux and Windows, `Cmd+C` / `Cmd+V` on macOS. A chord the pane handles is not sent to
  the running agent, and plain `Ctrl+C` is untouched, so it still interrupts. Right-click
  opens a menu with Copy, Paste, Select all and Copy on select; Copy is disabled while
  nothing is selected. **Behaviour change:** copy-on-select used to be unconditional and
  overwrote the clipboard on every mouse-up; it is now off by default, switched on from
  that menu, and remembered in the browser.
- **Find in the pane.** `Ctrl+Shift+F` (`Cmd+F` on macOS) or the pane menu opens a find
  bar that searches as you type, steps with `Enter` / `Shift+Enter` and closes on `Esc`.
  URLs in the output are clickable, and wide characters (CJK, emoji) now take the right
  number of columns.
- **A Copy button in the file viewer.** It copies the file's text as it was loaded and
  appears only once there is text to copy. It also works for a remote SSH project, where
  Download and Share stay hidden.
- **The Telegram bot follows the Studio language.** A fresh install has no saved
  language, the web UI answered English and the bot answered Ukrainian, starting with
  the pairing screen. A missing language now resolves to English in both. The pairing
  screen, which has no Studio preference to read yet, answers in the language of the
  writer's Telegram client when that language is shipped.
- **The Configuration dialog uses the screen.** It was fixed at 740 px wide and 86% of
  the window height, which left most of a large window empty while the form, its tabs
  and the search bar were squeezed together. It is now up to 1180 px wide and 88% high.
- **Idle subscription-engine panes can be stopped (opt-in).** A chat on the
  Subscription engine kept its `ccs-<id>` tmux pane, and every MCP server that pane had
  started (about 1.2 GB on a typical set), alive after the turn ended. Set
  `CCS_ENGINE_IDLE_KILL_MS` to stop a pane that has had no turn and no attached viewer
  for that long; the next message starts it again with `--resume`, so the history stays.
  A running turn, an attached terminal viewer, a pending prompt and a pane whose age is
  unknown are never stopped. Unset or `0` keeps today's behaviour.
- **Documentation.** The README opens with what the product does and says only what the
  code supports, and release notes moved into a collapsible block. New:
  `CONTRIBUTING.md`, issue and pull-request templates, quick-start pages in Chinese and
  Japanese, and a 30-second demo video (kept out of the Docker image and the desktop
  bundle).

## 8.0.2

### Names you can read in the sidebar, and chats that delete when you ask

- **Bot, command and chat names use the whole row.** The edit, delete and mention
  buttons that appear when you hover a row kept their width while they were invisible,
  so at the default sidebar width a bot's name got half of its row and a command's about
  two fifths. With a mouse they now take no space until you hover the row or reach a
  button with Tab. On a touch screen they are shown all the time; before, they were
  invisible there but could still be tapped. The drag handle no longer pushes the title
  aside when it appears, and the sections under **Tools & team** lost a second layer of
  side padding.
- **A refused delete is explained instead of undone.** The sidebar ignored the server's
  answer: when it refused to delete a chat, the tab closed, the list reloaded and the
  chat came back with no message. If a chat's worktree has uncommitted changes or
  commits not merged into the main branch, deleting it now asks a second time and says
  those changes will be lost; deleting several chats names the ones affected, and
  Cancel deletes nothing. Any other failure shows its reason.
- **A chat that could never be deleted now deletes.** A chat whose working folder was
  the project folder itself, with no branch of its own, was counted as holding unsaved
  work, so every delete was refused. The project folder's own uncommitted files belong
  to the project, not to that chat; it now deletes with one confirmation.
- **Deleting a chat can never remove the project folder.** After a delete, the chat's
  working folder is removed, with a forced fallback when git refuses. For a chat like
  the one above, that folder was the project, and only other chats in the same folder
  kept the fallback from running. The cleanup now refuses the project, any folder that
  contains it, and the main folder of any repository.

## 8.0.1

### A calmer workspace: fewer controls on screen, everything one click away, and Back that brings you back

The chat screen used to show every section and every run setting at once — eleven
groups in the left rail, seventeen controls in a toolbar that ran off the right edge of
a laptop screen. This release keeps every feature and puts most of them one click away.

- **Tools & team.** The left rail now shows Activity, Projects and Chats. Bots, external
  agents, MCP servers, skills, commands, SSH hosts, remote access and Telegram are in a
  collapsible **Tools & team** group with a badge counting the active MCP servers and
  skills. Their controls are unchanged.
- **Run settings.** Mode, agent mode, model, engine, effort, turns and the default
  buttons are in one **Run settings** panel. When it is closed, a one-line summary shows
  what the next message will run with, e.g. `Auto · Single · sonnet · API`. It closes on
  Escape or a click outside it. Each chat still keeps its own settings.
- **More.** CLI import, Configuration, language, GitHub and logout moved from the header
  into a **More** menu. **Files** is a button next to Run settings, and the Files panel
  starts closed, then remembers your choice.
- **Back and Forward work.** Picking a chat or a project adds a browser-history entry,
  so Back and Forward (browser, mouse, or the new **Back** button under the header)
  return you to that chat or project with its sidebar filter and reading position. Back
  closes an open dialog first. Background refreshes never add entries. If a chat appears
  without a click, for example when you send from a project's welcome screen, the entry
  follows it.
- **Go to…** — ⌘K on macOS, Ctrl+K elsewhere — opens a search over pages, tools and
  projects. On a Mac, Ctrl+K stays the text field's delete-to-end-of-line.
- **Kanban, Schedule and Dashboard** get a Back button. Coming back to one of these
  pages restores its project, search and scroll position. A fresh visit still opens on
  the project you last chose in the chat.
- **Forms across the app** have labelled fields, keyboard support and inline errors. A
  failed save keeps what you typed, a double click cannot submit twice, and a slow reply
  that arrives after you moved on is ignored. Configuration and MCP forms warn before
  you close them with unsaved edits. A save the server refuses shows its reason, e.g.
  "Invalid JSON". A save that timed out says its outcome is unknown instead of guessing.
  The folder picker has separate **Select** and **Open folder** actions instead of a
  timed double click. The login and first-run setup page can retry when the server
  does not answer.
- **Configuration always opens.** It used to wait for three requests before showing the
  dialog, so a single hung or malformed reply meant no dialog and no message. It now
  opens at once and reports a failed load inside it.
- **Mobile:** the settings sheet gained Dashboard, CLI import and an Effort selector.

Fixed along the way:

- **The configured engine applies before the first message (#127).** A first message
  could go out on the API engine while Subscription was the configured default (and be
  billed to the API). The same start-up error could also skip the new-chat defaults and
  the bot list, and opening the mobile settings sheet cleared both engine chips.
- **The New project dialog keeps its Add button on screen at 768–900px window
  heights.** The folder list now shrinks instead.
- **A file with Windows (CRLF) line endings no longer counts as edited** just because
  its Configuration tab was opened.

The design notes behind the new layout, and the live QA it went through, are in
`docs/FOCUSED-WORKSPACE.md` and `docs/SECTION-CONTROLS-REVIEW.md`.

## 7.18.4

### A security and reliability pass: sign-out means sign-out, Stop stops everything, boards stop showing stale data

An audit of the authentication boundary, the process lifecycle and the scheduling
screens turned up a set of defects that were each small and none of which anyone had
reported. They are fixed together here.

- **Signing out, changing the password or an expired token now closes the open chat and
  terminal connections.** A WebSocket used to stay authenticated for as long as it stayed
  open, so a revoked token kept working until the page was reloaded. Every message and
  every heartbeat now re-checks the token. The saved login file is validated on load
  (only well-formed 64-character tokens with a creation time are kept), and a password
  change racing a login, or a second password change, can no longer mint a session from
  a password that has already been retired.
- **Desktop mode and first-run setup require a direct local request.** Both skip the
  login, and "the connection comes from 127.0.0.1" is not proof the browser is local: a
  page on a hostname an attacker controls can be pointed at your loopback port (DNS
  rebinding), and so can a local reverse proxy. These paths now also require a literal
  `localhost` / `127.x.x.x` / `[::1]` Host and no forwarding headers. If you put the
  studio behind a reverse proxy, never do it in desktop mode; the README says how to set
  the proxy up for web mode.
- **Stop reaches the whole process tree.** On macOS and Linux each `claude` run now has
  its own process group, so Stop, a timeout or a server shutdown also ends a Bash tool
  the run had started. Before, such a tool could keep the output pipe open, so the turn
  never finished and the chat looked stuck. A Stop that arrives while a retry is being
  prepared is honoured instead of being lost.
- **Attachments no longer overwrite each other.** Every turn gets a private temporary
  folder, and each file is numbered, so two chats uploading in the same millisecond, or
  two attachments with the same name, keep separate files (local and over SSH).
- **Kanban and Schedule stop showing the wrong board.** A slow response for the project
  you just left can no longer overwrite the one you switched to. Change detection uses a
  persistent revision counter instead of "latest timestamp plus row count", which missed
  two writes in the same second. **Run now** on a scheduled task or chain really runs
  now — a future time used to keep it waiting even after it was queued. Editing a task
  keeps its worktree folder and the seconds of its schedule. A failed dashboard load
  keeps the charts, so Refresh can recover.
- **Worktrees are protected from more ways of losing work.** A directory that exists but
  is not registered with git is no longer deleted to make room; the studio refuses
  instead of replacing it. An automatic merge never aborts a merge you are resolving by
  hand. Deleting a chat checks its branch even when the folder has gone. A chat whose
  task was merged and removed is not reported as holding unmerged work.
- **The desktop app keeps remote pages away from its privileged window.** Navigation and
  redirects leave the app for your browser, and the update controls answer only to the
  studio's own top-level page.
- **A release can no longer ship a red build.** The release workflows run the full test
  suite first, CI also runs on Node 24, and the Docker image installs exactly what the
  lockfile pins. Dependencies were refreshed inside their existing ranges.
  `npm install` no longer registers file-lock hooks that point at scripts that are not
  there, and no longer overwrites a `.claude/settings.json` it cannot read.

## 7.18.3

### The Subscription engine starts on a machine where `claude` was never opened (#126)

On a fresh install, every new Docker container among them, an interactive `claude`
stops on up to three screens before it accepts a message: the theme picker, "do you
trust this folder?" and the Bypass Permissions warning. The Subscription engine did not
recognise any of them and pasted your message into whichever was showing. Two of them
start with **"No, exit"** selected, so the paste closed `claude`: the message was lost
and the chat said only "failed to start" or "went idle".

- **The screens no longer appear.** The engine answers them the way the default (API)
  engine already does: `claude -p` never shows the trust question or the warning. The
  warning is skipped with a command-line setting and no file is written. The theme and
  trust answers have no flag, so they are written into the CLI's own config
  (`~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json`), and only when they are
  missing. Only the folder the session runs in is trusted. A config file that cannot be
  parsed is left as it is. Set `CCS_CLAUDE_FIRSTRUN_SEED=0` to turn this off.
- **A screen the engine cannot answer is shown to you, not typed into.** These
  unnumbered menus are now recognised, and the browser shows the "Claude is waiting
  for your answer" banner for them. If the screen is still up when the wait ends, the
  message is **not** sent: the chat shows the screen and asks you to answer it in the
  engine pane, then send again.
- **Your CLI config is handled with care.** A symlinked `~/.claude.json` keeps its
  link, its permissions and owner are preserved, and if a running `claude` saves the
  file at the same moment, the studio starts over from what it saved instead of
  overwriting it.
- **A numbered list you type is not mistaken for a question.** The detector tells the
  input box from a real menu (including Claude's own AskUserQuestion menu), so a
  draft such as `1. fix tests` is never held back.
- Verified on Claude Code 2.1.288 with an empty home directory: the session opens
  straight on its input box. The real screens are kept as test fixtures captured from
  that CLI version.

## 7.18.2

### Expired sessions no longer leave their worktrees behind (#125)

Sessions older than `SESSION_TTL_DAYS` (30 by default) were deleted from the
database, and nothing else: each one's git worktree and `ccs/session-*` branch stayed
in `data/worktrees` with no session left to own it, so the folder grew for as long as
the studio ran. The chat's queued messages were also restored at every start. The
problem surfaced in a third-party Docker image, which had to prune the trees in its
own entrypoint.

- **Expiry now deletes a session exactly the way the delete button does**, through
  one shared teardown: worktree, branch, terminal pane, queued messages. The three
  places that deleted sessions had drifted apart; the single delete, for one, never
  closed the terminal pane.
- **Expiry discards nothing you would have been asked about.** It skips a session
  that is running, one with an open terminal, and one whose worktree holds
  uncommitted or unmerged work. Those stay until you delete them yourself. The Kanban
  cards of an expired chat stay on the board.
- **Worktrees leaked by earlier versions are cleaned up** at start and on every
  maintenance pass, but only trees no session, task or task group refers to, older
  than an hour, with nothing uncommitted or unmerged in them, and removed through
  `git worktree remove` without `--force`. A tree that holds work is kept and named
  in the log.
- **A review caught two more owners before release:** a task group owns its tree
  before any of its tasks carries it, and on macOS and Windows a path stored in a
  different letter case names the same folder.

## 7.18.1

### Delegate dialog: model and effort for every agent, not only Claude (#123)

The **Delegate** dialog offered Model and Effort choices for Claude Code and showed
nothing for any other agent. The dialog reads those choices from the agent's own
catalog, but the agent editor had no field to enter one, and
`POST /api/external-agents` dropped whatever the client sent — so only the built-in
`claude` entry, which ships with both catalogs, ever had them.

- **Settings → Agents has two new fields, Models and Reasoning efforts**, as
  comma-separated lists. They are what the Delegate dialog offers for the `{model}` /
  `{effort}` placeholders, and the allow-list `/api/delegate` checks a chosen value
  against. A choice appears only when the agent's command template actually contains
  that placeholder (for example `codex -m {model} {prompt}`).
- **An emptied field clears the catalog, and stays cleared.** The cleared list is
  stored as `[]`: deleting the key let the defaults merge re-seed the built-in Claude
  catalog on the very next config read.
- **An entry that looks like an option (`-c`, `--dangerously-skip-permissions`) is
  refused.** A catalog value becomes its own argv word, so it could otherwise arrive as
  a flag. Entries are trimmed, de-duplicated, capped at 64 characters and 50 per list;
  the browser applies the same rules as the server, and a test runs both on the same
  inputs.

## 7.18.0

### macOS: a signed, notarized app that updates itself (#121)

The macOS desktop app is now signed with a Developer ID certificate and notarized by
Apple, so a `.dmg` downloaded from the release page opens without a Gatekeeper
warning. With a signature in place it updates itself the way the Windows and Linux
builds already did: click **Update** in the banner, watch the download percentage, and
the app restarts on the new version. The app no longer runs `brew upgrade --cask`.

- **Apple Silicon only.** macOS 27 no longer runs on Intel, and Homebrew moved Intel to
  Tier 3 in September 2026. An Intel Mac keeps the version it already has. The minimum
  is macOS 12, which is what Electron 42 itself requires.
- **"Open in Terminal" keeps working under the hardened runtime.** The app carries the
  Apple Events entitlement; without it macOS refuses the event to Terminal and never
  asks the user.
- **An update cannot get stuck in the tray.** Squirrel.Mac closes every window before
  it quits, and the close-to-tray handler used to cancel that quit: the update stayed
  staged and the app never restarted. Caught with two signed builds on a local feed.
- **Started straight from the `.dmg` or from Downloads**, the app cannot replace itself
  and says so ("move the app to Applications") instead of offering a button that fails.
- **A failed update turns into Retry**, including a signature rejection that arrives
  after the download. A failed *check* never turns the banner into an error.
- **Homebrew stays for about a month**, only so installs from before this release,
  whose update button still runs brew, can reach it.

### macOS releases are built on the Mac, not in CI (#122)

The certificate and the notarization profile live in one Mac's keychain, so
`npm run release:mac` builds there and uploads nothing until `spctl` reports
`Notarized Developer ID` for the app and for the app inside the `.dmg`, and
`latest-mac.yml` carries the real checksums of the files going up. CI builds Windows
and Linux.

### Kanban: hand a task to an external agent (#109, #114, #116)

A card can go to one of the configured CLI agents (OpenAI Codex, Grok, opencode,
Cursor Agent and the rest) from its **Delegate** dialog, with the model and effort
picked there. The card moves to In progress and the agent gets the task together with
its chat history. The watchdog no longer evicts a task an external agent is still
working on (#114), and the dialog lists the configured agents again: since #109 it had
said "No agents configured" on every install (#116).

### Terminal

- **Esc, Tab, Ctrl and arrow keys on phones (#117).** Gboard has none of them. A row of
  seven keys under the pane sends them, and Ctrl applies to the next key typed.
- **Selected text is copied to the clipboard on mouse-up (#101).**
- **No crash on a Linux host without a display (#108).** On a server, over SSH or in
  Docker, delegating to a graphical terminal now answers with a clear error.

### Other fixes

- **The UI catches up after a reconnect or sleep (#107).** Tasks and replies that
  finished while the laptop slept or the connection dropped are there on return, and a
  task whose worker process died is recovered instead of hanging as "running".
- **The "+ Group" button on the Kanban board opens its form again (#115).**
- **Modals, dropdowns and cards fit small screens (#106, #114).**
- **The analytics dashboard is translated (#100).**

## 7.17.0

### Add project from a Git URL (#94)

The "Add project" modal required an already-existing local folder, so using a repo
you didn't have yet meant dropping to a terminal, running `git clone`, then coming
back to browse to the result. `POST /api/projects/clone` folds that into one step:
give it a URL (and optional branch) plus a parent folder browsed in the modal, and
the server clones into `<parentDir>/<repo>` and registers the project itself.

- **Transport allowlist, enforced twice.** `parseCloneUrl()` accepts only
  `http(s)://`, `ssh://`, `git://` and `user@host:path` — `ext::` (arbitrary command
  execution) and `file://` / a bare path (reads anything on disk) are refused. The
  same list rides as `GIT_ALLOW_PROTOCOL` so a redirect or submodule can't widen it.
- **Nothing user-supplied can look like a git option.** URL and target follow `--`,
  and `authorityIsSafe()` refuses an `@`-part or host starting with `-` — closing
  the CVE-2017-1000117 ssh-option-injection shape (`ssh://-oProxyCommand=...`).
- **Symlink checks happen after `realpath`.** The parent folder is re-validated
  against the allowlist post-resolution, and a dangling symlink at the target is
  caught via `lstat` before git can follow and populate it.
- **A hung clone is killed by process group**, not just its own pid — `git clone`
  spawns `git-remote-https`/`ssh`/`index-pack` as children — after a 10-minute
  timeout, and at most 2 clones run at once so this can't fill the disk.
- Shipped with a dedicated `test/git-clone.test.js` booting a real server against a
  fake `git` on `PATH`.

### tmux spawn command no longer carries the system prompt inline (#96)

A tmux command is capped at roughly 16 KB by the tmux server's own socket protocol.
The Subscription engine (persistent `claude` session over tmux) packed the whole
system prompt into that command, so a project with a large `AGENTS.md` (legally up
to 64 KB) could silently fail to ever start an interactive session — the real tmux
error, `command too long`, was discarded.

- `tmuxLaunchCommand()` now writes the full launch invocation to a small script file
  in a per-process `0700` `mkdtemp` directory and hands tmux only the ~60-byte path
  to run it, so the ARG_MAX ceiling (~1–2 MB) applies instead of tmux's own limit.
- Falls back to the old inline command if the script can't be written (read-only
  tmp), and tmux's own stderr is now piped into the `error` frame instead of
  discarded.

## 7.16.2

### Enforce MAX_TASK_WORKERS as a global concurrency limit (#90)

`MAX_TASK_WORKERS` was previously only enforced for independent tasks. Tasks carrying an assigned `session_id` — including chain members and tasks created attached to existing chats — bypassed the cap, constrained only by per-session and per-workdir locks. As a result, configuring `MAX_TASK_WORKERS=1` still allowed multiple tasks to run in parallel when multiple chains or session-bound tasks were queued.

- **Global Subprocess Cap**: Moved the concurrency check in `processQueue()` before the session branching logic. `running >= MAX_TASK_WORKERS` now serves as a strict global ceiling on active `claude` subprocesses across all task types.
- **Startup Visibility**: The resolved `taskWorkers` count is now logged in the server's startup banner (`taskWorkers: MAX_TASK_WORKERS`), making effective settings immediately verifiable and alerting operators to any fallback parsing.
- **Regression Suite**: Added `test/task-workers.test.js` (12 tests) verifying global cap behavior across independent, chain, and mixed queues, and wired it into `npm test`.

## 7.16.1

### A stop that retrying cannot fix (#86)

"Failed to authenticate: OAuth session expired and could not be refreshed" stopped
the work and said nothing about why. The visible symptom hid a worse defect: an auth
failure is not `subtype:'success'`, so all three agent loops auto-continued it. Each
retry failed instantly against the identical error, the whole `MAX_AUTO_CONTINUES`
budget emptied in seconds, and the run ended as a generic `agent_incomplete` that
named nothing. A chain task then retried twice more on top of that.

- `auth-errors.js` is the third class of "the turn stopped and it was not the agent's
  fault", alongside the two in `rate-limit-utils.js` — and the only one that never
  passes on its own. It refreshes nothing and cannot: the OAuth tokens belong to the
  `claude` CLI's own credentials store, and the refresh exchange needs client
  credentials this server has never held and must not hold. Detecting it precisely
  and refusing to retry is the fix, not a lesser version of one.
- Detection is anchored to CLI/API-internal wording, disjoint from the rate-limit
  anchors, and a clean success is never classified as an auth failure.
- A bare `/login` or `unauthorized` is deliberately not matched: the studio serves
  its own `/login` route and answers `{error:'unauthorized'}` from its own
  middleware.
- The detector runs before the success break and before the auto-continue in all
  three loops (chat, SSH, `taskWorker`); the chain retry excludes it.
- The card shows a 🔐 badge instead of a generic failure, so an auth stop reads
  differently from an ordinary one on the board.

## 7.16.0

### A Kanban card names the dials its next run will use (#84)

The board rendered one badge, `tk.sess_model`, and it was wrong twice over: blank on
a task that had never run — so a board of freshly created cards said nothing about
settings the user had just picked in the modal — and silent about a bot's model,
which OVERRIDES the session's inside the runner.

- **The card mirrors `startTask`, it does not re-derive.** Model is
  `bot.model || session.model || task.model || 'sonnet'`; effort and engine come off
  the TASK row, which is the #79 rule that those dials drive every run regardless of
  which session the task uses. A card now reads e.g. `haiku · High · Subscription`.
- **`bot_model` is joined in `getTasks`, not looked up client-side.** The board
  fetches its bot roster only when a modal opens, so `kbBots` is `[]` at first paint
  and a client lookup would render one model before the user touched anything and a
  different one afterwards. The join carries `AND b.deleted_at IS NULL` because
  `stmts.getBot` does.
- **Effort and engine render only when they are NOT the default.** `auto` effort and
  the `api` engine are what nearly every card carries; a badge on all of them is
  noise in a footer already holding the project, schedule, session and retry badges.
  An unknown effort is shown verbatim rather than dropped.
- No new i18n keys, no schema change: one additive `LEFT JOIN` and one extra column
  on an existing `SELECT`. `test/kanban-run-badges.test.js` pins the runner's own
  expression as source text, because the card and the runner live in different files.

Choosing a non-Claude **provider** per task, the other half of #84, is deliberately
not here: the Kanban worker parses `claude`'s `stream-json` for streaming, turn
budget, retry, usage-limit pause and session resume, so an external agent is a new
execution backend rather than a dropdown.

## 7.15.4

### The weak-secret gate states its residual

- **The forwarding-header test reads PRESENCE, not truthiness.** `X-Forwarded-For:`
  with an empty value is falsy and was read as absence, which is the wrong answer to
  "did a hop happen".
- **A raw TCP relay is a documented limit, not a closed hole.** `ssh -R`, `socat` or any
  port forwarder carries an internet client to the loopback listener with no HTTP
  headers, a loopback peer and no `Origin`; nothing at the HTTP layer distinguishes that
  from a local `curl`, so a SHORT secret is spendable through one. That is the ceiling
  of loopback trust in this app rather than anything this gate introduced —
  `setupCallerIsLocal()` guards account claim on a fresh install, which hands out a
  shell, on exactly the same evidence. It is now written down next to the gate and in
  CLAUDE.md instead of being implied away. A 32-char-or-longer secret is immune: it is
  guessed, not reached.

## 7.15.3

### Third pass on the task-manager secret carve-out

A second independent review found three bypasses in 7.15.2. All are closed; a
32-char-or-longer secret was never affected by any of them.

- **The Origin check reproduced the very bug it was added to fix.** It called
  `auth.isLoopbackAddress()` on an Origin HOSTNAME, and that helper tests `/^127\./`
  against a string — so `http://127.attacker.example`, a name anyone can register with
  an A record of `127.0.0.1`, satisfied it. A rebound page served from that name passes
  the cross-origin guard (its Host and Origin match) and would have spent a short
  secret. The Origin hostname is now matched as a literal.
- **`isRunning()` lags the tunnel spawn by up to 30 seconds**, and only one of the two
  start doors (HTTP, not Telegram) held a lock over that window. A weak secret is now
  revoked by a monotonic latch set before each `tunnelManager.start()`, so there is no
  window to race. Stopping the tunnel does not give it back until the process restarts.
- **A local reverse proxy needed no `TRUST_PROXY` to launder a remote request.** The
  presence of `X-Forwarded-For` / `X-Real-IP` / `Forwarded` now refuses a short secret
  outright, whatever `TRUST_PROXY` says — the same rule `setupCallerIsLocal()` already
  applied to the first-run setup gate, for the same reason.

## 7.15.2

### The task-manager secret carve-out is scoped to the posture, not the bind

7.15.1 honoured a short `CCS_TASK_MANAGER_SECRET` whenever `HOST` was loopback. An
independent review found that premise does not hold on its own, and it was right on
three counts:

- **The studio publishes its own loopback port.** `tunnel-manager.js` runs cloudflared
  against `http://localhost:PORT`, so a public tunnel started from the UI makes the
  endpoint reachable from the internet long after the boot-time decision was made. The
  check now runs PER REQUEST and refuses a short secret while a tunnel is active, or
  when `TRUST_PROXY` says something was put in front on purpose.
- **DNS rebinding reaches a loopback port from a web page.** The cross-origin guard
  compares Origin against the request's own Host, which a rebound page satisfies by
  construction. A short secret is now spendable only by a client that sends no `Origin`
  at all — a CLI, a test, the MCP child — or a loopback one, so no page can spend it.
- **`HOST` is a config string, not an address.** The bind test is now a numeric loopback
  literal; `auth.isLoopbackAddress` would have accepted `127.attacker.example` and
  `localhost`, both resolved by something outside this process.

A 32-char-or-longer secret is unaffected: none of these gates apply to it. The
loopback-honours-a-short-secret behaviour from 7.15.1 is unchanged for the case it was
added for — a developer driving the endpoint from a local test.

## 7.15.1

### The task-manager secret floor now matches the binding

- **A short `CCS_TASK_MANAGER_SECRET` is honoured on loopback again.** 7.15.0 refused
  anything under 32 characters unconditionally, which is server policy applied to a
  desktop app. Claude Code Studio binds `127.0.0.1` by default (and is forced there by
  `CCS_DESKTOP=1`), where the endpoint is reachable only by someone already executing
  code on the machine — and the product's own job is to spawn
  `claude --dangerously-skip-permissions`. So the refusal bought no security and cost a
  real workflow: a developer exporting a short secret to drive the endpoint from a test
  got a silent 401.
- **On a non-loopback `HOST` the floor still applies.** `HOST=0.0.0.0`,
  docker-compose or a homelab box behind a tunnel puts a pre-auth endpoint on an
  interface someone else can reach; there a value under 32 characters is ignored with a
  warning and the random per-process secret is used instead. Both branches warn, with
  different wording, so the operator can tell which one they got.
- The decision reads the existing `HOST_IS_LOOPBACK` (via the exported
  `auth.isLoopbackAddress`), so it cannot drift from the address the server actually
  binds. `timingSafeStrEq` on the bearer comparison is unchanged.

## 7.15.0

### Populate the Kanban board without running it (#83)

- `_ccs_task_manager.create_task` hardcoded `status: 'todo'`, so the only thing an
  agent could do to the board was START work on it. Turning an existing plan — a
  `tasks/` folder, `.planning/`, a roadmap, a checklist — into cards therefore
  launched one unattended `claude` per card at the moment of import, which is the
  opposite of an import. `status` is now optional and accepts `todo` (queued and run,
  the unchanged default), `backlog` (a card on the board, nothing runs) and `done`.
- **`done` is in the list because `- [x]` is.** Half of "preserve the status from the
  checkboxes" is items the plan already marks finished; without it an import has to
  either lie about them or run them.
- **`in_progress` is deliberately missing.** It would put a row on the board that no
  worker owns and `getTodoTasks` will never select — a card that looks live and is not.
  A run that wants work started asks for `todo` and lets the queue own it.
- **The two child budgets are separate now.** `MAX_TASK_CHILDREN_PER_RUN` (10) bounds
  runaway *execution* — a child that runs can create children of its own. A board row
  runs nothing, so counting it there is what made a ten-card import consume the run's
  entire ability to create real follow-up work. Board cards are bounded by
  `MAX_BOARD_CHILDREN_PER_RUN` (100) instead.
- A board card no longer wakes `processQueue`. The queue selects only `todo`, so an
  eighty-card import used to walk the whole queue eighty times for nothing.

### Hardening found while reviewing the above

- **A dependency parked in Backlog no longer strands its dependent in silence.**
  `processQueue`'s `depends_on` gate advances a task only when every dependency is
  `done`; a `backlog` dependency is neither `done` nor `cancelled`, so the dependent was
  skipped on every tick forever, with no log line and no notification. Waiting is still
  the correct behaviour — the card may be triaged tomorrow, and cancelling would throw
  away real work — so the fix makes the state observable: one warning and one UI notice
  per blocked task, naming how many cards are still in Backlog. The latch that keeps it
  to one notice is rebuilt from the queue on every pass rather than cleaned up at each
  exit, so a task that is cancelled, deleted or has its dependencies rewritten drops out
  on its own instead of leaking an id and silencing its own next warning. The shape was reachable
  before through the REST/Kanban door; `status` made it reachable in a single call,
  because an imported plan lands as backlog cards that already carry `depends_on`.
- **Board-card notifications are coalesced per caller.** The queue wake was guarded for
  a board row but the UI toast was not, so an eighty-card import stacked eighty
  notifications. They now collapse into one notice carrying the total.
- **A short `CCS_TASK_MANAGER_SECRET` override is refused rather than honoured.** The
  endpoint is registered before `auth.authMiddleware` and creates tasks that run
  `claude` with an arbitrary prompt, so a guessable value there is an unauthenticated
  execution primitive. Anything under 32 characters is now ignored with a warning and a
  random per-process secret is used instead. The comparison also goes through the
  existing `timingSafeStrEq` rather than `!==`. A length floor is not an entropy check
  and is not documented as one — it closes the plausible-typo case; the supported
  configuration is to leave the variable unset.
- **`list_tasks` caps at 100, not 50.** One run may write 100 board rows, and a 50-row
  answer hid the older half from the duplicate check `create_task`'s own description
  tells an agent to make first. The `limit` description in the MCP schema — the only
  statement of the cap an agent actually reads — was raised to match. The limit is now
  clamped from below as well: SQLite reads a negative `LIMIT` as unbounded, so `limit: -1`
  returned the whole table through a cap that looked like it was applied.

Not built, deliberately: the deterministic folder→board importer the issue also asked
for. The parent link exists in the data (`tasks.parent_task_id`, capped at
`MAX_CHAIN_DEPTH`) but nothing draws it — `public/kanban.html` never reads the field
and the board is columns-by-status — so the epic → subtask tree is a Kanban-UI change,
not an import feature. `POST /api/tasks` also mints a git worktree per card, so bulk
import through the REST door would be N `git worktree add` calls, and a regex over
"common markdown formats" is wrong more often than an agent reading the same files is.
The agent path covers it, and this status flag is the one thing it was missing.

## 7.14.0

### A chat remembers its turn budget and reasoning effort (#81)

- `sessions` persisted mode, agent and model but **not** `max_turns`/`effort`, so
  reopening a chat fell back to the markup's `value="50"` and effort carried over from
  whichever tab happened to be open last. Reported as "Kanban chats ignore the default"
  — incidental: a task's chat is an ordinary chat. Two columns, with the #58 defaults
  chain as the fallback when a chat stored none.
- **The stored value and the CLI flag are different things.** `effort: 'auto'` means
  "pass no `--effort`" and survives the round trip through SQLite as that literal word.
  Store the flag instead and Auto becomes indistinguishable from unset.
- **Every door that creates or copies a chat carries both dials** — new chat, fork,
  compact, JSON import, plus the two replay paths, which rebuild run options from
  scratch and were clobbering the dials the chat had just stored. Import sanitises,
  because that JSON is a file the user picks and `max_turns: 900` arrives as easily as
  a real export.
- **An empty `projects` array is not "no project".** The boot fetch is fired without
  await, so the first chat opened after a hard refresh could resolve to the GLOBAL
  defaults row even for a project-pinned chat — once per page load.

## 7.13.1

Post-release review of 7.13.0 found five defects, two of them silent.

- **A quoted placeholder corrupted the value it carried.** `--model "{model}"` with
  a model chosen produced `--model "'opus'"` — the value is shell-escaped, so
  quoting it again nests the quotes and the CLI receives a model literally named
  `'opus'`. No error, wrong model.
- **A repeated placeholder destroyed the command.** `--model={model},{model}` with
  nothing chosen left `claude,`, and the comma became part of the executable name.
  Both had one cause: a regex cannot reason about token boundaries. Substitution now
  walks whitespace-separated tokens.
- **The Kanban settings note was wrong three times over.** It tried to describe which
  dials take effect, and no dial behaves the same on both engines except `model`:
  the API run forwards turns and effort but not mode, the subscription run forwards
  mode but not turns or effort, and agent applies only when a session is first
  created. The note now states only what holds in every combination, and the matrix
  is pinned in the test suite rather than restated in prose.
- Template spacing outside the placeholder is preserved — an earlier fix squeezed all
  whitespace, which rewrites `--system "a  b"`.

## 7.13.0

### Pick the model and reasoning effort when delegating (#76)

- `{model}` and `{effort}` join `{prompt}` as placeholders in an agent's command
  template, and **each agent declares its own catalogs**. That is what makes the
  list dynamic: these are different CLIs, so a list baked into the studio would be
  wrong for most of them and stale for the rest. Renaming a model is a config edit,
  not a release.
- A select appears only when the agent declares values AND its template carries the
  matching placeholder — offering a choice the command cannot carry would be a lie.
- The flag disappears with the value: `--model {model}` with nothing chosen would
  otherwise become `--model ` and the CLI would read the prompt as the model name.
  Handled for `--model {m}`, `--model  {m}`, `--model={m}`, `-m {m}` and a bare `{m}`.
- Values are checked against the agent's catalog rather than a character set. With a
  bare `{model}` the value becomes its own argv entry, so a well-formed string could
  arrive as a **flag** — shell-escaping cannot help with that, only an allow-list can.

### A Kanban task's run settings stay editable (#79)

- Mode, agent, model, turns and effort were only shown while a NEW session was being
  configured, so they vanished the moment a task first ran — exactly when the user
  had learned enough to want to change them. They are read off the task row on every
  run (`task.max_turns`, `task.mode`, `task.effort`, `task.run_engine`), so hiding
  them hid the settings that actually drive each run.
- `model` is the exception and the form now says so: the runner resolves
  `session?.model || task.model`, so an existing session keeps its own model and a
  new one applies to the next session that task creates.

## 7.12.1

### English UI no longer shows Ukrainian (#75)

- **The static markup was the untranslated default.** The SPA shipped Ukrainian as
  the literal content of its HTML, with `data-i18n` attributes meant to replace it,
  and `setLang()` runs at the very end of the file. Anything that stopped the script
  before that — an error above it, a slow load — left every static string in
  Ukrainian while the parts rendered through `t()` were already English. That is the
  mixed-language UI in the report. 145 text nodes and 77 attributes now ship English.
- **Ten inline fallbacks read `t('key') || '<Ukrainian>'`** — a fallback that fires
  exactly when the key is missing, which is when the user is least likely to read
  that language.
- **Fallback is now English-first, per key.** `t()` resolved per LANGUAGE: a key
  missing from a *known* language rendered the raw key (`proj.empty`) into the UI.
  Both `t()` and `setLang()` now go language → English → key.
- `i18n-completeness` gains the check that would have caught this — no Cyrillic text
  nodes, UI attributes or inline fallbacks outside the dictionaries. No dictionary
  check could see it: every key was present in all five languages.

## 7.12.0

Worktree isolation reaches every door that creates a unit of work, and a worktree
is no longer removed while something still lives in it.

### Every creator is isolated, or deliberately is not

- **Telegram was invisible to isolation.** It creates sessions and tasks with direct
  SQL, so a Telegram chat wrote into the project root while a browser chat in the
  same project wrote into its own worktree — and the browser's merge landed on top
  of Telegram's uncommitted work. Nine creators now isolate, including three in the
  forum module that reach the database through shared prepared statements.
- **Chains: all four doors.** REST, MCP `create_chain`, and both dispatch paths mint
  through one helper, so a project can no longer hold isolated and unisolated chains
  side by side. A chain shares ONE worktree across its members and merges once, when
  the last member finishes; a recurring chain gets a fresh tree per cycle.
- **Three sites that CONTINUE work inherit rather than mint.** A compact, the sidecar
  session a task runs under, and a JSON import were each dropping the metadata that
  says which tree they belong to — so they read as unisolated while living inside an
  isolated tree, and the file browser answered 403 for them.

### A worktree is not removed while a unit still lives in it

- Four removal sites are now guarded: the post-merge cleanup, task delete, session
  delete and bulk delete. Previously each of them could delete the tree a live
  session was still working in, and `force: true` reported nothing when it did.
- **A failed commit stops the merge and the removal.** The chain merge swallowed a
  `commitAll` failure, so the merge carried only what was already committed and the
  removal deleted the rest — data loss on a path where nothing had gone wrong.
- The in-use check fails SAFE: an error keeps the tree. A stale worktree is
  recoverable; a deleted live one is not.
- A recurring chain no longer re-arms over a conflict, which would abandon a branch
  whose commits are real work.

### Fixed along the way

- Chain members stayed visible under their own project: the chain listing resolves a
  project with `COALESCE(git_root, workdir)` the way the task listing already did.
- An isolated parent no longer gets 403 on the result of the task it just created —
  `get_task_result` and `cancel_task` compared a raw workdir.
- The WS dispatch door degrades to the project root only when the host has no git;
  every other failure is reported instead of silently creating an unisolated chain.

### Known limit

A chain whose member is cancelled or fails never reaches "all done", so its tree and
branch persist and its recurrence does not re-arm. The work is committed on the
branch — this is a leak and a stalled schedule, not lost work — and it needs a
terminal-state policy rather than a patch.

## 7.11.0

Desktop builds get their MCP helpers back — every `_ccs_*` tool was silently
missing from every desktop turn in 7.10.0 — and worktree isolation ships, giving
each session and task its own git worktree and branch.

### Desktop: every `_ccs_*` MCP helper was missing (affects 7.10.0)

- In an Electron build the helper scripts resolve inside `app.asar`, which cannot
  be read as a directory, so `ask_user`, `notify_user`, `set_ui_state` and
  `check_user_messages` failed to spawn — **silently**, on every desktop turn.
  `helperPath()` redirects to the `app.asar.unpacked` copy that electron-builder
  already writes. A no-op in web and Docker mode, where no path contains
  `app.asar`. Anything a helper `require`s has to be unpacked too, or it fails one
  level deeper.

### Worktree isolation

- Each session and task gets its own git worktree and branch, so two units of
  work in one project no longer share a working copy. New endpoints:
  `/api/sessions/:id/git-status`, `/git-commit`, `/git-merge`.
- **It bootstraps on a machine with no git identity.** `git` only invents a
  `user@host` author when the hostname allows it; a container or a CI runner
  refuses with *"Author identity unknown"*, and because the bootstrap runs inside
  `POST /api/tasks` that failure took the whole request down with it. The project's
  own Docker image is such a machine. A fallback author is supplied — and only
  when there is nothing to override, so a commit in your own project stays yours.
  This covers `commitAll()` and the `--no-ff` merge as well, both of which write
  commits, and treats an explicitly empty `user.email` as absent rather than as an
  identity.
- Four defects found in review before release: the chat started a new session on
  the second message (the reuse check compared the worktree path instead of the
  project root, losing history and `--resume`); the file browser answered 403 for
  an isolated session, which also unset the project highlight, its bots and its
  chat defaults; a fork pointed two conversations at one directory and one branch;
  and MCP `create_task` / `create_chain` handed the caller's own worktree down to
  the child.
- **Known limit:** isolation reaches the chat, `POST /api/tasks`,
  `POST /api/sessions` and fork. Telegram, the scheduler, the chain runner and the
  MCP creators still create rows without a worktree, so a project can hold both
  isolated and non-isolated units at once.
- A worktree failure now logs its reason, including git's own stderr, before it
  propagates — the absence of that is what made the first attempt at this feature
  look like an unknown regression.

## 7.10.0

A turn that walked away from a background job now finishes the work instead of
printing "Done" over it; a terminal pane that loses its socket reconnects when you
touch it instead of staying dead until a page reload; and an `error_max_turns` that
did not come from this chat's budget is named as such rather than sending the user to
the wrong dial. Plus a split tmux window that is composited rather than cropped, a
paste button that stopped pasting twice, corrected toolbar tooltips, an Electron
popup that no longer escapes the window-open policy.

### A turn that strands a background task is not a finished turn

- **The gap: `subtype:'success'` is the one rung the auto-continue ladder does not
  cover.** A run that started something with `run_in_background` and then ended its
  turn saying it would wait and continue reports a clean `end_turn`. Nothing resumes
  a headless `claude -p` — the process exits and takes the background shell with it —
  so the chat printed `✅ Done` over work that had not happened, and the promised
  continuation could never arrive.
- **Detection is structural, never textual.** A `Bash` call carrying
  `run_in_background` is the same JSON on every install; user-facing prose is written
  in the UI language, so a regex over English phrases like "I'll check back" is dead
  on a French or Ukrainian one. The flag is read off a parsed object, so a foreground
  `grep '"run_in_background": true'` is not mistaken for a launch.
- **The debt is incremental and counted across the whole turn.** An agent that starts a
  background job and collects it inside the same turn — exactly what the new
  system-prompt rule asks for — is not charged a rescue run. The harvest side matches a
  `Read`/`View` of the `tasks/<id>.output` file the CLI actually writes, not just a
  `BashOutput` call: measured on 2.1.231, `BashOutput` is never called. A harvest pays
  down only a debt that already exists, once per shell id — so reading a leftover log
  from an earlier turn cannot pay for a launch that comes afterwards, and polling one
  job twice cannot cancel a second job that really was abandoned.
- **One harvest run, and an honest ending if it is not enough.** When even the rescue
  run walks away, the turn says how many tasks were left running, as a real `---` status
  line so the SPA does not stamp its own "Done" badge over the warning.
- **The system prompt states the constraint up front** — collect a background job's
  result inside the same turn, because there is no later moment in which to get it.
  The rescue is the second line of defence, not the first.
- **Kanban/scheduled tasks, multi-agent members and bots get that instruction too**,
  each through the channel that actually reaches it. `--system-prompt` is dropped
  whenever there is a session to resume, and is absent entirely for a task with no bot —
  so for a multi-agent worker, a bot with a live session, and every Kanban task, the
  instruction rides the user turn instead. An unattended task that walks away from a
  background job is the worst version of this bug — nobody is reading that chat to
  notice. Riding the user turn also covers a Kanban task on the `subscription` engine
  for free: it passes no system prompt at all, but its prompt is typed into the tmux
  pane like any other.
- **Known limit:** a process backgrounded with shell syntax (`cmd &`, `nohup`) inside a
  foreground `Bash` call is not detected — separating that from `a && b` and `2>&1`
  needs a shell parser. The system-prompt rule covers it in words.

### An `error_max_turns` that is not ours says so (#67 follow-up)

- **"Raise Max turns" is wrong advice when that is not the cap being hit.** Measured
  against CLI 2.1.231, a run capped at N reports `num_turns === N + 1`, so a genuine
  exhaustion lands AT the cap. A stop at 3 turns against a 50-turn dial is a limit
  imposed somewhere else — a different CLI version, a `settings.json`, a hook on the
  machine the agent runs on — and the message now says that instead, on the FIRST
  retry notice rather than only after all three are spent.
- **The remote auto-continue notice names the budget and what was spent.** The local
  CLI loop has done this since it was written; the SSH one said only "resuming on
  remote", which is why diagnosing the report needed a round trip.
- **The SSH auto-continue path logs.** It previously logged nothing at all, on either
  the max-turns or the non-success branch.

### A terminal pane that loses its socket now reconnects when you touch it

- **Typing into a dead pane was a silent drain.** `term.onData` guarded on
  `readyState === 1` and did nothing else, so every keystroke vanished with no
  reconnect and no sign anything was wrong. xterm renders locally, so the pane looked
  alive — that is the "terminal freezes until I reload the browser" report.
- **Paste and the send line named the problem and did nothing about it.** Both toasted
  "Terminal is not connected" and returned, on the two controls that exist precisely
  because a pane has gone unresponsive. All three paths now revive the socket and
  carry the frame through, so the first thing you type is not the thing that is lost.
- **A terminal socket failure used to leave no trace.** `ws.onclose` took no argument
  (the close code was discarded) and there was no `onerror` at all. Both exist now, so
  the next occurrence says whether it was an abnormal close, an oversized frame or a
  server error instead of looking identical to every other cause.

Note: this fixes what the UI does about a dropped terminal socket. What drops it in
the first place is not yet identified — the close code added here is what will name it.


### A split tmux window is composited, not cropped

- Claude Code's agent-teams splits whatever tmux window it runs in, one pane per
  teammate. Measured on a live session: a 155x39 window with the user's own `claude`
  squeezed into 46x38 on the left and four teammates stacked 108x9 down the right —
  and the viewer showed the 46-column strip and nothing else. The window is now
  composited whole.

### The ›_ paste button no longer pastes again on every Enter

- Click ›_ beside a saved command or skill, press Enter to submit, and the same text
  was pasted a second time — and a third. The button kept focus, so Enter kept
  re-triggering it; it only stopped once focus moved elsewhere.

### Terminal tooltips, and three of them were wrong

- The mode, agent and model toolbar buttons and the max-turns input gained tooltips,
  following the pattern the Room button already used.
- `turns.tip` claimed Claude "stops automatically" at the limit. It does not: it
  auto-continues up to three more times before surfacing an incomplete-run notice, so
  real usage can reach roughly four times the number shown. Corrected in all five
  locales, along with two other inaccurate tips.

### A popup window no longer escapes the window-open policy

- `setWindowOpenHandler` was applied only to the top-level Electron window, so a
  same-origin link opened inside a popup fell back to Electron's allow-anything
  default instead of the app's own same-origin/external policy. The policy is now
  re-attached to every window it creates.
- Kanban: a stale response from a previously opened task could be appended to
  whatever modal happened to be open by the time it arrived.

### Bot bubbles no longer flicker on reload

- A full browser reload mid bot-turn lost `streaming.agent` (in-memory only), so the
  next live chunk looked like a genuinely new speaker and opened a second bubble.

### Room mode and the mid-turn bot hand-off are documented

- Both shipped as user-facing features with no mention anywhere in the README. Added
  in all three translations (EN/RU/UA).

## 7.9.0

A remote chat can no longer get stuck for good, a broken local Claude CLI install
is caught before a chat send fails on it, and two small Telegram gaps are closed.

### A remote SSH chat must never become permanently unusable (#67)

- **Root cause: a missed termination, not the auto-continue budget.**
  `runSshSingle()` awaits a promise that only resolves from `onDone`, and four paths
  in `ClaudeSSH.send()` could end a run without ever reaching it — a socket closing
  with no error and no channel open (an idle-timeout drop), the idle watchdog and
  hard cap calling `conn.end()` alone, an abort arriving before `conn.exec`, and
  `conn.on('error')` double-firing `onDone`. A pending await keeps the session's
  `activeTasks` entry alive forever, and the 15s orphan sweeper explicitly skips any
  session that has one — so the chat refused every new message **and** "Restart
  Session" answered "Task is still running." No way out but a server restart.
- **Every ending now goes through one `finish()`,** and the abort listener is
  registered at `send()` entry instead of inside the exec callback.
- **Restart Session is now a recovery action, not a refusal.** It aborts the live
  turn, waits up to 5s for that turn's own cleanup to release the session, and
  reaps it as a backstop if the run is wedged below the abort signal — then starts
  fresh with the chat's history replayed.

### See a broken local Claude CLI before it breaks a chat

- **`/api/version` now reports `{ available, authenticated }`** for the local
  `claude` binary — the same capability-check pattern already used for tmux and
  SSH. Without it, a missing or broken local install was only discovered when a
  chat's `spawn()` failed mid-turn.
- **The UI shows a persistent warning** the moment the check comes back negative,
  translated in every locale, instead of surfacing the problem as a failed send.

### Telegram: two gaps closed

- **`/cancel` now works.** It was advertised in the bot's own command menu but had
  no handler in the private-chat switch, so it silently fell through to "unknown
  command." It now clears pending attachments and returns to the dialog overview.
- **A project added after the initial `/connect` sweep now gets its forum topic
  immediately**, instead of only on the next session activity that happened to
  reference its workdir.

## 7.8.0

The editor you actually use is one click away, the composer stops moving under the
cursor, and a terminal pane you can no longer type into has two ways back.

### Open the workspace in VS Code

- **One button, local or remote.** A project row and the file viewer now hand the
  workspace to your desktop editor. A remote SSH project opens through **VS Code
  Remote-SSH**, already at the right path — no reconnecting by hand, no hunting for
  the folder.

- **It opens on the machine you are sitting at.** The studio launches the editor
  itself when it can find a `code` binary on the host; when it cannot — inside
  Docker, on a headless server, on Windows — it hands your browser a `vscode://`
  link instead, and the desktop handler takes it from there. One rule, no
  platform-sniffing, and it lands correctly whether the studio runs on your laptop
  or three time zones away.

- **Not only VS Code.** Insiders, VSCodium, Cursor and Windsurf are selectable in
  Settings → *UI*. All four are VS Code forks, so the remote-SSH link means the same
  thing in each; only the scheme and the binary change.

- **A remote workspace on a non-standard port carries it.** Omitting the port would
  not be the cautious choice — the connection would simply be attempted against 22
  and fail.

- **Refusals say what is wrong.** A remote project recorded with a `~/project`
  workdir cannot be expressed as a URI (Remote-SSH would look for a directory
  literally named `~`), so it is refused by name rather than opening the wrong
  folder. Per-file opening stays local-only on purpose: VS Code's own URL handler
  opens a remote *file* link as a folder, so the button comes off rather than doing
  the wrong thing — the project row still opens the remote workspace.

### The composer stopped moving under the cursor

Four defects reported against the shipped build, none of them a regression: each was
work that never reached a commit. Two of them are the composer, two the terminal pane.

- **The interrupt pill no longer shoves the placeholder.** It sat upstream of the
  textarea in a flex row, so every earlier sibling owned the text's left edge: the
  moment a turn started, the hint jumped ~70px to the right and the narrower box
  re-wrapped it. The pill now lives downstream of the textarea, where it appears and
  disappears without moving a glyph.

- **One place computes the composer's height.** The formula was already right; it
  simply ran from one function. Boot (the markup ships `rows="1"`), a language switch
  (a longer translation wraps differently), a sidebar toggle, a window resize and the
  pill entering the row all changed the wrap without re-measuring, which is what left
  the second line of the hint clipped. `autosizeInput()` now owns the cap and is
  called from all seven paths.

An adversarial review of the diff (an independent non-Claude reviewer, run before the
merge) turned up four more, all fixed here: the composer was measured at the *start* of
the 250ms sidebar animation, a superseded socket's `close` event could mark a working
terminal "disconnected", a bare Return — the one key you most need at a `[Y/n]` prompt —
was the one key the send line refused to send, and a draft left in that line followed the
user to whichever terminal they opened next.

### Terminal sessions

- **A pane no longer goes deaf until you switch tabs and back.** xterm routes
  keystrokes through a hidden textarea; a reconnect swapped the socket but left focus
  wherever it had drifted, so the pane looked live and swallowed every key. The tab
  switch "fixed" it only because `showTerminalView()` ends on `term.focus()`. A
  reconnect and a click on the pane now do the same -- and a click is ignored while a
  selection is being dragged out.

- **A reconnect button in the terminal header.** Every automatic path is conditional:
  the visibility handler and the tab switch only act on a socket that already reports
  closing, and `onclose` only fires if a close event ever arrives. A socket whose TCP
  path died without a FIN reports OPEN on both ends -- the server heartbeat kills those
  within ~60s, but that is a timeout, not an answer to "it is stuck now".

- **A send line under the pane.** The composer is `display: none` in terminal mode, so
  the only way to send a line to a terminal session was to type into the pane -- exactly
  what a stale socket takes away. The new input writes the same `{type:'input'}` frame
  the pane writes, so it works on an agent tab and on the subscription engine's pane,
  where it is how a blocking permission prompt gets answered. It refuses to send on a
  socket that is not OPEN rather than dropping the line silently.

## 7.7.0

Three things that were true only in one place become true everywhere: the file
browser now works on remote projects, a remote run finds the same `node` an
interactive shell would, and the dials a new chat opens on are yours to set.

### New-chat defaults

- **Five dials, set once.** Mode, agent mode, model, thinking effort and turn
  budget now have a configured default instead of a literal buried in the markup.
  Settings owns the global half; a project can override any subset of the five.
  The chain is **project override → global default → built-in**, every row shows
  which of the three answered, and each has a one-click Reset.

- **A project stores only the dials it pinned.** Storing all five instead would
  freeze each project at whatever the global happened to be the day it was
  created — the opposite of what a default is for. Pin the model, change the
  global turn budget next month, and the project follows.

- **The chain reaches the server, not just the toolbar.** Both doors to a new
  interactive chat — the WebSocket `chat` frame and `POST /api/sessions` — used
  to carry their own literal set (`sonnet` / `auto` / `single` / 30 turns). An
  API client or a browser running a cached older build therefore created chats on
  values nobody had configured, while the toolbar on screen showed the resolved
  ones. Both now resolve the same chain, and the resolved row is computed before
  the session is inserted so the stored row and the run cannot disagree.

- **Telegram and the scheduler deliberately do not inherit it.** They keep their
  own 30-turn budget, now under a name (`UNATTENDED_MAX_TURNS`) rather than
  copy-pasted at eleven call sites. A scheduled job that silently inherited
  someone's `turns: 200` would spend a budget nobody was watching, and every
  existing install would have jumped from 30 to 50 on upgrade without being
  asked. Per-channel budgets, if they are ever wanted, belong in their own
  setting — not in the dials that describe a chat window.

- **An empty turn-budget box no longer means 30.** The value the browser actually
  put on the wire fell back to a literal that matched neither the box's own
  placeholder nor the server's built-in. It now falls back to your configured
  default.

### Remote projects get a file browser

- **List a directory, open a file — over SSH.** The file tree, the file viewer
  and `@`-mention search work on remote projects, which previously answered
  "file browser not available". That refusal was correct while there was no
  remote read path: the browser reads the local disk, so pointing it at
  `/home/user/project` from a Windows client resolved to `C:\home\user\project`.

- **Read-only by design.** Download, share, copy-image and image/PDF preview stay
  hidden for a remote file rather than failing under your finger, and come back
  the moment you open a local one.

- **Caps are announced, never silent.** Listings stop at 2000 entries and files
  at 2 MB, both enforced on the remote host — an 8 GB log never crosses the link
  — and both stated in the UI instead of quietly truncating.

- **Three guard layers, none of them the local one.** Paths resolve with POSIX
  semantics whatever this server runs on; the remote script re-checks containment
  against the physical path (`pwd -P`), because a symlink inside the project
  satisfies a textual check by construction; and every row whose path escapes the
  base the remote echoed back is dropped. A symlink whose final component is a
  file is refused rather than followed. Filenames are attacker-controlled in the
  way that matters — a repo you cloned can contain one with a newline in it — so
  every control line is framed by a per-request random nonce.

### Remote runs find the tools that are actually installed

- **`bash -lc` is a login shell, not an interactive one.** Every version manager
  — mise, asdf, nvm, pyenv, rbenv, nodenv, fnm, sdkman — publishes its binaries
  from `~/.bashrc`, and the stock Debian/Ubuntu `~/.bashrc` returns immediately
  when not interactive. The symptom was a SessionEnd hook dying with
  `node: not found` on a host where `which node` answers instantly. Remote runs
  now build the PATH those managers would have set, after the `cd` rather than
  before it, since mise and asdf pin a version per directory.

- **It cannot take the run down with it.** The prelude is chain-safe: the caller
  joins it to the `claude` invocation with `&&`, so it never ends on a failed
  test, and a user's own `$CCS_REMOTE_INIT` runs under `eval` so a syntax error
  there stays a runtime failure instead of a parse error that swallows everything
  behind it. It sources no rc file — that output is a stream-json pipe, and one
  MOTD banner derails the parse.

- **The Test button reports it.** A connection test runs the same prelude and
  says whether `node` and `claude` resolve, so a broken PATH shows up on the host
  form instead of surfacing mid-turn as a hook failure that names the wrong
  problem.

### Fixes

- The MCP task manager offered `haiku` / `sonnet` / `opus` in its model enum, so
  an agent creating a task could not pick **Fable** — the fourth model the UI has
  exposed since 7.4.

## 7.6.0

Bots stop being a web-only feature, and gain a mode where several of them talk to
each other. Plus four fixes to paths where a message could vanish without a trace.

### Bots reach Telegram

- **`/bots` lists the project's roster**, with each `@@handle`, model and description.
  Mentions from Telegram had worked for a while — the parser, the dispatch and the
  per-bot sessions are the same ones the web chat uses — but nothing ever said WHICH
  handles exist, so on a phone the feature was invisible unless you already knew a
  handle by heart. Works in a direct chat and in a Forum project topic.

- **A Forum topic can belong to one bot.** Everything typed there goes to that bot;
  the handle stops being retyped on every message. It is not a second execution path —
  the topic prefixes `@@handle` and hands the message to the ordinary project flow, so
  the same parser and dispatch serve both. Commands, media, and text already naming
  that bot are left alone.

- **A bot-owned task reports into that bot's own topic.** Assigning a task to a bot
  has been possible from the Kanban and Schedule editors for a while, and the task
  already ran under that bot's prompt and model — but its result went to the shared
  Activity topic like everyone else's, so a bot's routine work was indistinguishable
  from anything else running. Failures are routed the same way, deliberately: someone
  watching a bot's topic is watching that bot, and a silent failure there is worse
  than a noisy one.

### A room of bots

- **New `conversation` agent mode.** Two to six of the project's bots take SERIAL
  turns on one message, for at most three rounds or ten messages, then the room closes
  with a single artifact. A bot with nothing to add replies `PASS`; a bot that needs a
  human decision writes `@user` and the room stops there.

  Three invariants hold it together. The room is the ONLY dispatcher — `message_bot`
  is deliberately not available inside it, because two dispatchers would give one bot
  two owners in one turn. It is serial and never parallel, since two bots writing at
  once interleave into a transcript nobody can follow. And it never nests inside a
  multi-agent wave: it is a leaf that emits one artifact.

  Not yet built: a DAG node that consumes that artifact.

### Messages that used to vanish

- **A hand-off written after a turn ended is no longer lost.** `message_bot` refuses
  once the turn owning the session is over, so a peer named late was discarded outright
  along with the task text the calling bot had already written. Those now wait in the
  recipient's inbox and are delivered on its next run in the same conversation —
  scoped to that conversation, never global, or a letter from one project would arrive
  inside another. It is not a live interrupt: nothing touches a running engine.

- **Mid-task clarifications reach the subscription (tmux) engine.** A clarification
  typed into a working chat has to survive a path with no return channel — queue,
  drain, tmux paste, Enter, the agent's TUI — and every failure along it was invisible:
  the message simply disappeared and its row was marked delivered anyway. The paste is
  now gated on the pane actually listening, a failed paste is re-queued instead of
  being marked delivered, and whatever is still queued when a turn ends runs as a
  follow-up turn rather than being discarded with its attachments. The same now holds
  on the task path, bounded by `CCS_MAX_CLARIFY_TURNS` (default 3), and on the
  Telegram path, which had the original defect intact: it retired a clarification
  the instant it was picked up off the queue, so a paste that never landed left the
  sender looking at a delivered badge on text the agent had not seen.

- **A file attached to a clarification survives the follow-up turn.** Only IMAGES are
  stored with a body; a text or binary attachment is kept as a path. The turn that
  re-sends an undelivered clarification builds its content blocks from that body and
  never from the path, so every non-image attachment arrived empty and was dropped
  without an error or a log line. The body is now read back before the hand-off — on
  the Telegram path as it already was on the web one. An SSH entry is still passed as
  host and key path only: it carries a credential, and that block is written to the
  transcript on disk.

- **Terminal and chat WebSockets are heartbeated.** Without an active ping/pong a
  connection whose TCP path died silently — proxy idle timeout, laptop sleep, NAT drop
  — sits "open" on both ends forever. No close event fires, so the socket just freezes
  with nothing telling the client to reconnect.

### Delegate on a remote SSH project (#55)

Delegate now **refuses** a remote project with an explanation naming the host, instead
of starting an external agent in the wrong place. Delegation is local-only in every
step: it creates `.crosswork` on the machine running the studio, writes `CONTEXT.md`
there, and opens a local terminal. Given a remote workdir all three targeted the wrong
host — and on Windows, Node resolves a POSIX-absolute path against the current drive,
so the agent started in `C:\home\user\project`. Same class as #53.

This does not close #55. Full remote delegation is accepted and planned; it needs
remote writes, a remote poll loop, and somewhere for the agent's terminal to live.

### Also

- `bot_id` is validated on both task endpoints. It decides whose prompt and model a
  task runs under, and an unchecked value cost a whole run before surfacing as "task
  bot not found" in a log nobody watches.
- The Activity panel shows which bots are taking part in a live chat, a running task
  and a QUEUED one — the last being where you find out a recurring routine exists, and
  whose it is, before it runs.
- A bot's spawned subtask keeps its owner. Every other field was inherited from the
  caller; `bot_id` alone was hardcoded null, so a bot's own subtask ran as a nameless
  agent with none of its prompt or model.
- The `/` command popup clamps each preview to two lines. A command's prompt can run to
  thousands of characters, and one entry unrolled over the whole list.
- `AGENTS.md` is read when a project has no `CLAUDE.md`. The `claude` CLI discovers only
  the latter, so a project standardised on `AGENTS.md` ran with none of its conventions,
  silently. Precedence is exclusive — when a `CLAUDE.md` exists the other is not read at
  all — and the instruction-file editor opens whichever one the run actually uses.

## 7.5.4

**Tasks now run on remote SSH projects** (#53). `runSshSingle()` was reachable from the
chat and Telegram paths only, so a task on a remote project fell through to the local
CLI with a working directory that lives on another machine — on Windows, Node resolves
a POSIX-absolute cwd against the current drive and the agent started in `C:\home\...`.
That is the whole of the reporter's original symptom: a run sent to the wrong machine,
not a path mangled by one function.

`ClaudeSSH` exposes the same `send()` surface as `ClaudeCLI`, so the task loop is
unchanged. One entry point covers everything: `startTask()` is called only from
`processQueue()`, which drives the Kanban board, scheduled tasks, recurring tasks and
chains alike.

Three things do not cross the wire, and each degrades rather than breaks:

- `mcpServers` — the remote `claude` uses whatever MCP config it has of its own;
- the interrupt hook, whose callback is `127.0.0.1` and unreachable from the remote
  host, so a mid-run clarification arrives after the turn instead of during it. The SSH
  **chat** path has always had this same limitation;
- `worker_pid` — there is no local process to record, so restart-recovery cannot reap an
  orphan. The abort controller still stops the run in-process.

7.5.2's blanket refusal of such tasks is removed; it was a stopgap to stop the studio
running an agent in the wrong tree, and is no longer needed.


## 7.5.3

Four fixes, each proved by reverting it and watching a new test fail.

- **A session sometimes failed to finish restoring, and the composer was left
  unusable.** One cause, two symptoms. Function declarations hoist only within their
  own `<script>` block; `isEnginePaneId()` lived in the terminal block at the bottom of
  the file while `loadSess()` — which calls it on every session open — is reached from
  `ws.onopen`. A WebSocket opens in milliseconds; parsing several thousand more lines
  does not. Losing that race threw `ReferenceError: isEnginePaneId is not defined` and
  aborted `loadSess` mid-way, which also left the composer at `height: 0px` so its
  placeholder rendered a line below the box until the first keystroke.
- **The cursor landed a line low after switching projects.** Switching re-attaches, and
  every re-attach repaints from a `capture-pane` snapshot — which emits every row
  terminated by a newline, including the last. One newline too many pushed the cursor
  past the final row and scrolled the view. The snapshot also carried no cursor
  information at all; it now ends with an explicit CUP built from tmux's own
  `#{cursor_y}`/`#{cursor_x}`.
- **A split terminal still looked collapsed.** 7.5.0 stopped the real corruption — a
  control client receives output for every pane, so a split window had several TUIs
  writing into one buffer — but the visible symptom survived, because the font helper
  clamped with `Math.min(base, …)` and could only ever shrink. Right for the engine
  pane, which is spawned at 220 columns; useless for a pane measured live at 41 columns
  beside five agent-team panes. Growth is now opt-in per caller and bounded.
- **A task on a remote SSH project is refused instead of run locally.** `runSshSingle()`
  is wired into the chat and Telegram paths only; the task runner has no SSH branch, so
  it spawned the local agent with a path that lives on another machine. Deliberately a
  refusal, not an implementation: `ClaudeSSH` supports neither `mcpServers` nor
  `extraEnv`/`extraSettings`, all of which that loop passes.


## 7.5.2

Follow-up to #53. The 7.5.0 fix stopped the *guard* from mangling a remote workdir;
it did not stop a run from being routed **locally** with that workdir, which is the
same `C:` prefix arriving by a different road — and by making the guard accept the
path, 7.5.0 turned a loud refusal into a quieter misroute.

- **One lookup for "is this workdir a remote project".** It was written out three
  times with exact string equality — the workdir guard, the chat router and the
  Telegram router — and all three had to agree or a run the guard accepted could
  still be sent to the local CLI. A trailing slash is now normalised away, since it
  is the one difference a UI can introduce without the user ever seeing it.
- **A POSIX-absolute cwd is refused on Windows.** Node resolves such a cwd against
  the current drive, so `/home/user/project` starts the child process in
  `C:\home\user\project` — a directory unrelated to the user's project, silently.
  The router decides local vs SSH; this is the backstop for when it gets that wrong,
  because failing loudly beats running an agent in the wrong tree.


## 7.5.1

- **The updater no longer offers an update it cannot install.** `brew` owns
  `/Applications` and nothing else, so a build running from anywhere else — a
  `dist-desktop/` artefact left by `npm run dist`, an .app copied to Downloads —
  could never be upgraded by `brew upgrade --cask`. It read the tap cask, offered the
  newer version, ran brew (which correctly upgraded the bundle in `/Applications`),
  relaunched *itself* at its own old version, saw the cask was newer again, and
  repeated. Observed as a 7.1.1 build offering 7.5.0 on a loop while `/Applications`
  was already 7.5.0 and `update.log` showed a single clean `OK 7.4.0 -> 7.5.0`.
  Such a build is now reported as unmanaged instead of being sent round the loop.


## 7.5.0

A verification release. A static audit of the chat, agent-data-flow and
agent-control subsystems was checked claim by claim against the code; four of its
findings did not survive, and six defects it never mentioned did. An adversarial
two-model review of the resulting commit then found five more. Every fix below
was proved by reverting it and watching a new test fail.

53 test files, 1535 assertions.

### Fixed — data loss and wrong results

- **A dispatched plan lost its dependencies.** `depends_on` was stripped from the
  `agent_plan` payload, and the "Kanban" button echoes that exact payload back.
  Every planned chain dispatched as independent tasks running concurrently: a plan
  of "migrate the schema, then backfill it" ran both at once.
- **A failed agent's warning never reached the agent that depended on it.** The
  "did not finish" notice was appended to text that dependents read through a
  2000-character head. Any agent over that cap handed downstream truncated work
  with no sign it was truncated, and the summary reported success.
- **A Kanban task and a chat could hold one session at once** — two
  `claude --resume <same id>` appending to one transcript, or two pastes into one
  tmux pane. Task liveness lives only in the database, which the session gate did
  not consult. Neither did the queue-dequeue path.
- **Remote SSH sessions were unusable from Windows** (#53). A remote workdir went
  through the local path module: `path.resolve('/home/user/project')` prepends the
  drive, so the guard saw `C:\home\user\project`, refused every remote session, and
  the mangled path reached the remote shell as `cd C:/home/user/project`.
- **A remote stream that closed mid-line wrote raw JSON into the chat history**, and
  a buffer overflow discarded the completed events queued in front of the oversized
  line. Both guards existed in the local CLI path and had never been ported.

### Fixed — the terminal

- **A split window no longer collapses into a strip.** A tmux control client receives
  output for *every* pane in its session; the bridge stripped the pane id and merged
  them all into one browser terminal. Once Claude Code's agent-teams split the window,
  four TUIs were writing into one screen buffer, each addressing its own pane's
  coordinates. A viewer is now pinned to the pane it opened — splitting makes the new
  pane active, so following the active pane would have moved the user onto a teammate —
  and the browser is told the pane geometry so it scales its font instead of proposing
  a resize tmux must refuse.

### Fixed — the renderer

- **Any output containing raw control bytes killed the whole message list.** A `cat` of
  a binary file or a hexdump in a tool result could forge the renderer's internal
  placeholder token, throwing an uncaught `TypeError` out of `renderMd`; every call
  site is a bare `innerHTML = renderMd(...)`, so the history loop aborted.
- **A 168 KB pipe-heavy line froze the UI for 7.4 seconds**, re-run every 100 ms while
  the message streamed. An unanchored nested quantifier was quadratic. Now 29 ms.
  Note the trade: an inline table header of 41+ columns is no longer split out of its
  sentence.
- **Two tables separated by a blank line merged into one**, rendering the second one's
  header and separator as data cells; and `\|` — the ordinary way to write `string \| null`
  in a docs table — tore the cell in two.

### Changed

- Multi-agent plans are capped (`MULTI_AGENT_MAX_PLAN`, default 8) and waves run through
  a semaphore (`MULTI_AGENT_CONCURRENCY`, default 3). Previously a 20-agent plan spawned
  20 concurrent `claude` subprocesses. Plans are sanitised on both the chat and dispatch
  paths: duplicate ids are dropped (they masked self-cycles), and self- and ghost
  dependencies are removed rather than stalling the entire plan as "circular".
- `dispatch_plan` uses the same scheduler as the chat path. Its private cycle check
  disagreed on exactly one input — a dependency naming an id not in the plan — letting
  through a plan the chat path refuses.
- A subscription turn arms its transcript cursor *before* the turn, so a crash on a
  session's first subscription turn is recoverable instead of silently discarded.
- Shutdown aborts Kanban workers and waits out the SIGTERM→SIGKILL escalation instead
  of exiting into it.
- `taskkill` moves off `execSync` (from #52; the other two hunks in that PR were declined —
  the hash is hex by construction and stripping it invites collisions in a file holding
  secrets, and replacing `path.join` with concatenation loses normalisation).

### Not fixed, on purpose

The audit also reported that a crash mid-turn loses streamed text, and that the
interactive engine's MCP config write is unsafe. Neither reproduced: `partial_text` is
written every five chunks and rendered with an "interrupted" badge, and the config
filename is a content hash containing per-process secrets, which makes a stale or
squatted file impossible.

Seeing every agent-team pane at once — rather than the one you opened — remains open.
