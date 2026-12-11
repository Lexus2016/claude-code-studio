// A Stop pressed in the middle of a streamed answer.
//
// Text now arrives a few words at a time (stream-events.js), so when the user presses Stop there are dozens of frames
// already on the socket. doStop() resets the streaming state; each late frame then found no streaming element and
// OPENED A BUBBLE OF ITS OWN under the "Stopped" one — while the database, which kept the same late text, showed one
// bubble after a reload. Found in a real browser against a real turn, not by any test: 150 characters in a second bubble.
//
// The page-side rule is `stopLatchVerdict` (what a frame does to the latch) plus three placements: doStop arms it,
// handleWsMsg consults it before anything else, and the server stops sending text after an abort (stream-stop.test.js).
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadFn } from './_load.mjs';

const PAGE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../public/index.html'), 'utf8');
const verdict = loadFn('stopLatchVerdict');

test('a stopped tab drops the frames of the turn it stopped', () => {
  const ts = { _stopLatch: true };
  for (const type of ['text', 'thinking', 'tool', 'tool_result']) assert.strictEqual(verdict(ts, type), 'drop', type);
});

test('a frame that begins or ends a turn clears the latch', () => {
  const ts = { _stopLatch: true };
  for (const type of ['status', 'done', 'error', 'task_started', 'task_resumed']) assert.strictEqual(verdict(ts, type), 'clear', type);
});

test('everything else passes, latched or not (queue, activity, rate limit, the prompt banner…)', () => {
  for (const type of ['queue_update', 'activity_dirty', 'rate_limit', 'input_needed', 'ask_user', 'session_started', 'files_changed', 'engine_alive', 'stream_gap']) {
    assert.strictEqual(verdict({ _stopLatch: true }, type), 'pass', type);
  }
});

test('a tab that was never stopped drops nothing — text, thinking and tools all pass', () => {
  for (const ts of [{}, { _stopLatch: false }, undefined, null]) {
    for (const type of ['text', 'thinking', 'tool', 'tool_result']) assert.strictEqual(verdict(ts, type), 'pass', JSON.stringify(ts) + ' ' + type);
  }
});

test('a frame type that is not ours is never an accident of the lookup (constructor, __proto__, toString)', () => {
  for (const type of ['constructor', '__proto__', 'toString', 'hasOwnProperty', '', undefined, null, 5]) {
    assert.strictEqual(verdict({ _stopLatch: true }, type), 'pass', String(type));
  }
});

test('doStop (the real one) arms the latch, and BEFORE it resets the streaming state', () => {
  const tabState = {};
  const seen = { latchAtReset: null, wsSent: [] };
  Object.assign(globalThis, {
    activeTabId: 'tab1', tabState, getTS: id => (tabState[id] ||= {}),
    cancelStop() {}, openTabs: [{ id: 'tab1', generating: true }], renderTabs() {},
    streaming: { el: null, txt: 'partial answer', toolLog: [], reset() { seen.latchAtReset = !!(tabState.tab1 && tabState.tab1._stopLatch); } },
    isGen: true, generatingTabId: 'tab1', setSendStop() {}, rmStatus() {}, setStatus() {}, t: k => k,
    ws: { readyState: 1, send: x => seen.wsSent.push(JSON.parse(x)) },
  });
  loadFn('doStop')();
  assert.strictEqual(tabState.tab1._stopLatch, true, 'the latch was not armed');
  assert.strictEqual(seen.latchAtReset, true, 'the latch must already be armed when the streaming state is reset');
  assert.deepStrictEqual(seen.wsSent, [{ type: 'stop', tabId: 'tab1' }], 'the stop frame is still sent');
  assert.strictEqual(openTabs[0].generating, false);
});

test('a Stop with no active tab does not arm a latch on the string "undefined"', () => {
  const tabState = {};
  Object.assign(globalThis, { activeTabId: null, tabState, getTS: id => (tabState[id] ||= {}), cancelStop() {}, openTabs: [], renderTabs() {},
    streaming: { el: null, txt: '', toolLog: [], reset() {} }, isGen: false, generatingTabId: null, setSendStop() {}, rmStatus() {}, setStatus() {}, t: k => k, ws: null });
  loadFn('doStop')();
  assert.deepStrictEqual(Object.keys(tabState), []);
});

test('the placement in handleWsMsg: asked before the switch, so before anything is drawn', () => {
  const h = PAGE.slice(PAGE.indexOf('function handleWsMsg(d) {'));
  const ask = h.indexOf('stopLatchVerdict(tabState[tabId], d.type)'), sw = h.indexOf('switch (d.type)');
  assert.ok(ask !== -1 && sw !== -1 && ask < sw, 'handleWsMsg must ask before its switch');
  assert.ok(/if \(_sv === 'drop'\) return;/.test(h) && /_sv === 'clear' && tabState\[tabId\]\) tabState\[tabId\]\._stopLatch = false/.test(h));
});

test('the latch is cleared in ONE place, and never by send(): a late frame of the old turn must not reach a new bubble', () => {
  assert.strictEqual((PAGE.match(/_stopLatch = false/g) || []).length, 1, 'a second place clears the latch');
  const send = PAGE.slice(PAGE.indexOf('async function send()'), PAGE.indexOf('async function send()') + 6000);
  assert.ok(!/_stopLatch/.test(send), 'send() touches the latch');
});
