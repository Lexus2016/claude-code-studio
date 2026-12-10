'use strict';
// How much of a tool call the studio keeps — one answer, used by every place that writes a
// tool row to SQLite or puts a `tool` frame on a socket (release 9.0.0, track T1).
//
// Before this module there were sixteen copies of `(inp||'').substring(0, 500)` (the row) and
// `.substring(0, 600)` (the frame). A cut like that lands in the middle of a JSON string, so the
// stored row was invalid JSON as often as not, and an Edit's `old_string`/`new_string` — the
// only thing a diff card can be drawn from — was gone. Measured on this machine's own
// transcripts (5 553 Edit/Write inputs): Edit p50 608 B, p99 5.4 KB; Write p50 5 KB, p99 32 KB,
// max 51 KB. 500 characters keeps 28% of them whole; 32 KB keeps 99.7%.
//
// Rules, each pinned by test/tool-input.test.js:
//   - Only Edit / MultiEdit / Write get the large cap. Every other tool keeps EXACTLY the old
//     `substring` cut (a Bash command or a Grep pattern is its own brief; the big payloads are
//     file content). Old rows in an existing database stay as they are — truncated, often not
//     JSON — so every reader of a stored row must still cope with a row that does not parse.
//   - What comes out for a capped tool is ALWAYS valid JSON when it came in as JSON: long string
//     fields are trimmed (with a marker) instead of the serialized text being cut. A consumer
//     that parses a stored row never has to guess where a cut fell.
//   - Idempotent. The subscription engine caps an event when it reads the transcript and the
//     server caps it again when it stores it; the second pass must change nothing.
//   - Never throws. The input arrives from a model: a string, an object, `undefined`, a number
//     or something that is not JSON at all are all ordinary.

// Characters, not bytes: JS string length is what the old `substring` counted too.
const FULL_CAP = 32 * 1024;
const LEGACY_ROW_CAP = 500;
const LEGACY_FRAME_CAP = 600;
const FULL_TOOLS = new Set(['Edit', 'MultiEdit', 'Write']);

// What a trimmed field ends with, so a reader can tell "short on purpose" from "cut".
const marker = n => `\n…[+${n} chars not stored]`;

function toText(input) {
  if (typeof input === 'string') return input;
  if (input === undefined || input === null) return '';
  try { return JSON.stringify(input) || ''; } catch { return ''; }
}

// A plain slice can leave half of a surrogate pair at the end; JSON.stringify then writes it as a
// lone \udXXX escape and SQLite stores a replacement character. Back off by one instead.
function cutSafe(s, n) {
  if (s.length <= n) return s;
  let end = n;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xD800 && c <= 0xDBFF) end--;
  return s.slice(0, end);
}

// A copy of `value` in which every string longer than `limit` characters is cut to `limit` and
// ends with the marker. Containers are rebuilt, never mutated: the caller tries many limits.
function shrinkStrings(value, limit) {
  if (typeof value === 'string') {
    if (value.length <= limit) return value;
    const kept = cutSafe(value, limit);
    return kept + marker(value.length - kept.length);
  }
  if (Array.isArray(value)) return value.map(v => shrinkStrings(v, limit));
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = shrinkStrings(value[k], limit);
    return out;
  }
  return value;
}

function longestString(value) {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.reduce((m, v) => Math.max(m, longestString(v)), 0);
  if (value && typeof value === 'object') return Object.keys(value).reduce((m, k) => Math.max(m, longestString(value[k])), 0);
  return 0;
}

// The largest per-field limit at which the serialized object still fits. Every long field gets the
// SAME limit, so an Edit's old_string and new_string are trimmed alike instead of one being
// sacrificed to keep the other whole, and a short field (file_path) is never touched. Escapes make
// serialized text longer than the string, so the size is measured, not computed. Returns null when
// even a very small limit does not fit (thousands of small fields).
function fitJson(obj, cap) {
  const MIN_LIMIT = 64;
  let lo = MIN_LIMIT, hi = longestString(obj);
  let best = shrinkStrings(obj, lo);
  if (JSON.stringify(best).length > cap) return null;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const cand = shrinkStrings(obj, mid);
    if (JSON.stringify(cand).length <= cap) { lo = mid; best = cand; } else hi = mid - 1;
  }
  return JSON.stringify(best);
}

