// Text as it is written, through the REAL path: a fake `claude` that speaks the shape the real CLI speaks
// (every partial event wrapped in {"type":"stream_event","event":{…}}, followed by the complete `assistant` record that
// repeats it) → the real parser → the real server → the WebSocket frames AND the SQLite row.
//
// stream-events.test.js replays CAPTURED streams through the parsers. This drives a whole turn against a booted
// server, which is the only thing that can say two further things:
//  1. the text really arrives progressively (the first frame well before `done`), exactly once, and what is STORED is
//     what was sent — including where a call sits in it (messages.text_at);
//  2. a Stop in the middle of a stream is clean: the CLI is killed on abort, but what it had already written is still
//     in the pipe and is still read. A fake that keeps writing after SIGTERM is exactly that, and the server must not
//     forward it, store it, or leave a stopped turn's words in the answer.
//  3. the real `onText` handlers of both runners (lifted from server.js): nothing after an abort, and `partial_text` is
//     written on a timer, not once per call (a call is a few words now, not a message).
//
// Run: node test/stream-stop.test.js   (TEST_PORT=<n> to move off the default port)
'use strict';
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const Database = require('better-sqlite3');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch { fail++; console.error(`  FAIL ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const PORT = Number(process.env.TEST_PORT || 3979);
const BASE = `http://127.0.0.1:${PORT}`;
const APP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-streamstop-'));
const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-streamstop-home-'));
fs.mkdirSync(path.join(APP_DIR, 'data'), { recursive: true });

// What the fake says, built once so the fake and the assertions agree.
const PIECES_1 = ['Alpha ', 'beta ', 'gamma. '];
const PIECES_2 = ['Delta ', 'epsilon.'];
const PIECE_MS = 90;

const binDir = path.join(HOME_DIR, '.local', 'bin');
fs.mkdirSync(binDir, { recursive: true });
fs.writeFileSync(path.join(binDir, 'claude'), `#!${process.execPath}
const fs = require('fs'), path = require('path');
const argv = process.argv;
if (argv.includes('haiku')) process.exit(0);                                   // title generation, never the turn under test
if (!argv.includes('stream-json')) process.exit(0);                            // a version probe, a mcp list…: not a turn
const counter = path.join(${JSON.stringify(HOME_DIR)}, '.turn');
const turn = (fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0) + 1;
fs.writeFileSync(counter, String(turn));
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const wrap = (event, id) => out({ type: 'stream_event', event, parent_tool_use_id: null, session_id: 'ccs-streamstop-fake', uuid: 'u' + Math.random(), api_message_id: id });
const startMsg = id => wrap({ type: 'message_start', message: { id, role: 'assistant', content: [] } }, id);
const textBlock = async (id, index, pieces, delay) => {
  wrap({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }, id);
  for (const p of pieces) { await sleep(delay); wrap({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: p } }, id); }
  wrap({ type: 'content_block_stop', index }, id);
};
(async () => {
  out({ type: 'system', subtype: 'init', session_id: 'ccs-streamstop-fake' });
  if (turn === 1) {
    startMsg('msg_1');
    await textBlock('msg_1', 0, ${JSON.stringify(PIECES_1)}, ${PIECE_MS});
    // the CLI then sends the COMPLETE record of that message, repeating the text the stream already delivered
    out({ type: 'assistant', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: ${JSON.stringify(PIECES_1.join(''))} }] } });
    startMsg('msg_2');
    wrap({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_s1', name: 'Bash', input: {} } }, 'msg_2');
    out({ type: 'assistant', message: { id: 'msg_2', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_s1', name: 'Bash', input: { command: 'echo ok' } }] } });
    out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: 'ok' }] } });
    startMsg('msg_3');
    await textBlock('msg_3', 0, ${JSON.stringify(PIECES_2)}, ${PIECE_MS});
    out({ type: 'assistant', message: { id: 'msg_3', role: 'assistant', content: [{ type: 'text', text: ${JSON.stringify(PIECES_2.join(''))} }] } });
    out({ type: 'result', subtype: 'success', is_error: false, num_turns: 2, result: 'x', session_id: 'ccs-streamstop-fake' });
    return;
  }
  // turn 2: a long answer that is stopped. What it writes AFTER the kill is what a real CLI's pipe still holds.
  let dying = false;
  process.on('SIGTERM', async () => {
    dying = true;
    for (let i = 0; i < 8; i++) { wrap({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'LATE' + i + ' ' } }, 'msg_s'); await sleep(30); }
    process.exit(0);
  });
  startMsg('msg_s');
  wrap({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'msg_s');
  for (let i = 0; i < 400 && !dying; i++) { wrap({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'S' + i + ' ' } }, 'msg_s'); await sleep(40); }
})();
`);
fs.chmodSync(path.join(binDir, 'claude'), 0o755);

let srv = null, srvExited = false, srvLog = '';
function startServer() {
  srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), CCS_DESKTOP: '1', APP_DIR, WORKDIR: APP_DIR, HOME: HOME_DIR },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.on('exit', () => { srvExited = true; });
  srv.stdout.on('data', d => { srvLog += d; });
  srv.stderr.on('data', d => { srvLog += d; });
}
let cleanedUp = false;
function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  if (srv && !srvExited) { try { srv.kill('SIGTERM'); } catch {} }
  for (const d of [APP_DIR, HOME_DIR]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
}
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { cleanup(); process.exit(1); });
function die(msg) { console.error(msg); if (srvLog) console.error(srvLog.slice(-2000)); cleanup(); process.exit(1); }

