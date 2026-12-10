// What the chat does with the PARTIAL-message events of `claude -p --output-format stream-json
// --include-partial-messages` (stream-events.js, used by claude-cli.js and claude-ssh.js).
//
// Released 9.0.x never ran the streaming branch of either parser: they looked for `content_block_delta` at the top
// level of a record, and the CLI wraps every one in {"type":"stream_event","event":{…}}. Every fake `claude` in the
// repository spoke the same wrong shape, so every test passed. The gate here is therefore the REAL thing:
// test/fixtures/claude-stream/ holds two turns captured from CLI 2.1.341 (thinking + text + a tool call + text, and a
// turn with a subagent), scrubbed of everything but structure, and they are replayed through the real `_handle` of
// both parsers and compared with the same turn replayed WITHOUT its partial events (what 9.0.x actually did).
//
//  1. the state machine, one rule at a time (synthetic events, including the shapes the fixtures cannot show);
//  2. the fixtures through ClaudeCLI._handle and ClaudeSSH._handle;
//  3. the legacy top-level shape, which older CLIs and old fakes spoke, still works;
//  4. a viewer that is AWAY: WsProxy keeps 1000 frames, and with text arriving a few words at a time that is a few
//     minutes of ONE answer — everything after it (the calls, their answers, `done`, `error`) was dropped. The real
//     WsProxy, lifted from server.js, is fed thousands of text frames and then the frames that matter;
//  5. the source: neither parser keeps a private copy, and the consumers that would have written per call do not.
//
// Run: node test/stream-events.test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function check(label, fn) {
  try { fn(); pass++; console.log(`  ok   ${label}`); }
  catch (e) { fail++; console.error(`  FAIL ${label} — ${e.message}`); }
}