// The bounded text of a tool input, for a tool that gets the large cap.
function capLarge(text) {
  if (text.length <= FULL_CAP) return text;                 // also what makes a second pass a no-op
  let obj;
  try { obj = JSON.parse(text); } catch { return cutSafe(text, FULL_CAP); }
  if (obj === null || typeof obj !== 'object') return cutSafe(text, FULL_CAP);
  const fitted = fitJson(obj, FULL_CAP);
  if (fitted !== null) return fitted;
  // Thousands of small fields: still bounded, still JSON, and says what happened.
  const pick = k => (typeof obj[k] === 'string' ? obj[k].slice(0, 300) : undefined);
  return JSON.stringify({ _truncated: true, file_path: pick('file_path'), path: pick('path') });
}

// What goes into the `messages` table for a tool call.
function toolRowContent(name, input) {
  try {
    const text = toText(input);
    return FULL_TOOLS.has(name) ? capLarge(text) : text.substring(0, LEGACY_ROW_CAP);
  } catch { return ''; }
}

// What goes on the wire in a `{type:'tool'}` frame. Same large cap for the same tools: a live diff
// card is drawn from the frame, and a reload draws it from the stored row.
function toolFrameInput(name, input) {
  try {
    const text = toText(input);
    return FULL_TOOLS.has(name) ? capLarge(text) : text.substring(0, LEGACY_FRAME_CAP);
  } catch { return ''; }
}

// Where in a turn's text a tool call happened: `at` is the length of the text the RUN had produced
// when the call was made, `base` is how much text came before that run in the turn (0 for a path that
// has one run). Anything that is not a non-negative safe integer is "unknown" — null — which a reader
// renders exactly as a row written before 9.0, so a bad value costs placement and nothing else.
function textOffset(base, at) {
  const ok = n => Number.isSafeInteger(n) && n >= 0;
  if (!ok(base) || !ok(at)) return null;
  const sum = base + at;
  return Number.isSafeInteger(sum) ? sum : null;
}

// ─── What a tool call ANSWERED (release 9.0.0, T3) ──────────────────────────────────────────────
// The CLI answers every tool_use with a tool_result block in a `user` record — `{ tool_use_id, is_error,
// content }`, `content` a string or an array of blocks. The same record shape comes out of the
// `--output-format stream-json` pipe (API and SSH) and out of the interactive TUI's transcript file,
// which is why ONE reader serves all three transports.
//
// What is kept is deliberately small. Until now the studio stored no tool OUTPUT at all, and output is
// where secrets turn up (`env`, `cat .env`, a curl that echoes its headers). So: whether the call
// FAILED is kept for every call, and a one-line preview only for a failed one — the line that says what
// went wrong, which is what a reader scanning a collapsed group wants. A preview of a success is never
// built, so it cannot be sent, stored or exported.
//
// Measured on this machine's own 144 449 results (2 336 of them errors, all string-valued): 53% of the
// errors lead with a bare `Exit code N` line — a naive "first line" would read "Exit code 1" for every
// failed command — and 7% are wrapped in <tool_use_error>…</tool_use_error>; 68% span several lines.
const TOOL_BRIEF_CAP = 160;
const BRIEF_SCAN = 4000;                    // a result can be megabytes; the first lines are all that is read
const ANSI_RE = /\x1b\[[0-9;?]*[ -\/]*[@-~]/g;
const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

// The text of a result's `content`: a string as it is, an array of blocks as its text blocks joined by
// newlines (images, documents and tool references carry no text), anything else as nothing. Bounded.
function toolResultText(content) {
  if (typeof content === 'string') return content.slice(0, BRIEF_SCAN);
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const b of content) {
    if (b && b.type === 'text' && typeof b.text === 'string') {
      out += (out ? '\n' : '') + b.text;
      if (out.length >= BRIEF_SCAN) break;
    }
  }
  return out.slice(0, BRIEF_SCAN);
}

