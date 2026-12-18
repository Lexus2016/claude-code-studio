// claude-interactive.js — tmux-driven interactive Claude engine ("subscription" / Max).
//
// Instead of headless `claude -p` (which bills separate Agent SDK credits), this module
// keeps a PERSISTENT interactive Claude Code TUI session alive inside a detached tmux
// session (one per studio session) and exchanges messages with it via tmux buffers,
// reading replies from the session transcript at ~/.claude/projects/<encoded-cwd>/<cid>.jsonl.
// Interactive sessions run on the Claude Max subscription.
//
// Engine capabilities / behavior:
// - mcpServers: passed via --mcp-config at spawn time (works in interactive mode)
// - systemPrompt: applied at spawn time via --append-system-prompt
// - config changes (system prompt / MCP set / model) are detected via a hash stored
//   in the tmux session environment — the session is respawned with --resume, which
//   keeps writing to the SAME transcript file (verified empirically)
// - image attachments: saved to temp files, paths appended to the prompt (the agent
//   reads them with its Read tool); other structured blocks are flattened to text
// - maxTurns is IGNORED (not applicable to interactive sessions)
//
// - the tmux session lives on the PRIVATE `ccstudio` socket (see tmuxArgs below), the
//   same one terminal-bridge.js uses, so the browser can attach a read/write view of
//   this exact pane via /ws/terminal?view=engine — one claude process, one writer
//
// This module NEVER touches SQLite and NEVER sends the 'done' WS event — the caller
// (server.js WS chat handler) persists collected output and sends 'done' after return.

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const { findClaudeBin, cleanSessionName } = require('./claude-cli');
const { agentsMdPreamble } = require('./agents-md');
const { seedClaudeFirstRun, SKIP_BYPASS_WARNING_SETTINGS, claudeProjectsDir } = require('./claude-firstrun');
const runContinuation = require('./run-continuation');
const { toolRowContent, toolFrameInput, toolResultsOf, toolResultFrame, cleanToolUseId, isHiddenTool } = require('./tool-input');
// ONE definition of the socket name, imported — never a second copy of the string.
const { TMUX_SOCKET } = require('./terminal-bridge');

// tmux negotiates UTF-8 support for the server from LANG/LC_ALL at the FIRST
// `new-session` call's env — neither the Docker image (node:20-bookworm, no ENV
// LANG) nor a macOS GUI launch sets a UTF-8 locale, so without this the tmux
// server falls back to non-UTF-8 mode and mangles every multi-byte character
// sent through load-buffer/paste-buffer (e.g. each Cyrillic letter becomes
// "–" plus a stray glyph). Same bug and same fix as terminal-bridge.js.
const UTF8_LOCALE = process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8';
function utf8Env() {
  return { ...process.env, LANG: UTF8_LOCALE, LC_ALL: UTF8_LOCALE };
}

// Idle (inactivity) watchdog — the turn is abandoned after this long with no new
// transcript bytes. A turn that keeps writing output (the normal long-content case)
// resets the clock and is never cut off; a turn that shows the spinner but writes
// nothing for this long is treated as stuck. Default 10 min.
// Config: CLAUDE_IDLE_TIMEOUT_MS (legacy alias CLAUDE_TIMEOUT_MS).
const IDLE_TIMEOUT_MS = parseInt(process.env.CLAUDE_IDLE_TIMEOUT_MS || process.env.CLAUDE_TIMEOUT_MS || '600000', 10) || 600000;
// Optional absolute ceiling — backstop against a turn that stays "busy" forever. 0 = off.
const HARD_CAP_MS = parseInt(process.env.CLAUDE_HARD_CAP_MS || '0', 10) || 0;

// Opt-in idle reaper for the engine's tmux sessions (GitHub #141). A subscription
// chat keeps `ccs-<id>` — and every MCP server that pane spawned, ~1.2 GB on a
// typical set — alive after its turn ends; nothing else ever reaps it, so memory
// grows with the number of chats opened since the last restart. Unset (or 0) keeps
// exactly the old behaviour. When set, a session with no turn and no attached
// viewer for this long is killed, and the next message respawns it with
// `--resume <cid>` — the path a config-change respawn already uses, so no history
// is lost.
const ENGINE_IDLE_KILL_MS = parseInt(process.env.CCS_ENGINE_IDLE_KILL_MS || '0', 10) || 0;
// Floor for the reaper tick: a `list-clients` + `capture-pane` per engine session
// is cheap, but not free, and nothing here needs sub-15s precision.
const ENGINE_REAPER_MIN_TICK_MS = 15000;

// ─── Interactive-prompt watchdog (GitHub #20) ────────────────────────────────
// How often the turn loop looks at the transcript and the pane.
const POLL_MS = 1500;
// A poll tick that arrives this much later than it was due means the PROCESS was not running —
// a laptop asleep, a VM paused, a container frozen — not that the agent was quiet. tmux and the
// pane carry on (or sit paused) on their own; this process's clock just jumped.
const SUSPEND_GAP_MS = 30000;
// Consecutive polls a prompt must stay on screen before the browser is told. One
// frame can catch a half-drawn widget, or one the agent dismisses by itself.
const AWAIT_CONFIRM_POLLS = 2;
// Extra time a turn is held open while a prompt is pending, on top of the ordinary
// quiet-completion budget — the window in which a human can answer in the live pane.
// 0 disables the hold and the turn completes exactly as it did before. The idle
// watchdog above is untouched and stays the backstop for a prompt nobody answers.
const AWAIT_GRACE_MS = parseInt(process.env.CLAUDE_PROMPT_GRACE_MS || '300000', 10) || 0;
// How long a pane on a blocking dialog is given to be answered by a human before the
// turn gives up WITHOUT pasting (see the block before the paste). 0 skips the check
// and pastes immediately — the pre-#20 behaviour, kept as an explicit opt-out.
const SPAWN_PROMPT_WAIT_MS = parseInt(process.env.CLAUDE_STARTUP_PROMPT_WAIT_MS || '90000', 10) || 0;
// How many consecutive failed clarification pastes are attempted before the engine
// gives up for the rest of the turn. A dead or unreachable pane fails on every
// poll, and retrying at POLL_MS forever spawns three tmux processes per tick for
// nothing. The messages stay queued either way — the caller's finally block runs
// them as the next turn.
const INJECT_MAX_FAILS = 3;
// Consecutive silent polls (spinner gone AND no new transcript bytes) after which a turn
// that already produced output is closed even without an end-of-turn record — the net
// under a missed or unparseable `stop_reason`. 12 polls = ~18 s. It is NOT applied while
// a tool call the transcript opened is still unanswered (#156). The env var is a test
// hook (a 4-poll net lets the suite stay under a minute), not a tuning knob.
const QUIET_NET_POLLS = parseInt(process.env.CLAUDE_QUIET_POLLS || '12', 10) || 12;
// A turn the chat has heard nothing from for this many polls says so (#154): one
// `engine_alive` frame every ALIVE_EVERY_POLLS while it stays silent. ~9 s / ~4.5 s.
const ALIVE_AFTER_POLLS = 6;
const ALIVE_EVERY_POLLS = 3;

// ─── tmux socket ─────────────────────────────────────────────────────────────
// The interactive engine's sessions (`ccs-<id>`) live on the SAME private tmux
// server as terminal sessions (socket `ccstudio`, owned by terminal-bridge.js),
// never on the default one. Two reasons, in order of weight:
//
//   1. A chat running on this engine can now be watched live from the browser
//      (`/ws/terminal?view=engine`), and terminal-bridge.js can only attach to a
//      session on its own socket. Split sockets made the attach impossible.
//   2. `tmux kill-server` typed in any shell is server-wide, so on the default
//      socket a single stray command destroys every live subscription session
//      mid-turn — the exact failure that moved terminal sessions off it.
//
// EVERY tmux invocation in this file goes through tmuxArgs(). A missed one would
// silently split state across two servers: has-session says "no" while the real
// TUI is still running on the other socket.
function tmuxArgs(args) { return ['-L', TMUX_SOCKET, ...args]; }

// ─── tmux availability (checked once, cached) ───────────────────────────────
let _tmuxAvailable = null;
function tmuxAvailable() {
  if (_tmuxAvailable === null) {
    try {
      const r = spawnSync('tmux', tmuxArgs(['-V']), { stdio: 'ignore' });
      _tmuxAvailable = !r.error && r.status === 0;
    } catch {
      _tmuxAvailable = false;
    }
  }
  return _tmuxAvailable;
}

// ─── helpers ─────────────────────────────────────────────────────────────────

// POSIX single-quote shell escaping: wrap in ', replace embedded ' with '\''
function shq(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function tmuxName(localSessionId) {
  return 'ccs-' + String(localSessionId).replace(/[^a-zA-Z0-9_-]/g, '_');
}

function tmuxHasSession(name) {
  try {
    const r = spawnSync('tmux', tmuxArgs(['has-session', '-t', name]), { stdio: 'ignore' });
    return !r.error && r.status === 0;
  } catch {
    return false;
  }
}

function capturePane(name) {
  try {
    const r = spawnSync('tmux', tmuxArgs(['capture-pane', '-p', '-t', name]), { encoding: 'utf8' });
    if (r.error || r.status !== 0) return null;
    return r.stdout || '';
  } catch {
    return null;
  }
}

// Is the Claude TUI actively working a turn? Used to hold completion until the
// spinner clears — a single assistant message is written to the transcript as
// SEPARATE records per block (thinking → text → tool_use), all stamped with the
// SAME final stop_reason, up to ~20s apart. So a terminal stop_reason can latch
// on the thinking record well before the final text record is flushed; breaking
// then would drop the trailing text. The spinner animates throughout that gap
// and only clears when the turn truly ends.
//
// Detection is version-independent — ANY of three signals means busy:
//   1. animation — the spinner's elapsed counter ticks every ~0.5–1s, so the
//      conversation changes between polls during a turn;
//   2. the spinner line itself — a verb ending in an ellipsis, then a seconds
//      count followed by "·" or ")": "✶ Grooving… (2m 25s · ↓ 8.0k tokens)",
//      "✻ Cogitating… (8s · esc to interrupt)";
//   3. legacy "esc to interrupt" marker (older TUI builds).
//
// A false "busy" is NOT harmless (issue #130). Every exit of the poll loop except
// the idle watchdog requires !busy — the turn-end break and the quiet safety net
// alike — so a pane that reads busy forever holds a FINISHED turn open for
// CLAUDE_IDLE_TIMEOUT_MS (10 min) and then ends it as a timeout, while the live
// pane plainly shows the answer. Two ways that happened:
//   - signal 2 matched the WHOLE pane, so a completed subagent line still on
//     screen — CLI 2.1.311 renders it as `Done (${uses} · ${tokens} · ${dur})`,
//     e.g. "⎿  Done (3 tool uses · 12.4k tokens · 8s)" — read as a running spinner;
//   - signal 1 compared the WHOLE pane, so a statusline clock below the input box,
//     or a person typing a draft in the live pane, read as animation.
// When an input box is recognised, both content signals look only at the
// conversation ABOVE it, and signal 2 only at the spinner, which sits directly above
// the box. When none is (a dialog replaced it, or a layout this does not know) the
// whole pane is diffed as before, and the timer still has to be spinner-shaped: a
// dialog on screen means the agent is waiting, and a `Done (… 8s)` line above it
// reading as "busy" is what kept `input_needed` from ever being sent.
const SPINNER_TIMER_RE = /(?:…|\.\.\.)\s*\([^)\n]*?\d+s\s*[·)]/;
const SPINNER_TAIL_LINES = 4;   // the spinner, plus a tip line the TUI may print under it
function paneBusyReason(pane, prevPane) {
  if (typeof pane !== 'string') return null;
  const now = _conversationAboveInputBox(pane);
  if (now === null) {
    if (typeof prevPane === 'string' && pane !== prevPane) return 'animation';
    if (SPINNER_TIMER_RE.test(pane)) return 'spinner';
  } else {
    const prev = typeof prevPane === 'string' ? _conversationAboveInputBox(prevPane) : undefined;
    if (prev !== undefined && (prev === null || prev.join('\n') !== now.join('\n'))) return 'animation';
    if (SPINNER_TIMER_RE.test(now.slice(-SPINNER_TAIL_LINES).join('\n'))) return 'spinner';
  }
  if (pane.includes('esc to interrupt')) return 'legacy-marker';
  return null;
}
function paneBusy(pane, prevPane) { return paneBusyReason(pane, prevPane) !== null; }

