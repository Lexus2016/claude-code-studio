// An idle subscription pane that answers on its own must reach the chat (#192).
//
// A background agent or shell that finishes after the turn ended makes the CLI start a
// NEW turn (`<task-notification>`); text typed in the live pane is a turn too. No web
// turn reads the transcript then, so the pane showed an answer the chat never got
// until someone pressed Catch up. The server now imports it on its own and tells the
// open pages (`caught_up`).
//
// Boots a real server against a throwaway APP_DIR/HOME. The engine pane is a bare
// `ccs-<id>` tmux session (the watcher only asks that it exists), the transcript is a
// file this test writes. Checks: the new turn is imported once and announced once; a
// session whose cursor was never set (the baseline case) imports nothing.
//
// Self-skips without tmux. Kills only the tmux sessions it created.
//
// Run: node test/engine-auto-catch-up.test.js   (TEST_PORT=<n> to move off the default port)
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const WebSocket = require('ws');
const { TMUX_SOCKET } = require('../terminal-bridge');
const openDatabase = require('../db-adapter'); // the server's own driver pick, so this reads the DB on Node 20 too

let pass = 0, fail = 0;
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch { fail++; console.error(`  FAIL ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (spawnSync('tmux', ['-V']).status !== 0) {
  console.log('SKIP engine-auto-catch-up: tmux not available');
  process.exit(0);
}

const PORT = Number(process.env.TEST_PORT || 3987);
const BASE = `http://127.0.0.1:${PORT}`;
const APP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-autocu-'));
const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-autocu-home-'));
fs.mkdirSync(path.join(APP_DIR, 'data'), { recursive: true });
const PROJ = path.join(HOME_DIR, '.claude', 'projects', 'p');
fs.mkdirSync(PROJ, { recursive: true });
const binDir = path.join(HOME_DIR, '.local', 'bin');
fs.mkdirSync(binDir, { recursive: true });
fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 }); // title runs etc.

let srv = null, srvExited = false, srvLog = '';
const panes = [];
const sockets = [];
let cleanedUp = false;
function cleanup() {
  if (cleanedUp) return; cleanedUp = true;
  for (const s of sockets) { try { s.terminate(); } catch {} }
  for (const p of panes) spawnSync('tmux', ['-L', TMUX_SOCKET, 'kill-session', '-t', '=' + p], { stdio: 'ignore' });
  if (srv && !srvExited) { try { srv.kill('SIGTERM'); } catch {} }
  for (const d of [APP_DIR, HOME_DIR]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
}
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { cleanup(); process.exit(1); });
function die(msg) { console.error(msg); if (srvLog) console.error(srvLog.slice(-2000)); cleanup(); process.exit(1); }
async function waitFor(pred, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (await pred()) return true; await sleep(100); }
  return false;
}

const rec = (type, content, ts) => JSON.stringify({ type, timestamp: ts, message: { role: type, content } }) + '\n';

async function makeSession(title, { cursor }) {
  const created = await (await fetch(BASE + '/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title, workdir: APP_DIR }) })).json();
  if (!created || !created.id) die('no session created: ' + JSON.stringify(created));
  const cid = crypto.randomUUID();
  const file = path.join(PROJ, cid + '.jsonl');
  fs.writeFileSync(file, rec('user', 'old question', '2026-01-01T00:00:00.000Z') + rec('assistant', [{ type: 'text', text: 'old answer' }], '2026-01-01T00:00:01.000Z'));
  const db = openDatabase(path.join(APP_DIR, 'data', 'chats.db'));
  db.prepare(`UPDATE sessions SET claude_session_id=?, run_engine='subscription', transcript_offset=? WHERE id=?`)
    .run(cid, cursor ? fs.statSync(file).size : null, created.id);
  db.close();
  const pane = 'ccs-' + created.id;
  panes.push(pane);
  spawnSync('tmux', ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', pane, 'sleep 600'], { stdio: 'ignore' });
  return { id: created.id, file };
}
function rows(id) {
  const db = openDatabase(path.join(APP_DIR, 'data', 'chats.db'));
  try { return db.prepare(`SELECT role, type, content FROM messages WHERE session_id=? ORDER BY id`).all(id).map(r => [r.role, r.type, r.content]); }
  finally { db.close(); }
}

(async () => {
  const busy = await new Promise(r => { const p = net.createServer(); p.once('error', e => r(e.code)); p.once('listening', () => p.close(() => r(null))); p.listen(PORT, '127.0.0.1'); });
  if (busy) die(`port ${PORT} is in use (${busy}); re-run with TEST_PORT=<free port>`);

  srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), CCS_DESKTOP: '1', APP_DIR, WORKDIR: APP_DIR, HOME: HOME_DIR, CCS_AUTO_CATCH_UP_MS: '500' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.on('exit', () => { srvExited = true; });
  srv.stdout.on('data', d => { srvLog += d; });
  srv.stderr.on('data', d => { srvLog += d; });
  if (!await waitFor(async () => { try { return (await fetch(BASE + '/api/health')).ok; } catch { return false; } }, 20000)) die('server never came up');

  const a = await makeSession('auto', { cursor: true });
  const b = await makeSession('baseline', { cursor: false });

  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  ws._frames = [];
  sockets.push(ws);
  ws.on('message', raw => { try { ws._frames.push(JSON.parse(raw)); } catch {} });
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  ws.send(JSON.stringify({ type: 'subscribe_session', sessionId: a.id }));
  await sleep(1500);
  check('nothing new in the transcript: nothing imported, nothing announced',
    [rows(a.id).length, ws._frames.filter(f => f.type === 'caught_up').length], [0, 0]);

  // The pane answers on its own: what the CLI writes when a background agent finishes.
  const turn = rec('user', '<task-notification>agent finished</task-notification>', '2026-01-01T00:01:00.000Z')
    + rec('assistant', [{ type: 'text', text: 'Both sources are in.' }], '2026-01-01T00:01:05.000Z');
  fs.appendFileSync(a.file, turn);
  fs.appendFileSync(b.file, turn);

  const got = await waitFor(() => ws._frames.some(f => f.type === 'caught_up'), 5000);
  check('the open page is told, for its own chat', got && (({ sessionId, tabId, count }) => [sessionId, tabId, count])(ws._frames.find(f => f.type === 'caught_up')), [a.id, a.id, 2]);
  check('the turn the pane ran on its own is in the chat',
    rows(a.id), [['user', 'text', '<task-notification>agent finished</task-notification>'], ['assistant', 'text', 'Both sources are in.']]);

  await sleep(1500);
  check('it is imported once and announced once', [rows(a.id).length, ws._frames.filter(f => f.type === 'caught_up').length], [2, 1]);
  check('a chat whose cursor was never set imports nothing (the baseline case is the button\'s)', rows(b.id).length, 0);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => die(e.stack || String(e)));
