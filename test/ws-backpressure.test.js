// A slow viewer must be REPAIRED, not just skipped (9.0.0 plan, pack A items 5 and 13).
//
// A terminal stream is stateful: cursor moves, colours, mode switches. The server used to drop
// each chunk once ws.bufferedAmount passed 4 MB and carry on, which leaves a hole nothing ever
// fills — the screen stays garbled until something happens to redraw it, and a TUI that only
// repaints what changed never does. The sink in ws-backpressure.js drops while the browser is
// behind, then asks the bridge for a full repaint (tmux's own copy of the screen, modes included)
// once the send buffer has drained, and resumes.
//
// The modes half: capture-pane carries text and colours, never modes. Claude Code turns bracketed
// paste on at startup, so a viewer that attaches later never saw it and pasted a multi-line block
// as bare lines — each newline an Enter. modeSequences() turns what tmux reports into the escapes
// that put a viewer's terminal in the same state. (The real-tmux side is in
// terminal-bridge.integration.test.js.)
//
//   1. MODES   — modeSequences, pure.
//   2. SINK    — createBackpressureSink against a fake socket and a fake bridge handle.
//   3. WIRING  — both terminal sockets in server.js go through the sink.
//
// Run: node test/ws-backpressure.test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { modeSequences } = require('../terminal-bridge');
const { createBackpressureSink, DEFAULT_LIMIT, DEFAULT_RESUME } = require('../ws-backpressure');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch { fail++; console.error(`  FAIL ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(pred, ms = 2000) { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await sleep(5); } return pred(); }
const E = '\x1b';

(async () => {
  console.log('1. modeSequences');
  const off = { alt: false, cursor: true, appCursor: false, appKeypad: false, bracketedPaste: false, focus: false, mouseX10: false, mouseButton: false, mouseAny: false, mouseSgr: false, mouseUtf8: false };
  const o = modeSequences(off);
  check('an ordinary pane: the normal buffer is selected and paste, focus and mouse are spelled OFF', [o.before, o.after.includes(`${E}[?2004l`), o.after.includes(`${E}[?1004l`), o.after.includes(`${E}[?1000h`)], [`${E}[?1049l`, true, true, false]);
  check('bracketed paste ON is what keeps a multi-line paste from submitting line by line', modeSequences({ ...off, bracketedPaste: true }).after.includes(`${E}[?2004h`), true);
  check('a pane on the alternate screen: leave, then enter — so the result is the same from either buffer', modeSequences({ ...off, alt: true }).before, `${E}[?1049l${E}[?1049h`);
  check('"before" is only ever the buffer switch (entering the alternate screen clears it, so it must come first)',
    [modeSequences({ ...off, alt: true, bracketedPaste: true, cursor: false }).before.replace(/\x1b\[\?1049[hl]/g, '')], ['']);
  check('cursor visibility follows the pane', [modeSequences({ ...off, cursor: false }).after.includes(`${E}[?25l`), modeSequences(off).after.includes(`${E}[?25h`)], [true, true]);
  check('application cursor keys and keypad', [modeSequences({ ...off, appCursor: true }).after.includes(`${E}[?1h`), modeSequences({ ...off, appKeypad: true }).after.includes(`${E}=`), modeSequences(off).after.includes(`${E}>`)], [true, true, true]);
  const mouse = (over) => modeSequences({ ...off, ...over }).after;
  check('mouse tracking: every level is reset, then only the reported one is set',
    [mouse({ mouseButton: true }).includes(`${E}[?1000l${E}[?1002l${E}[?1003l${E}[?1002h`), mouse({ mouseX10: true }).includes(`${E}[?1000h`)], [true, true]);
  check('…and the levels are exclusive: any-motion wins over button wins over press', [mouse({ mouseAny: true, mouseButton: true, mouseX10: true }).includes(`${E}[?1003h`), mouse({ mouseAny: true, mouseButton: true, mouseX10: true }).includes(`${E}[?1002h`), mouse({ mouseButton: true, mouseX10: true }).includes(`${E}[?1000h`)], [true, false, false]);
  check('mouse encodings are independent of the level', [mouse({ mouseSgr: true }).includes(`${E}[?1006h`), mouse({ mouseUtf8: true }).includes(`${E}[?1005h`)], [true, true]);
  const unknown = Object.fromEntries(Object.keys(off).map(k => [k, null]));
  check('a mode this tmux does not report is LEFT ALONE — absent is not "off"', modeSequences(unknown), { before: '', after: '' });
  check('…mode by mode: only the unknown one is skipped', modeSequences({ ...off, bracketedPaste: null }).after.includes('2004'), false);
  check('no answer from tmux at all → no escapes', [modeSequences(null), modeSequences(undefined)], [{ before: '', after: '' }, { before: '', after: '' }]);
  const comp = modeSequences({ ...off, alt: true, cursor: false, bracketedPaste: true }, { composited: true });
  check('a split window drawn by the server: no buffer switch and no cursor (the frame carries its own), input modes only',
    [comp.before, comp.after.includes('1049'), comp.after.includes('?25'), comp.after.includes(`${E}[?2004h`)], ['', false, false, true]);

  console.log('\n2. the sink');
  function rig(opts = {}) {
    const ws = { bufferedAmount: 0, readyState: 1, sent: [], send(b) { this.sent.push(Buffer.from(b).toString()); } };
    const h = { resyncs: 0, result: true, resync() { this.resyncs++; if (typeof this.result === 'function') return this.result(); return this.result; } };
    const ev = { gaps: 0, resynced: [] };
    const sink = createBackpressureSink({ ws, getHandle: () => (opts.noHandle ? null : h), limit: 1000, resume: 100, pollMs: 5, onGap: () => ev.gaps++, onResync: i => ev.resynced.push(i), ...opts.sink });
    return { ws, h, ev, sink };
  }
  check('the defaults are 4 MB to start dropping and 512 KB to resume', [DEFAULT_LIMIT, DEFAULT_RESUME], [4 * 1024 * 1024, 512 * 1024]);

  let r = rig();
  r.sink.onData(Buffer.from('a')); r.ws.bufferedAmount = 1000; r.sink.onData(Buffer.from('b'));
  check('at or under the limit everything is forwarded, untouched', [r.ws.sent, r.sink.state.gap, r.h.resyncs], [['a', 'b'], false, 0]);

  r = rig();
  r.ws.bufferedAmount = 5000;
  r.sink.onData(Buffer.from('x'.repeat(10)));
  check('over the limit the chunk is dropped and a gap is open', [r.ws.sent, r.sink.state.gap, r.sink.state.polling, r.ev.gaps], [[], true, true, 1]);
  r.ws.bufferedAmount = 0;
  r.sink.onData(Buffer.from('during-the-gap'));
  check('while the gap is open EVERYTHING is dropped, even with the buffer already low — what follows a hole is not interpretable',
    [r.ws.sent, r.sink.state.gap, r.sink.state.chunks], [[], true, 2]);
  await until(() => r.h.resyncs > 0);
  check('once the browser has drained, exactly one repaint is requested', [r.h.resyncs, r.sink.state.gap, r.sink.state.polling], [1, false, false]);
  check('…and reported with what was dropped', [r.ev.resynced.length, r.ev.resynced[0] && r.ev.resynced[0].chunks >= 1, r.ev.resynced[0] && r.ev.resynced[0].bytes >= 10], [1, true, true]);
  r.sink.onData(Buffer.from('after'));
  check('then forwarding resumes', r.ws.sent.includes('after'), true);
  await sleep(40);
  check('and nothing keeps polling or repainting', [r.h.resyncs, r.sink.state.polling], [1, false]);

  // The repaint comes back THROUGH onData. A sink that still believed it was in a gap would drop it.
  r = rig();
  r.h.result = () => { r.sink.onData(Buffer.from('REPAINT')); return true; };
  r.ws.bufferedAmount = 5000; r.sink.onData(Buffer.from('lost')); r.ws.bufferedAmount = 0;
  await until(() => r.h.resyncs > 0);
  check('the repaint itself is delivered (the gap is closed BEFORE it is requested)', r.ws.sent, ['REPAINT']);

  r = rig();
  r.ws.bufferedAmount = 5000; r.sink.onData(Buffer.from('lost')); r.ws.bufferedAmount = 99999;
  await sleep(60);
  check('a browser that is still behind is not repainted into', [r.h.resyncs, r.sink.state.gap], [0, true]);
  r.ws.bufferedAmount = 100;
  await until(() => r.h.resyncs > 0);
  check('…the repaint waits for it to drain to the resume mark (inclusive)', r.h.resyncs, 1);

  r = rig();
  let n = 0; r.h.result = () => ++n >= 3;
  r.ws.bufferedAmount = 5000; r.sink.onData(Buffer.from('lost')); r.ws.bufferedAmount = 0;
  await until(() => r.ev.resynced.length > 0);
  check('a repaint that cannot be issued yet (pane not booted) is retried, and the gap stays open until it is', [n, r.ev.resynced.length], [3, 1]);

  r = rig(); r.h.result = () => { throw new Error('tmux gone'); };
  r.ws.bufferedAmount = 5000; r.sink.onData(Buffer.from('lost')); r.ws.bufferedAmount = 0;
  await sleep(50);
  check('a repaint that throws is a failed attempt, not a crash, and is retried', [r.h.resyncs > 2, r.sink.state.gap], [true, true]);
  r.sink.dispose();

  r = rig({ noHandle: true });
  r.ws.bufferedAmount = 5000; r.sink.onData(Buffer.from('lost')); r.ws.bufferedAmount = 0;
  await sleep(40);
  check('no handle yet is a failed attempt too (the callback ran before attach returned)', [r.sink.state.gap, r.sink.state.polling], [true, true]);
  r.sink.dispose();
  check('dispose stops the polling and clears the gap', [r.sink.state.polling, r.sink.state.gap], [false, false]);

  r = rig();
  r.ws.bufferedAmount = 5000; r.sink.onData(Buffer.from('lost')); r.ws.readyState = 3;
  await until(() => !r.sink.state.polling);
  check('a socket that closed while the gap was open is not repaired — nobody is there', [r.sink.state.polling, r.h.resyncs], [false, 0]);

  r = rig();
  for (let i = 0; i < 2; i++) {
    r.ws.bufferedAmount = 5000; r.sink.onData(Buffer.from('lost')); r.ws.bufferedAmount = 0;
    await until(() => r.h.resyncs > i);
  }
  check('a second episode works like the first', [r.h.resyncs, r.sink.state.episodes, r.ev.gaps, r.ev.resynced.length], [2, 2, 2, 2]);

  r = rig();
  r.ws.send = () => { throw new Error('closed'); };
  let threw = false; try { r.sink.onData(Buffer.from('x')); } catch { threw = true; }
  check('a send that throws on a dying socket does not take the bridge callback down', threw, false);

  console.log('\n3. wiring');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  check('both terminal sockets build a sink over their own handle',
    [/const engSink = createBackpressureSink\(\{\s*ws, getHandle: \(\) => engHandle/.test(server), /const termSink = createBackpressureSink\(\{\s*ws, getHandle: \(\) => handle/.test(server)], [true, true]);
  check('…hand its onData to the bridge', [/onData: engSink\.onData/.test(server), /onData: termSink\.onData/.test(server)], [true, true]);
  check('…and dispose it when the socket closes (a leaked interval would repaint a dead viewer forever)',
    [/engSink\.dispose\(\); try \{ engHandle\?\.close\(\)/.test(server), /termSink\.dispose\(\); try \{ handle\?\.close\(\)/.test(server)], [true, true]);
  check('the silent 4 MB drop is gone from both', (server.match(/ws\.bufferedAmount > 4 \* 1024 \* 1024/g) || []).length, 0);
  const bridge = fs.readFileSync(path.join(__dirname, '..', 'terminal-bridge.js'), 'utf8');
  check('the bridge replays modes on attach, on leaving a split, and on resync — one shared builder',
    [(bridge.match(/replayBytes\(name/g) || []).length >= 3, /resync\(\) \{/.test(bridge)], [true, true]);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e.stack || e); process.exit(1); });
