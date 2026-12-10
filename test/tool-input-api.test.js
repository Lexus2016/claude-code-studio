// Release 9.0.0, track T1 — a tool call survives the real path: fake `claude` stream → server →
// WebSocket frame AND SQLite row, through the one door (addToolRow / toolFrame).
//
// tool-input.test.js pins the cap and counts the doors; this drives the whole thing against a real
// server in a throwaway APP_DIR, because a pin on source text cannot tell that the door is
// actually reached by a live turn. A fake `claude` emits three tool calls — a 50 KB Write, an Edit
// with two 30 KB fields, a 2 KB Bash command — and a text block.
//
// Run: node test/tool-input-api.test.js   (TEST_PORT=<n> to move off the default port)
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

// 3991 is taken by another server-booting suite; 3990 is free (checked against test/*.js).
const PORT = Number(process.env.TEST_PORT || 3990);
const BASE = `http://127.0.0.1:${PORT}`;
const APP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-toolinput-'));
const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-toolinput-home-'));
fs.mkdirSync(path.join(APP_DIR, 'data'), { recursive: true });

// The three inputs, built once so the fake and the assertions agree on them.
const WRITE = { file_path: '/srv/app/big.js', content: Array.from({ length: 1700 }, (_, i) => `line ${i} ${'w'.repeat(24)}`).join('\n') };
const EDIT = { file_path: '/srv/app/edit.js', old_string: 'o'.repeat(30000), new_string: 'n'.repeat(30000) };
const BASH = { command: 'echo ' + 'b'.repeat(2000), description: 'a long command' };
const INPUTS = { Write: WRITE, Edit: EDIT, Bash: BASH };

// The fake is a node script so a 50 KB JSON line needs no shell quoting; the shebang is the
// absolute node of this process, so it does not depend on PATH.
const binDir = path.join(HOME_DIR, '.local', 'bin');
fs.mkdirSync(binDir, { recursive: true });
fs.writeFileSync(path.join(binDir, 'claude'), `#!${process.execPath}
if (process.argv.includes('haiku')) process.exit(0);          // title generation, never the turn under test
const inputs = ${JSON.stringify(INPUTS)};
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'system', subtype: 'init', session_id: 'ccs-toolinput-fake' });
out({ type: 'assistant', message: { content: Object.entries(inputs).map(([name, input], i) => ({ type: 'tool_use', id: 't' + i, name, input })) } });
out({ type: 'assistant', message: { content: [{ type: 'text', text: 'ALL-DONE' }] } });
out({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'ALL-DONE', session_id: 'ccs-toolinput-fake' });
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
const parses = s => { try { JSON.parse(s); return true; } catch { return false; } };

(async () => {
  const busy = await probePort(PORT);
  if (busy) die(`Port ${PORT} is already in use (${busy}). Re-run with TEST_PORT=<free port>.`);
  startServer();
  if (!await waitFor(async () => { try { return (await fetch(BASE + '/api/health')).ok; } catch { return false; } }, 20000)) die('server never came up');

  const created = await api('POST', '/api/sessions', { title: 'tool-input', workdir: APP_DIR });
  const sid = created.json && created.json.id;
  if (!sid) die('could not create a session');
  const ws = await openWs().catch(e => die(e.message));
  ws.send(JSON.stringify({ type: 'chat', text: 'go', tabId: sid, sessionId: sid, model: 'sonnet', mode: 'auto' }));
  if (!await waitFor(async () => ws._frames.some(d => d.type === 'done'), 30000)) die('the turn never finished — the scenario would be vacuous');
  await sleep(300);

  console.log('\n— the WebSocket frames —');
  const frames = Object.fromEntries(ws._frames.filter(d => d.type === 'tool').map(d => [d.tool, d]));
  check('one frame per tool call', Object.keys(frames).sort(), ['Bash', 'Edit', 'Write']);
  const wIn = frames.Write && frames.Write.input, eIn = frames.Edit && frames.Edit.input, bIn = frames.Bash && frames.Bash.input;
  check('Write frame: well past the old 600, within 32 KB, valid JSON, file_path intact',
    [wIn.length > 20000, wIn.length <= 32768, parses(wIn), parses(wIn) && JSON.parse(wIn).file_path], [true, true, true, WRITE.file_path]);
  check('Write frame says what it dropped', /chars not stored\]$/.test(JSON.parse(wIn).content), true);
  const eP = JSON.parse(eIn);
  check('Edit frame: both big fields kept alike (not one sacrificed), valid JSON, within 32 KB',
    [eIn.length <= 32768, Math.abs(eP.old_string.length - eP.new_string.length) < 64, eP.old_string.length > 10000], [true, true, true]);
  check('Bash frame: exactly the old 600-character cut', bIn, JSON.stringify(BASH).substring(0, 600));

  console.log('\n— the SQLite rows —');
  const db = new Database(path.join(APP_DIR, 'data', 'chats.db'), { readonly: true, fileMustExist: true });
  const rows = db.prepare(`SELECT tool_name, content FROM messages WHERE session_id=? AND type='tool' ORDER BY id`).all(sid);
  db.close();
  const by = Object.fromEntries(rows.map(r => [r.tool_name, r.content]));
  check('exactly one row per call, in order', rows.map(r => r.tool_name), ['Write', 'Edit', 'Bash']);
  check('Write row: within 32 KB, valid JSON, the same text as the frame (one rule)',
    [by.Write.length <= 32768, parses(by.Write), by.Write === wIn], [true, true, true]);
  check('Edit row: valid JSON, both fields alike', [parses(by.Edit), by.Edit === eIn], [true, true]);
  check('Bash row: exactly the old 500-character cut', by.Bash, JSON.stringify(BASH).substring(0, 500));

  console.log('\n— what reload loads —');
  const sess = await api('GET', `/api/sessions/${sid}`);
  const toolRows = (sess.json.messages || []).filter(m => m.type === 'tool');
  check('the session load still ships NO tool content (so 32 KB per row costs the open nothing)',
    [toolRows.length, toolRows.every(m => m.content === '')], [3, true]);
  check('the assistant text row is there', (sess.json.messages || []).some(m => m.type === 'text' && /ALL-DONE/.test(m.content)), true);

  ws.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch(e => die('test crashed: ' + (e && e.stack || e)));