const ROOT = path.join(__dirname, '..');
const SE = require('../stream-events.js');
const ClaudeCLI = require('../claude-cli.js');
const ClaudeSSH = require('../claude-ssh.js');
const FIX = path.join(__dirname, 'fixtures', 'claude-stream');
const load = (f) => fs.readFileSync(path.join(FIX, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

// ── a recording handler: what the server would be called with ─────────────────────────────────────
function recorder() {
  const rec = { text: '', texts: 0, thinking: '', tools: [], results: [], order: [] };
  const h = {
    _st: SE.newStreamState(),
    onText: (t) => { rec.text += t; rec.texts++; rec.order.push('text'); },
    onThinking: (t) => { rec.thinking += t; },
    // what T2 stores with every call: how much text existed when it was made
    onTool: (name, input, id) => { rec.tools.push({ name, input, id, at: rec.text.length }); rec.order.push('tool'); },
    onToolResult: (r) => { rec.results.push(r.id + ':' + r.isError); },
    onUsage: () => {},
  };
  return { rec, h };
}
// `_handle` does not touch `this`, so the real method runs without constructing a process-spawning client
const cliHandle = (data, h) => ClaudeCLI.prototype._handle.call(Object.create(ClaudeCLI.prototype), data, h);
const sshHandle = (data, h) => ClaudeSSH.prototype._handle.call(Object.create(ClaudeSSH.prototype), data, h);
const play = (records, handle) => { const r = recorder(); for (const d of records) handle(d, r.h); return r.rec; };

const isPartial = (r) => r.type === 'stream_event';
const withoutPartials = (recs) => recs.filter((r) => !isPartial(r));
// the shape older CLIs, and every fake before 9.0.2, spoke: the same event, NOT wrapped
const unwrapped = (recs) => recs.map((r) => (isPartial(r) ? { ...r.event, parent_tool_use_id: r.parent_tool_use_id, session_id: r.session_id } : r));

// ── 1. the state machine ──────────────────────────────────────────────────────────────────────────
console.log('stream-events.js:');
const sh = (type, extra = {}) => ({ type: 'stream_event', parent_tool_use_id: null, event: { type, ...extra } });
const start = (id) => sh('message_start', { message: { id } });
const blockStart = (index, type) => sh('content_block_start', { index, content_block: { type } });
const delta = (index, d) => sh('content_block_delta', { index, delta: d });
const textDelta = (index, text) => delta(index, { type: 'text_delta', text });
const record = (id, ...blocks) => ({ type: 'assistant', parent_tool_use_id: null, message: { id, content: blocks } });
const T = (text) => ({ type: 'text', text });
const U = (id, name, input) => ({ type: 'tool_use', id, name, input });
const run = (records, handle = cliHandle) => play(records, handle);

check('a stream_event is unwrapped; an old top-level event is read the same way; a plain record is not an event', () => {
  assert.strictEqual(SE.partialEvent(textDelta(0, 'x')).type, 'content_block_delta');
  assert.strictEqual(SE.partialEvent({ type: 'content_block_delta', delta: {} }).type, 'content_block_delta');
  assert.strictEqual(SE.partialEvent({ type: 'assistant', message: {} }), null);
  assert.strictEqual(SE.partialEvent({ type: 'stream_event' }), null, 'a wrapper with no event');
  assert.strictEqual(SE.partialEvent(null), null);
  assert.strictEqual(SE.partialEvent({ type: 'stream_event', event: [] }), null, 'an array is not an event');
});

check('text streams as it is written: every delta is a call, the complete record adds nothing', () => {
  const r = run([start('m1'), blockStart(0, 'text'), textDelta(0, 'Hel'), textDelta(0, 'lo'), record('m1', T('Hello'))]);
  assert.strictEqual(r.text, 'Hello');
  assert.strictEqual(r.texts, 2, 'two deltas, and the record was skipped');
});

check('dedupe is by MESSAGE ID and order, not block index: a tool at index 0 and text at index 1', () => {
  // The stream numbers blocks 0 (tool_use) and 1 (text); each record carries ONE block, so its own array has
  // index 0 for both. An index-based check matches the tool record's index 0 against nothing and the text
  // record's index 0 against... the TOOL's streamed index, emitting the text twice.
  const r = run([
    start('m1'), blockStart(0, 'tool_use'), delta(0, { type: 'input_json_delta', partial_json: '{}' }),
    blockStart(1, 'text'), textDelta(1, 'after '), textDelta(1, 'the tool'),
    record('m1', U('t1', 'Bash', { command: 'ls' })), record('m1', T('after the tool')),
  ]);
  assert.strictEqual(r.text, 'after the tool', r.text);
  assert.deepStrictEqual(r.tools.map((t) => t.id), ['t1']);
});

check('thinking, then text: the thinking record at its own index does not swallow the text record', () => {
  const r = run([
    start('m1'), blockStart(0, 'thinking'), delta(0, { type: 'thinking_delta', thinking: 'hm' }),
    blockStart(1, 'text'), textDelta(1, 'answer'),
    record('m1', { type: 'thinking', thinking: 'hm' }), record('m1', T('answer')),
  ]);
  assert.strictEqual(r.text, 'answer');
  assert.strictEqual(r.thinking, 'hm', 'thinking is delivered once');
});

check('a block that streamed NOTHING does not swallow its record (this CLI streams thinking as empty strings)', () => {
  const r = run([
    start('m1'), blockStart(0, 'thinking'), delta(0, { type: 'thinking_delta', thinking: '' }),
    record('m1', { type: 'thinking', thinking: 'the real text' }),
  ]);
  assert.strictEqual(r.thinking, 'the real text');
});

check('"text was emitted" belongs to the RUN: message_start does not reset it, so two messages stay apart', () => {
  const r = run([
    start('m1'), blockStart(0, 'text'), textDelta(0, 'First.'), record('m1', T('First.')),
    start('m2'), blockStart(0, 'text'), textDelta(0, 'Second.'), record('m2', T('Second.')),
  ]);
  assert.strictEqual(r.text, 'First.\n\nSecond.', JSON.stringify(r.text));
});

check('…and so do two text blocks of ONE message', () => {
  const r = run([
    start('m1'), blockStart(0, 'text'), textDelta(0, 'A'), record('m1', T('A')),
    blockStart(2, 'text'), textDelta(2, 'B'), record('m1', T('B')),
  ]);
  assert.strictEqual(r.text, 'A\n\nB');
});

check('a SUBAGENT\'s partial events are not unwrapped: they neither speak nor reset the main message', () => {
  const sub = (e) => ({ type: 'stream_event', parent_tool_use_id: 'toolu_parent', event: e });
  const r = run([
    start('m1'), blockStart(0, 'text'), textDelta(0, 'Main one.'), record('m1', T('Main one.')),
    sub({ type: 'message_start', message: { id: 'msub' } }),
    sub({ type: 'content_block_start', index: 0, content_block: { type: 'text' } }),
    sub({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'SUBAGENT-WORDS' } }),
    start('m2'), blockStart(0, 'text'), textDelta(0, 'Main two.'), record('m2', T('Main two.')),
  ]);
  assert.strictEqual(r.text, 'Main one.\n\nMain two.', r.text);
});

check('…and a subagent\'s COMPLETE record keeps the path it always had: emitted whole, behind the separator', () => {
  const r = run([
    start('m1'), blockStart(0, 'text'), textDelta(0, 'Main.'), record('m1', T('Main.')),
    { type: 'assistant', parent_tool_use_id: 'toolu_parent', message: { id: 'msub', content: [T('From the subagent.')] } },
  ]);
  assert.strictEqual(r.text, 'Main.\n\nFrom the subagent.');
});

check('no streaming at all (a CLI without partial messages): records are emitted whole, as before', () => {
  const r = run([record('m1', T('One.')), record('m2', T('Two.'))]);
  assert.strictEqual(r.text, 'One.\n\nTwo.');
  assert.strictEqual(r.texts, 3, 'the first record, then a separator and the second');
});

check('a record with no message id belongs to the message the stream is in', () => {
  const r = run([start('m1'), blockStart(0, 'text'), textDelta(0, 'x'), { type: 'assistant', message: { content: [T('x')] } }]);
  assert.strictEqual(r.text, 'x');
});

check('the same text in two different messages is not mistaken for a duplicate', () => {
  const r = run([
    start('m1'), blockStart(0, 'text'), textDelta(0, 'Done.'), record('m1', T('Done.')),
    start('m2'), blockStart(0, 'text'), textDelta(0, 'Done.'), record('m2', T('Done.')),
  ]);
  assert.strictEqual(r.text, 'Done.\n\nDone.');
});

check('a missing or odd sink never throws (no onText, no onThinking, junk events)', () => {
  const st = SE.newStreamState();
  for (const ev of [null, undefined, 1, 'x', {}, { type: 'content_block_delta' }, { type: 'content_block_delta', delta: 5 }, { type: 'message_start', message: 3 }]) {
    SE.onPartial(st, ev, {});
  }
  SE.emitText(st, 'm', 'text', {});
  SE.emitThinking(st, 'm', 'think', {});
  assert.ok(true);
});

check('state is bounded: counters of finished messages are dropped at the next message_start', () => {
  const r = recorder();
  for (let i = 0; i < 5000; i++) {
    cliHandle(start('m' + i), r.h); cliHandle(blockStart(0, 'text'), r.h); cliHandle(textDelta(0, 'w'), r.h);
    cliHandle(record('m' + i, T('w')), r.h);
  }
  assert.ok(r.h._st.counts.size <= 1, 'counts held for ' + r.h._st.counts.size + ' messages');
});

check('linear: 100 000 deltas are read in well under a second', () => {
  const r = recorder(); const t0 = Date.now();
  cliHandle(start('m1'), r.h); cliHandle(blockStart(0, 'text'), r.h);
  const d = textDelta(0, 'ab');
  for (let i = 0; i < 100000; i++) cliHandle(d, r.h);
  const ms = Date.now() - t0;
  assert.strictEqual(r.rec.texts, 100000);
  assert.ok(ms < 2000, ms + ' ms');
  console.log(`         (${ms} ms)`);
});

// ── 2. the real captures, through the real parsers ────────────────────────────────────────────────
for (const [name, parserName, handle] of [
  ['haiku-bash-2.1.341.jsonl', 'ClaudeCLI', cliHandle], ['haiku-agent-2.1.341.jsonl', 'ClaudeCLI', cliHandle],
  ['haiku-bash-2.1.341.jsonl', 'ClaudeSSH', sshHandle], ['haiku-agent-2.1.341.jsonl', 'ClaudeSSH', sshHandle],
]) {
  console.log(`\n${name} through ${parserName}._handle:`);
  const all = load(name);
  const streamed = play(all, handle);
  const flat = play(withoutPartials(all), handle);                  // what 9.0.x did: only the complete records

  check('there are partial events in the capture, and more text calls than messages', () => {
    assert.ok(all.filter(isPartial).length > 10);
    assert.ok(streamed.texts > flat.texts, `${streamed.texts} streamed calls vs ${flat.texts} whole`);
  });
  check('the text is IDENTICAL to the records-only path (nothing lost, nothing doubled, same separators)', () => {
    assert.strictEqual(streamed.text, flat.text);
    assert.ok(streamed.text.length > 20);
  });
  check('no duplicate text: every neutral token of the capture appears exactly once', () => {
    const tokens = streamed.text.match(/m\d+\.b\d+\.d\d+/g) || [];
    assert.ok(tokens.length >= 6);
    assert.strictEqual(new Set(tokens).size, tokens.length, 'a token repeats: ' + streamed.text);
  });
  check('onTool: the same calls, in the same order, with the same ids and inputs', () => {
    assert.deepStrictEqual(streamed.tools.map((t) => [t.name, t.id, t.input]), flat.tools.map((t) => [t.name, t.id, t.input]));
    assert.ok(streamed.tools.length >= 1);
  });
  check('onTool: the text length at EACH call is identical, so a stored text_at cannot shift (release 9.0.0, T2)', () => {
    assert.deepStrictEqual(streamed.tools.map((t) => t.at), flat.tools.map((t) => t.at));
  });
  check('the answers to calls are delivered the same way', () => {
    assert.deepStrictEqual(streamed.results, flat.results);
  });
  check('the first text arrives BEFORE the first call, as it was written', () => {
    assert.strictEqual(streamed.order[0], 'text');
    assert.ok(streamed.order.indexOf('text') < streamed.order.indexOf('tool'));
  });
  check('the legacy top-level shape gives the same result as the wrapped one', () => {
    const legacy = play(unwrapped(all), handle);
    assert.strictEqual(legacy.text, streamed.text);
    assert.deepStrictEqual(legacy.tools, streamed.tools);
    assert.strictEqual(legacy.texts, streamed.texts);
  });
}

console.log('\nthe subagent capture:');
check('the capture really has a subagent, and the CLI sends it as complete records only (no partial events of its own)', () => {
  const all = load('haiku-agent-2.1.341.jsonl');
  const sub = all.filter((r) => r.parent_tool_use_id);
  assert.ok(sub.length >= 2, 'no subagent records');
  assert.ok(sub.every((r) => r.type !== 'stream_event'), 'measured on 2.1.341: a subagent streams nothing — if this fails, re-read stream-events.js');
});
check('the subagent\'s own tool call is still reported, as it always was', () => {
  const rec = play(load('haiku-agent-2.1.341.jsonl'), cliHandle);
  assert.deepStrictEqual(rec.tools.map((t) => t.name), ['Agent', 'Bash']);
});
check('a subagent\'s partial events injected into the real capture change nothing', () => {
  const all = load('haiku-agent-2.1.341.jsonl');
  const at = all.findIndex((r) => r.type === 'user' && r.parent_tool_use_id);
  const noise = [
    { type: 'stream_event', parent_tool_use_id: 'toolu_x', event: { type: 'message_start', message: { id: 'msg_sub' } } },
    { type: 'stream_event', parent_tool_use_id: 'toolu_x', event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } } },
    { type: 'stream_event', parent_tool_use_id: 'toolu_x', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'SUBAGENT-NOISE' } } },
  ];
  const noisy = [...all.slice(0, at), ...noise, ...all.slice(at)];
  assert.strictEqual(play(noisy, cliHandle).text, play(all, cliHandle).text);
});