// The conversation above the input box, as lines, or null when no box is on screen.
// Deliberately NOT _inInputBox(): that one serves the widget detectors, and widening
// it would let a dialog whose labeled header rule sits right above its caret read as
// the input box — silencing the prompt. This one is stricter where it can afford to be
// and looser where it must be:
//   - the box must be at the BOTTOM: its lower rule within BOX_FOOTER_MAX_LINES of the
//     end (statusline + mode footer). A rule/caret/rule block earlier in the history
//     (quoted output) can never truncate the pane and hide a live spinner;
//   - the rule may carry a LABEL: a chat the studio opens with `--name` draws its title
//     into the top rule ("──…── Коля-Програміст ─", captured live on 2.1.311 with 606
//     dashes before the label). A narrow pane leaves only a few, so three is enough:
//     the NEAREST rule above the lower one is taken as the top, and one not followed by
//     the caret makes this return null — the pre-fix behaviour, never a search further
//     up into the history, where an old "❯ prompt" under a rule would truncate the pane;
//   - the caret is the first line under the top rule.
const BOX_RULE_RE = /^\s*[─━═╌╍┄┅-]{3,}(?:\s.*)?$/;
const BOX_FOOTER_MAX_LINES = 6;
function _conversationAboveInputBox(pane) {
  const lines = _paneLines(pane);
  const floor = Math.max(1, lines.length - 1 - BOX_FOOTER_MAX_LINES);
  for (let b = lines.length - 1; b >= floor; b--) {
    if (!BOX_RULE_RE.test(lines[b])) continue;
    for (let t = b - 1; t >= 0; t--) {
      if (!BOX_RULE_RE.test(lines[t])) continue;
      return t + 1 < b && /^\s*[❯➤►▶›»>](\s|$)/.test(lines[t + 1]) ? lines.slice(0, t) : null;
    }
    return null;
  }
  return null;
}

// Is the TUI blocked on a prompt only a human can answer? (GitHub #20)
//
// Structural, not wording-based. Every blocking prompt the Claude Code TUI renders —
// a tool-permission request, plan approval, the --dangerously-skip-permissions
// acceptance screen, the trust-this-folder dialog, the AskUserQuestion tool, /model —
// is the SAME widget: numbered options with a caret on the selected one.
//
//     ❯ 1. Yes
//       2. Yes, and don't ask again this session
//       3. No, and tell Claude what to do differently
//
// Two conditions must BOTH hold, and only in the tail of the pane (the widget is
// always at the bottom, just above the input box):
//   - at least two numbered option lines, and
//   - a selection caret directly in front of one of those numbers.
//
// The caret is what separates a widget from prose: an ordinary numbered list in
// Claude's answer text has no caret glyph in front of the digit. Wording is
// deliberately not matched — it is version- and locale-specific, and the widget
// shape has been stable across TUI releases.
//
// Known failure modes, both benign by construction:
//   - false positive: Claude prints a numbered list whose first item happens to be
//     prefixed with '>' or '❯'. Cost is a banner the user ignores plus a longer
//     quiet-completion budget for that turn — never a wrong answer sent anywhere.
//   - false negative: a prompt that is not this widget (a raw readline question from
//     a hook or an MCP server writing to the pane). Cost is the previous behaviour:
//     the turn ends on the idle watchdog. The live pane is still reachable by hand.
// Both are why the caller ALSO requires the spinner to be stopped before believing it.
//
// `opts.boxLabel` is the name the engine launched `claude --name` with (see
// _inInputBox). Omitted, the input box is recognised only by an unlabeled top rule.
const AWAIT_TAIL_LINES = 24;
const CARET_RE = /^([❯➤►▶›»>])?\s*(\d{1,2})[.)]\s+\S/;
function paneAwaitingInput(pane, opts = {}) {
  if (typeof pane !== 'string' || !pane) return false;
  const lines = _paneLines(pane);
  const label = opts && opts.boxLabel;
  // A numbered list the user TYPED into the input box ("1. fix the tests") is not a
  // widget, however much it looks like one. Only the box's own lines are skipped, and
  // BEFORE the tail window is counted: a widget above the box still counts, so a
  // draft — however long — can never push a real prompt out of view.
  let numbered = 0, caret = false;
  for (let i = lines.length - 1, seen = 0; i >= 0 && seen < AWAIT_TAIL_LINES; i--) {
    if (_inInputBox(lines, i, label)) continue;
    seen++;
    const m = CARET_RE.exec(lines[i].trim());
    if (!m) continue;
    numbered++;
    if (m[1]) caret = true;
  }
  if (numbered >= 2 && caret) return true;
  return paneAwaitingSelection(pane, opts);
}

// Non-blank lines, trailing space dropped, a leading box border turned into indent so
// "│ ❯ 1. Yes" reads like "  ❯ 1. Yes" and keeps its column.
function _paneLines(pane) {
  return pane.split('\n').map(l => l.replace(/\s+$/, '').replace(/^([│┃|╎╏┆┊╷╵]\s?)/, '  ')).filter(l => l.trim());
}

// Is line `i` inside the TUI's input box? The box is a region between two horizontal
// rules whose FIRST line is the prompt caret. Measured on CLI 2.1.288, the
// AskUserQuestion widget is ALSO framed by two rules — so "between two rules" alone
// would hide it — but its first framed line is a header ("☐ Color"), never the caret.
// Searched over the WHOLE capture, not the tail: a long draft pushes the box's top
// rule out of any fixed window.
//
// A chat launched with `--name <label>` draws that label INTO the top rule
// ("──…── ccs-c-probe ─", captured on CLI 2.1.311: test/fixtures/claude-tui/
// named-draft.txt). RULE_RE stays unlabeled on purpose — widened, a dialog whose
// labeled header rule sits right above its caret would read as the input box and the
// prompt would be silenced. A labeled rule is a top rule ONLY when its label equals
// the name the engine itself launched with (`label`): the chat's title, not TUI
// wording. Residual, stated: a chat titled EXACTLY like a dialog's labeled header,
// with that header directly above the dialog's caret, would read as the box — no
// such dialog is known on 2.1.311. Unknown label → exactly the unlabeled rule.
const RULE_RE = /^[\s─━═╌╍┄┅-]{10,}$/;
const LABELED_RULE_RE = /^\s*[─━═╌╍┄┅-]{3,}\s+(.+?)\s+[─━═╌╍┄┅-]+$/;
const _normLabel = (s) => String(s).normalize('NFC').replace(/\s+/g, ' ').trim();
function _isLaunchLabelRule(line, label) {
  if (!label) return false;
  const m = LABELED_RULE_RE.exec(line);
  return !!m && _normLabel(m[1]) === _normLabel(label);
}
function _inInputBox(lines, i, label) {
  let above = -1, below = -1;
  for (let k = i; k >= 0; k--) if (RULE_RE.test(lines[k]) || _isLaunchLabelRule(lines[k], label)) { above = k; break; }
  for (let k = i + 1; k < lines.length; k++) if (RULE_RE.test(lines[k])) { below = k; break; }
  return above >= 0 && below >= 0 && /^\s?[❯➤►▶›»>](\s|$)/.test(lines[above + 1] || '');
}

// The OTHER widget: an unnumbered select. Measured on CLI 2.1.288, all three first-run
// screens are this shape — the theme picker, the trust-this-folder question and the
// Bypass Permissions warning — and the last two open with the caret on "No, exit":
//
//      Quick safety check: Is this a project you created or one you trust? …
//    ❯ No, exit
//      Yes, I trust this folder
//    Enter to confirm · Esc to cancel
//
// Still structural, still no wording: the LAST caret line in the tail, when it is not
// in the input box (_inInputBox), carries text and has at least one sibling option — an
// adjacent line indented deeper than the caret. History cannot trip it: past prompts
// render as "❯ text" too (measured), but the input box is below them while the pane is
// usable, so they are never the last caret line.
//
// Unlike the numbered branch, this one does NOT skip the box and look further up: its
// defence against history (past prompts render as "❯ text", tool output indented
// under them reads as a sibling) is precisely that the box caret is the last caret.
function paneAwaitingSelection(pane, opts = {}) {
  if (typeof pane !== 'string' || !pane) return false;
  const lines = _paneLines(pane);
  const from = Math.max(0, lines.length - AWAIT_TAIL_LINES);
  let at = -1, col = -1;
  for (let i = lines.length - 1; i >= from; i--) {
    const m = /^(\s*)[❯➤►▶›»]\s?/.exec(lines[i]);
    if (m) { at = i; col = m[1].length; break; }
  }
  if (at < 0 || _inInputBox(lines, at, opts && opts.boxLabel)) return false;
  if (!lines[at].slice(col + 1).trim()) return false;
  const indent = (l) => l.length - l.trimStart().length;
  const sibling = (l) => l !== undefined && !RULE_RE.test(l) && indent(l) > col;
  return sibling(lines[at - 1]) || sibling(lines[at + 1]);
}