// One line, ~160 characters, for a FAILED call: tags and escapes stripped, the first non-blank line, with a
// bare `Exit code N` joined to the line after it ("Exit code 2 — ls: no such file"). Cut on a code-point
// boundary and marked with an ellipsis. Returns '' when there is nothing to say. Never throws.
function toolResultBrief(content) {
  try {
    const text = toolResultText(content).replace(ANSI_RE, '').replace(/<\/?tool_use_error>/gi, '').replace(CTRL_RE, '');
    const lines = text.split(/\r\n|\r|\n/).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
    if (!lines.length) return '';
    let line = lines[0];
    if (/^Exit code -?\d+$/i.test(line) && lines[1]) line += ' — ' + lines[1];
    if (line.length <= TOOL_BRIEF_CAP) return line;
    return cutSafe(line, TOOL_BRIEF_CAP - 1) + '…';
  } catch { return ''; }
}

// The id that pairs a result with its call. It comes from the CLI (`toolu_…`) but is data all the same: a
// string, bounded, no control characters — or null, and then the pair simply cannot be made.
function cleanToolUseId(id) {
  if (typeof id !== 'string' || !id) return null;
  const clean = id.replace(CTRL_RE, '').slice(0, 80);
  return clean || null;
}

// A tool_result block -> { id, isError, brief }, or null when it is not one / has no usable id.
function toolResultSummary(block) {
  if (!block || block.type !== 'tool_result') return null;
  const id = cleanToolUseId(block.tool_use_id);
  if (!id) return null;
  const isError = block.is_error === true;
  return { id, isError, brief: isError ? toolResultBrief(block.content) : '' };
}

// Every result in a `user` record (stream-json event or transcript line alike). [] for anything else.
function toolResultsOf(rec) {
  if (!rec || rec.type !== 'user') return [];
  const content = rec.message && rec.message.content;
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const b of content) { const s = toolResultSummary(b); if (s) out.push(s); }
  return out;
}

// The WebSocket frame for one result. The only place that spells `type: 'tool_result'`.
function toolResultFrame(sum, extra) {
  return { type: 'tool_result', id: sum.id, isError: !!sum.isError, brief: sum.isError ? String(sum.brief || '') : '', ...extra };
}

// The studio's own plumbing tools: the MCP servers it injects so the agent can ask a question, notify, switch
// the UI mode and poll for the user's clarifications. The user did not ask for them and the chat has other
// ways to show what they do (the question card, the mode chip), so a chat neither shows nor counts them.
// The CLI names an MCP tool `mcp__<server>__<tool>`, and ours live on `_ccs_*` servers — so the names that
// really arrive are `mcp___ccs_set_ui_state__set_ui_state` and friends (three underscores). Every hidden-tool
// check in 9.0.0 compared against the BARE names, never matched, and every tool-using turn showed
// "Integrations: N" for the studio's own calls: found by running a real turn, which a fake `claude` that
// emitted bare names could not show. Bare names stay because a path that strips the prefix would still send
// them; a THIRD-PARTY tool that merely ends in the same word (`mcp__foo__notify_user`) is not ours.
const HIDDEN_TOOLS = new Set([
  'ask_user', 'notify_user', 'set_ui_state', 'check_user_messages',
  'mcp___ccs_ask_user__ask_user', 'mcp___ccs_notify__notify_user',
  'mcp___ccs_set_ui_state__set_ui_state', 'mcp___ccs_user_interrupt__check_user_messages',
]);
function isHiddenTool(name) { return typeof name === 'string' && HIDDEN_TOOLS.has(name); }

module.exports = { isHiddenTool, HIDDEN_TOOLS, toolRowContent, toolFrameInput, textOffset, toolResultText, toolResultBrief, toolResultSummary, toolResultsOf, toolResultFrame, cleanToolUseId, TOOL_BRIEF_CAP, FULL_CAP, LEGACY_ROW_CAP, LEGACY_FRAME_CAP, FULL_TOOLS };
