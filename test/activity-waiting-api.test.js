// Release 9.0.0, track N — the Activity panel says which running chat is WAITING for the user.
//
// A real server and a fake `claude` that behaves like the real MCP child: it reads the `--mcp-config` file
// the server wrote, takes the ask_user secret out of it and POSTs the question to /api/internal/ask-user,
// which blocks until the user answers over the WebSocket. Two chats run at once — one asks, one only works —
// so the test can tell "this chat waits" from "a chat waits somewhere", which is the mistake a
// server-wide flag would make.
//
// The subscription engine's prompt (the other source of `waiting`) needs a tmux pane, so that half is
// checked on the function itself: chatWaitingKind is lifted from server.js as source text and run against
// fakes of the two stores it reads.
//
// Run: node test/activity-waiting-api.test.js   (TEST_PORT=<n> to move off the default port)
'use strict';
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch { fail++; console.error(`  FAIL ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const PORT = Number(process.env.TEST_PORT || 3982);
const BASE = `http://127.0.0.1:${PORT}`;
const APP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-waiting-'));
const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-waiting-home-'));
fs.mkdirSync(path.join(APP_DIR, 'data'), { recursive: true });
const ASK_FILE = path.join(HOME_DIR, 'ask-session');

const binDir = path.join(HOME_DIR, '.local', 'bin');
fs.mkdirSync(binDir, { recursive: true });
fs.writeFileSync(path.join(binDir, 'claude'), `#!${process.execPath}
const fs = require('fs');
// Only a real turn: a probe or title generation is not --output-format stream-json.
if (!process.argv.includes('stream-json') || process.argv.includes('haiku')) process.exit(0);
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
const cfgPath = process.argv[process.argv.indexOf('--mcp-config') + 1];
const env = JSON.parse(fs.readFileSync(cfgPath, 'utf8')).mcpServers._ccs_ask_user.env;
out({ type: 'system', subtype: 'init', session_id: 'ccs-waiting-fake-' + env.ASK_USER_SESSION_ID });
const finish = (text) => { out({ type: 'assistant', message: { content: [{ type: 'text', text }] } }); out({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'ok', session_id: 'x' }); };
let asks = ''; try { asks = fs.readFileSync(${JSON.stringify(ASK_FILE)}, 'utf8').trim(); } catch {}
if (env.ASK_USER_SESSION_ID === asks) {
  // what mcp-ask-user.js does: block on the server until the user answers
  fetch(env.ASK_USER_SERVER_URL + '/api/internal/ask-user', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.ASK_USER_SECRET },
    body: JSON.stringify({ requestId: 'rq-' + env.ASK_USER_SESSION_ID, sessionId: env.ASK_USER_SESSION_ID, question: 'Which branch?' }),
  }).then(r => r.json()).then(j => finish('the user said: ' + j.answer)).catch(() => finish('ask failed'));
} else {
  setTimeout(() => finish('plain turn done'), 7000);
}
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
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}
function openWs() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  ws._frames = [];
  ws.on('message', raw => { try { ws._frames.push(JSON.parse(raw)); } catch {} });
  return new Promise((resolve, reject) => { ws.on('open', () => resolve(ws)); ws.on('error', reject); setTimeout(() => reject(new Error('ws open timeout')), 10000); });
}
async function waitFor(predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await predicate()) return true; await sleep(150); }
  return false;
}
const probePort = port => new Promise(resolve => {
  const probe = net.createServer();
  probe.once('error', err => resolve(err.code || String(err)));
  probe.once('listening', () => probe.close(() => resolve(null)));
  probe.listen(port, '127.0.0.1');
});
const live = async () => ((await api('GET', '/api/activity')).json || {}).live || [];

// ── chatWaitingKind itself: the two sources, and what must NOT count ────────────────────────────────
function unitChecks() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const at = src.indexOf('function chatWaitingKind(');
  assert.notStrictEqual(at, -1, 'chatWaitingKind is gone from server.js — update this test');
  const end = src.indexOf('\n}\n', at);
  const make = (asks, prompts, liveSet) => new Function('pendingAskUser', 'enginePrompts', 'isSessionLive',
    `${src.slice(at, end + 2)}\nreturn chatWaitingKind;`)(
    new Map(asks.map((s, i) => ['r' + i, { sessionId: s }])),
    { current: (sid, isLive) => (prompts.includes(sid) && isLive ? { type: 'input_needed' } : null) },
    s => liveSet.includes(s));
  console.log('\n— chatWaitingKind —');
  check('a question put to the user → "question"', make(['s1'], [], ['s1'])('s1'), 'question');
  check('an engine prompt on a live turn → "prompt"', make([], ['s1'], ['s1'])('s1'), 'prompt');
  check('both → the question wins (it is what the page asks first)', make(['s1'], ['s1'], ['s1'])('s1'), 'question');
  check('nothing pending → null (the row is left exactly as it was)', make([], [], ['s1'])('s1'), null);
  check("ANOTHER chat's question is not this chat's", make(['s2'], [], ['s1', 's2'])('s1'), null);
  check('a prompt left behind by a dead turn is not waiting (the store answers by liveness)', make([], ['s1'], [])('s1'), null);
  const boom = new Function('pendingAskUser', 'enginePrompts', 'isSessionLive', `${src.slice(at, end + 2)}\nreturn chatWaitingKind;`)(
    new Map(), { current() { throw new Error('store broke'); } }, () => true);
  check('a store that throws must not take /api/activity down', boom('s1'), null);
  check('a null entry in the map is skipped, not dereferenced',
    new Function('pendingAskUser', 'enginePrompts', 'isSessionLive', `${src.slice(at, end + 2)}\nreturn chatWaitingKind;`)(
      new Map([['r', null]]), { current: () => null }, () => true)('s1'), null);
}

(async () => {
  unitChecks();
  const busy = await probePort(PORT);
  if (busy) die(`port ${PORT} is not free (${busy}) — set TEST_PORT`);
  startServer();
  if (!await waitFor(async () => { try { return (await fetch(BASE + '/api/health')).ok; } catch { return false; } }, 20000)) die('server never came up');
  const a = await api('POST', '/api/sessions', { title: 'asks a question', workdir: APP_DIR });
  const b = await api('POST', '/api/sessions', { title: 'only works', workdir: APP_DIR });
  const sidA = a.json && a.json.id, sidB = b.json && b.json.id;
  if (!sidA || !sidB) die('could not create the sessions');
  fs.writeFileSync(ASK_FILE, sidA);
  const ws = await openWs().catch(e => die(e.message));

  console.log('\n— a real turn —');
  for (const sid of [sidA, sidB]) ws.send(JSON.stringify({ type: 'chat', text: 'go', tabId: sid, sessionId: sid, model: 'sonnet', mode: 'auto' }));
  const bothSeen = await waitFor(async () => { const l = await live(); return l.some(r => r.session_id === sidA && r.waiting) && l.some(r => r.session_id === sidB); }, 25000);
  if (!bothSeen) die('the asking chat never showed as waiting alongside the working one: ' + JSON.stringify(await live()));
  const rows = await live();
  const rowA = rows.find(r => r.session_id === sidA), rowB = rows.find(r => r.session_id === sidB);
  check('the chat that asked is marked: waiting = "question"', rowA.waiting, 'question');
  check('the chat that only works is NOT marked — the key is absent, not false', 'waiting' in rowB, false);
  check('the marked row is the same row as before plus one additive key',
    Object.keys(rowA).filter(k => k !== 'waiting').sort(), Object.keys(rowB).sort());
  check('both still say they are running', [rowA.status, rowB.status], ['running', 'running']);

  console.log('\n— the answer —');
  const ask = ws._frames.find(f => f.type === 'ask_user' && f.tabId === sidA);
  check('the page was sent the question (the card the user answers)', !!(ask && ask.requestId), true);
  ws.send(JSON.stringify({ type: 'ask_user_response', requestId: ask.requestId, answer: 'main' }));
  check('once answered the mark goes — and the working chat was never touched',
    await waitFor(async () => { const l = await live(); const ra = l.find(r => r.session_id === sidA); return !ra || !('waiting' in ra); }, 10000), true);
  const doneA = await waitFor(async () => ws._frames.some(f => f.type === 'done' && f.tabId === sidA), 15000);
  check('the asking turn finished with the user\'s answer', doneA && JSON.stringify(ws._frames).includes('the user said: main'), true);
  const after = (await live()).find(r => r.session_id === sidB);
  check('the other chat is still running and still unmarked', !!after && !('waiting' in after), true);
  check('everything settles: no live rows once both turns end',
    await waitFor(async () => (await live()).length === 0, 20000), true);

  ws.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch(e => die(e.stack || String(e)));
