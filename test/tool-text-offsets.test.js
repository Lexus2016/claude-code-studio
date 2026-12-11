// Release 9.0.0, track T2a — each tool row remembers where in the turn's text it happened.
//
// The chat is a timeline of text → tools → text, but the stored model was "tool rows, then ONE text
// row": a reload could not tell which text came before a call. `messages.text_at` is the length of
// the text the turn had produced when the call was made. This test drives a real server against a
// fake `claude` and reads SQLite back; engine-turn-end.test.js covers the subscription engine.
//
//   • API path — a turn of text A, Write, text B, Edit, Bash, text C: the rows' offsets slice the
//     saved text at exactly those points (the "\n\n" claude-cli puts between text blocks included);
//     the same under flat streaming delta events; the WebSocket frame contract is unchanged.
//   • the load — the session endpoint hands the offsets to the client with the tool CONTENT still
//     blanked.
//   • the import — a file the user picks: a hostile `text_at` becomes NULL, a tool row is capped
//     like a live one.
//
// Run: node test/tool-text-offsets.test.js   (TEST_PORT=<n> to move off the default port)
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

const PORT = Number(process.env.TEST_PORT || 3988);
const BASE = `http://127.0.0.1:${PORT}`;
const APP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-textat-'));
const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-textat-home-'));
fs.mkdirSync(path.join(APP_DIR, 'data'), { recursive: true });

const A = 'First, let me read the file.';
const B = 'Found it. Now the fix.';
const C = 'All done.';