const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const cli = read('claude-cli.js'), ssh = read('claude-ssh.js'), server = read('server.js');

// ── 4. a viewer that is away ──────────────────────────────────────────────────────────────────────
console.log('\nmergeFrames (buffering for a viewer that is away):');
const F = (o) => JSON.stringify(o);
check('two text frames of the same destination become one, text joined, other fields kept', () => {
  const m = SE.mergeFrames(F({ type: 'text', text: 'ab', tabId: 't1' }), F({ type: 'text', text: 'cd', tabId: 't1' }), 100);
  assert.deepStrictEqual(JSON.parse(m), { type: 'text', text: 'abcd', tabId: 't1' });
});
check('never across tabs, agents or kinds: text must not move between chats or speakers', () => {
  const base = { type: 'text', text: 'x', tabId: 't1', agent: 'a' };
  for (const other of [{ ...base, tabId: 't2' }, { ...base, agent: 'b' }, { type: 'thinking', text: 'x', tabId: 't1', agent: 'a' }, { type: 'text', text: 'x', tabId: 't1' }, { ...base, extra: 1 }]) {
    assert.strictEqual(SE.mergeFrames(F(base), F(other), 100), null, JSON.stringify(other));
  }
});
check('thinking merges with thinking only', () => {
  assert.ok(SE.mergeFrames(F({ type: 'thinking', text: 'a' }), F({ type: 'thinking', text: 'b' }), 100));
  assert.strictEqual(SE.mergeFrames(F({ type: 'thinking', text: 'a' }), F({ type: 'text', text: 'b' }), 100), null);
});
check('a frame that is not text, or is a replay (catchUp), is never merged', () => {
  for (const o of [{ type: 'tool', tool: 'Bash' }, { type: 'done' }, { type: 'tool_result', id: 'x' }]) {
    assert.strictEqual(SE.mergeFrames(F({ type: 'text', text: 'a' }), F(o), 100), null);
    assert.strictEqual(SE.mergeFrames(F(o), F({ type: 'text', text: 'a' }), 100), null);
  }
  assert.strictEqual(SE.mergeFrames(F({ type: 'text', text: 'a', catchUp: true }), F({ type: 'text', text: 'b', catchUp: true }), 100), null);
});
check('the merged text stays under the bound, so keeping the tail costs O(1) per frame and not O(n)', () => {
  assert.ok(SE.mergeFrames(F({ type: 'text', text: 'a'.repeat(50) }), F({ type: 'text', text: 'b'.repeat(50) }), 100));
  assert.strictEqual(SE.mergeFrames(F({ type: 'text', text: 'a'.repeat(50) }), F({ type: 'text', text: 'b'.repeat(51) }), 100), null);
  assert.ok(SE.mergeFrames(F({ type: 'text', text: 'a' }), F({ type: 'text', text: 'b' }), 0), 'a missing bound falls back to a default');
});
check('it never throws, whatever it is handed', () => {
  for (const [a, b] of [[undefined, 'x'], ['{', '{"type":"text","text":"a"}'], ['{"type":"text","text":"a"}', '{"type":"text"'], [null, null], [5, {}],
                         ['{"type":"text","text":1}', '{"type":"text","text":"a"}'], ['{"type":"text"}', '{"type":"text","text":"a"}'], ['[]', '[]']]) {
    assert.strictEqual(SE.mergeFrames(a, b, 100), null);
  }
});
check('what is merged is exactly what was said: 4 000 random pieces, every character, in order', () => {
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  let want = '', raw = null; const entries = [];
  for (let i = 0; i < 4000; i++) {
    const piece = 'é\n"\\😀 xyz'.slice(0, 1 + Math.floor(rnd() * 8)) + i;
    want += piece;
    const next = F({ type: 'text', text: piece, tabId: 't' });
    const m = raw === null ? null : SE.mergeFrames(raw, next, 300);
    if (m !== null) raw = m; else { if (raw !== null) entries.push(raw); raw = next; }
  }
  entries.push(raw);
  assert.strictEqual(entries.map((e) => JSON.parse(e).text).join(''), want);
  assert.ok(entries.length < 4000 / 20, 'barely merged: ' + entries.length);
});