// ─── Answer buttons for a numbered widget (GitHub #131, proposal 8) ──────────
// The options of the numbered widget on screen, so the browser can offer them as
// buttons, plus a `key` naming WHICH question this is. Null when there is no single
// unambiguous numbered widget — the banner then shows "Open pane" alone, as before.
//
// Measured on CLI 2.1.311 (test/fixtures/claude-tui/askuserquestion-*.txt): a digit on
// a numbered widget SELECTS AND CONFIRMS that option at once. On a two-question
// AskUserQuestion it moves straight to question 2, and the "Ready to submit your
// answers?" screen after it is a numbered widget too. So one digit is a whole answer.
// Two digits would not be (is "1" then "2" option 12?), hence MAX_ANSWER_OPTIONS.
//
// The widget is the LAST run 1..k in the tail with exactly one caret on it; a numbered
// list higher up in the answer text is history, and a run with no caret or two is not
// a widget anyone can answer.
//
// The key is the WHOLE widget as text — every line from the frame above option 1 down
// to the last option, descriptions and wrapped lines included, labels untruncated —
// with only the caret glyph blanked, so moving the caret in the live pane does not
// make the question look new. A shorter key (a few lines of context, labels only) let
// two different questions collide, and a collision is a button answering the wrong
// one. The DISPLAY label is a separate, trimmed copy. Two genuinely identical prompts
// in a row still share a key; the server consumes a prompt once it has typed an answer
// (engine-prompts consume()), so the second one gets no buttons rather than a stale one.
//
// A framed dialog ("│ ❯ 1. Yes      │") carries its right border and padding on every
// line; both are dropped here, or the label shows a stray "│" and the key changes
// with the pane width.
const OPTION_RE = /^([❯➤►▶›»>])?\s*(\d{1,2})[.)]\s+(\S.*)$/;
const MAX_ANSWER_OPTIONS = 9;
const PROMPT_CONTEXT_MAX = 40;
const FRAME_EDGE_RE = /^\s*[╭╰┌└╔╚]/;
const _unframe = (l) => l.replace(/\s*[│┃║]\s*$/, '').trim();
function promptOptions(pane, opts = {}) {
  if (typeof pane !== 'string' || !pane) return null;
  const lines = _paneLines(pane);
  const label = opts && opts.boxLabel;
  const hits = [];
  for (let i = lines.length - 1, seen = 0; i >= 0 && seen < AWAIT_TAIL_LINES; i--) {
    if (_inInputBox(lines, i, label)) continue;
    seen++;
    const m = OPTION_RE.exec(_unframe(lines[i]));
    if (m) hits.unshift({ i, n: Number(m[2]), label: m[3].trim(), caret: !!m[1] });
  }
  if (!hits.length) return null;
  let start = hits.length - 1;
  while (start > 0 && hits[start - 1].n === hits[start].n - 1) start--;
  const run = hits.slice(start);
  if (run[0].n !== 1 || run.length < 2 || run.length > MAX_ANSWER_OPTIONS) return null;
  if (run.filter(h => h.caret).length !== 1) return null;
  let from = run[0].i;
  while (from > 0 && run[0].i - from < PROMPT_CONTEXT_MAX) {
    const l = lines[from - 1];
    if (RULE_RE.test(l) || BOX_RULE_RE.test(l) || FRAME_EDGE_RE.test(l)) break;
    from--;
  }
  // The last option's own description and wrapped lines belong to it: everything after
  // it indented deeper than the option line. Not the footer below the widget — its
  // wording changes while the SAME question waits ("ctrl+g to edit in Vim" appears once
  // "Type something." has focus), which would make an unchanged question read as new.
  const indent = (l) => l.length - l.trimStart().length;
  let to = run[run.length - 1].i;
  const optIndent = indent(lines[to]);
  while (to + 1 < lines.length && indent(lines[to + 1]) > optIndent && !RULE_RE.test(lines[to + 1])
    && !FRAME_EDGE_RE.test(lines[to + 1])) to++;
  const text = lines.slice(from, to + 1)
    .map(l => _unframe(l).replace(/^[❯➤►▶›»>](?=\s*\d{1,2}[.)]\s)/, ''))
    .map(l => l.trim()).filter(Boolean);
  const options = run.map(h => ({ n: h.n, label: h.label.slice(0, 200) }));
  return { options, key: JSON.stringify(text) };
}

// Answer the widget on screen with option `choice` — ONLY if it is still the widget
// the browser was shown (`key`). A button rendered for one question must never answer
// the next one: a multi-question AskUserQuestion replaces question 1 with question 2
// in place, and a double tap would otherwise land on it.
//
// Every byte sent is computed here: one digit, 1..9, checked against the options
// parsed from a capture taken now. Nothing the client sent reaches the pane.
//
// `advanced` reports whether the widget moved on. It does not when the option opens a
// text field ("Type something." — measured: the digit focuses the field and waits) or
// toggles a checkbox; the browser then sends the user to the live pane to finish.
const ANSWER_SETTLE_MS = Number(process.env.CCS_PROMPT_ANSWER_SETTLE_MS) || 800;
async function answerPrompt(sessionId, { key, choice, onSent } = {}) {
  // A JSON number only: Number('2\r') is 2, and a string is never what the SPA sends.
  const n = typeof choice === 'number' ? choice : NaN;
  if (!Number.isInteger(n) || n < 1 || n > MAX_ANSWER_OPTIONS || typeof key !== 'string' || !key) return { ok: false, error: 'invalid' };
  const name = tmuxName(sessionId);
  // `=name:` is an EXACT session match. A bare `-t ccs-abc` is a prefix match in tmux
  // and would type into `ccs-abcdef` when `ccs-abc` is gone.
  const target = `=${name}:`;
  const capture = () => {
    try {
      const r = spawnSync('tmux', tmuxArgs(['capture-pane', '-p', '-t', target]), { encoding: 'utf8' });
      return r.error || r.status !== 0 ? null : (r.stdout || '');
    } catch { return null; }
  };
  const opts = { boxLabel: getTmuxEnv(name, 'CCS_NAME') || null };
  const showing = (pane) => {
    if (typeof pane !== 'string' || paneBusy(pane, null) || !paneAwaitingInput(pane, opts)) return null;
    return promptOptions(pane, opts);
  };
  const before = capture();
  if (before === null) return { ok: false, error: 'no_pane' };
  const shape = showing(before);
  if (!shape || shape.key !== key) return { ok: false, error: 'stale' };
  if (!shape.options.some(o => o.n === n)) return { ok: false, error: 'stale' };
  try {
    const r = spawnSync('tmux', tmuxArgs(['send-keys', '-t', target, '-l', String(n)]), { stdio: 'ignore' });
    if (r.error || r.status !== 0) return { ok: false, error: 'send_failed' };
  } catch { return { ok: false, error: 'send_failed' }; }
  // The digit is in: the caller consumes the question NOW, not after the settle wait —
  // a reload or a second window in those 800 ms would otherwise still get its buttons.
  if (typeof onSent === 'function') { try { onSent(); } catch {} }
  await new Promise(r => setTimeout(r, ANSWER_SETTLE_MS));
  const after = showing(capture());
  return { ok: true, advanced: !(after && after.key === key) };
}

// The pane tail the browser banner shows, so the user can recognise the question
// without opening the pane. Never the whole capture: it carries the entire visible
// conversation and is 50 lines of noise.
function promptExcerpt(pane, maxLines = 14) {
  return String(pane || '').split('\n').map(l => l.replace(/\s+$/, ''))
    .filter(l => l.trim()).slice(-maxLines).join('\n').slice(0, 2000);
}

