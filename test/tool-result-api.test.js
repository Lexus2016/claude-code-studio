// Release 9.0.0, track T3a — what a tool call ANSWERED, across the real path: fake `claude`
// stream-json (an `assistant` tool_use, later a `user` tool_result) -> server -> WebSocket frames
// AND SQLite rows -> the lite load, the lazy endpoint, the JSON export and the import.
//
// tool-input.test.js pins the summary function; this drives a real server, because only a live turn
// can tell that the id threads from the parser to the row, that the answer lands on THE call it
// answered, and that nothing a successful command printed is kept anywhere.
//
// The fake plays one turn:
//   A  Bash    -> FAILS, "Exit code 2" over a stderr line          (the 53% shape in real transcripts)
//   B  Bash    -> succeeds, and prints a SECRET                    (must be kept nowhere)
//   C  Edit    -> FAILS inside a <tool_use_error> wrapper          (the 7% shape)
//   D  Read    -> FAILS with a block array: text + an image        (images carry no text)
//   H  ask_user-> FAILS, but it is a hidden tool                   (stored, never sent)
//   N  Bash    -> never answered                                   (NULL, not "ok")
//   an answer to an id nobody announced                            (nowhere to put it: ignored)
// then a second turn that answers A's id again (a stale answer): it must change nothing.
//
// Run: node test/tool-result-api.test.js   (TEST_PORT=<n> to move off the default port)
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

const PORT = Number(process.env.TEST_PORT || 3987);        // 3987 is free (checked against test/*.js)
const BASE = `http://127.0.0.1:${PORT}`;
const APP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-toolresult-'));
const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-toolresult-home-'));
fs.mkdirSync(path.join(APP_DIR, 'data'), { recursive: true });

const SECRET = 'SECRET-TOKEN-9f3a1c-do-not-keep';

// Each turn is a list of stream steps; the fake picks one by a counter file.
const TURNS = [
  [
    { use: ['toolu_A', 'Bash', { command: 'ls /srv/x' }] },
    { use: ['toolu_B', 'Bash', { command: 'env' }] },
    { use: ['toolu_C', 'Edit', { file_path: '/a.js', old_string: 'x', new_string: 'y' }] },
    { use: ['toolu_D', 'Read', { file_path: '/srv/y.png' }] },
    { use: ['toolu_H', 'ask_user', { question: 'which one?' }] },
    { use: ['toolu_N', 'Bash', { command: 'sleep 999' }] },
    { text: 'working on it' },
    { res: ['toolu_A', true, '\u001b[31mExit code 2\u001b[0m\nls: /srv/x: No such file or directory\nmore lines that are not kept'] },
    { res: ['toolu_B', false, 'PATH=/usr/bin\nTOKEN=' + SECRET] },
    { res: ['toolu_C', true, '<tool_use_error>String to replace not found in file.</tool_use_error>'] },
    { res: ['toolu_D', true, [{ type: 'text', text: 'Permission denied' }, { type: 'image', source: { type: 'base64', data: 'AAAA' } }]] },
    { res: ['toolu_H', true, 'Error: user closed the dialog'] },
    { res: ['toolu_NOBODY', true, 'an answer to a call that was never announced'] },
    { text: 'done' },
  ],
  [
    { text: 'second turn' },
    { res: ['toolu_A', false, 'a stale answer to the FIRST turn\'s call'] },     // already answered, another run: ignored
  ],
];

