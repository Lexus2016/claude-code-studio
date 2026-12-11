/**
 * stream-events.js — how the studio reads the PARTIAL-message events of
 * `claude --output-format stream-json --include-partial-messages`
 *
 * One reader for both transports (claude-cli.js, claude-ssh.js). They each carried a private copy of this logic and
 * the copies had drifted; more to the point, BOTH copies listened for a shape the CLI does not send.
 *
 * What the CLI actually sends (measured on 2.1.341, scrubbed captures in test/fixtures/claude-stream/):
 *
 *     {"type":"stream_event","event":{"type":"content_block_delta","index":1,
 *                                      "delta":{"type":"text_delta","text":"…"}},
 *      "parent_tool_use_id":null,"api_message_id":"msg_…","session_id":"…","uuid":"…"}
 *
 * The parsers looked for `data.type === 'content_block_delta'` at the TOP level, which is the Anthropic API's own
 * streaming format, so the whole streaming branch — and the "text appears as it is written" the 100 ms throttled
 * renderer was built for — never ran. The chat got each message whole, when the CLI had finished writing it. Tests
 * passed because every fake `claude` in this repository spoke the same wrong shape.
 *
 * Rules, each one pinned by test/stream-events.test.js against the real captures:
 *
 *  - Only the TOP-LEVEL agent's events are unwrapped (`parent_tool_use_id` empty). A subagent's `message_start`,
 *    unwrapped, would reset the main message's state in the middle of its stream. The CLI sends a subagent's work
 *    as complete `assistant` / `user` records only (measured), which keep the complete-record path they always had.
 *  - A complete `assistant` record repeats text the stream already delivered, and is matched to it by MESSAGE ID and
 *    by order, never by block index: a record carries one block (index 0 in its own array) while the stream numbers
 *    the blocks of the whole message, so with thinking + text + a tool call the indices simply do not line up.
 *  - "Has text been emitted" belongs to the RUN, not the message. Resetting it at every `message_start` is what glued
 *    one message's last word to the next message's first ("…the file.Found it"): the separator between two messages'
 *    text is exactly this flag.
 *  - Only a block that really emitted text counts as streamed. The CLI sends `thinking_delta`s with an EMPTY string
 *    here (thinking is summarised; only an estimate of tokens travels), so a block that streamed nothing must not
 *    swallow its record.
 *  - A CLI that does not stream at all (no `stream_event`, no top-level deltas) leaves every counter at zero and the
 *    records are emitted whole, as before.
 *
 * The state is per RUN (one `send()`): make it with newStreamState() and keep it on the handler object.
 */

'use strict';