// Locate <cid>.jsonl under <config dir>/projects/* — do NOT hand-encode the cwd→dirname
// mapping (macOS realpath/encoding is non-trivial); scan subdirectories instead. The config
// dir is the pane's own ($CLAUDE_CONFIG_DIR, else ~/.claude): the pane is pinned to it at spawn.
function findTranscript(cid) {
  try {
    const root = claudeProjectsDir();
    if (!fs.existsSync(root)) return null;
    for (const dir of fs.readdirSync(root)) {
      const candidate = path.join(root, dir, cid + '.jsonl');
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {}
  return null;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Write the MCP servers map to a content-addressed temp file for --mcp-config.
// Files are tiny, idempotent by hash, and intentionally not deleted — the TUI
// reads the path at spawn time and a respawn with the same config reuses it.
function mcpConfigPath(mcpServers) {
  if (!mcpServers || typeof mcpServers !== 'object' || Object.keys(mcpServers).length === 0) return null;
  try {
    const json = JSON.stringify({ mcpServers });
    const hash = crypto.createHash('sha256').update(json).digest('hex').slice(0, 16);
    const p = path.join(os.tmpdir(), `ccs-mcp-${hash}.json`);
    // 0600: the config embeds internal MCP secrets (ASK_USER_SECRET etc.)
    if (!fs.existsSync(p)) fs.writeFileSync(p, json, { mode: 0o600 });
    return p;
  } catch {
    return null;
  }
}

// ─── Spawn command delivery (issue #96) ──────────────────────────────────────
// A tmux COMMAND travels to the tmux server over its imsg socket, which caps the
// whole message at ~16 KB. Measured on tmux 3.7c: a 16 300-byte command starts the
// session, 16 340 answers `failed to send command` and 20 000 `command too long`.
// The system prompt this engine spawns with (studio prompt + mode preamble + skills
// + AGENTS.md, which alone may be agents-md.MAX_BYTES = 64 KB) is routinely past
// that, so the spawn command must NEVER carry it inline. The ceiling that applies to
// the claude process itself is ARG_MAX (~1 MB macOS, ~2 MB Linux), which the prompt
// fits inside — the 16 KB wall belongs to tmux alone.
//
// So the whole invocation is written to a shell script and tmux is handed
// `sh <path>`: ~60 bytes whatever the prompt weighs.
//
// Why a script and not `--append-system-prompt "$(cat file)"`: tmux runs the command
// through `default-shell`, i.e. the user's LOGIN shell. `$( )` is a syntax error in
// csh/tcsh and strips trailing newlines everywhere else. `sh <path>` is plain words
// in every shell, and the script's own interpreter is one we choose.
//
// The scripts live in a private 0700 directory created once per process. A shared
// /tmp path would be pre-creatable by another local user, and this file is EXECUTED —
// the content-addressed reuse below would then run their script, not ours.
let _spawnDir = null;
function spawnScriptDir() {
  if (!_spawnDir) _spawnDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-spawn-'));
  return _spawnDir;
}

// Full `claude` invocation for the interactive engine. Pure — the prompt is inline
// here on purpose: this string becomes the script body, i.e. the child's argv.
//
// `configEnv` pins HOME and CLAUDE_CONFIG_DIR to the values claude-firstrun.js seeded:
// the pane inherits the TMUX SERVER's environment, which survives a studio restart, so
// a studio relaunched with a different CLAUDE_CONFIG_DIR would otherwise seed one config
// and start `claude` on another.
function buildInteractiveCommand({ claudeBin, idFlag, modelAlias, sp, mcpPath, configEnv = null, name = '' }) {
  let pin = '';
  if (configEnv) {
    if (!configEnv.CLAUDE_CONFIG_DIR) pin += ' -u CLAUDE_CONFIG_DIR';
    if (configEnv.HOME) pin += ` HOME=${shq(configEnv.HOME)}`;
    if (configEnv.CLAUDE_CONFIG_DIR) pin += ` CLAUDE_CONFIG_DIR=${shq(configEnv.CLAUDE_CONFIG_DIR)}`;
  }
  // --settings answers the Bypass Permissions warning the TUI shows for the flag
  // before it — the same consent `claude -p` never asks for (claude-firstrun.js).
  let cmd = `env -u CLAUDECODE${pin} ${shq(claudeBin)} ${idFlag} --model ${shq(modelAlias)} --dangerously-skip-permissions --settings ${shq(SKIP_BYPASS_WARNING_SETTINGS)}`;
  // --name: the same label the api engine passes (claude-cli.js). The TUI draws it into
  // the input box's top rule, and that is how the widget detectors tell the box from a
  // dialog (_inInputBox) — so the pane is launched with a label the studio KNOWS. On
  // --resume it also replaces whatever title an earlier run stored (measured, 2.1.311).
  const label = cleanSessionName(name);
  if (label) cmd += ` --name ${shq(label)}`;
  if (sp) cmd += ` --append-system-prompt ${shq(sp)}`;
  if (mcpPath) cmd += ` --mcp-config ${shq(mcpPath)}`;
  return cmd;
}

// What tmux is actually given. Falls back to the pre-#96 inline command if the temp
// directory cannot be written (read-only /tmp): that still works below ~16 KB, and
// above it the tmux stderr is now surfaced instead of swallowed.
function tmuxLaunchCommand(innerCmd) {
  try {
    const hash = crypto.createHash('sha256').update(innerCmd).digest('hex').slice(0, 16);
    const p = path.join(spawnScriptDir(), `spawn-${hash}.sh`);
    // exec: the pane's process becomes `claude` itself, as before this indirection.
    if (!fs.existsSync(p)) fs.writeFileSync(p, `#!/bin/sh\n# claude-code-studio interactive engine (issue #96)\nexec ${innerCmd}\n`, { mode: 0o600 });
    return `sh ${shq(p)}`;
  } catch {
    return innerCmd;
  }
}

// tmux session environment — survives studio server restarts, dies with the session
function getTmuxEnv(name, key) {
  try {
    const r = spawnSync('tmux', tmuxArgs(['show-environment', '-t', name, key]), { encoding: 'utf8' });
    if (r.error || r.status !== 0) return null;
    const line = (r.stdout || '').trim();
    const eq = line.indexOf('=');
    return eq >= 0 ? line.slice(eq + 1) : null;
  } catch {
    return null;
  }
}

function setTmuxEnv(name, key, val) {
  try { spawnSync('tmux', tmuxArgs(['set-environment', '-t', name, key, val]), { stdio: 'ignore' }); } catch {}
}

// ─── public API ──────────────────────────────────────────────────────────────

// One-time upgrade aid. Before the socket move, sessions were created on the
// DEFAULT tmux socket; after it, tmuxHasSession() looks only at `ccstudio` and
// therefore reports "gone" for every session that is in fact still running there.
// The engine handles that on its own — an absent session is respawned with
// `--resume <cid>`, so the conversation continues in the right place — but the
// old TUI keeps running, holding the same transcript open. It is never sent
// anything again (nothing in this process talks to the default socket any more),
// yet a turn that was mid-flight when the server restarted will finish and write
// to that transcript, which the resumed session has also opened.
//
// This is READ-ONLY on purpose: `kill-session` on the default socket would reach
// into a tmux server this project does not own. We report and let the user close
// them. Returns [] when no default tmux server is running at all.
function listOrphanedDefaultSocketSessions() {
  try {
    const r = spawnSync('tmux', ['list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' });
    if (r.error || r.status !== 0) return [];
    return String(r.stdout || '').split('\n').map(x => x.trim()).filter(x => /^ccs-/.test(x));
  } catch { return []; }
}

// Best-effort tmux session kill (called on studio session delete)
function killInteractiveTmux(localSessionId) {
  try {
    spawnSync('tmux', tmuxArgs(['kill-session', '-t', tmuxName(localSessionId)]), { stdio: 'ignore' });
  } catch {}
}

// ─── Idle reaper (GitHub #141) ────────────────────────────────────────────────
// Every helper below is READ-ONLY on tmux except the two touch/kill calls. The
// reaper is deliberately dumb about WHO owns a turn: it asks the caller
// (`isLive`), because only server.js knows the activeTasks / activeChatSessions /
// in_progress-task registries. Everything else — a viewer, a pending prompt, a
// spinner still animating — is visible in the pane itself, so it is checked here.
function listEngineSessions() {
  try {
    const r = spawnSync('tmux', tmuxArgs(['list-sessions', '-F', '#{session_name}']), { encoding: 'utf8' });
    if (r.error || r.status !== 0) return [];
    return String(r.stdout || '').split('\n').map(s => s.trim()).filter(n => /^ccs-/.test(n));
  } catch { return []; }
}

// `list-clients -t` targets a CLIENT, not a session, so the filter must read the
// client's session name from its format instead. A failure here reports 1 (assume
// somebody is watching): a skipped reap costs memory, a wrong one costs the chat.
function engineSessionClients(name) {
  try {
    const r = spawnSync('tmux', tmuxArgs(['list-clients', '-F', '#{client_session}']), { encoding: 'utf8' });
    if (r.error || r.status !== 0) return 1;
    return String(r.stdout || '').split('\n').map(s => s.trim()).filter(s => s === name).length;
  } catch { return 1; }
}

function engineSessionId(name) {
  const raw = getTmuxEnv(name, 'CCS_SESSION');
  if (raw) return raw;
  const bare = String(name || '').replace(/^ccs-/, '');
  return bare || null;
}

function touchEngineSession(name, now = Date.now()) {
  setTmuxEnv(name, 'CCS_LAST_TURN', String(now));
}

// Kill `ccs-<id>` panes that have been idle for longer than `idleMs`. Returns the
// local session ids it killed. Injected seams (all optional) exist so the decision
// table can be tested without tmux.
function reapIdleEngineSessions(opts = {}) {
  const idleMs = Number.isFinite(opts.idleMs) ? opts.idleMs : ENGINE_IDLE_KILL_MS;
  if (!(idleMs > 0)) return [];                       // opt-in only
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const isLive = typeof opts.isLive === 'function' ? opts.isLive : () => false;
  const list = typeof opts.list === 'function' ? opts.list : listEngineSessions;
  const clientsOf = typeof opts.clientsOf === 'function' ? opts.clientsOf : engineSessionClients;
  const paneOf = typeof opts.paneOf === 'function' ? opts.paneOf : capturePane;
  const idOf = typeof opts.sessionIdOf === 'function' ? opts.sessionIdOf : engineSessionId;
  const lastTurnOf = typeof opts.lastTurnOf === 'function'
    ? opts.lastTurnOf
    : (name) => parseInt(getTmuxEnv(name, 'CCS_LAST_TURN') || '', 10);
  const kill = typeof opts.kill === 'function' ? opts.kill : (id) => killInteractiveTmux(id);
  const touch = typeof opts.touch === 'function' ? opts.touch : (name) => touchEngineSession(name, now);
  const boxLabelOf = typeof opts.boxLabelOf === 'function' ? opts.boxLabelOf : (name) => getTmuxEnv(name, 'CCS_NAME');

  const killed = [];
  for (const name of list() || []) {
    if (!/^ccs-/.test(String(name))) continue;        // never touch anything else on the socket
    const id = idOf(name);
    if (!id) continue;
    // A turn is running. The caller's registries also cover the window before the
    // subprocess exists (autoSkill classification), which a pane check cannot see.
    if (isLive(id)) { touch(name); continue; }
    // A viewer is attached (view=engine, or a human in `tmux attach`). Treat it as
    // activity: otherwise a viewer that reads for an hour then detaches would leave
    // an already-expired clock behind and the pane would die on the next tick.
    if (clientsOf(name) > 0) { touch(name); continue; }
    // A pending prompt is waiting on a human (#20). Its turn may already have ended
    // (grace expiry), but the pane must survive until the widget is answered — a
    // killed pane turns "waiting for you" into a lost conversation.
    const pane = paneOf(name);
    if (paneBusy(pane, null)) { touch(name); continue; }
    const promptOpts = { boxLabel: boxLabelOf(name) || null };
    if (paneAwaitingInput(pane, promptOpts) || paneAwaitingSelection(pane, promptOpts)) { touch(name); continue; }
    const last = Number(lastTurnOf(name));
    // Unknown age: a pane from before this feature, or a studio restart that lost the
    // tmux environment. Start the clock now rather than kill a conversation of
    // unknown age — the next full window still reaps it.
    if (!(last > 0) || last > now) { touch(name); continue; }
    if (now - last >= idleMs) { kill(id); killed.push(id); }
  }
  return killed;
}

// Start the periodic reaper. Returns null when CCS_ENGINE_IDLE_KILL_MS is unset —
// no timer, no tmux calls, nothing to opt out of later.
function startEngineIdleReaper(opts = {}) {
  const idleMs = Number.isFinite(opts.idleMs) ? opts.idleMs : ENGINE_IDLE_KILL_MS;
  if (!(idleMs > 0)) return null;
  const tickMs = Number.isFinite(opts.tickMs) && opts.tickMs > 0
    ? opts.tickMs
    : Math.max(ENGINE_REAPER_MIN_TICK_MS, Math.min(60000, Math.floor(idleMs / 4)));
  const log = opts.log || console;
  const timer = setInterval(() => {
    try {
      const killed = reapIdleEngineSessions({ ...opts, idleMs });
      for (const id of killed) {
        try { log.info('engine idle session reaped', { sessionId: id, idleMs }); } catch {}
        try { if (typeof opts.onKill === 'function') opts.onKill(id); } catch {}
      }
    } catch (e) {
      // A reaper bug must never take the studio down with it.
      try { log.error('engine idle reaper failed', { error: e && e.message ? e.message : String(e) }); } catch {}
    }
  }, tickMs);
  try { if (timer.unref) timer.unref(); } catch {}
  return timer;
}

// ─── What the transcript says about the turn (#156, #154) ─────────────────────
// A tool call the transcript has opened and nothing has answered yet. `tool_use` blocks sit
// in `assistant` records and their `tool_result` in `user` records, paired by id — checked
// on CLI 2.1.337, where every result in a real transcript matched an earlier call. While
// one is outstanding the TUI is doing something the transcript will not describe until it
// ends (a silent build, a subagent, a command that waits for input), so "no new bytes" does
// not mean "done". `open` is a Map(id -> tool name), mutated.
function trackToolCalls(open, rec) {
  const blocks = rec && rec.message && rec.message.content;
  if (!(open instanceof Map) || !Array.isArray(blocks)) return open;
  if (rec.type === 'assistant') {
    for (const b of blocks) if (b && b.type === 'tool_use' && b.id) open.set(b.id, String(b.name || 'tool'));
  } else if (rec.type === 'user') {
    for (const b of blocks) if (b && b.type === 'tool_result' && b.tool_use_id) open.delete(b.tool_use_id);
  }
  return open;
}

function openToolNames(open) {
  return open instanceof Map ? [...new Set(open.values())] : [];
}

// May the quiet-poll safety net close the turn this poll? 'wait' = not yet, 'hold' = it
// would have, but a tool call is still unanswered, 'finish'. Gating on "the pane reads
// idle" would add nothing: `quietPolls` only climbs while the pane is NOT busy, so the net
// was always gated on that — and a long foreground command is exactly where the busy
// detector can read idle. The transcript is the signal that can tell a silent command from
// a finished turn. The caller turns a 'hold' into 'finish' when the tmux session is gone:
// nothing is left to wait for, and the idle watchdog is the only other way out.
// The text one more complete assistant message adds to a turn: the same "\n\n" the API engine puts between
// messages (stream-events.js), so both engines store and show a turn alike.
function turnTextPiece(turnText, text) {
  return (turnText ? '\n\n' : '') + text;
}

function quietNetVerdict({ sawOutput, quietPolls, graceP = 0, openTools = 0, netPolls = QUIET_NET_POLLS } = {}) {
  if (!sawOutput || !(quietPolls >= netPolls + graceP)) return 'wait';
  return openTools > 0 ? 'hold' : 'finish';
}

// How much of the time since the previous poll tick was this process being SUSPENDED rather
// than waiting. The idle watchdog compares wall-clock times, so after a sleep the first tick
// reads "10 min with no activity" over a turn whose transcript may be growing right now — and
// ended a healthy turn as a timeout. A tick is due POLL_MS after the last; one later than that
// by SUSPEND_GAP_MS is a suspension, and its whole overrun is shifted out of every clock the
// loop keeps. A normal slow tick (a busy event loop, a slow tmux) stays well under the bound.
// A clock stepped BACKWARDS yields 0: nothing is shifted, nothing is invented.
function suspendedMs(prevTickAt, now, pollMs = POLL_MS, bound = SUSPEND_GAP_MS) {
  const overrun = (Number(now) - Number(prevTickAt)) - pollMs;
  return overrun > bound ? overrun : 0;
}

// A sentence for the user when the turn ended while background shells it started may still
// be running, or null when nothing is. Reads the SAME turn-level debt the API engine's
// nudge reads (run-continuation.js). Unlike a headless run the TUI does NOT lose such a
// shell with the turn: when it finishes the pane starts a turn of its own, and that
// follow-up is not streamed into this chat. Written as a real status line (`---` fence)
// so the SPA does not stamp its own Done badge over the warning.
function describeBackgroundForPane(outstanding) {
  const n = Number(outstanding) || 0;
  if (n <= 0) return null;
  return `\n\n---\n⚠️ **Background work may still be running** — ${n} background task${n === 1 ? '' : 's'} started in this turn ` +
    `${n === 1 ? 'was' : 'were'} not collected. When ${n === 1 ? 'it finishes' : 'they finish'} the live pane carries on by itself, and that follow-up does not appear in this chat. ` +
    'Open the live pane to watch it, or press “⤵ Catch up” afterwards to pull it in.\n';
}

// A sentence for the user when the turn was closed by the quiet-poll net instead of an
// end-of-turn record, or null for any other ending. That ending means the transcript never
// said the turn was over; if the pane is in fact still working, its output will not reach
// the chat. Said out loud so the two causes in #156 can be told apart.
function describeQuietNetExit(exitReason, quietMs) {
  if (exitReason !== 'quiet') return null;
  const secs = Math.max(1, Math.round((Number(quietMs) || 0) / 1000));
  return `\n\n---\n⚠️ **Turn closed without an end-of-turn record** — the transcript was silent for ${secs} s and never reported the turn as finished. ` +
    'If the live pane is still working, what it does next will not appear here: press “⤵ Catch up” when it is done to pull it in.\n';
}

// Run one message through the persistent interactive tmux session.
// Params: same object as server.js runCliSingle — uses prompt, systemPrompt, model,
// mode, ws, sessionId, abortController, claudeSessionId, workdir, tabId; ignores the rest.
// Returns { cid, completed, resultMeta, fullText, fullThinking, toolEvents }.
async function runInteractiveSingle(params) {
  const { prompt, systemPrompt, model, mode, ws, sessionId, abortController, claudeSessionId, workdir, tabId, mcpServers, userContent, drainInterrupts, markInterruptsDelivered, requeueInterrupts, fanout, onPromptState } = params;
  // `name` would shadow the tmux session name below; it is the chat's --name label.
  const launchName = cleanSessionName(params.name);
  const start = Date.now();
  const wsSend = (obj) => {
    try { ws.send(JSON.stringify({ ...obj, ...(tabId ? { tabId } : {}) })); } catch {}
  };
  // input_needed / input_resolved are the only frames a SECOND window watching the
  // same chat must also receive: they are the difference between "the turn is running"
  // and "the turn is blocked waiting for a human", and a window that never sees them
  // shows a spinner until the timeout. The rest of the stream reaches other windows
  // through history replay, so it stays on wsSend alone. `fanout` is optional — the
  // task-runner path already sends through a broadcasting proxy.
  // `onPromptState` hears the same two edges, so the caller can remember a prompt that
  // is still open: a page RELOADED while the turn waits has no socket that saw
  // input_needed and no tab state left to redraw the banner from (#130).
  // The caller's answer to an input_needed is the frame it KEPT: a question that was
  // already answered from a button (#131) comes back without its options, and the
  // frame on the wire must match, or a re-announcement after a transient blip would
  // hand every window buttons for a question the server will no longer accept.
  const wsSendAll = (obj) => {
    // Only the two prompt edges: any other frame routed through here later must not
    // read as "answered" and erase a prompt that is still open.
    if (typeof onPromptState === 'function' && (obj.type === 'input_needed' || obj.type === 'input_resolved')) {
      try {
        const kept = onPromptState(obj.type === 'input_needed' ? { ...obj, ...(tabId ? { tabId } : {}) } : null);
        if (obj.type === 'input_needed' && obj.promptKey && kept && typeof kept === 'object' && !kept.promptKey) {
          const { options, promptKey, ...rest } = obj;
          obj = rest;
        }
      } catch {}
    }
    wsSend(obj);
    if (typeof fanout === 'function') { try { fanout({ ...obj, ...(tabId ? { tabId } : {}) }); } catch {} }
  };

  let fullText = '', fullThinking = '';
  const toolEvents = [];

  if (!tmuxAvailable()) {
    wsSend({ type: 'error', error: 'tmux not found — interactive engine unavailable' });
    return { cid: claudeSessionId || null, completed: false, resultMeta: null, fullText: '', fullThinking: '', toolEvents: [] };
  }

  const name = tmuxName(sessionId);
  let cid = claudeSessionId || null;
  // Declared OUTSIDE the try so the finally below can clear the banner. Every early
  // return inside — abort, idle timeout, hard cap, grace expiry, dead-end, throw —
  // used to leave the browser showing "waiting for your answer" over a dead turn,
  // because the client clears it only on input_resolved or on the next send.
  let awaitAnnounced = false;       // 'input_needed' already sent for the prompt now on screen
  let aliveShown = false;           // an 'engine_alive' line is on screen — the finally below must clear it (#154)
  let firstRunSeed = null;          // what claude-firstrun.js did before this spawn, for the error text

  try {
    // ── Resolve per-session config (system prompt, MCP, model) ─────────────
    const mp = mode === 'planning' ? 'MODE: PLANNING ONLY. Analyze, plan, DO NOT modify files.\n\n'
      : mode === 'task' ? 'MODE: EXECUTION.\n\n' : '';
    // AGENTS.md (issue #54) rides along in the same --append-system-prompt this
    // engine already spawns with. It lands in cfgHash below on purpose: editing
    // AGENTS.md then respawns the tmux session with --resume, exactly as changing
    // skills or the model does. Empty string when there is nothing to add, so a
    // project without AGENTS.md keeps its previous hash and does NOT respawn.
    const agentsMd = agentsMdPreamble(workdir || process.cwd());
    const sp = [(mp + (systemPrompt || '')).trim(), agentsMd].filter(Boolean).join('\n\n');
    const modelAlias = /^[a-zA-Z0-9._-]+$/.test(String(model || '')) ? model : 'sonnet';
    const mcpPath = mcpConfigPath(mcpServers);
    let mcpJson = '';
    if (mcpPath) { try { mcpJson = fs.readFileSync(mcpPath, 'utf8'); } catch {} }
    const cfgHash = crypto.createHash('sha256').update(JSON.stringify([sp, mcpJson, modelAlias])).digest('hex').slice(0, 16);

    // ── Spawn (or reuse) the tmux session ──────────────────────────────────
    // tmux alive but no recorded claude session id: without a cid we cannot
    // locate the transcript — kill and respawn fresh.
    if (!cid && tmuxHasSession(name)) killInteractiveTmux(sessionId);

    // Config changed since spawn (skills/mode/MCP/model)? Respawn with --resume —
    // verified to keep writing to the SAME <cid>.jsonl transcript.
    if (cid && tmuxHasSession(name) && getTmuxEnv(name, 'CCS_CFG') !== cfgHash) {
      killInteractiveTmux(sessionId);
    }

    let spawned = false;
    if (!tmuxHasSession(name)) {
      spawned = true;
      const resuming = !!cid;
      if (!cid) cid = crypto.randomUUID();
      const idFlag = resuming ? `--resume ${shq(cid)}` : `--session-id ${shq(cid)}`;

      // The theme picker and the trust question have no flag; seed the two keys that
      // skip them before the TUI reads its config (claude-firstrun.js).
      firstRunSeed = seedClaudeFirstRun({ workdir: workdir || process.cwd() });

      const claudeBin = findClaudeBin();
      const innerCmd = buildInteractiveCommand({ claudeBin, idFlag, modelAlias, sp, mcpPath, name: launchName,
        configEnv: { HOME: process.env.HOME || os.homedir(), CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ? path.resolve(process.env.CLAUDE_CONFIG_DIR) : '' } });

      const env = utf8Env();
      delete env.CLAUDECODE; // parent Claude Code session sets this and it confuses the child
      // stderr is PIPED, not ignored: `command too long` was the whole content of
      // issue #96 and it used to be discarded, leaving only the generic line below.
      let tmuxErr = '';
      const child = spawn('tmux', tmuxArgs(['new-session', '-d', '-s', name, '-x', '220', '-y', '50', '-c', workdir || process.cwd(), tmuxLaunchCommand(innerCmd)]), { env, stdio: ['ignore', 'ignore', 'pipe'] });
      if (child.stderr) child.stderr.on('data', (d) => { if (tmuxErr.length < 2000) tmuxErr += String(d); });
      await new Promise((resolve) => {
        child.on('exit', resolve);
        child.on('error', (e) => { tmuxErr += String(e && e.message || e); resolve(); });
      });

      if (!tmuxHasSession(name)) {
        const detail = tmuxErr.trim().split('\n')[0].trim();
        wsSend({ type: 'error', error: 'failed to start tmux session for interactive engine' + (detail ? `: ${detail}` : '') });
        return { cid, completed: false, resultMeta: null, fullText: '', fullThinking: '', toolEvents: [] };
      }

      setTmuxEnv(name, 'CCS_CFG', cfgHash);

      // Identity and idle clock for the reaper (GitHub #141). CCS_SESSION keeps the
      // exact local session id even when tmuxName() had to sanitize it (the reaper
      // must kill by the same name the engine uses); CCS_LAST_TURN lives in tmux's
      // session environment, so it survives a studio restart together with the pane.
      setTmuxEnv(name, 'CCS_SESSION', String(sessionId));
      setTmuxEnv(name, 'CCS_LAST_TURN', String(Date.now()));
      // The --name this pane was launched with: the label its input box carries. Kept
      // out of cfgHash, so renaming a chat does not respawn the pane — the pane keeps
      // drawing its spawn-time label, and this records exactly that one.
      if (launchName) setTmuxEnv(name, 'CCS_NAME', launchName);

      // Wait for the TUI to settle: two consecutive identical, non-empty captures
      let prev = null;
      const settleDeadline = Date.now() + 20000;
      while (Date.now() < settleDeadline) {
        await sleep(500);
        const cap = capturePane(name);
        if (cap && cap.trim() && cap === prev) break;
        prev = cap;
      }

      // A brand-new TUI can settle ON A DIALOG rather than on its input box — the
      // --dangerously-skip-permissions acceptance screen and the trust-this-folder
      // question both look "settled" because they are static. Pasting the user's
      // message into one answers it with whichever option the text lands on. Tell
      // the browser and give a human a bounded window to clear it in the live pane
      // (GitHub #20). Most of them never appear now — claude-firstrun.js answers the
      // three first-run screens before the spawn — and the check below catches the rest.
    }

    // A pane can be sitting on a blocking widget for either reason: a fresh TUI that
    // settled on the trust-this-folder / skip-permissions screen, or a REUSED pane
    // whose previous turn ended (idle timeout, grace expiry, a closed browser tab)
    // while its dialog was still up. Both fail the same way — the paste-buffer below
    // answers the widget with whatever option the caret sits on, which can be a
    // permission grant. So the check runs before EVERY paste, not only after a spawn.
    // On timeout the turn ends with the screen in the error instead of pasting: a
    // false positive costs a delay and a resend, a true one no longer costs the
    // message AND the session.
    // Read back from the pane, not from params: a REUSED pane shows the label it was
    // spawned with, and one spawned by an older build has none (→ the unlabeled rule,
    // exactly the pre-label behaviour).
    const promptOpts = { boxLabel: getTmuxEnv(name, 'CCS_NAME') || null };
    if (SPAWN_PROMPT_WAIT_MS > 0 && paneAwaitingInput(capturePane(name), promptOpts)) {
      awaitAnnounced = true;
      wsSendAll({ type: 'input_needed', sessionId, engine: 'subscription', phase: spawned ? 'startup' : 'resume', prompt: promptExcerpt(capturePane(name)) });
      const until = Date.now() + SPAWN_PROMPT_WAIT_MS;
      while (Date.now() < until) {
        await sleep(POLL_MS);
        if (abortController?.signal?.aborted) break;
        if (!paneAwaitingInput(capturePane(name), promptOpts)) break;
      }
      awaitAnnounced = false;
      wsSendAll({ type: 'input_resolved', sessionId });
      // Stop pressed while we waited: end here, before the paste. Falling through sent
      // the message and Enter into the very dialog the wait was holding off.
      if (abortController?.signal?.aborted) {
        return { cid, completed: false, resultMeta: { durationMs: Date.now() - start }, fullText: '', fullThinking: '', toolEvents: [] };
      }
      // Still up after the whole window: do NOT paste. The old fall-through answered the
      // widget with whatever the caret sat on — and two of the three startup screens
      // open on "No, exit", so the paste quit `claude` and the message was lost anyway.
      // Saying so, with the screen, is the only outcome that leaves anything to act on.
      const still = capturePane(name);
      if (paneAwaitingInput(still, promptOpts)) {
        const why = firstRunSeed && firstRunSeed.reason && firstRunSeed.reason !== 'disabled'
          ? ` (could not pre-answer the first-run screens in ${firstRunSeed.path}: ${firstRunSeed.reason})` : '';
        wsSend({ type: 'error', error: `Claude is waiting on a screen in its terminal pane, so your message was not sent${why}. Answer it in the engine pane, then send again:\n\n${promptExcerpt(still, 10)}` });
        return { cid, completed: false, resultMeta: null, fullText: '', fullThinking: '', toolEvents: [] };
      }
    }

    // ── Record transcript offset BEFORE sending ────────────────────────────
    let transcriptPath = findTranscript(cid);
    let offset = 0;
    if (transcriptPath) {
      try { offset = fs.statSync(transcriptPath).size; } catch { offset = 0; }
    }

    // ── Flatten structured userContent: extra text blocks are prepended, image
    // blocks are saved to temp files the agent can open with its Read tool ─────
    let sendText = String(prompt || '');
    if (Array.isArray(userContent)) {
      const extra = [];
      for (const block of userContent) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text') {
          // the main prompt text is already in sendText — keep only extra blocks (e.g. SSH host info)
          if (block.text && block.text !== prompt) extra.push(block.text);
        } else if (block.type === 'image' && block.source?.data) {
          try {
            const ext = String(block.source.media_type || 'image/png').split('/')[1] || 'png';
            const imgFile = path.join(os.tmpdir(), `ccs-att-${crypto.randomBytes(6).toString('hex')}.${ext}`);
            fs.writeFileSync(imgFile, Buffer.from(block.source.data, 'base64'));
            extra.push(`[Attached image saved at: ${imgFile} — use the Read tool to view it]`);
          } catch {}
        } else if (block.type === 'file' && block.source?.data) {
          // Without this branch every non-image attachment is silently dropped on the
          // way into the pane. buildAttachmentContentBlocks emits `file` for text files
          // AND binaries, and the deferred clarification follow-up (server.js finally
          // block) rehydrates base64 specifically so it can travel this path — the
          // original temp file is already unlinked by then, so ignoring the block loses
          // the attachment outright.
          try {
            const safe = path.basename(String(block.source.name || 'attachment.bin')).replace(/[^\w.\-]+/g, '_').slice(0, 60) || 'attachment.bin';
            const outFile = path.join(os.tmpdir(), `ccs-att-${crypto.randomBytes(6).toString('hex')}-${safe}`);
            fs.writeFileSync(outFile, Buffer.from(block.source.data, 'base64'));
            extra.push(`[Attached file saved at: ${outFile} — use the Read tool to open it]`);
          } catch {}
        }
      }
      if (extra.length) sendText = extra.join('\n') + '\n\n' + sendText;
    }

    // ── Send the prompt (tmp file → tmux buffer → bracketed paste → Enter) ─
    const tmpFile = path.join(os.tmpdir(), `ccs-msg-${crypto.randomBytes(8).toString('hex')}.txt`);
    const bufName = `ccsbuf-${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.writeFileSync(tmpFile, sendText);
      spawnSync('tmux', tmuxArgs(['load-buffer', '-b', bufName, tmpFile]), { stdio: 'ignore' });
      spawnSync('tmux', tmuxArgs(['paste-buffer', '-dpr', '-t', name, '-b', bufName]), { stdio: 'ignore' });
      await sleep(300);
      spawnSync('tmux', tmuxArgs(['send-keys', '-t', name, 'Enter']), { stdio: 'ignore' });
    } finally {
      try { fs.unlinkSync(tmpFile); } catch {}
    }

    // ── Poll loop: completion = transcript turn-end (stop_reason) gated by the
    //    TUI spinner having cleared; pane is the gate, never the primary signal ──
    let remainder = '';
    let endTurnSeen = false;          // latched when an assistant record ends the turn (stop_reason ≠ tool_use)
    let sawOutput = false;
    let quietPolls = 0;               // consecutive polls with spinner gone (!busy) AND no new transcript bytes
    let prevPaneCap = null;           // previous pane capture — for spinner-animation detection in paneBusy()
    let lastActivityAt = start;       // idle watchdog cursor — bumped on transcript progress (new bytes)
    let injectFails = 0;              // consecutive failed clarification pastes — see INJECT_MAX_FAILS
    let awaitPolls = 0;               // consecutive polls showing a blocking prompt
    let announcedKey = null;          // promptOptions().key of the prompt last announced
    let shapeKey = null, shapePolls = 0;
    let busyReason = null;            // which paneBusy signal fired last poll — named in the idle-timeout error (#130)
    const openTools = new Map();      // tool calls the transcript opened and has not answered (#156)
    const toolEventById = new Map();  // tool_use id -> its entry in toolEvents, so the answer lands on the call (9.0.0, T3)
    const bgState = runContinuation.newBackgroundState(); // background shells started and not collected (#156)
    let exitReason = 'end_turn';      // which door the loop left through — the net below overrides it (#156)
    let lastBytesAt = start;          // last time the transcript grew — the chat's own notion of "silent" (#154)
    let lastAliveAt = 0;
    let lastTickAt = Date.now();      // when the previous poll tick ran — see suspendedMs()
    let suspendedTotalMs = 0;         // time this process was suspended during the turn; not the agent's silence

    while (true) {
      await sleep(POLL_MS);

      // The process may have been suspended (laptop sleep) — take that time out of every clock
      // below before any of them is read, or the idle watchdog fires on the first tick after
      // waking. The transcript is read AFTER this, so a reply written meanwhile is still seen.
      const tickNow = Date.now();
      const lost = suspendedMs(lastTickAt, tickNow);
      if (lost > 0) {
        lastActivityAt += lost;
        lastBytesAt += lost;
        if (lastAliveAt) lastAliveAt += lost;
        suspendedTotalMs += lost;
      }
      lastTickAt = tickNow;

      if (abortController?.signal?.aborted) {
        // Interrupt the turn, keep the tmux session alive
        try { spawnSync('tmux', tmuxArgs(['send-keys', '-t', name, 'Escape']), { stdio: 'ignore' }); } catch {}
        return { cid, completed: false, resultMeta: { durationMs: Date.now() - start, exitReason: 'aborted' }, fullText, fullThinking, toolEvents };
      }

      if (Date.now() - lastActivityAt > IDLE_TIMEOUT_MS) {
        const mins = Math.round(IDLE_TIMEOUT_MS / 60000);
        // Say whether the pane still LOOKED busy: a turn the TUI finished long ago but
        // that a busy signal held open is a detector bug to report (#130), not a slow agent.
        const held = busyReason ? ` The pane still looked busy (${busyReason}).` : '';
        // A tool call with no result is the other thing that holds a quiet turn open (#156):
        // a command that runs longer than this is waited on, not abandoned — until here.
        const waiting = openTools.size ? ` The transcript still shows ${openTools.size} tool call${openTools.size === 1 ? '' : 's'} without a result (${openToolNames(openTools).join(', ')}).` : '';
        wsSend({ type: 'error', error: `interactive engine timed out — no activity for ${mins} min (idle). Raise CLAUDE_IDLE_TIMEOUT_MS to allow longer silences.${held}${waiting}` });
        return { cid, completed: false, resultMeta: { durationMs: Date.now() - start, exitReason: 'idle_timeout' }, fullText, fullThinking, toolEvents };
      }
      if (HARD_CAP_MS > 0 && Date.now() - start - suspendedTotalMs > HARD_CAP_MS) {
        const mins = Math.round(HARD_CAP_MS / 60000);
        wsSend({ type: 'error', error: `interactive engine timed out — exceeded hard cap of ${mins} min (CLAUDE_HARD_CAP_MS).` });
        return { cid, completed: false, resultMeta: { durationMs: Date.now() - start, exitReason: 'hard_cap' }, fullText, fullThinking, toolEvents };
      }

      // Locate transcript lazily — file may not exist until the first reply starts
      if (!transcriptPath) {
        transcriptPath = findTranscript(cid);
        if (transcriptPath) offset = 0;
      }

      // Tail new transcript bytes from the recorded offset
      let gotNewBytes = false;
      if (transcriptPath) {
        let size = 0;
        try { size = fs.statSync(transcriptPath).size; } catch { size = 0; }
        if (size > offset) {
          gotNewBytes = true;
          let chunk = '';
          try {
            const fd = fs.openSync(transcriptPath, 'r');
            try {
              const buf = Buffer.alloc(size - offset);
              const bytesRead = fs.readSync(fd, buf, 0, buf.length, offset);
              chunk = buf.subarray(0, bytesRead).toString('utf8');
              offset += bytesRead;
            } finally {
              fs.closeSync(fd);
            }
          } catch {}

          const data = remainder + chunk;
          const lines = data.split('\n');
          remainder = lines.pop() || ''; // keep trailing partial line
          for (const line of lines) {
            if (!line.trim()) continue;
            let rec;
            try { rec = JSON.parse(line); } catch { continue; }
            // Tool results live in `user` records: they close the calls `assistant` records
            // opened, which is all this loop needs from them (#156). Everything else —
            // typed text, system, attachment records — is still ignored.
            trackToolCalls(openTools, rec);
            // The answers (9.0.0, T3): the same `user` record that closes a call also says whether it failed.
            // The result goes onto the event the server will store AND onto the wire, so a live chat and a
            // reload agree. Only a failed call carries a preview (tool-input.js says why).
            for (const r of toolResultsOf(rec)) {
              const ev = toolEventById.get(r.id);
              if (ev) { ev.isError = r.isError; ev.brief = r.brief; }
              // The studio's own helper tools are stored (a reload hides them by name) but neither shown nor answered on the wire.
              if (!(ev && isHiddenTool(ev.name))) wsSend(toolResultFrame(r));
            }
            if (rec.type !== 'assistant') continue;
            const blocks = rec.message?.content;
            if (Array.isArray(blocks)) {
              for (const block of blocks) {
                if (block.type === 'text' && block.text) {
                  // Each transcript record is a COMPLETE message; joined bare, two messages read as one
                  // sentence and the reply to a clarification typed mid-turn vanished into the answer before it.
                  const piece = turnTextPiece(fullText, block.text);
                  fullText += piece;
                  sawOutput = true;
                  wsSend({ type: 'text', text: piece });
                } else if (block.type === 'thinking' && block.thinking) {
                  fullThinking += block.thinking;
                  sawOutput = true;
                  wsSend({ type: 'thinking', text: block.thinking });
                } else if (block.type === 'tool_use') {
                  // What is STORED and what goes on the wire are two different caps (tool-input.js);
                  // the server's addToolRow caps the stored one again, which is a no-op by design.
                  const input = toolRowContent(block.name, block.input || {});
                  // `textAt`: how much text the turn had when this call was made — the server stores it so a
                  // reload can put the call where it happened (9.0.0, T2). Relative to THIS run's fullText.
                  const useId = cleanToolUseId(block.id);
                  const ev = { id: useId, name: block.name, input, textAt: fullText.length };
                  toolEvents.push(ev);
                  if (useId) toolEventById.set(useId, ev);
                  runContinuation.applyBackgroundTool(bgState, block.name, block.input);
                  sawOutput = true;
                  if (!isHiddenTool(block.name)) wsSend({ type: 'tool', tool: block.name, input: toolFrameInput(block.name, block.input || {}), ...(useId ? { id: useId } : {}) });
                }
              }
            }
            // Turn-completion signal (authoritative, version-independent):
            // `tool_use` is the ONLY stop_reason meaning "the agent will continue
            // after the tool result". Every other terminal value — end_turn |
            // stop_sequence | refusal (the full set observed across the local
            // transcript corpus) — ends the turn. The old code matched only
            // `end_turn` AND was gated behind `!busy`, a pane marker
            // ('esc to interrupt') that no longer exists in the TUI, so `busy`
            // was always false and completion fell through to a 3s-quiet
            // heuristic that fired mid-task — reporting "done" while the agent
            // was still working.
            const _sr = rec.message?.stop_reason;
            if (_sr === 'tool_use') endTurnSeen = false;
            else if (_sr) endTurnSeen = true;
          }
        }
      }

      // The transcript grew: the chat is hearing from the turn again, so a "still working"
      // line from the quiet stretch before it is stale (#154).
      if (gotNewBytes) {
        lastBytesAt = Date.now();
        if (aliveShown) { aliveShown = false; wsSend({ type: 'engine_alive', alive: false }); }
      }

      const pane = capturePane(name);
      busyReason = paneBusyReason(pane, prevPaneCap);
      const busy = busyReason !== null;
      prevPaneCap = pane;

      // ── Blocked on an interactive prompt? (GitHub #20) ─────────────────────
      // The widget is on screen AND the spinner is stopped AND nothing was written
      // this poll: the agent is not working, it is waiting for a human. Announce it
      // so the browser can offer the live pane instead of letting the turn die on a
      // timeout with no explanation. Both edges are reported — the banner has to be
      // able to clear itself when the prompt is answered.
      const awaiting = !busy && !gotNewBytes && paneAwaitingInput(pane, promptOpts);
      awaitPolls = awaiting ? awaitPolls + 1 : 0;
      // A prompt that turns into ANOTHER prompt without ever leaving the screen — a
      // multi-question AskUserQuestion goes question 1 → question 2 → "Submit answers"
      // in place (measured, 2.1.311) — is announced again, so the banner and its
      // buttons follow the question actually on screen. Same confirmation rule as the
      // first announcement: the new shape must hold for AWAIT_CONFIRM_POLLS.
      const shape = awaiting ? promptOptions(pane, promptOpts) : null;
      const key = shape ? shape.key : null;
      shapePolls = awaiting && key === shapeKey ? shapePolls + 1 : (awaiting ? 1 : 0);
      shapeKey = key;
      if (awaiting && awaitPolls >= AWAIT_CONFIRM_POLLS
          && (!awaitAnnounced || (key !== announcedKey && shapePolls >= AWAIT_CONFIRM_POLLS))) {
        awaitAnnounced = true;
        announcedKey = key;
        wsSendAll({ type: 'input_needed', sessionId, engine: 'subscription', prompt: promptExcerpt(pane),
          ...(shape ? { options: shape.options, promptKey: shape.key } : {}) });
      } else if (awaitAnnounced && !awaiting) {
        awaitAnnounced = false;
        announcedKey = null;
        wsSendAll({ type: 'input_resolved', sessionId });
      }

      // Mid-run clarifications. The hook mechanism the headless engine uses cannot
      // apply here — there is no per-run --settings to inject, the CLI is already
      // running interactively. The equivalent for a live TUI is to type the message
      // into it, which is exactly what a person sitting at the terminal would do —
      // and a person cannot type into a busy TUI (spinner running) or into a
      // permission/plan prompt without hijacking whatever option is selected. Only
      // drain (and thus mark delivered) once the pane genuinely has an open input
      // line: not busy, not showing a blocking widget, AND actually captured — a
      // failed capture must NOT read as idle (paneBusy/paneAwaitingInput both
      // return false for a null pane, the one case we can least confirm it's safe).
      //
      // This runs BEFORE the completion check below, not after. `busy` normally
      // stays true (spinner/timer animation) right up until endTurnSeen latches, so
      // the "idle and the loop hasn't exited yet" window IS the tick the turn ends —
      // draining after the break left this code effectively dead on a normal,
      // healthy completion, silently losing the clarification instead of typing it.
      let injected = false;
      // Independent re-check of the pane's prompt state, not the `awaiting` variable
      // computed above: `awaiting` is forced false whenever `gotNewBytes` is true this
      // tick (see its definition), so a permission/plan widget that appears in the
      // same poll as trailing transcript bytes would otherwise pass this gate and get
      // hijacked by a pasted clarification.
      if (pane && !busy && !paneAwaitingInput(pane, promptOpts) && injectFails < INJECT_MAX_FAILS && typeof drainInterrupts === 'function') {
        let pending = [];
        try { pending = drainInterrupts() || []; } catch {}
        // One paste + one Enter for the whole batch: busy/awaiting were sampled
        // once for this tick, so pasting item 2 after item 1's Enter already
        // restarted the spinner would land in a pane no longer listening.
        const parts = [];
        for (const m of pending) {
          if (m.content) parts.push(m.content);
          for (const att of (Array.isArray(m.attachments) ? m.attachments : [])) {
            if (att.type === 'ssh') {
              // An SSH entry has no `path` — without this it contributed nothing and the
              // pane got a bare "[See attached files]". Mirrors buildAttachmentContentBlocks:
              // host and key path only, never the credential (this text lands in the CLI
              // transcript on disk).
              let t = `[SSH Host: ${att.label || att.host || 'SSH'}]\nHost: ${att.host}:${att.port || 22}`;
              if (att.sshKeyPath) t += `\nSSH Key: ${att.sshKeyPath}`;
              else if (att.authMethod === 'password') t += `\nAuth: password (held server-side, not exposed)`;
              parts.push(t);
            } else if (att.path) {
              parts.push(`[Attached ${att.mimeType && att.mimeType.startsWith('image/') ? 'image' : 'file'}: ${att.name || 'file'}]\nSaved at: ${att.path}\nRead it before continuing.`);
            }
          }
        }
        const body = parts.join('\n\n').trim();
        if (body) {
          const note = `USER CLARIFICATION${pending.length > 1 ? 'S' : ''} (sent while you were working):\n\n${body}`;
          const tmpFile = path.join(os.tmpdir(), `ccs-int-${crypto.randomBytes(6).toString('hex')}.txt`);
          const bufName = `ccsint-${crypto.randomBytes(4).toString('hex')}`;
          let delivered = false;
          try {
            fs.writeFileSync(tmpFile, note);
            const load = spawnSync('tmux', tmuxArgs(['load-buffer', '-b', bufName, tmpFile]), { stdio: 'ignore' });
            const paste = spawnSync('tmux', tmuxArgs(['paste-buffer', '-dpr', '-t', name, '-b', bufName]), { stdio: 'ignore' });
            if (load.status === 0 && paste.status === 0) {
              await sleep(250);
              const enter = spawnSync('tmux', tmuxArgs(['send-keys', '-t', name, 'Enter']), { stdio: 'ignore' });
              delivered = enter.status === 0;
            }
          } catch {} finally { try { fs.unlinkSync(tmpFile); } catch {} }
          if (delivered) {
            injected = true;
            injectFails = 0;
            if (typeof markInterruptsDelivered === 'function') { try { markInterruptsDelivered(pending); } catch {} }
          } else if (typeof requeueInterrupts === 'function') {
            // Genuinely undo the drain: put it back for the next idle tick to retry,
            // or — if the turn ends first — for the caller's finally-block follow-up
            // to run it as the next turn instead of it vanishing after being popped.
            try { requeueInterrupts(pending); } catch {}
            injectFails++;
            // Only the last attempt talks to the user. A dead pane fails every poll,
            // and one error frame per ~1.5s tick for the rest of a long turn is a
            // toast storm, not a diagnostic.
            if (injectFails >= INJECT_MAX_FAILS) {
              // nonTerminal: the poll loop is still running this turn. Without the flag the
              // client's `error` case tears the turn down — clears isGen, the Stop button
              // and tab.generating — and the user is invited to send into a live turn.
              wsSend({ type: 'error', nonTerminal: true, error: 'clarification could not be typed into the interactive session — it will be sent as the next message instead' });
            }
          } else {
            // No requeue channel (a caller that predates it): the batch is already
            // drained and cannot be put back, so report the loss rather than imply
            // a retry that will not happen.
            injectFails++;
            wsSend({ type: 'error', nonTerminal: true, error: 'clarification could not be typed into the interactive session' });
          }
        } else if (pending.length && typeof markInterruptsDelivered === 'function') {
          // Nothing left to type (e.g. an SSH-only attachment, which has no file path
          // to reference) — there's no pane action to retry, so don't leave it queued.
          try { markInterruptsDelivered(pending); } catch {}
        }
      }

      if (injected) {
        // A new turn was just kicked off in the pane — the endTurnSeen/busy/
        // gotNewBytes gathered above describe the turn that just ended, not what
        // comes next. Skip the completion checks below and let the next poll
        // observe the new turn fresh instead of breaking on stale state.
        endTurnSeen = false;
        quietPolls = 0;
        lastActivityAt = Date.now();
        continue;
      }

      // COMPLETE on the transcript turn-end signal, but ONLY once the spinner has
      // cleared and no bytes arrived this poll. `tool_use` is the sole "continue"
      // stop_reason; any other terminal value latches endTurnSeen. Because a
      // single message's blocks are written as separate records up to ~20s apart
      // (thinking → text), endTurnSeen can latch on the thinking record before the
      // final text is flushed — the !busy guard (spinner still animating during
      // that gap) holds the break until the whole message is out. Pane text is
      // never the PRIMARY signal (spinner wording is version-specific); it only
      // gates when to trust the already-latched transcript signal.
      if (endTurnSeen && !busy && !gotNewBytes) break;

      if (gotNewBytes) lastActivityAt = Date.now(); // transcript progress = real work; resets idle watchdog
      if (gotNewBytes || busy) quietPolls = 0; else quietPolls++;

      // Safety-net completion: output WAS produced, then the spinner cleared and
      // no new bytes arrived for ~18s. Covers a missed turn-end stop_reason (e.g.
      // a corrupt final transcript line that failed to JSON.parse). Safe because
      // a working agent keeps `busy` true (animation/timer), so quietPolls only
      // climbs once the turn has genuinely ended.
      // While a prompt is pending, "quiet" is the expected state, not a stalled turn:
      // widen both quiet-based exits by the grace budget so there is time to answer in
      // the live pane. Without this the safety-net below fires ~18s into the wait and
      // reports the turn DONE while the TUI is still blocked — after which the next web
      // message gets pasted into the open widget instead of into the prompt box.
      const graceP = awaitAnnounced ? Math.ceil(AWAIT_GRACE_MS / POLL_MS) : 0;
      let verdict = quietNetVerdict({ sawOutput, quietPolls, graceP, openTools: openTools.size });
      // Asked only when the net would otherwise be held: a dead pane never answers.
      if (verdict === 'hold' && !tmuxHasSession(name)) verdict = 'finish';
      if (verdict === 'finish') { exitReason = 'quiet'; break; }

      // The chat is fed from the transcript, which the CLI appends per COMPLETED message,
      // so a long message or tool run shows nothing until it ends while the pane has moved
      // on (#154). Say that the turn is alive instead of letting the chat look frozen: one
      // small frame every few polls, only once the chat has been silent a while, only while
      // the pane reads busy or a tool call is open — and not while a prompt banner already
      // explains the silence. It carries state, not pane text: the pane is never the
      // primary signal, because its wording changes between CLI versions.
      const silentMs = Date.now() - lastBytesAt;
      if (!awaitAnnounced && (busy || openTools.size) && silentMs >= ALIVE_AFTER_POLLS * POLL_MS
          && Date.now() - lastAliveAt >= ALIVE_EVERY_POLLS * POLL_MS) {
        lastAliveAt = Date.now();
        aliveShown = true;
        wsSend({ type: 'engine_alive', alive: true, busy, reason: busyReason, silentMs, tools: openToolNames(openTools) });
      }

      // Dead-end guard: zero output AND spinner gone for ~30s — the message never
      // registered with the TUI; fail fast instead of waiting out the idle timeout.
      // A long thinking phase or slow first tool keeps `busy` true (spinner
      // animating) or writes a record (sawOutput), so neither trips this.
      if (!sawOutput && quietPolls >= 20 + graceP) {
        wsSend({ type: 'error', error: 'interactive session went idle without producing a reply' });
        return { cid, completed: false, resultMeta: { durationMs: Date.now() - start, exitReason: 'no_reply' }, fullText, fullThinking, toolEvents };
      }
    }

    // Honest endings (#156): background shells the turn left running, and a turn the quiet
    // net closed without the transcript ever saying it was over. Both are appended to
    // fullText as well, so the saved history carries them like any other text.
    for (const notice of [
      describeQuietNetExit(exitReason, Date.now() - lastBytesAt),
      describeBackgroundForPane(runContinuation.backgroundOutstanding(bgState)),
    ]) {
      if (!notice) continue;
      fullText += notice;
      wsSend({ type: 'text', text: notice });
    }
    return { cid, completed: true, resultMeta: { durationMs: Date.now() - start, exitReason }, fullText, fullThinking, toolEvents };
  } catch (e) {
    wsSend({ type: 'error', error: 'interactive engine error: ' + (e?.message || String(e)) });
    return { cid, completed: false, resultMeta: { durationMs: Date.now() - start }, fullText, fullThinking, toolEvents };
  } finally {
    // The turn is over whichever way it ended; the banner must not outlive it.
    if (awaitAnnounced) { awaitAnnounced = false; wsSendAll({ type: 'input_resolved', sessionId }); }
    // ...and the caller hears that it is OVER, not just that a prompt closed: the
    // engine also sends input_resolved for a transient blip mid-turn, so only this
    // edge may forget which questions were already answered from a button (#131).
    if (typeof onPromptState === 'function') { try { onPromptState(null, { turnEnded: true }); } catch {} }
    // ...and neither may a "still working" line (#154): the chat clears it on done/error as
    // well, but a second window or a lost frame would otherwise keep claiming work.
    if (aliveShown) { aliveShown = false; wsSend({ type: 'engine_alive', alive: false }); }
    // The idle clock starts when the turn ENDS, not when the pane was spawned — a
    // long first turn must never count as idle time. Skipped if the pane died.
    if (tmuxHasSession(name)) setTmuxEnv(name, 'CCS_LAST_TURN', String(Date.now()));
  }
}

// ─── Catch-up: pull transcript activity done OUTSIDE the web UI ───────────────
// When the user opens a real terminal on a session (the "⚡ Claude Code" button →
// `claude --resume <cid>`), their typing + Claude's replies are appended to the
// SAME <cid>.jsonl this module reads. These helpers let the server pull that gap
// into the web chat on demand. Pure: no tmux, no WebSocket, no SQLite — the
// caller persists the events and re-renders.

// Current byte size of <cid>.jsonl, or null if no transcript exists yet. The
// server calls this to advance the catch-up cursor to EOF after every web turn,
// so a later catch-up only surfaces bytes a terminal session appended afterwards.
function transcriptSize(cid) {
  const p = cid ? findTranscript(cid) : null;
  if (!p) return null;
  try { return fs.statSync(p).size; } catch { return null; }
}

// Extract the human-typed text from a transcript `user` record. Records carrying
// only tool_result / image blocks (tool output fed back to the agent, not
// something a person typed) return '' and are skipped by the caller.
function userRecordText(rec) {
  const c = rec && rec.message ? rec.message.content : undefined;
  if (typeof c === 'string') return c.trim();
  if (Array.isArray(c)) {
    const parts = [];
    for (const b of c) {
      if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    }
    return parts.join('\n').trim();
  }
  return '';
}

// Read <cid>.jsonl records appended since `startOffset` and return them as an
// ordered event list plus the new byte offset. The offset advances ONLY past
// COMPLETE lines (to the last '\n'); a half-written trailing record is left for
// the next call. Returns { found, offset, events }.
function catchUpFromTranscript({ cid, startOffset = 0 } = {}) {
  const out = { found: false, offset: Number(startOffset) || 0, events: [] };
  const transcriptPath = cid ? findTranscript(cid) : null;
  if (!transcriptPath) return out;
  out.found = true;

  let size = 0;
  try { size = fs.statSync(transcriptPath).size; } catch { return out; }
  const from = Math.max(0, Math.min(Number(startOffset) || 0, size));
  out.offset = from;
  if (size <= from) return out;

  let buf;
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      buf = Buffer.alloc(size - from);
      const n = fs.readSync(fd, buf, 0, buf.length, from);
      buf = buf.subarray(0, n);
    } finally { fs.closeSync(fd); }
  } catch { return out; }

  const lastNl = buf.lastIndexOf(0x0A);
  if (lastNl < 0) return out;                 // no complete line yet — keep offset
  out.offset = from + lastNl + 1;             // byte-accurate advance past last newline

  const text = buf.subarray(0, lastNl + 1).toString('utf8');
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const ts = rec.timestamp || null;   // real record time → caller uses it as created_at
    if (rec.type === 'user') {
      const txt = userRecordText(rec);
      if (txt) out.events.push({ role: 'user', type: 'text', content: txt, ts });
    } else if (rec.type === 'assistant') {
      const blocks = rec.message && rec.message.content;
      if (!Array.isArray(blocks)) continue;
      for (const block of blocks) {
        if (block.type === 'text' && block.text) {
          out.events.push({ role: 'assistant', type: 'text', content: block.text, ts });
        } else if (block.type === 'thinking' && block.thinking) {
          out.events.push({ role: 'assistant', type: 'thinking', content: block.thinking, ts });
        } else if (block.type === 'tool_use') {
          out.events.push({ role: 'assistant', type: 'tool', content: toolRowContent(block.name, block.input || {}), tool_name: block.name, ts });
        }
      }
    }
  }
  return out;
}

module.exports = { turnTextPiece, suspendedMs, SUSPEND_GAP_MS, trackToolCalls, openToolNames, quietNetVerdict, describeBackgroundForPane, describeQuietNetExit, QUIET_NET_POLLS, runInteractiveSingle, killInteractiveTmux, tmuxAvailable, catchUpFromTranscript, transcriptSize, tmuxName, listOrphanedDefaultSocketSessions, paneAwaitingInput, paneAwaitingSelection, promptOptions, answerPrompt, paneBusy, paneBusyReason, promptExcerpt, buildInteractiveCommand, tmuxLaunchCommand, ENGINE_IDLE_KILL_MS, listEngineSessions, engineSessionClients, engineSessionId, touchEngineSession, reapIdleEngineSessions, startEngineIdleReaper };
