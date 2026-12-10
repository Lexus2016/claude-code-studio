'use strict';
// "Send now" on a queued message (release 9.0.0, track Q).
//
// A message the user queued while a turn runs can be promoted to a clarification of that turn
// instead of waiting for it to end. Two halves:
//   1. the SERVER, against a real server and a fake `claude` that never finishes — the frames, the
//      queue, the persisted row and the interrupt it hands over to, including the two refusals;
//   2. the PAGE, the real queuedPillHtml()/sendQueuedNow() lifted from index.html into a vm, plus
//      source pins on the three handlers that must leave a bubble alone while it is being sent.
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const Database = require('better-sqlite3');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch { fail++; console.error(`  FAIL ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

// ───────────────────────────── 2. the page (pure, no server) ─────────────────────────────
function liftFunction(src, name) {
  const at = src.indexOf(`function ${name}(`);
  assert.notEqual(at, -1, `${name} must exist in public/index.html`);
  const end = src.indexOf('\n}', at);
  assert.notEqual(end, -1, `${name} must have a top-level closing brace`);
  return src.slice(at, end + 2);
}

function loadPage({ remote = false, wsState = 1, activeTabId = 'tab-1', queued = true } = {}) {
  const sent = []; const toasts = [];
  const els = new Map();
  function makeEl(cls) {
    const el = {
      className: cls || '', dataset: {}, children: [], innerHTML: '', removed: false,
      appendChild(c) { el.children.push(c); c.parent = el; return c; },
      querySelector(sel) {
        const want = sel.replace(/^\./, '');
        return el.children.find(c => !c.removed && c.className.split(/\s+/).includes(want)) || null;
      },
      remove() { el.removed = true; },
    };
    return el;
  }
  const bubble = makeEl('mw');
  bubble.dataset.queueId = 'q-1';
  const pill = makeEl('msg-queued'); pill.remove = function () { pill.removed = true; };
  if (queued) bubble.appendChild(pill);
  const btn = { closest: sel => (sel === '.mw' ? bubble : null) };
  const ctx = {
    document: { createElement: () => makeEl('') },
    t: k => k, escH: s => String(s),
    toast: (m, bad) => toasts.push([m, !!bad]),
    projects: [{ id: 'p1', isRemote: remote }], curProjectId: 'p1',
    ws: { readyState: wsState, send: f => sent.push(JSON.parse(f)) },
    activeTabId,
    JSON, Object, String,
  };
  vm.createContext(ctx);
  vm.runInContext(liftFunction(html, 'queuedPillHtml') + '\n' + liftFunction(html, 'sendQueuedNow') +
    '\nthis.api = { queuedPillHtml, sendQueuedNow };', ctx);
  return { api: ctx.api, sent, toasts, bubble, pill, btn, ctx };
}

function pageChecks() {
  console.log('\n— the page: the pill and the action —');
  {
    const { api } = loadPage();
    const h = api.queuedPillHtml();
    check('the pill carries edit, send-now and delete, in that order',
      ['qd-edit', 'qd-now', 'qd-del'].map(c => h.indexOf(`qd-btn ${c}`)).every((x, i, a) => x > -1 && (i === 0 || x > a[i - 1])), true);
    check('…and the send-now button is wired to sendQueuedNow(this)', /qd-now" onclick="sendQueuedNow\(this\)"/.test(h), true);
  }
  {
    const { api } = loadPage({ remote: true });
    const h = api.queuedPillHtml();
    check('a remote (SSH) project gets no send-now button — it cannot take a mid-turn clarification',
      [h.includes('qd-now'), h.includes('qd-edit'), h.includes('qd-del')], [false, true, true]);
  }
  {
    const p = loadPage();
    p.api.sendQueuedNow(p.btn);
    check('one frame goes out: queue_send_now with the bubble\'s queue id and the visible tab',
      p.sent, [{ type: 'queue_send_now', queueId: 'q-1', tabId: 'tab-1' }]);
    check('the queued pill is gone and the clarification badge is in its place',
      [p.pill.removed, p.bubble.children.some(c => c.className === 'msg-interrupt')], [true, true]);
    check('the badge carries the queue id, which is how interrupt_queued is matched to it later',
      p.bubble.children.find(c => c.className === 'msg-interrupt').dataset.interruptId, 'q-1');
    check('data-queue-id STAYS until the server confirms (a queue_update would draw a duplicate otherwise), and data-queue-now marks the bubble',
      [p.bubble.dataset.queueId, p.bubble.dataset.queueNow], ['q-1', '1']);
    p.api.sendQueuedNow(p.btn);
    check('a second click is not a second send', p.sent.length, 1);
  }
  {
    const p = loadPage({ wsState: 3 });
    p.api.sendQueuedNow(p.btn);
    check('with the socket down nothing is sent, nothing is redrawn, and the user is told',
      [p.sent.length, p.pill.removed, p.bubble.dataset.queueNow || null, p.toasts[0] && p.toasts[0][1]], [0, false, null, true]);
  }
  {
    const p = loadPage({ queued: false });
    delete p.bubble.dataset.queueId;
    p.api.sendQueuedNow(p.btn);
    check('a bubble that is not queued (no queue id) is ignored', p.sent.length, 0);
  }

  console.log('\n— the page: three handlers leave a bubble that is being sent alone —');
  const idx = (needle, from = 0) => html.indexOf(needle, from);
  // queue_removed
  const rm = idx("case 'queue_removed':");
  const rmEnd = idx("case 'queue_send_now_result':", rm);
  const rmSrc = html.slice(rm, rmEnd);
  check('queue_removed does not fade out a bubble that was sent now — it is the clarification',
    [/el\.dataset\.queueNow\) \{ delete el\.dataset\.queueId/.test(rmSrc), /else if \(el\) \{ el\.style\.transition/.test(rmSrc)], [true, true]);
  // queue_update
  const qu = idx("case 'queue_update':");
  const quSrc = html.slice(qu, idx("case 'queue_start':", qu));
  check('queue_update skips a bubble that is being sent now, before any of its repair branches',
    quSrc.indexOf('if (el.dataset.queueNow) return;') > -1 && quSrc.indexOf('if (el.dataset.queueNow) return;') < quSrc.indexOf('!stillQueued.has(el.dataset.queueId)'), true);
  // the result frame
  const res = html.slice(idx("case 'queue_send_now_result':"), idx("case 'queue_edited':"));
  check('a failed send-now undoes what the click drew; an unsupported one puts the pill back and says why; a gone one leaves a plain bubble',
    [/if \(d\.ok\) break;/.test(res), /querySelector\('\.msg-interrupt'\)\?\.remove\(\)/.test(res),
     /d\.reason === 'unsupported'/.test(res) && /queuedPillHtml\(\)/.test(res) && /queue\.now\.unsupported/.test(res),
     /d\.reason === 'gone'/.test(res)], [true, true, true, true]);
  // single builder
  check('the queued pill is built in ONE place (send() and both repaints call queuedPillHtml)',
    [(html.match(/queuedPillHtml\(\)/g) || []).length >= 4, /class="qd-btn qd-edit" onclick="editQueuedMsg\(this\)"/g.test(html) && (html.match(/class="qd-btn qd-edit" onclick="editQueuedMsg\(this\)"/g) || []).length === 1],
    [true, true]);
}

// ───────────────────────────── 1. the server ─────────────────────────────
const PORT = Number(process.env.TEST_PORT || 3985);
const BASE = `http://127.0.0.1:${PORT}`;
const APP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-qnow-'));
const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-qnow-home-'));
fs.mkdirSync(path.join(APP_DIR, 'data'), { recursive: true });
const binDir = path.join(HOME_DIR, '.local', 'bin');
fs.mkdirSync(binDir, { recursive: true });
// A turn that announces itself and then does not end: the session stays live, so a second chat
// frame is QUEUED — which is the state this feature acts on.
fs.writeFileSync(path.join(binDir, 'claude'), `#!/bin/sh
case " $* " in *" haiku "*) exit 0 ;; esac
printf '%s\\n' '{"type":"system","subtype":"init","session_id":"ccs-qnow-fake"}'
printf '%s\\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"RUNNING"}]}}'
sleep 600
`);
fs.chmodSync(path.join(binDir, 'claude'), 0o755);

let srv = null, srvExited = false, srvLog = '', cleanedUp = false;
function cleanup() {
  if (cleanedUp) return; cleanedUp = true;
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
async function waitFor(pred, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { if (await pred()) return true; await sleep(100); } return false; }
function probePort(port) {
  return new Promise(resolve => { const p = net.createServer(); p.once('error', e => resolve(e.code || String(e))); p.once('listening', () => p.close(() => resolve(null))); p.listen(port, '127.0.0.1'); });
}
const dbPath = () => path.join(APP_DIR, 'data', 'chats.db');
function dbAll(sql, ...args) { const d = new Database(dbPath(), { readonly: true }); try { return d.prepare(sql).all(...args); } finally { d.close(); } }
function dbRun(sql, ...args) { const d = new Database(dbPath()); try { return d.prepare(sql).run(...args); } finally { d.close(); } }

async function serverChecks() {
  const busy = await probePort(PORT);
  if (busy) die(`Port ${PORT} is already in use (${busy}). Re-run with TEST_PORT=<free port>.`);
  srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: { ...process.env, PORT: String(PORT), CCS_DESKTOP: '1', APP_DIR, WORKDIR: APP_DIR, HOME: HOME_DIR },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.on('exit', () => { srvExited = true; });
  srv.stdout.on('data', d => { srvLog += d; }); srv.stderr.on('data', d => { srvLog += d; });
  if (!await waitFor(async () => { try { return (await fetch(BASE + '/api/health')).ok; } catch { return false; } }, 20000)) die('server never came up');

  const sid = (await api('POST', '/api/sessions', { title: 'qnow', workdir: APP_DIR })).json?.id;
  if (!sid) die('could not create a session');
  const ws = await openWs().catch(e => die(e.message));
  const chat = (text, queueId) => ws.send(JSON.stringify({ type: 'chat', text, queueId, tabId: sid, sessionId: sid, model: 'sonnet', mode: 'auto' }));
  chat('first message', 'q-first');
  if (!await waitFor(() => ws._frames.some(d => d.type === 'text' && String(d.text).includes('RUNNING')), 25000)) die('the fake claude never streamed — the scenario would be vacuous');

  console.log('\n— the server: a queued message is promoted to a clarification —');
  chat('please also check the tests', 'q-now-1');
  const queued = await waitFor(() => ws._frames.some(d => d.type === 'queue_update' && (d.items || []).some(i => i.queueId === 'q-now-1')));
  check('precondition: the second message is queued, not run', queued, true);
  check('…and persisted (a crash must not lose what the user believes is waiting)',
    dbAll(`SELECT payload FROM queued_messages WHERE session_id=?`, sid).filter(r => r.payload.includes('q-now-1')).length, 1);

  const n0 = ws._frames.length;
  ws.send(JSON.stringify({ type: 'queue_send_now', queueId: 'q-now-1', tabId: sid }));
  const done = await waitFor(() => ws._frames.slice(n0).some(d => d.type === 'interrupt_queued'));
  const fr = ws._frames.slice(n0);
  check('the server answers ok', fr.find(d => d.type === 'queue_send_now_result'), { type: 'queue_send_now_result', queueId: 'q-now-1', tabId: sid, ok: true });
  check('it confirms the removal from the queue', fr.some(d => d.type === 'queue_removed' && d.queueId === 'q-now-1'), true);
  check('…and hands the text to the interrupt path, which confirms it with interrupt_queued', done && fr.find(d => d.type === 'interrupt_queued').text, 'please also check the tests');
  check('the queue update that follows no longer lists it',
    fr.filter(d => d.type === 'queue_update').every(d => !(d.items || []).some(i => i.queueId === 'q-now-1')), true);
  check('the persisted copy is gone (otherwise it runs a second time after a restart)',
    dbAll(`SELECT payload FROM queued_messages WHERE session_id=?`, sid).filter(r => r.payload.includes('q-now-1')).length, 0);
  check('exactly one interrupt row is stored for the message — what a Clarify-mode send would have stored',
    dbAll(`SELECT content FROM messages WHERE session_id=? AND type='interrupt'`, sid).map(r => r.content), ['please also check the tests']);
  check('the message did NOT also start as a turn of its own (no second user row with that text)',
    dbAll(`SELECT id FROM messages WHERE session_id=? AND role='user' AND type!='interrupt' AND content LIKE ?`, sid, '%check the tests%').length, 0);

  console.log('\n— the server: the two refusals —');
  {
    const n = ws._frames.length;
    ws.send(JSON.stringify({ type: 'queue_send_now', queueId: 'never-existed', tabId: sid }));
    await waitFor(() => ws._frames.slice(n).some(d => d.type === 'queue_send_now_result'));
    check('an id that is not queued answers gone, and touches nothing',
      ws._frames.slice(n).filter(d => d.type === 'queue_send_now_result').map(d => [d.ok, d.reason]), [[false, 'gone']]);
    const n2 = ws._frames.length;
    ws.send(JSON.stringify({ type: 'queue_send_now', tabId: sid }));
    await waitFor(() => ws._frames.slice(n2).some(d => d.type === 'queue_send_now_result'));
    check('a request with no id is a bad_request, not a crash',
      ws._frames.slice(n2).filter(d => d.type === 'queue_send_now_result').map(d => [d.ok, d.reason]), [[false, 'bad_request']]);
  }
  {
    chat('a message for a remote chat', 'q-remote');
    await waitFor(() => ws._frames.some(d => d.type === 'queue_update' && (d.items || []).some(i => i.queueId === 'q-remote')));
    dbRun(`UPDATE sessions SET remote_host=? WHERE id=?`, 'some-host', sid);
    const n = ws._frames.length;
    ws.send(JSON.stringify({ type: 'queue_send_now', queueId: 'q-remote', tabId: sid }));
    await waitFor(() => ws._frames.slice(n).some(d => d.type === 'queue_send_now_result'));
    check('a remote (SSH) chat refuses with `unsupported`',
      ws._frames.slice(n).filter(d => d.type === 'queue_send_now_result').map(d => [d.ok, d.reason]), [[false, 'unsupported']]);
    check('…and the message is STILL queued, in memory and on disk — refusing must not cost the message',
      [ws._frames.slice(n).some(d => d.type === 'queue_removed'),
       dbAll(`SELECT payload FROM queued_messages WHERE session_id=?`, sid).filter(r => r.payload.includes('q-remote')).length], [false, 1]);
    check('…and no interrupt was stored for it',
      dbAll(`SELECT content FROM messages WHERE session_id=? AND type='interrupt'`, sid).length, 1);   // only the first one
    dbRun(`UPDATE sessions SET remote_host=NULL WHERE id=?`, sid);
  }

  console.log('\n— the server: source pins —');
  const h = serverSrc.slice(serverSrc.indexOf("if (msg.type === 'queue_send_now')"), serverSrc.indexOf("if (msg.type === 'queue_edit')"));
  check('the remote check comes BEFORE the message leaves the queue',
    h.indexOf("answer(false, 'unsupported')") > -1 && h.indexOf("answer(false, 'unsupported')") < h.indexOf('nowQueue.splice('), true);
  check('attachments travel with the text (the interrupt path saves them)', /attachments: nowItem\.attachments/.test(h), true);
  check('the hand-over is the existing interrupt handler, not a second implementation', /ws\.emit\('message', JSON\.stringify\(\{ type: 'interrupt'/.test(h), true);
  check('the persisted row is deleted in the same step', /delQueuedMsg\.run\(nowItem\._dbQueueId\)/.test(h), true);
}

(async () => {
  pageChecks();
  await serverChecks();
  cleanup();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); cleanup(); process.exit(1); });