console.log('\nWsProxy (the real class, lifted from server.js) with the viewer away:');
function loadProxy() {
  const at = server.indexOf('class WsProxy {');
  assert.notStrictEqual(at, -1, 'class WsProxy is gone from server.js — update this test');
  const end = server.indexOf('\n}\n', at);
  const cap = server.match(/const PROXY_MERGE_MAX_CHARS = (\d+);/);
  assert.ok(cap, 'PROXY_MERGE_MAX_CHARS is gone');
  return new Function('streamEvents', `const PROXY_MERGE_MAX_CHARS = ${cap[1]};\n${server.slice(at, end + 2)}\nreturn WsProxy;`)(SE);
}
const fakeWs = () => { const w = { readyState: 1, got: [], send(x) { w.got.push(JSON.parse(x)); } }; return w; };
function awayTurn(WsProxy, n) {
  const proxy = new WsProxy(null);                        // the browser is away
  let want = '';
  for (let i = 0; i < n; i++) { const t = 'w' + i + ' '; want += t; proxy.send(F({ type: 'text', text: t, tabId: 'tab' })); }
  proxy.send(F({ type: 'tool', tool: 'Bash', id: 'toolu_1', tabId: 'tab' }));
  proxy.send(F({ type: 'tool_result', id: 'toolu_1', isError: false, tabId: 'tab' }));
  proxy.send(F({ type: 'text', text: 'after ', tabId: 'tab' })); want += 'after ';
  proxy.send(F({ type: 'done', tabId: 'tab' }));
  const back = fakeWs();
  proxy.attach(back);
  return { proxy, back, want };
}
check('20 000 text frames while away, then a call, its answer, more text and `done`: every frame that matters arrives', () => {
  const { back, want } = awayTurn(loadProxy(), 20000);
  assert.deepStrictEqual(back.got.filter((f) => f.type !== 'text').map((f) => f.type), ['tool', 'tool_result', 'done']);
  assert.strictEqual(back.got.filter((f) => f.type === 'text').map((f) => f.text).join(''), want, 'the text is not exactly what was said');
  assert.ok(!back.got.some((f) => f.type === 'stream_gap'), 'a gap was reported although nothing was dropped');
});
check('…and it took a handful of entries, not twenty thousand', () => {
  const { proxy } = (() => { const P = loadProxy(); const p = new P(null); for (let i = 0; i < 20000; i++) p.send(F({ type: 'text', text: 'w' + i + ' ', tabId: 'tab' })); return { proxy: p }; })();
  assert.ok(proxy._buffer.length < 200, 'entries: ' + proxy._buffer.length);
  assert.ok(!proxy._dropped, 'dropped: ' + proxy._dropped);
});
check('frames of ANOTHER tab are never folded into this one\'s text', () => {
  const P = loadProxy(); const p = new P(null);
  p.send(F({ type: 'text', text: 'A', tabId: 'a' })); p.send(F({ type: 'text', text: 'B', tabId: 'b' })); p.send(F({ type: 'text', text: 'A2', tabId: 'a' }));
  const w = fakeWs(); p.attach(w);
  assert.deepStrictEqual(w.got.map((f) => [f.tabId, f.text]), [['a', 'A'], ['b', 'B'], ['a', 'A2']]);
});
check('a viewer that is present still gets every frame as it is, unbuffered', () => {
  const P = loadProxy(); const w = fakeWs(); const p = new P(w);
  p.send(F({ type: 'text', text: 'a' })); p.send(F({ type: 'text', text: 'b' }));
  assert.deepStrictEqual(w.got.map((f) => f.text), ['a', 'b']);
  assert.strictEqual(p._buffer.length, 0);
});
check('the cap still holds for frames that cannot be merged, and says so', () => {
  const P = loadProxy(); const p = new P(null);
  for (let i = 0; i < 1500; i++) p.send(F({ type: 'tool', tool: 'T' + i }));
  const w = fakeWs(); p.attach(w);
  assert.strictEqual(w.got.filter((f) => f.type === 'tool').length, 1000);
  assert.deepStrictEqual(w.got.filter((f) => f.type === 'stream_gap').map((f) => f.dropped), [500]);
});
check('WsProxy.send merges through mergeFrames, ahead of the cap', () => {
  const body = server.slice(server.indexOf('class WsProxy {'), server.indexOf('  attach(newWs)'));
  const m = body.indexOf('streamEvents.mergeFrames('), c = body.indexOf('this._buffer.length < 1000');
  assert.ok(m !== -1 && c !== -1 && m < c, 'the merge must come before the cap test');
  assert.ok(/const streamEvents = require\('\.\/stream-events'\)/.test(server));
});