// The partial-message event types. Older CLIs, and every fake before this module, send these at the top level.
const PARTIAL_TYPES = new Set(['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);

function newStreamState() {
  return {
    msgId: '',               // the message the stream is inside right now
    counts: new Map(),       // message id -> { text, thinking }: blocks that EMITTED and whose record has not arrived yet
    seen: new Set(),         // `${kind}:${index}` of the blocks counted in the current message
    hasText: false,          // some text has been emitted in this run (the separator rule)
  };
}

// The inner event when `data` is a partial-message event of the top-level agent, else null.
function partialEvent(data) {
  if (!data || typeof data !== 'object') return null;
  if (data.parent_tool_use_id) return null;                     // a subagent: leave it to the complete records
  if (data.type === 'stream_event') {
    const ev = data.event;
    return ev && typeof ev === 'object' && !Array.isArray(ev) ? ev : null;
  }
  return PARTIAL_TYPES.has(data.type) ? data : null;
}

function countsFor(st, id) {
  let c = st.counts.get(id);
  if (!c) { c = { text: 0, thinking: 0 }; st.counts.set(id, c); }
  return c;
}

function firstOfBlock(st, kind, index) {
  const k = kind + ':' + index;
  if (st.seen.has(k)) return;
  st.seen.add(k);
  countsFor(st, st.msgId)[kind]++;
}

// Drives h.onText / h.onThinking from one partial event. `h` may lack either; a missing sink drops that kind.
function onPartial(st, ev, h) {
  if (!ev || typeof ev !== 'object') return;
  switch (ev.type) {
    case 'message_start':
      // The previous message's records have all arrived by now, so its counters are dead weight (a long run has
      // thousands of messages). `hasText` is deliberately NOT touched.
      st.counts.clear(); st.seen.clear();
      st.msgId = ev.message && typeof ev.message.id === 'string' ? ev.message.id : '';
      return;
    case 'content_block_start':
      // The paragraph break between this message's text and the previous one's. Emitted here for a streamed block
      // and by emitText() for a whole one, so there is exactly one rule and two places that apply it.
      if (ev.content_block && ev.content_block.type === 'text' && h.onText && st.hasText) h.onText('\n\n');
      return;
    case 'content_block_delta': {
      const d = ev.delta;
      if (!d || typeof d !== 'object') return;
      const index = Number.isInteger(ev.index) ? ev.index : 0;
      if (d.type === 'text_delta' && d.text && h.onText) {
        firstOfBlock(st, 'text', index);
        st.hasText = true;
        h.onText(d.text);
      } else if (d.type === 'thinking_delta' && d.thinking && h.onThinking) {
        firstOfBlock(st, 'thinking', index);
        h.onThinking(d.thinking);
      }
      return;
    }
    default:
  }
}

// True (and one block's worth consumed) when the stream already delivered a block of this kind of this message.
// A record without an id belongs to the message the stream is in.
function takeStreamed(st, id, kind) {
  const key = typeof id === 'string' && id ? id : st.msgId;
  const c = st.counts.get(key);
  if (c && c[kind] > 0) { c[kind]--; return true; }
  return false;
}

// A text block of a COMPLETE assistant record. Skipped when the stream delivered it; otherwise emitted whole, behind
// the same paragraph break a streamed block gets.
function emitText(st, id, text, h) {
  if (!text || !h.onText) return;
  if (takeStreamed(st, id, 'text')) return;
  if (st.hasText) h.onText('\n\n');
  st.hasText = true;
  h.onText(text);
}

function emitThinking(st, id, thinking, h) {
  if (!thinking || !h.onThinking) return;
  if (takeStreamed(st, id, 'thinking')) return;
  h.onThinking(thinking);
}

// ── Buffering for a viewer that is away ───────────────────────────────────────────────────────────────────────────────
// A turn now sends a text frame per few words (tens per second) instead of one per message. WsProxy keeps at most 1000
// frames for a browser that is away (a reload, a laptop lid, a dropped Wi-Fi) and drops the rest — and a thousand
// frames is now a few minutes of ONE answer, so what got dropped was the frames that matter: the calls, their answers,
// `done`, `error`. `mergeFrames` lets the buffer keep the same text in a handful of entries instead.

const MERGEABLE = /^\{"type":"(text|thinking)"/;

// `prevRaw` and `nextRaw` are two serialized frames (JSON strings), `prevRaw` already buffered. When both are the same
// kind of text frame for the same destination, returns ONE frame whose text is the two joined; otherwise null (and the
// caller buffers `nextRaw` as its own entry). Rules: same `type`, and every other field equal — a tab id, an agent id,
// anything — so text never moves between a chat and another or between two agents; never a frame that already says it
// is a replay (`catchUp`); and the merged text stays under `maxText` characters, which is what keeps an away viewer's
// buffer from costing O(n²) to maintain (the tail is parsed and rebuilt on every frame). Never throws.
function mergeFrames(prevRaw, nextRaw, maxText) {
  if (typeof prevRaw !== 'string' || typeof nextRaw !== 'string') return null;
  const kind = MERGEABLE.exec(nextRaw);
  if (!kind || !prevRaw.startsWith('{"type":"' + kind[1] + '"')) return null;
  let a, b;
  try { a = JSON.parse(prevRaw); b = JSON.parse(nextRaw); } catch { return null; }
  if (!a || !b || typeof a.text !== 'string' || typeof b.text !== 'string') return null;
  if (a.catchUp || b.catchUp) return null;
  if (a.text.length + b.text.length > (maxText > 0 ? maxText : 4096)) return null;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return null;
  for (const k of keys) if (k !== 'text' && (!(k in b) || a[k] !== b[k])) return null;
  a.text += b.text;
  return JSON.stringify(a);
}

module.exports = { newStreamState, partialEvent, onPartial, emitText, emitThinking, takeStreamed, mergeFrames };