const binDir = path.join(HOME_DIR, '.local', 'bin');
fs.mkdirSync(binDir, { recursive: true });
fs.writeFileSync(path.join(binDir, 'claude'), `#!${process.execPath}
const fs = require('fs'), path = require('path');
// Only a real turn counts: a probe or title generation is not --output-format stream-json.
if (!process.argv.includes('stream-json') || process.argv.includes('haiku')) process.exit(0);
const counter = path.join(${JSON.stringify(HOME_DIR)}, 'run-count');
let n = 0; try { n = Number(fs.readFileSync(counter, 'utf8')) || 0; } catch {}
fs.writeFileSync(counter, String(n + 1));
const steps = ${JSON.stringify(TURNS)}[Math.min(n, ${TURNS.length - 1})];
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'system', subtype: 'init', session_id: 'ccs-toolresult-fake' });
for (const s of steps) {
  if (s.use) out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: s.use[0], name: s.use[1], input: s.use[2] }] } });
  else if (s.res) out({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: s.res[0], is_error: s.res[1], content: s.res[2] }] }, parent_tool_use_id: null });
  else out({ type: 'assistant', message: { content: [{ type: 'text', text: s.text }] } });
}
out({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'ok', session_id: 'ccs-toolresult-fake' });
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

(async () => {
  const busy = await probePort(PORT);
  if (busy) die(`port ${PORT} is not free (${busy}) — set TEST_PORT`);
  startServer();
  if (!await waitFor(async () => { try { return (await fetch(BASE + '/api/health')).ok; } catch { return false; } }, 20000)) die('server never came up');
  const created = await api('POST', '/api/sessions', { title: 'tool results', workdir: APP_DIR });
  const sid = created.json && created.json.id;
  if (!sid) die('could not create a session');
  const ws = await openWs().catch(e => die(e.message));

  const runTurn = async (text) => {
    const from = ws._frames.length;
    ws.send(JSON.stringify({ type: 'chat', text, tabId: sid, sessionId: sid, model: 'sonnet', mode: 'auto' }));
    if (!await waitFor(async () => ws._frames.slice(from).some(d => d.type === 'done'), 30000)) die(`turn "${text}" never finished`);
    await sleep(300);
    return ws._frames.slice(from);
  };
  const turn1 = await runTurn('go 1');

  console.log('\n— the wire —');
  const toolFrames = turn1.filter(f => f.type === 'tool');
  check('every visible call carries its tool_use id; the hidden tool is not sent at all',
    toolFrames.map(f => [f.tool, f.id]), [['Bash', 'toolu_A'], ['Bash', 'toolu_B'], ['Edit', 'toolu_C'], ['Read', 'toolu_D'], ['Bash', 'toolu_N']]);
  const resFrames = turn1.filter(f => f.type === 'tool_result');
  check('a tool_result frame per answered visible call, in order — not for the hidden tool, not for an id nobody announced',
    resFrames.map(f => f.id), ['toolu_A', 'toolu_B', 'toolu_C', 'toolu_D']);
  check('the frame says whether it failed and, for a failure only, the one line that says why',
    resFrames.map(f => [f.id, f.isError, f.brief]),
    [['toolu_A', true, 'Exit code 2 — ls: /srv/x: No such file or directory'], ['toolu_B', false, ''],
      ['toolu_C', true, 'String to replace not found in file.'], ['toolu_D', true, 'Permission denied']]);
  check('a frame is additive: type, id, isError, brief — and the tab id the chat sent',
    Object.keys(resFrames[0]).sort(), ['brief', 'id', 'isError', 'tabId', 'type']);
  check('what a SUCCESSFUL command printed is on no frame at all', JSON.stringify(ws._frames).includes(SECRET), false);

  console.log('\n— SQLite —');
  const dbr = () => new Database(path.join(APP_DIR, 'data', 'chats.db'), { readonly: true, fileMustExist: true });
  let db = dbr();
  const rows = db.prepare(`SELECT id, tool_name, tool_error, tool_brief, content FROM messages WHERE session_id=? AND type='tool' ORDER BY id`).all(sid);
  db.close();
  const byCmd = {};
  rows.forEach((r, i) => { byCmd[['A', 'B', 'C', 'D', 'H', 'N'][i]] = r; });
  check('six tool rows, in call order', rows.map(r => r.tool_name), ['Bash', 'Bash', 'Edit', 'Read', 'ask_user', 'Bash']);
  check('A: failed, with the exit-code line joined to the stderr line', [byCmd.A.tool_error, byCmd.A.tool_brief], [1, 'Exit code 2 — ls: /srv/x: No such file or directory']);
  check('B: answered and fine — 0, and NO preview', [byCmd.B.tool_error, byCmd.B.tool_brief], [0, null]);
  check('C: the <tool_use_error> wrapper is gone', [byCmd.C.tool_error, byCmd.C.tool_brief], [1, 'String to replace not found in file.']);
  check('D: the text block, not the image', [byCmd.D.tool_error, byCmd.D.tool_brief], [1, 'Permission denied']);
  check('H: a hidden tool is stored with its answer even though it was never sent', [byCmd.H.tool_error, byCmd.H.tool_brief], [1, 'Error: user closed the dialog']);
  check('N: never answered is NULL — not 0, "ok" is a claim', [byCmd.N.tool_error, byCmd.N.tool_brief], [null, null]);
  const dump = JSON.stringify(rows) + fs.readFileSync(path.join(APP_DIR, 'data', 'chats.db')).toString('latin1');
  check('the SECRET a successful command printed is in no row and nowhere in the database file', dump.includes(SECRET), false);

  console.log('\n— a stale answer, in another run —');
  const turn2 = await runTurn('go 2');
  db = dbr();
  const A2 = db.prepare(`SELECT tool_error, tool_brief FROM messages WHERE id=?`).get(byCmd.A.id);
  db.close();
  check('an answer carrying an old id changes nothing and sends nothing', [A2.tool_error, A2.tool_brief, turn2.some(f => f.type === 'tool_result')], [1, byCmd.A.tool_brief, false]);

  console.log('\n— the lite load, the lazy endpoint, export and import —');
  const sess = await api('GET', `/api/sessions/${sid}`);
  const lite = (sess.json.messages || []).filter(m => m.type === 'tool');
  check('the session load carries tool_error for each tool row, and still no content and no preview',
    [lite.map(m => m.tool_error), lite.every(m => m.content === ''), lite.every(m => !('tool_brief' in m))], [[1, 0, 1, 1, 1, null], true, true]);
  const ids = rows.map(r => r.id);
  const lazy = await api('GET', `/api/sessions/${sid}/tool-inputs?ids=${ids.join(',')}`);
  check('the lazy endpoint returns the preview with the input', (lazy.json || []).map(r => [r.id, r.tool_error, r.tool_brief]).sort((a, b) => a[0] - b[0]),
    rows.map(r => [r.id, r.tool_error, r.tool_brief]));
  const exp = await api('GET', `/api/sessions/${sid}/export`);
  const expTools = (exp.json.messages || []).filter(m => m.type === 'tool');
  check('the JSON export carries both fields', expTools.map(m => [m.tool_error, m.tool_brief]), rows.map(r => [r.tool_error, r.tool_brief]));
  check('…and the success output is not in the export either', exp.text.includes(SECRET), false);

  // import: a file the user picks — hostile values are sanitised, the round trip survives
  const hostile = {
    session: { title: 'imported', workdir: APP_DIR },
    messages: [
      { role: 'assistant', type: 'tool', tool_name: 'Bash', content: '{"command":"a"}', tool_error: 7, tool_brief: 'not allowed: tool_error is not 0/1' },
      { role: 'assistant', type: 'tool', tool_name: 'Bash', content: '{"command":"b"}', tool_error: 0, tool_brief: 'a success must not carry a preview' },
      { role: 'assistant', type: 'tool', tool_name: 'Bash', content: '{"command":"c"}', tool_error: 1, tool_brief: '\u001b[31m' + 'x'.repeat(5000) },
      { role: 'assistant', type: 'tool', tool_name: 'Bash', content: '{"command":"d"}', tool_error: 1, tool_brief: { not: 'a string' } },
      { role: 'assistant', type: 'text', content: 'text rows never carry either', tool_error: 1, tool_brief: 'nope' },
    ],
  };
  const imp = await api('POST', '/api/sessions/import', hostile);
  const impId = imp.json && imp.json.session && imp.json.session.id;
  if (!impId) die('import failed: ' + imp.text.slice(0, 200));
  db = dbr();
  const imported = db.prepare(`SELECT type, tool_error, tool_brief FROM messages WHERE session_id=? ORDER BY id`).all(impId);
  db.close();
  check('import: tool_error is 0, 1 or nothing; a preview exists only for a failure, as bounded text; text rows carry neither',
    imported.map(r => [r.type, r.tool_error, r.tool_brief === null ? null : r.tool_brief.length <= 160 && !/\u001b/.test(r.tool_brief)]),
    [['tool', null, null], ['tool', 0, null], ['tool', 1, true], ['tool', 1, null], ['text', null, null]]);
  const re = await api('POST', '/api/sessions/import', { session: exp.json.session, messages: exp.json.messages });
  const reId = re.json && re.json.session && re.json.session.id;
  db = dbr();
  const rt = reId ? db.prepare(`SELECT tool_error, tool_brief FROM messages WHERE session_id=? AND type='tool' ORDER BY id`).all(reId) : [];
  db.close();
  check('export -> import round trip keeps every answer', rt.map(r => [r.tool_error, r.tool_brief]), rows.map(r => [r.tool_error, r.tool_brief]));

  ws.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch(e => die('test crashed: ' + (e && e.stack || e)));