// ── 5. the source ─────────────────────────────────────────────────────────────────────────────────
console.log('\nsource:');
check('both parsers read partial events through stream-events.js and keep no private copy', () => {
  for (const [f, src] of [['claude-cli.js', cli], ['claude-ssh.js', ssh]]) {
    assert.ok(/streamEvents\.partialEvent\(data\)/.test(src), f + ' does not call partialEvent');
    assert.ok(/streamEvents\.emitText\(/.test(src), f + ' does not call emitText');
    assert.ok(!/content_block_delta/.test(src), f + ' reads content_block_delta by itself again');
    assert.ok(!/_deltaBlocks|_hasEmittedText/.test(src), f + ' has the per-message state back');
  }
});
check('the run-level state is made once per send(), not per message', () => {
  assert.ok(/_st: streamEvents\.newStreamState\(\)/.test(cli) && /_st: streamEvents\.newStreamState\(\)/.test(ssh));
  assert.ok(!/message_start/.test(cli) && !/message_start/.test(ssh), 'a parser resets something at message_start by itself');
});
check('the consumers do not write per call: partial_text is on a timer and the thinking log is gone', () => {
  assert.ok(/const PARTIAL_TEXT_EVERY_MS = \d+/.test(server));
  assert.strictEqual((server.match(/Date\.now\(\) - lastPartialAt >= PARTIAL_TEXT_EVERY_MS/g) || []).length, 2, 'both chat runners throttle');
  assert.ok(!/chunkCount/.test(server), 'a per-call counter came back');
  assert.ok(!/onThinking fired/.test(server), 'a per-thinking-call log line came back');
});
check('every fixture file is in the repository and scrubbed (no path, no address, no token-looking string)', () => {
  for (const f of fs.readdirSync(FIX).filter((x) => x.endsWith('.jsonl'))) {
    const t = fs.readFileSync(path.join(FIX, f), 'utf8');
    assert.ok(!/\/Users\/|\/home\/|@[a-z0-9-]+\.[a-z]{2,}|sk-ant|Bearer /i.test(t), f + ' looks unscrubbed');
  }
});

console.log(`\nstream-events: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
