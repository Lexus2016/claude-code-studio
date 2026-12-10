// Release 9.0.0, track T2b — the turn as a timeline, end to end:
//   1. PARITY: what the page builds LIVE (from the WebSocket frames, with the page's own offset
//      rule) and what it builds on RELOAD (from the stored rows) are the same structure. The two use
//      different offset bases — the client's `streaming.txt.length`, the server's `fullText.length`
//      — and nothing but a run through both can tell that they drifted.
//   2. The lazy endpoint `GET /api/sessions/:id/tool-inputs`: what it returns, and every way it
//      refuses (ids are bounded, integers, scoped to the session and to tool rows).
//
// A fake `claude` plays four turns against a real server in a throwaway APP_DIR:
//   1  "AAA first" · Write · "BBB second" · Edit, Bash · "CCC third"
//   2  Bash · "only after a call"            (a call BEFORE any text -> offset 0)
//   3  "plain"                               (no calls: the flat body, nothing to draw)
//   4  (T3b) "DDD before" · Bash FAILS · Edit ok · ask_user FAILS (a HIDDEN tool, by its real `mcp___ccs_ask_user__ask_user` name) · Read never answered · "EEE after"
//      — the group's `Errors: N` must be the same live and after a reload: 1 (the Bash). The hidden tool's
//      failure is stored but was never shown live, so it is part of neither; the unanswered Read is unknown,
//      not failed.
//
// The page's logic is not run here (it is 20 000 lines of DOM); two things stand in for it and are
// PINNED to the source so they cannot drift quietly: the live offset rule (what handleWsMsg does with a
// `text` and a `tool` frame) and the reload scan-back (what loadSess does with the stored rows). The
// pure `turnSegments` that both feed is lifted from the page and run as it is.
//
// Run: node test/turn-timeline-api.test.js   (TEST_PORT=<n> to move off the default port)
'use strict';
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawn, spawnSync } = require('child_process');
const WebSocket = require('ws');
const Database = require('better-sqlite3');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch { fail++; console.error(`  FAIL ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const PORT = Number(process.env.TEST_PORT || 3984);       // 3984 is free (checked against test/*.js)
const BASE = `http://127.0.0.1:${PORT}`;
const APP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-timeline-'));
const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-timeline-home-'));
fs.mkdirSync(path.join(APP_DIR, 'data'), { recursive: true });

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

// ── the page's pure function, lifted as it is ──────────────────────────────────────────────
function lift(name) {
  const at = html.indexOf(`function ${name}(`);
  assert.notStrictEqual(at, -1, `${name} must exist in public/index.html`);
  const end = html.indexOf('\n}', at);
  return html.slice(at, end + 2);
}
const ctx = vm.createContext({});
vm.runInContext(lift('turnSegments') + '\nthis.turnSegments = turnSegments;', ctx);
const turnSegments = (text, calls) => JSON.parse(JSON.stringify(ctx.turnSegments(text, calls)));   // out of the vm realm

// ── the fake claude ───────────────────────────────────────────────────────────────────────────
// One scripted turn per run, picked by a counter file; a node script so a 50 KB line needs no shell
// quoting (the shebang is this process's absolute node, so it does not depend on PATH).
const BIG = { file_path: '/srv/app/big.js', content: Array.from({ length: 1700 }, (_, i) => `line ${i} ${'w'.repeat(24)}`).join('\n') };
const TURNS = [
  [{ text: 'AAA first' }, { tool: 'Write', input: BIG }, { text: 'BBB second' },
    { tool: 'Edit', input: { file_path: '/a.js', old_string: 'x', new_string: 'y' } }, { tool: 'Bash', input: { command: 'npm test' } }, { text: 'CCC third' }],
  [{ tool: 'Bash', input: { command: 'ls' } }, { text: 'only after a call' }],
  [{ text: 'plain' }],
  [{ text: 'DDD before' },
    { tool: 'Bash', input: { command: 'ls /nope' }, result: { isError: true, content: 'Exit code 2\nls: /nope: No such file or directory' } },
    { tool: 'Edit', input: { file_path: '/b.js', old_string: 'a', new_string: 'b' }, result: { isError: false, content: 'ok' } },
    { tool: 'mcp___ccs_ask_user__ask_user', input: { question: 'q?' }, result: { isError: true, content: 'declined' } },   // the name the CLI REALLY sends
    { tool: 'Read', input: { file_path: '/c.js' } },
    { text: 'EEE after' }],
];
const binDir = path.join(HOME_DIR, '.local', 'bin');
fs.mkdirSync(binDir, { recursive: true });
fs.writeFileSync(path.join(binDir, 'claude'), `#!${process.execPath}
const fs = require('fs'), path = require('path');
// Only a real turn counts. Title generation (haiku) and any boot-time probe (--version, mcp list, a
// capability check on a CI image) are not --output-format stream-json; a counted probe would shift every
// scripted turn after it and the three turns below would be drawn from the wrong scripts.
if (!process.argv.includes('stream-json') || process.argv.includes('haiku')) process.exit(0);
const counter = path.join(${JSON.stringify(HOME_DIR)}, 'run-count');
let n = 0; try { n = Number(fs.readFileSync(counter, 'utf8')) || 0; } catch {}
fs.writeFileSync(counter, String(n + 1));
const turns = ${JSON.stringify(TURNS)};
const steps = turns[Math.min(n, turns.length - 1)];
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
out({ type: 'system', subtype: 'init', session_id: 'ccs-timeline-fake' });
steps.forEach((s, i) => {
  const id = 't' + n + '_' + i;
  out({ type: 'assistant', message: { content: [s.tool ? { type: 'tool_use', id, name: s.tool, input: s.input } : { type: 'text', text: s.text }] } });
  // a call's answer is a \`user\` record, never an assistant one
  if (s.result) out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: s.result.content, ...(s.result.isError ? { is_error: true } : {}) }] } });
});
out({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'done', session_id: 'ccs-timeline-fake' });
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

// ── the two models of the page ────────────────────────────────────────────────────────────────
// LIVE (handleWsMsg): a `text` frame appends to the turn's text, after a paragraph break when a tool
// call came in between; a `tool` frame records the text length so far. The statements below are what
// the page does; the pins further down fail if the page stops doing them.
function liveStructure(frames) {
  let txt = '', hadTool = false;
  const log = [];
  for (const d of frames) {
    if (d.type === 'text') {
      if (txt && hadTool) {
        if (!txt.endsWith('\n\n') && !d.text.startsWith('\n')) txt = txt.replace(/\n*$/, '\n\n');
        hadTool = false;
      }
      txt += d.text;
    } else if (d.type === 'tool' && !d.agent) {
      hadTool = true;
      log.push({ tool: d.tool, at: txt.length, useId: d.id || null });
    } else if (d.type === 'tool_result') {
      // what the page's `tool_result` case does: the call with the same id, nothing else
      const e = d.id ? log.find(c => c.useId === d.id) : null;
      if (e) e.err = d.isError === true;
    }
  }
  return shape(turnSegments(txt, log));
}
// RELOAD (loadSess): a text row owns the tool rows that stand immediately before it, scanning back;
// each call carries the row's `text_at` (null when it is not an integer).
function reloadStructures(messages) {
  const out = [];
  messages.forEach((m, i) => {
    if (m.role !== 'assistant' || m.type !== 'text' || m.agent_id) return;
    const calls = [];
    for (let j = i - 1; j >= 0; j--) {
      if (messages[j].type === 'thinking') continue;
      if (messages[j].type !== 'tool' || messages[j].agent_id) break;
      const tn = messages[j].tool_name || 'tool';
      if (HIDDEN_TOOLS.has(tn)) continue;                       // stored, never shown live: not a call of the timeline
      calls.push({ id: messages[j].id, tool: tn, at: Number.isSafeInteger(messages[j].text_at) ? messages[j].text_at : null,
        err: messages[j].tool_error === 1 ? true : messages[j].tool_error === 0 ? false : null });
    }
    out.push(shape(turnSegments(m.content, calls.reverse())));
  });
  return out;
}
// the page's list of tools the server stores and never shows (read from the page, below, and pinned to the server's)
const HIDDEN_TOOLS = require('../tool-input').HIDDEN_TOOLS;
// a group is its call names and how many are KNOWN to have failed (what the head says)
const shape = segs => segs.map(s => (s.calls ? { calls: s.calls.map(c => c.tool || c.name), errors: s.calls.filter(c => c.err === true).length } : { text: s.text.trim() }));

(async () => {
  const busy = await probePort(PORT);
  if (busy) die(`Port ${PORT} is already in use (${busy}). Re-run with TEST_PORT=<free port>.`);

  // ── pins: the two models above are what the page does ──
  console.log('— the test\'s model of the page is the page —');
  check('live: a text frame breaks the paragraph after a tool call, then appends',
    [html.includes("if (!streaming.txt.endsWith('\\n\\n') && !d.text.startsWith('\\n')) {"),
      html.includes("streaming.txt = streaming.txt.replace(/\\n*$/, '\\n\\n');"),
      html.includes('streaming.txt += d.text;')], [true, true, true]);
  check('live: a tool frame records the text length so far',
    html.includes("g: 1, at: streaming.toolLog.stale ? null : streaming.txt.length"), true);
  check('live: an agent-tagged call is not part of the timeline', html.includes('if (!d.agent && (!streaming.toolLog.length || _grouped(streaming.toolLog)))'), true);
  check('reload: the scan back stops at anything that is not an own tool row, and reads text_at',
    [html.includes("if (raw[j].type !== 'tool' || raw[j].agent_id) break;"),
      html.includes('at: Number.isSafeInteger(raw[j].text_at) ? raw[j].text_at : null')], [true, true]);
  check('live: a tool frame keeps the CLI id, and a tool_result frame lands on the call with that id',
    [html.includes("useId: d.id || null, tool: d.tool || 'tool'"), html.includes('ts._toolLog.find(c => c && c.useId === d.id)'), html.includes('e.err = d.isError === true;')], [true, true, true]);
  check('reload: tool_error 1 / 0 / unknown becomes failed / fine / unknown, and a hidden tool is not a call',
    [html.includes('err: raw[j].tool_error === 1 ? true : raw[j].tool_error === 0 ? false : null'), html.includes('const _hid = _HIDDEN_TOOLS.has(tn);') && html.includes('if (_hid) continue;')], [true, true]);
  {
    // the page's list of hidden tools is the server's: a name added on one side only makes a call count on one side only
    const page = /const _HIDDEN_TOOLS = new Set\(\[([^\]]*)\]\)/.exec(html);
    const names = page ? page[1].split(',').map(x => x.trim().replace(/^'|'$/g, '')).sort() : [];
    const srvSites = serverSrc.match(/toolInput\.isHiddenTool\(/g) || [];
    check('the hidden-tool list on the page equals the server\'s (tool-input.js), and every streamed path of the server asks it',
      [names, srvSites.length], [[...HIDDEN_TOOLS].sort(), 5]);
  }
  // ── write order: a reload can only attach a tool row that was saved BEFORE the turn's text row ──
  // The scan walks back from the text row and stops at the first row that is not an own tool row (a
  // thinking row is skipped). A path that saved its text row first would draw a timeline LIVE and a
  // flat bubble after a reload — silently, because every row is still there. Checked in the source,
  // per path, because the scripted turns above only exercise the API one.
  const fnBody = (name) => {
    const m = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(serverSrc);
    if (!m) return '';
    const rest = serverSrc.slice(m.index + 1);
    const next = rest.search(/^(?:async )?function \w+\(/m);
    return next === -1 ? rest : rest.slice(0, next);
  };
  const order = (body, toolNeedles, textNeedle) => {
    const iText = body.indexOf(textNeedle);
    if (iText < 0) return `text save not found (${textNeedle})`;
    for (const n of toolNeedles) {
      const i = body.indexOf(n);
      if (i < 0) return `tool site not found (${n})`;
      if (i > iText) return `tool row written AFTER the text row (${n})`;
    }
    return 'ok';
  };
  check('write order, API path (runCliSingle): tool rows during the stream, the text row at the end',
    order(fnBody('runCliSingle'), ['addToolRow(sessionId, name, inp, null, fullText.length)'], "stmts.addMsg.run(sessionId, 'assistant', 'text', fullText"), 'ok');
  check('write order, SSH path (runSshSingle)',
    order(fnBody('runSshSingle'), ['addToolRow(sessionId, name, inp, null, fullText.length)'], "stmts.addMsg.run(sessionId, 'assistant', 'text', fullText"), 'ok');
  check('write order, Kanban / scheduled task (startTask): both the engine loop and the API loop save tools before the one text row',
    order(fnBody('startTask'),
      ['addToolRow(sessionId, ev.name, ev.input, null, toolInput.textOffset(fullText.length, ev.textAt), ev)', 'addToolRow(sessionId, name, inp, null, fullText.length)'],
      "stmts.addMsg.run(sessionId, 'assistant', 'text', fullText"), 'ok');
  check('write order, Telegram engine consumer: the toolEvents loop sits before the text row',
    order(fnBody('processTelegramChat'), ['addToolRow(sessionId, ev.name, ev.input, null, ev.textAt, ev)'], "stmts.addMsg.run(sessionId,'assistant','text',r.fullText"), 'ok');
  {
    // processChat's engine branch lives inside the socket handler, not in a named function: compare the
    // two statements by position, and require them to be one block apart (a copy elsewhere would not be)
    const iTool = serverSrc.indexOf('addToolRow(localSessionId, ev.name, ev.input, null, ev.textAt, ev)');
    const iText = serverSrc.indexOf("stmts.addMsg.run(localSessionId,'assistant','text',r.fullText");
    check('write order, chat engine branch (processChat): tool rows, thinking, then the text row — one block',
      [iTool > 0, iText > iTool, iText - iTool < 700], [true, true, true]);
  }
  check('reload: a thinking row between the tool rows and the text row does not end the scan',
    html.includes("if (raw[j].type === 'thinking') continue;"), true);
  check('the endpoint sits below the auth middleware',
    serverSrc.indexOf('app.use(auth.authMiddleware);') > 0 && serverSrc.indexOf('app.use(auth.authMiddleware);') < serverSrc.indexOf("app.get('/api/sessions/:id/tool-inputs'"), true);

  startServer();
  if (!await waitFor(async () => { try { return (await fetch(BASE + '/api/health')).ok; } catch { return false; } }, 20000)) die('server never came up');
  const created = await api('POST', '/api/sessions', { title: 'timeline', workdir: APP_DIR });
  const sid = created.json && created.json.id;
  if (!sid) die('could not create a session');
  const ws = await openWs().catch(e => die(e.message));

  // the fake counts only REAL turns: a probe (a version check, an mcp list, title generation) must not
  // consume a scripted one, or a CI image that probes the CLI at boot draws the wrong script for turn 1
  {
    const counterFile = path.join(HOME_DIR, 'run-count');
    const read = () => { try { return fs.readFileSync(counterFile, 'utf8'); } catch { return '(none)'; } };
    const before = read();
    const bin = path.join(binDir, 'claude');
    for (const args of [['--version'], ['mcp', 'list'], ['-p', 'title', '--model', 'haiku', '--output-format', 'text']]) spawnSync(bin, args, { env: { ...process.env, HOME: HOME_DIR } });
    check('a probe of the fake claude (--version, mcp list, title generation) does not consume a scripted turn', read(), before);
  }

  const turnFrames = [];
  for (let i = 0; i < TURNS.length; i++) {
    const from = ws._frames.length;
    ws.send(JSON.stringify({ type: 'chat', text: 'go ' + i, tabId: sid, sessionId: sid, model: 'sonnet', mode: 'auto' }));
    if (!await waitFor(async () => ws._frames.slice(from).some(d => d.type === 'done'), 30000)) die(`turn ${i + 1} never finished — the scenario would be vacuous`);
    await sleep(250);
    turnFrames.push(ws._frames.slice(from));
  }

  const EXPECT = [
    [{ text: 'AAA first' }, { calls: ['Write'], errors: 0 }, { text: 'BBB second' }, { calls: ['Edit', 'Bash'], errors: 0 }, { text: 'CCC third' }],
    [{ calls: ['Bash'], errors: 0 }, { text: 'only after a call' }],
    [{ text: 'plain' }],
    // Bash failed (1); Edit answered fine; ask_user failed but is hidden; Read was never answered
    [{ text: 'DDD before' }, { calls: ['Bash', 'Edit', 'Read'], errors: 1 }, { text: 'EEE after' }],
  ];

  console.log('\n— live and reload build the same turn —');
  const live = turnFrames.map(liveStructure);
  check('turn 1 live: text, Write, text, Edit+Bash, text', live[0], EXPECT[0]);
  check('turn 2 live: a call before any text comes first', live[1], EXPECT[1]);
  check('turn 3 live: no calls is just the text', live[2], EXPECT[2]);
  check('turn 4 live: the head would say Errors: 1 — the failed Bash; the answered Edit, the unanswered Read and the hidden ask_user add nothing', live[3], EXPECT[3]);
  check('the failed call came with its one-line reason on the wire, a success with none, a hidden tool with no frame at all',
    [turnFrames[3].filter(f => f.type === 'tool_result').map(f => [f.isError, f.brief]), turnFrames[3].filter(f => f.type === 'tool').map(f => f.tool)],
    [[[true, 'Exit code 2 — ls: /nope: No such file or directory'], [false, '']], ['Bash', 'Edit', 'Read']]);

  const sess = await api('GET', `/api/sessions/${sid}`);
  const messages = sess.json.messages || [];
  const reload = reloadStructures(messages);
  check('four assistant text rows came back', reload.length, 4);
  check('turn 1 on reload: the SAME structure the live path drew', reload[0], EXPECT[0]);
  check('turn 2 on reload', reload[1], EXPECT[1]);
  check('turn 3 on reload', reload[2], EXPECT[2]);
  check('turn 4 on reload: the same group, the same Errors: 1', reload[3], EXPECT[3]);
  check('PARITY: for every turn, live === reload', live.map((s, i) => JSON.stringify(s) === JSON.stringify(reload[i])), [true, true, true, true]);

  console.log('\n— what the session load carries —');
  const toolMsgs = messages.filter(m => m.type === 'tool');
  check('eight tool rows (3 + 1 + 4), each with an integer text_at, and still NO content',
    [toolMsgs.length, toolMsgs.every(m => Number.isSafeInteger(m.text_at)), toolMsgs.every(m => m.content === '')], [8, true, true]);
  // 9 = "AAA first"; 21 = that + "\n\n" + "BBB second"; the second turn's call came before any text
  check('the offsets are exactly where the live path saw them', toolMsgs.slice(0, 4).map(m => [m.tool_name, m.text_at]),
    [['Write', 9], ['Edit', 21], ['Bash', 21], ['Bash', 0]]);
  check('the load says whether each call failed (1), answered (0) or is unknown (null) — and ships no preview, which comes with the lazy read',
    [toolMsgs.slice(4).map(m => [m.tool_name, m.tool_error]), toolMsgs.some(m => 'tool_brief' in m), toolMsgs.slice(0, 4).map(m => m.tool_error)],
    [[['Bash', 1], ['Edit', 0], ['mcp___ccs_ask_user__ask_user', 1], ['Read', null]], false, [null, null, null, null]]);

  console.log('\n— GET /api/sessions/:id/tool-inputs —');
  const db = new Database(path.join(APP_DIR, 'data', 'chats.db'), { readonly: true, fileMustExist: true });
  const rowsDb = db.prepare(`SELECT id, tool_name, content FROM messages WHERE session_id=? AND type='tool' ORDER BY id`).all(sid);
  const textIds = db.prepare(`SELECT id FROM messages WHERE session_id=? AND type='text'`).all(sid).map(r => r.id);
  const userIds = db.prepare(`SELECT id FROM messages WHERE session_id=? AND role='user'`).all(sid).map(r => r.id);
  db.close();
  const ids = rowsDb.map(r => r.id);
  const got = await api('GET', `/api/sessions/${sid}/tool-inputs?ids=${ids.join(',')}`);
  check('every requested tool row comes back with its FULL stored content (the lite load blanks it)',
    [got.status, (got.json || []).map(r => r.id).sort((a, b) => a - b), (got.json || []).every(r => r.content === rowsDb.find(x => x.id === r.id).content && r.content.length > 0)],
    [200, [...ids].sort((a, b) => a - b), true]);
  const bigRow = (got.json || []).find(r => r.tool_name === 'Write');
  check('the 50 KB Write is there, valid JSON and within the 32 KB cap', [!!bigRow, bigRow && bigRow.content.length <= 32768, (() => { try { JSON.parse(bigRow.content); return true; } catch { return false; } })()], [true, true, true]);
  check('a text row and a user row are never returned, even when asked for by id',
    (await api('GET', `/api/sessions/${sid}/tool-inputs?ids=${[...textIds, ...userIds, ids[0]].join(',')}`)).json.map(r => r.id), [ids[0]]);

  const other = await api('POST', '/api/sessions', { title: 'other chat', workdir: APP_DIR });
  check('another chat cannot read this chat\'s rows through its own id', (await api('GET', `/api/sessions/${other.json.id}/tool-inputs?ids=${ids.join(',')}`)).json, []);

  // an OLD row — written before 9.0, cut at 500 characters, not valid JSON — comes back verbatim
  const wdb = new Database(path.join(APP_DIR, 'data', 'chats.db'), { fileMustExist: true });
  const cut = JSON.stringify({ command: 'cd /srv/app && ' + 'x'.repeat(600) }).substring(0, 500);
  const oldId = wdb.prepare(`INSERT INTO messages (session_id, role, type, content, tool_name) VALUES (?, 'assistant', 'tool', ?, 'Bash')`).run(sid, cut).lastInsertRowid;
  wdb.close();
  check('a row from before 9.0 (a 500-character cut that does not parse) is returned as it is',
    (await api('GET', `/api/sessions/${sid}/tool-inputs?ids=${oldId}`)).json, [{ id: Number(oldId), tool_name: 'Bash', content: cut, tool_error: null, tool_brief: null }]);

  const bad = async q => (await api('GET', `/api/sessions/${sid}/tool-inputs${q}`)).status;
  check('no ids -> 400', [await bad(''), await bad('?ids='), await bad('?ids=,,')], [400, 400, 400]);
  check('more than 50 ids -> 400; exactly 50 is fine',
    [await bad('?ids=' + Array.from({ length: 51 }, (_, i) => i + 1).join(',')), await bad('?ids=' + Array.from({ length: 50 }, (_, i) => i + 1).join(','))], [400, 200]);
  check('ids that are not positive integers -> 400 (letters, decimals, signs, zero, exponents, hex)',
    [await bad('?ids=abc'), await bad('?ids=1.5'), await bad('?ids=-3'), await bad('?ids=0'), await bad('?ids=1e400'), await bad('?ids=1,2,x')], [400, 400, 400, 400, 400, 400]);
  check('SQL in an id is just a non-integer', await bad("?ids=1)%20OR%201=1--"), 400);
  check('an unknown chat -> 404', (await api('GET', '/api/sessions/does-not-exist/tool-inputs?ids=1')).status, 404);
  check('repeated ids are one row', (await api('GET', `/api/sessions/${sid}/tool-inputs?ids=${ids[0]},${ids[0]},${ids[0]}`)).json.length, 1);

  ws.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch(e => die('test crashed: ' + (e && e.stack || e)));