// One fake, two ways of speaking. SCENARIO is the prompt's first word ("plain" / "flat"), so the
// two turns do not share state. "plain" is complete messages only. "flat" speaks the way the REAL CLI does
// with --include-partial-messages (captured on 2.1.341, test/fixtures/claude-stream/): every partial event wrapped
// in {"type":"stream_event","event":{…}} with the message id, text arriving in pieces, and the complete
// `assistant` record sent ONE BLOCK PER RECORD after that block's deltas. The first version of this fake sent
// unwrapped top-level deltas — a shape no CLI emits — which is why the streaming branch of the parser could be
// dead in every release and every test still pass.
const binDir = path.join(HOME_DIR, '.local', 'bin');
fs.mkdirSync(binDir, { recursive: true });
fs.writeFileSync(path.join(binDir, 'claude'), `#!${process.execPath}
if (process.argv.includes('haiku')) process.exit(0);
const flat = process.argv.join(' ').includes('flat');
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
const text = (t, i) => ({ type: 'text', text: t });
const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
let mid = 0;
const say = blocks => {
  if (!flat) { out({ type: 'assistant', message: { content: blocks } }); return; }
  const id = 'msg_fake' + (++mid);
  const w = e => out({ type: 'stream_event', event: e, parent_tool_use_id: null, api_message_id: id, session_id: 'ccs-textat-fake-flat' });
  w({ type: 'message_start', message: { id, type: 'message', role: 'assistant', content: [] } });
  blocks.forEach((b, i) => {
    if (b.type === 'text') {
      const half = Math.ceil(b.text.length / 2);
      w({ type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } });
      w({ type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: b.text.slice(0, half) } });
      w({ type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: b.text.slice(half) } });
    } else {
      w({ type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
      w({ type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
    }
    out({ type: 'assistant', message: { id, content: [b] } });         // one block per record, after its deltas
    w({ type: 'content_block_stop', index: i });
  });
  w({ type: 'message_delta', delta: { stop_reason: 'end_turn' } });
  w({ type: 'message_stop' });
};
out({ type: 'system', subtype: 'init', session_id: 'ccs-textat-fake-' + (flat ? 'flat' : 'plain') });
say([text(${JSON.stringify(A)}), use('t1', 'Write', { file_path: '/a.js', content: 'x' })]);
say([text(${JSON.stringify(B)}), use('t2', 'Edit', { file_path: '/a.js', old_string: 'x', new_string: 'y' }), use('t3', 'Bash', { command: 'node a.js' })]);
say([text(${JSON.stringify(C)})]);
out({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'ok' });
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

async function runTurn(word) {
  const created = await api('POST', '/api/sessions', { title: 'textat-' + word, workdir: APP_DIR });
  const sid = created.json && created.json.id;
  if (!sid) die('could not create a session');
  const ws = await openWs().catch(e => die(e.message));
  ws.send(JSON.stringify({ type: 'chat', text: word + ' please', tabId: sid, sessionId: sid, model: 'sonnet', mode: 'auto' }));
  if (!await waitFor(async () => ws._frames.some(d => d.type === 'done'), 30000)) die(`the "${word}" turn never finished — the scenario would be vacuous`);
  await sleep(300);
  const db = new Database(path.join(APP_DIR, 'data', 'chats.db'), { readonly: true, fileMustExist: true });
  const rows = db.prepare(`SELECT role, type, tool_name, text_at, content FROM messages WHERE session_id=? ORDER BY id`).all(sid);
  db.close();
  ws.close();
  return { sid, rows, frames: ws._frames };
}

(async () => {
  const busy = await probePort(PORT);
  if (busy) die(`Port ${PORT} is already in use (${busy}). Re-run with TEST_PORT=<free port>.`);
  startServer();
  if (!await waitFor(async () => { try { return (await fetch(BASE + '/api/health')).ok; } catch { return false; } }, 20000)) die('server never came up');

  // The separator between two assistant messages' text is the parser's ("\n\n", stream-events.js), and it is the
  // SAME on both paths: a streamed turn used to get none because `message_start` reset the "text emitted" flag, which
  // glued one message to the next ("…the file.Found it"). So both turns must store the same text and the same offsets
  // — that is what proves streaming did not move a call's place in the text.
  const textFrames = {};
  for (const word of ['plain', 'flat']) {
    const SEP = '\n\n';
    const FULL = `${A}${SEP}${B}${SEP}${C}`;
    console.log(`\n— the API path, ${word === 'flat' ? 'with streaming delta events' : 'complete messages only'} —`);
    const t = await runTurn(word);
    textFrames[word] = t.frames.filter(d => d.type === 'text').length;
    const tools = t.rows.filter(r => r.type === 'tool');
    const text = t.rows.find(r => r.role === 'assistant' && r.type === 'text' && r.content);
    check('three calls were stored, in order', tools.map(r => r.tool_name), ['Write', 'Edit', 'Bash']);
    check('the turn text is saved as ONE row, blocks joined as this path joins them', text && text.content, FULL);
    check('each call is stored with how much of that text existed when it was made',
      tools.map(r => (text ? text.content.slice(0, r.text_at) : null)), [A, `${A}${SEP}${B}`, `${A}${SEP}${B}`]);
    check('the offsets are plain non-negative integers, non-decreasing in row order',
      [tools.every(r => Number.isInteger(r.text_at) && r.text_at >= 0), tools.every((r, i) => !i || r.text_at >= tools[i - 1].text_at)], [true, true]);
    check('the tool frames are exactly what they were: no new field on the wire',
      t.frames.filter(d => d.type === 'tool').every(d => !('text_at' in d) && !('textAt' in d)), true);

    const sess = await api('GET', `/api/sessions/${t.sid}`);
    const lite = (sess.json.messages || []).filter(m => m.type === 'tool');
    check('the session load hands the client the offsets, with the tool CONTENT still blanked',
      [lite.map(m => m.text_at), lite.every(m => m.content === '')], [tools.map(r => r.text_at), true]);
    const lt = (sess.json.messages || []).find(m => m.role === 'assistant' && m.type === 'text');
    check('…and a text row carries NULL', lt && lt.text_at, null);
  }
  check('streaming really streamed: the page got more text frames than the three complete messages',
    [textFrames.plain, textFrames.flat > textFrames.plain], [5, true]);

  console.log('\n— the import: a file the user picks —');
  {
    const body = JSON.stringify({ file_path: '/big.js', content: 'z'.repeat(60000) });
    const mk = (type, tool_name, content, text_at) => ({ role: 'assistant', type, content, tool_name, text_at });
    const payload = {
      session: { title: 'imported' },
      messages: [
        { role: 'user', type: 'text', content: 'hi' },
        mk('tool', 'Write', body, 7),                       // fine
        mk('tool', 'Bash', 'x'.repeat(2000), -1),           // negative
        mk('tool', 'Edit', '{}', 1.5),                      // not an integer
        mk('tool', 'Edit', '{}', '12'),                     // a string is not a number
        mk('tool', 'Edit', '{}', 2 ** 60),                  // not a safe integer
        mk('tool', 'Edit', '{}', null),
        mk('text', null, 'done', 99999),                    // a text row never has one
      ],
    };
    const r = await api('POST', '/api/sessions/import', payload);
    check('the import is accepted', r.status, 201);
    const db = new Database(path.join(APP_DIR, 'data', 'chats.db'), { readonly: true, fileMustExist: true });
    const rows = db.prepare(`SELECT type, tool_name, text_at, content FROM messages WHERE session_id=? ORDER BY id`).all(r.json.session.id);
    db.close();
    const tl = rows.filter(x => x.type === 'tool');
    check('a sane offset survives; a negative, fractional, string, unsafe or missing one becomes NULL',
      tl.map(x => x.text_at), [7, null, null, null, null, null]);
    check('a tool row is capped like a live one: a 60 KB Write is <= 32 KB and still JSON, a 2 KB Bash is 500',
      [tl[0].content.length <= 32768, (() => { try { JSON.parse(tl[0].content); return true; } catch { return false; } })(), tl[1].content.length], [true, true, 500]);
    check('an offset on a text row is kept out of the table as well',
      rows.find(x => x.type === 'text' && x.content === 'done').text_at, 99999);
  }

  // ── Every call site, by source ───────────────────────────────────────────────────────────────
  // The turns above exercise ONE path (runCliSingle). The SSH runner, the two Kanban loops and the
  // two engine consumers each keep their own `fullText`, and a site that forgets the offset
  // degrades silently to "render as before". So the rule is pinned per call: a path that keeps ONE
  // append-only text and saves it as ONE row passes an offset; a path whose rows carry an agent id
  // (bots, multi-agent) keeps one text per agent and must NOT pass one. Comments are stripped first.
  console.log('\n— every addToolRow call site —');
  {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8')
      .split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
    const splitArgs = text => {
      const out = []; let depth = 0, cur = '';
      for (const ch of text) {
        if ('([{'.includes(ch)) depth++; else if (')]}'.includes(ch)) depth--;
        if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
      }
      if (cur.trim()) out.push(cur.trim());
      return out;
    };
    const calls = [];
    for (const m of src.matchAll(/(?<!function )addToolRow\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g)) calls.push(splitArgs(m[1]));
    const agentTagged = calls.filter(a => /\b(bot|agent)\.id$/.test(a[3] || ''));
    const withOffset = calls.filter(a => !agentTagged.includes(a));
    check('every call to the door was found (the pin is not vacuous)', [calls.length >= 10, agentTagged.length, withOffset.length >= 8], [true, 2, true]);
    // 5 arguments on a streamed path; 6 on an engine consumer, whose 6th is the event itself (it already carries
    // what the call answered — 9.0.0, T3). The offset is the 5th either way.
    check('a path with ONE text passes an offset (5th argument; a 6th may be the engine event), and it is a text length or a textOffset()',
      withOffset.map(a => (a.length === 5 || (a.length === 6 && a[5] === 'ev')) && /(fullText\.length|\.textAt|textOffset\()/.test(a[4])), withOffset.map(() => true));
    check('a path with an agent id passes none: its rows belong to one agent\'s own text, not the turn\'s',
      agentTagged.map(a => a.length), [4, 4]);
    check('startTask shifts an engine event by what its turn already holds, through textOffset()',
      /addToolRow\(sessionId, ev\.name, ev\.input, null, toolInput\.textOffset\(fullText\.length, ev\.textAt\), ev\)/.test(src), true);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch(e => die('test crashed: ' + (e && e.stack || e)));
