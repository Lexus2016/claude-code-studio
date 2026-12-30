// Issue #196 — a chat stopped by an account usage limit must resume by itself after the reset.
//
// Two halves, like the rest of the suite:
//   1. chat-resume.js — the decision and the wording, with a fixed clock;
//   2. a REAL server and a fake `claude`: the banner arrives on a turn whose subtype is
//      'success' exactly as the CLI reports it, the turn ends, a durable row is written, and
//      the tick fires the resume later — once, and again if the quota is still gone.
//
// Pinned by source, because behaviour cannot reach it here: the quota check runs BEFORE the
// success break in BOTH chat loops (that ordering IS the bug), the resume budget is bounded,
// and a typed message cancels a pending resume.
//
// Run: node test/chat-resume.test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const Database = require('better-sqlite3');
const chatResume = require('../chat-resume');
const { parseResetTime, detectChatUsageStop } = require('../rate-limit-utils');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch { fail++; console.error(`  FAIL ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ROOT = path.join(__dirname, '..');
const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const BANNER = "You've hit your 5-hour limit · resets 2:20pm (Europe/Paris)";

// A successful turn resumes the chat by itself, so a mention must never count as the banner.
function detectorChecks() {
  check('a weekly banner is skipped without a weekly flag', chatResume.planResume({ limit: { message: "You've hit your weekly limit · resets 5pm" }, nowSec: 1000 }).action, 'skip');
  console.log('— detectChatUsageStop: banner vs. an answer that mentions a limit —');
  const hit = text => !!detectChatUsageStop({ texts: [text] });
  for (const banner of [
    BANNER,
    "You've hit your session limit",
    "You've reached your usage limit",
    'You have reached your weekly limit',
    'Claude usage limit reached|1755808800',
    '5-hour limit reached ∙ resets 3pm',
    'Credit balance is too low',
    'API Error: 429 You exceeded your current quota, please check your plan',
    `Half of the work is done.\n\n${BANNER}`,
    'Half done.\n\nClaude usage limit reached.\nYour limit will reset at 5pm (UTC).',
  ]) check(`banner: ${JSON.stringify(banner).slice(0, 60)}`, hit(banner), true);
  for (const prose of [
    'Done. I added a retry for the "rate limit exceeded" response from the API.',
    'Готово: тепер при помилці quota exceeded клієнт чекає і повторює запит.',
    'The test covers the case where the 5-hour limit reached banner appears.',
    'Summary:\n\n- quota exceeded is retried\n- out of credits is reported',
    'Fixed both.\n\nQuota exceeded errors are now retried.',
    "You've hit your session limit · resets 2:20pm\n\nThat is the string the parser now accepts.",
  ]) check(`not a banner: ${JSON.stringify(prose).slice(0, 60)}`, hit(prose), false);
  check('a failed turn is held to the same rule', hit('Stopped after a usage limit error: rate limit exceeded by upstream.'), false);
}

// ───────────────────────────── 1. the module (pure) ─────────────────────────────
function moduleChecks() {
  console.log('— planResume: what a quota stop becomes —');
  const NOW = Date.UTC(2026, 11, 19, 12, 0, 0) / 1000;   // fixed instant
  const far = { reason: 'usage_limit', message: BANNER, resetAt: NOW + 3 * 3600, timeZone: 'Europe/Paris' };

  const plan = chatResume.planResume({ limit: far, nowSec: NOW });
  check('a banner with a reset → a resume at that reset', [plan.action, plan.resumeAt], ['schedule', NOW + 3 * 3600]);
  check('…keyed on the banner line', plan.reason, BANNER);

  const noReset = chatResume.planResume({ limit: { reason: 'usage_limit', message: 'Usage limit reached', resetAt: null }, nowSec: NOW, fallbackWaitSec: 1800 });
  check('no reset time → the fallback wait, never "now"', [noReset.action, noReset.resumeAt], ['schedule', NOW + 1800]);

  const past = chatResume.planResume({ limit: { ...far, resetAt: NOW - 60 }, nowSec: NOW, fallbackWaitSec: 900 });
  check('a reset already in the past is not a deadline', [past.action, past.resumeAt], ['schedule', NOW + 900]);

  check('the pause budget is bounded, like a task\'s',
    chatResume.planResume({ limit: far, nowSec: NOW, pauses: 8, maxPauses: 8 }).action, 'exhausted');
  check('…and one short of it still schedules',
    chatResume.planResume({ limit: far, nowSec: NOW, pauses: 7, maxPauses: 8 }).action, 'schedule');
  const weekly = chatResume.planResume({ limit: far, nowSec: NOW, weekly: true });
  check('a 7-day limit is skipped, not scheduled days away', [weekly.action, weekly.resumeAt], ['skip', NOW + 3 * 3600]);

  console.log('\n— the wording —');
  const notice = chatResume.resumeNotice({ resumeAt: Date.UTC(2026, 11, 19, 13, 20, 0) / 1000, timeZone: 'Europe/Paris', message: BANNER });
  check('says when it resumes, in the banner\'s own zone', /resumes automatically at 14:20 Europe\/Paris/.test(notice), true);
  check('and how to cancel it (send a message)', /Send a message now to take over/.test(notice), true);
  check('quotes the banner so the cause is on screen', notice.includes("You've hit your 5-hour limit"), true);
  check('a spent budget explains itself instead of promising a resume',
    /No automatic resume is scheduled/.test(chatResume.stopNotice({ action: 'exhausted', reason: 'resume budget spent' })), true);
  check('a weekly skip names the reset it waits for',
    /retry after that/.test(chatResume.stopNotice(weekly)), true);
  check('the resume prompt is the same sentence auto-continue uses',
    chatResume.RESUME_PROMPT, 'Continue where you left off. Complete the remaining work.');

  console.log('\n— source pins (the ordering IS the bug) —');
  const loopAt = serverSrc.indexOf('async function runCliSingle(p) {');
  const sshAt = serverSrc.indexOf('async function runSshSingle(p) {');
  const sshEnd = serverSrc.indexOf('// --- Multi-Agent (CLI only) ---', sshAt);
  check('both chat loops exist', [loopAt > 0, sshAt > loopAt, sshEnd > sshAt], [true, true, true]);
  for (const [name, from, to] of [['CLI', loopAt, sshAt], ['SSH', sshAt, sshEnd]]) {
    const body = serverSrc.slice(from, to);
    const quota = body.indexOf("const _limit = detectChatUsageStop({ texts: [_lastTurn.slice(-USAGE_LIMIT_TAIL_CHARS)");
    const success = body.indexOf("if (resultData?.subtype === 'success') {");
    const auth = body.indexOf('const authStop = detectAuthError(');
    check(`${name}: the quota check runs BEFORE the success break`, [quota > 0, success > quota], [true, true]);
    check(`${name}: …and after the auth stop (an expired login is not a quota)`, [auth > 0, quota > auth], [true, true]);
    check(`${name}: a far/weekly reset no longer dead-ends`, body.includes("weekly: rateLimitType === 'seven_day'"), true);
  }
  check('the chat_resumes table is created (one row per chat, durable)',
    /CREATE TABLE IF NOT EXISTS chat_resumes/.test(serverSrc) && /CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_resume_session/.test(serverSrc), true);
  check('a per-chat pause budget column exists', /ALTER TABLE sessions ADD COLUMN usage_limit_pauses/.test(serverSrc), true);
  check('the budget is the same cap the task worker uses', /maxPauses: MAX_USAGE_LIMIT_PAUSES/.test(serverSrc) && /const MAX_USAGE_LIMIT_PAUSES = 8/.test(serverSrc), true);
  check('the tick is registered', /setInterval\(\(\) => \{ try \{ dispatchDueChatResumes\(\); \}/.test(serverSrc), true);
  check('the resume is dispatched as a chat frame marked resumeReason',
    /retry: true, resumeReason: 'usage_limit'/.test(serverSrc), true);
  check('a typed message cancels the pending resume', /if \(localSessionId && !msg\.resumeReason\) \{/.test(serverSrc), true);
  check('the row is deleted BEFORE the turn is dispatched',
    /try \{ chatResumeStmts\.del\.run\(row\.session_id\); \} catch \{\}\r?\n    let mcp = \[\], skills = \[\];/.test(serverSrc), true);
  check('session teardown owns the row too', /chat_resumes has no FK to sessions either/.test(serverSrc), true);
  check('the subscription engine is scanned for the same banner', /_interactiveLimit = detectChatUsageStop/.test(serverSrc), true);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  check('the suite runs from npm test', /node test\/chat-resume\.test\.js/.test(pkg.scripts.test), true);
}

// ───────────────────────────── 2. a real server ─────────────────────────────
const PORT = Number(process.env.TEST_PORT || 4591);
const BASE = `http://127.0.0.1:${PORT}`;
const APP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-196-app-'));
const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-196-home-'));
const TURNS = path.join(HOME_DIR, 'turns.log');
const MODE = path.join(HOME_DIR, 'mode');
fs.mkdirSync(path.join(APP_DIR, 'data'), { recursive: true });
const binDir = path.join(HOME_DIR, '.local', 'bin');
fs.mkdirSync(binDir, { recursive: true });
// A fake CLI. The MODE file decides what the NEXT turn says, so a banner can be put on one
// turn and a normal answer on the resume without touching the server.
fs.writeFileSync(path.join(binDir, 'claude'), `#!/bin/sh
case " $* " in *" --version "*) echo "9.1.0"; exit 0 ;; esac
echo turn >> "${TURNS}"
mode=$(cat "${MODE}" 2>/dev/null)
if [ "$mode" = "banner" ]; then
  printf '%s\\n' '{"type":"system","subtype":"init","session_id":"ccs-196-fake"}'
  printf '%s\\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"You'"'"'ve hit your 5-hour limit \\u00b7 resets 2:20pm (Europe/Paris)"}]}}'
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"session_id":"ccs-196-fake","result":"You'"'"'ve hit your 5-hour limit \\u00b7 resets 2:20pm (Europe/Paris)"}'
else
  printf '%s\\n' '{"type":"system","subtype":"init","session_id":"ccs-196-fake"}'
  printf '%s\\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"RESUMED"}]}}'
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"session_id":"ccs-196-fake","result":"RESUMED"}'
fi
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
function die(msg) { console.error(msg); if (srvLog) console.error(srvLog.slice(-2500)); cleanup(); process.exit(1); }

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
async function waitFor(pred, ms = 20000) { const end = Date.now() + ms; while (Date.now() < end) { if (await pred()) return true; await sleep(100); } return false; }
function probePort(port) {
  return new Promise(resolve => { const p = net.createServer(); p.once('error', e => resolve(e.code || String(e))); p.once('listening', () => p.close(() => resolve(null))); p.listen(port, '127.0.0.1'); });
}
const dbPath = () => path.join(APP_DIR, 'data', 'chats.db');
function dbGet(sql, ...args) { const d = new Database(dbPath(), { readonly: true }); try { return d.prepare(sql).get(...args); } finally { d.close(); } }
function dbRun(sql, ...args) { const d = new Database(dbPath()); try { return d.prepare(sql).run(...args); } finally { d.close(); } }
const mode = m => fs.writeFileSync(MODE, m);
const turns = () => { try { return fs.readFileSync(TURNS, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };

async function serverChecks() {
  const busy = await probePort(PORT);
  if (busy) die(`Port ${PORT} is already in use (${busy}). Re-run with TEST_PORT=<free port>.`);
  mode('normal');
  srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    // CCS_CHAT_RESUME_MS: the tick's own test hook, so a due resume fires in ~0.4s
    env: { ...process.env, PORT: String(PORT), CCS_DESKTOP: '1', APP_DIR, WORKDIR: APP_DIR, HOME: HOME_DIR, CCS_CHAT_RESUME_MS: '400', CCS_AUTO_CATCH_UP_MS: '60000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.on('exit', () => { srvExited = true; });
  srv.stdout.on('data', d => { srvLog += d; }); srv.stderr.on('data', d => { srvLog += d; });
  if (!await waitFor(async () => { try { return (await fetch(BASE + '/api/health')).ok; } catch { return false; } }, 25000)) die('server never came up');

  const ws = await openWs().catch(e => die(e.message));
  const newSession = async (title) => {
    const r = await api('POST', '/api/sessions', { title, workdir: APP_DIR });
    if (!r.json?.id) die('could not create a session: ' + JSON.stringify(r.json));
    // The dispatch path looks the chat up in sessionWatchers, which only a subscribing
    // socket reaches — the same frame the page sends when a tab opens.
    ws.send(JSON.stringify({ type: 'subscribe_session', sessionId: r.json.id, noCatchUp: true }));
    await sleep(100);
    return r.json.id;
  };
  const chat = (sid, text) => ws.send(JSON.stringify({ type: 'chat', text, tabId: sid, sessionId: sid, model: 'sonnet', mode: 'auto' }));
  const textSince = (n) => ws._frames.slice(n).filter(d => d.type === 'text').map(d => d.text).join('');

  // ── the banner turn ────────────────────────────────────────────────────────
  console.log('\n— the banner on a "successful" turn is not a finished chat —');
  const sid = await newSession('resume-me');
  mode('banner');
  let n0 = ws._frames.length;
  chat(sid, 'do the long job');
  const noticed = await waitFor(() => /resumes automatically at/.test(textSince(n0)));
  check('the turn ends with a resume notice, not silence', noticed, true);
  check('…which says it resumes, in the banner\'s own zone', /resumes automatically at \d\d:\d\d Europe\/Paris/.test(textSince(n0)), true);
  check('…and the banner itself is on screen', /5-hour limit/.test(textSince(n0)), true);

  const row = dbGet('SELECT * FROM chat_resumes WHERE session_id=?', sid);
  const expected = parseResetTime(BANNER);
  check('a resume row was written', !!row, true);
  check('…at the reset the banner named', !!row && Math.abs(row.resume_at - expected.epochSeconds) <= 90, true);
  check('…carrying the continuation prompt', row && row.prompt, chatResume.RESUME_PROMPT);
  check('…and the banner as its reason', /5-hour limit/.test(row?.reason || ''), true);
  check('the chat spent one pause from its budget', dbGet('SELECT usage_limit_pauses FROM sessions WHERE id=?', sid).usage_limit_pauses, 1);
  const got = await api('GET', `/api/sessions/${sid}/chat-resume`);
  check('the pending resume is readable for the UI', [got.status, got.json?.scheduled], [200, true]);
  check('the frame for the page was sent', ws._frames.some(d => d.type === 'chat_resume_scheduled' && d.sessionId === sid), true);

  // ── the resume itself ──────────────────────────────────────────────────────
  console.log('\n— the resume fires once, after the reset —');
  const before = turns();
  mode('normal');
  dbRun('UPDATE chat_resumes SET resume_at = ? WHERE session_id=?', Math.floor(Date.now() / 1000) - 1, sid);
  n0 = ws._frames.length;
  const resumed = await waitFor(() => /RESUMED/.test(textSince(n0)), 25000);
  check('the chat continued by itself', resumed, true);
  check('…exactly one turn was spent on it', turns() - before, 1);
  check('…and the row is gone (a dispatch is never replayed)', dbGet('SELECT * FROM chat_resumes WHERE session_id=?', sid), undefined);
  check('the pending resume now reports none', (await api('GET', `/api/sessions/${sid}/chat-resume`)).json?.scheduled, false);
  await sleep(1200);
  check('nothing extra fired in the ticks that followed', turns() - before, 1);

  // ── a typed message takes over ─────────────────────────────────────────────
  console.log('\n— a typed message cancels the scheduled resume —');
  const sid2 = await newSession('overridden');
  mode('banner');
  n0 = ws._frames.length;
  chat(sid2, 'long job');
  if (!await waitFor(() => /resumes automatically at/.test(textSince(n0)))) die('no resume notice for the second chat');
  check('precondition: a resume is pending', !!dbGet('SELECT * FROM chat_resumes WHERE session_id=?', sid2), true);
  mode('normal');
  chat(sid2, 'never mind, here is more work');
  const cleared = await waitFor(() => !dbGet('SELECT * FROM chat_resumes WHERE session_id=?', sid2), 15000);
  check('typing drops the row', cleared, true);
  check('…and resets the pause budget', dbGet('SELECT usage_limit_pauses FROM sessions WHERE id=?', sid2).usage_limit_pauses, 0);

  // ── the explicit cancel ────────────────────────────────────────────────────
  console.log('\n— the explicit cancel endpoint —');
  const sid3 = await newSession('cancelled');
  mode('banner');
  n0 = ws._frames.length;
  chat(sid3, 'long job');
  if (!await waitFor(() => /resumes automatically at/.test(textSince(n0)))) die('no resume notice for the third chat');
  const del = await api('DELETE', `/api/sessions/${sid3}/chat-resume`);
  check('DELETE reports what it cancelled', [del.status, del.json?.cancelled], [200, 1]);
  check('…and the row is gone', dbGet('SELECT * FROM chat_resumes WHERE session_id=?', sid3), undefined);
  const t3 = turns();
  await sleep(1200);
  check('a cancelled resume never runs', turns() - t3, 0);

  // ── the quota is still gone on the resume ──────────────────────────────────
  console.log('\n— a resume that hits the same wall schedules again, and counts it —');
  const sid4 = await newSession('cycles');
  mode('banner');
  n0 = ws._frames.length;
  chat(sid4, 'long job');
  if (!await waitFor(() => /resumes automatically at/.test(textSince(n0)))) die('no resume notice for the cycle chat');
  for (const expectedPauses of [2, 3]) {
    dbRun('UPDATE chat_resumes SET resume_at = ? WHERE session_id=?', Math.floor(Date.now() / 1000) - 1, sid4);
    const again = await waitFor(() => dbGet('SELECT usage_limit_pauses FROM sessions WHERE id=?', sid4).usage_limit_pauses === expectedPauses, 25000);
    check(`cycle ${expectedPauses - 1}: the resume ran and a new banner scheduled another`, again, true);
  }
  check('…with a fresh deadline each time', !!dbGet('SELECT * FROM chat_resumes WHERE session_id=?', sid4), true);
  check('…and the pause budget accumulated (only a typed message resets it)', dbGet('SELECT usage_limit_pauses FROM sessions WHERE id=?', sid4).usage_limit_pauses, 3);
  await api('DELETE', `/api/sessions/${sid4}/chat-resume`);

  // ── restart safety ─────────────────────────────────────────────────────────
  console.log('\n— the promise is on disk, not in a variable —');
  const sid5 = await newSession('survives');
  mode('banner');
  n0 = ws._frames.length;
  chat(sid5, 'long job');
  if (!await waitFor(() => /resumes automatically at/.test(textSince(n0)))) die('no resume notice for the restart case');
  const row5 = dbGet('SELECT * FROM chat_resumes WHERE session_id=?', sid5);
  check('the deadline is committed to SQLite before the turn returns',
    !!row5 && row5.resume_at > Math.floor(Date.now() / 1000), true);
  check('session teardown removes the row with the chat', await (async () => {
    await api('DELETE', `/api/sessions/${sid5}`);
    return dbGet('SELECT * FROM chat_resumes WHERE session_id=?', sid5);
  })(), undefined);

  ws.close();
}

(async () => {
  detectorChecks();
  moduleChecks();
  await serverChecks();
  cleanup();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => die(e.stack || String(e)));