async function api(method, url, body) {
  const res = await fetch(BASE + url, { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => null) };
}
function openWs() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  ws._frames = [];
  ws.on('message', raw => { try { ws._frames.push({ t: Date.now(), d: JSON.parse(raw) }); } catch {} });
  return new Promise((resolve, reject) => { ws.on('open', () => resolve(ws)); ws.on('error', reject); setTimeout(() => reject(new Error('ws open timeout')), 10000); });
}
async function waitFor(predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await predicate()) return true; await sleep(50); }
  return false;
}
const probePort = port => new Promise(resolve => {
  const probe = net.createServer();
  probe.once('error', err => resolve(err.code || String(err)));
  probe.once('listening', () => probe.close(() => resolve(null)));
  probe.listen(port, '127.0.0.1');
});
const storedRows = (sid) => {
  const db = new Database(path.join(APP_DIR, 'data', 'chats.db'), { readonly: true, fileMustExist: true });
  const rows = db.prepare(`SELECT role, type, content, tool_name, text_at FROM messages WHERE session_id=? ORDER BY id`).all(sid);
  db.close();
  return rows;
};

// ── 3. the real onText handlers, lifted from server.js ─────────────────────────────────────────────────
function liftOnText(server, fnName) {
  const a = server.indexOf(`async function ${fnName}(`);
  assert.notStrictEqual(a, -1, `${fnName} is gone from server.js`);
  const b = server.indexOf('.onText(t => {', a);
  assert.notStrictEqual(b, -1, `${fnName} has no onText handler`);
  const start = b + '.onText('.length;
  const marker = '\n      })\n      .onThinking(';
  const end = server.indexOf(marker, start);
  assert.notStrictEqual(end, -1, `the end of the ${fnName} onText handler moved — update this test`);
  const src = server.slice(start, end + '\n      }'.length);
  return new Function('abortController', 'chatBuffers', 'MAX_CHAT_BUFFER', 'ws', 'tabId', 'sessionId', 'stmts', 'PARTIAL_TEXT_EVERY_MS',
    `let fullText = ''; let lastPartialAt = 0;\nconst h = ${src};\nreturn { h, get text() { return fullText; } };`);
}
function unitChecks() {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const every = Number((server.match(/const PARTIAL_TEXT_EVERY_MS = (\d+);/) || [])[1]);
  check('PARTIAL_TEXT_EVERY_MS is a real, human-scale number (not zero, which would write on every call)', every >= 500 && every <= 10000, true);
  for (const fn of ['runCliSingle', 'runSshSingle']) {
    const make = liftOnText(server, fn);
    const mk = (aborted) => {
      const sent = [], writes = [], chatBuffers = new Map();
      const ctx = make({ signal: { aborted } }, chatBuffers, 2 * 1024 * 1024, { send: x => sent.push(JSON.parse(x)) }, 'tab', 'sid', { setPartialText: { run: (t, id) => writes.push([t, id]) } }, every);
      return { h: ctx.h, get text() { return ctx.text; }, sent, writes, chatBuffers };
    };
    const dead = mk(true);
    dead.h('late words'); dead.h('more');
    check(`${fn}: after an abort a text chunk is neither sent, accumulated, buffered for a reconnect nor persisted`,
      [dead.sent.length, dead.text, dead.chatBuffers.size, dead.writes.length], [0, '', 0, 0]);
    const live = mk(false);
    for (let i = 0; i < 50; i++) live.h('w' + i + ' ');
    check(`${fn}: a live run sends every chunk, with the tab`, [live.sent.length, live.sent[0]], [50, { type: 'text', text: 'w0 ', tabId: 'tab' }]);
    check(`${fn}: …accumulates them in order and buffers them for a reconnect`, [live.text.startsWith('w0 w1 w2 '), live.chatBuffers.get('sid') === live.text], [true, true]);
    check(`${fn}: …but writes partial_text ONCE for 50 calls inside the interval, not once per call (the old every-5th-call rule)`,
      [live.writes.length, live.writes[0] && live.writes[0][0]], [1, 'w0 ']);
    const realNow = Date.now; let clock = realNow();
    Date.now = () => clock;
    try {
      const t = mk(false);
      t.h('a '); t.h('b '); clock += every + 5; t.h('c ');
      check(`${fn}: …and again once the interval has passed, with everything so far`, t.writes.map(w => w[0]), ['a ', 'a b c ']);
    } finally { Date.now = realNow; }
  }
  check('both onThinking handlers stop after an abort too', (server.match(/\.onThinking\(t => \{ if \(abortController\?\.signal\?\.aborted\) return; fullThinking \+= t;/g) || []).length, 2);
}

(async () => {
  unitChecks();

  const busy = await probePort(PORT);
  if (busy) die(`Port ${PORT} is already in use (${busy}). Re-run with TEST_PORT=<free port>.`);
  startServer();
  if (!await waitFor(async () => { try { return (await fetch(BASE + '/api/health')).ok; } catch { return false; } }, 20000)) die('server never came up');

  // ── 1. a streamed turn ───────────────────────────────────────────────────────────────────────────
  console.log('\n— a streamed turn: text, a call, text —');
  const s1 = (await api('POST', '/api/sessions', { title: 'stream', workdir: APP_DIR })).json.id;
  if (!s1) die('could not create a session');
  const ws1 = await openWs().catch(e => die(e.message));
  ws1.send(JSON.stringify({ type: 'chat', text: 'go', tabId: s1, sessionId: s1, model: 'sonnet', mode: 'auto' }));
  if (!await waitFor(async () => ws1._frames.some(f => f.d.type === 'done'), 30000)) die('the streamed turn never finished — the scenario would be vacuous');
  await sleep(300);
  const f1 = ws1._frames.filter(f => f.d.tabId === s1 || f.d.tabId === undefined);
  const text1 = f1.filter(f => f.d.type === 'text');
  const want1 = PIECES_1.join('') + '\n\n' + PIECES_2.join('');
  const doneAt = f1.find(f => f.d.type === 'done').t;
  check('the text arrives a few words at a time: more frames than messages (3 + 2 pieces and a paragraph break)', text1.length, PIECES_1.length + PIECES_2.length + 1);
  check('…and the frames, joined, are exactly the answer: once each, in order, the break between the two messages', text1.map(f => f.d.text).join(''), want1);
  check('the first words arrive while the answer is still being written, not at the end',
    [text1[0].t < doneAt - 250, text1[text1.length - 1].t - text1[0].t > PIECE_MS * 2], [true, true]);
  const stored1 = storedRows(s1);
  const answer1 = stored1.filter(r => r.role === 'assistant' && r.type === 'text');
  check('exactly one text row is stored, and it is exactly what was sent', [answer1.length, answer1.map(r => r.content).join('')], [1, want1]);
  const tool1 = stored1.filter(r => r.type === 'tool');
  const toolFrame = f1.find(f => f.d.type === 'tool');
  let acc = ''; let frameOffset = null;
  for (const f of f1) { if (f.d.type === 'text') acc += f.d.text; else if (f.d === toolFrame.d) frameOffset = acc.length; }
  check('the call sits after the first message and before the second: its stored offset is the length of the text then',
    [tool1.length, tool1[0] && tool1[0].text_at, frameOffset], [1, PIECES_1.join('').length, PIECES_1.join('').length]);
  check('the call arrives between the two parts of the text on the wire',
    [f1.findIndex(f => f.d === toolFrame.d) > f1.findIndex(f => f.d.type === 'text'), f1.findIndex(f => f.d === toolFrame.d) < f1.map(f => f.d.type).lastIndexOf('text')], [true, true]);

  // ── 2. a Stop in the middle of a stream ──────────────────────────────────────────────────────────
  console.log('\n— a Stop in the middle of a stream —');
  const s2 = (await api('POST', '/api/sessions', { title: 'stop', workdir: APP_DIR })).json.id;
  const ws2 = await openWs().catch(e => die(e.message));
  ws2.send(JSON.stringify({ type: 'chat', text: 'go long', tabId: s2, sessionId: s2, model: 'sonnet', mode: 'auto' }));
  if (!await waitFor(async () => ws2._frames.filter(f => f.d.type === 'text').length >= 6, 30000)) die('the long turn never started streaming');
  const stopSentAt = Date.now();
  ws2.send(JSON.stringify({ type: 'stop', tabId: s2 }));
  const ended = await waitFor(async () => ws2._frames.some(f => f.d.type === 'done' || f.d.type === 'error'), 20000);
  await sleep(800);                                    // the LATE pieces are written over ~250 ms after the kill
  check('a stopped turn ends', ended, true);
  const text2 = ws2._frames.filter(f => f.d.type === 'text').map(f => f.d.text).join('');
  const stored2 = storedRows(s2).filter(r => r.role === 'assistant' && r.type === 'text').map(r => r.content).join('');
  check('what the CLI wrote after it was killed is on no frame', /LATE/.test(text2), false);
  check('…and in no stored row', /LATE/.test(stored2), false);
  check('what was said before the stop is kept (it is not lost with the late words)', text2.startsWith('S0 S1 S2 S3 S4 S5 '), true);
  check('…and what is stored is exactly what was sent: a reload shows the answer the page showed', stored2, text2);
  const lastText = ws2._frames.filter(f => f.d.type === 'text').pop();
  const endFrame = ws2._frames.find(f => f.d.type === 'done' || f.d.type === 'error');
  check('nothing is sent after the turn ended', ws2._frames.filter(f => (f.d.type === 'text' || f.d.type === 'thinking') && f.t > endFrame.t).length, 0);
  check('the last words were sent within a moment of the stop (the stream really was live when it was stopped)', lastText.t - stopSentAt < 1500, true);

  console.log(`\nstream-stop: ${pass} passed, ${fail} failed`);
  ws1.close(); ws2.close();
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch(e => die(e.stack || String(e)));
