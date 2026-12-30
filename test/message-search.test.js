// Full-text search over message bodies (#190) — /api/search/messages.
//
// What is actually at risk here, and therefore what this asserts:
//   1. A word that appears ONLY inside a message body must find its chat. That is the
//      whole feature; a title-only hit would pass a careless test.
//   2. The index is a FILTERED mirror: tool rows and thinking are not conversation and
//      must not be searchable. Tool output can hold a credential, and the studio's own
//      rule keeps that out of every brief — an index that ignores the filter leaks it
//      into a search box.
//   3. Deleting a chat must take its messages out of the results. Messages go through
//      the FK cascade, so this also pins that the DELETE trigger still fires there; an
//      orphaned index would keep answering from a chat the user deleted.
//   4. A user's query is never FTS5 syntax. `"`, `*`, `NEAR(`, `-`, `:` must be
//      searched for, not interpreted, and never a 500 or a 200-with-garbage.
//   5. An existing database upgrades without losing search: messages written BEFORE
//      the index existed are found after the first boot (the backfill), and the fill
//      runs once, not on every boot.
//   6. The project filter narrows and does not leak. An unknown project is refused.
//
// Every negative assertion is paired with a positive control — a search that returns
// nothing passes all of them.
//
// Runs against a REAL server on a THROWAWAY APP_DIR, never the developer's
// data/chats.db.
//
// Run: node test/message-search.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const openDatabase = require('../db-adapter');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch { fail++; console.error(`  FAIL ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}

// 3999 is claimed by other suites in the chain; 3997 is global-workspace's.
const PORT = Number(process.env.TEST_PORT || 3998);
const BASE = `http://127.0.0.1:${PORT}`;
const APP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-msgsearch-'));
const DB_PATH = path.join(APP_DIR, 'data', 'chats.db');
process.on('exit', () => { try { fs.rmSync(APP_DIR, { recursive: true, force: true }); } catch {} });
fs.mkdirSync(path.join(APP_DIR, 'data'), { recursive: true });

const PW = crypto.randomBytes(18).toString('hex');
let TOKEN = null;

async function api(method, url, body, opts = {}) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (TOKEN && !opts.noAuth) headers['x-auth-token'] = TOKEN;
  const r = await fetch(BASE + url, {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  let json = null;
  try { json = await r.json(); } catch {}
  const setCookie = r.headers.get('set-cookie') || '';
  return { status: r.status, json, cookieToken: (setCookie.match(/(?:^|[;,\s])token=([^;,\s]+)/) || [])[1] || null };
}

// The parent shell of a Claude Code session exports CCS_DESKTOP=1 (which turns the
// auth wall off) and APP_DIR (which repoints data/ at the real user dir), so the
// child env is scrubbed rather than merely overridden.
function childEnv(extra) {
  const env = { ...process.env, ...extra };
  delete env.CCS_DESKTOP;
  for (const k of ['CCS_INTERRUPT_URL', 'CCS_INTERRUPT_SESSION', 'CCS_INTERRUPT_SECRET']) delete env[k];
  return env;
}

function canConnect(host, port, timeoutMs = 1500) {
  return new Promise(resolve => {
    const sock = net.connect({ host, port });
    const done = ok => { try { sock.destroy(); } catch {} resolve(ok); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.on('connect', () => done(true));
    sock.on('error', () => done(false));
  });
}

async function waitFor(pred, { timeoutMs = 30000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let v; try { v = await pred(); } catch { v = false; }
    if (v) return v;
    if (Date.now() > deadline) return null;
    await new Promise(r => setTimeout(r, intervalMs));
  }
}

let srv = null;
let srvLog = '';
function startServer() {
  srvLog = '';
  srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: childEnv({ PORT: String(PORT), APP_DIR, WORKDIR: APP_DIR, HOST: '127.0.0.1', LOG_LEVEL: 'error' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stdout.on('data', d => { srvLog += d; });
  srv.stderr.on('data', d => { srvLog += d; });
  return srv;
}
function stopServer() {
  return new Promise(resolve => {
    if (!srv || srv.exitCode !== null) return resolve();
    srv.once('exit', () => resolve());
    try { srv.kill('SIGTERM'); } catch { resolve(); }
  });
}
process.on('exit', () => { try { srv && srv.kill('SIGTERM'); } catch {} });

async function waitUp() {
  return waitFor(async () => {
    const r = await api('GET', '/api/auth/status');
    return r.status === 200;
  }, { timeoutMs: 30000, intervalMs: 250 });
}

const search = async (qs, opts) => api('GET', '/api/search/messages?' + qs, undefined, opts);

// A first fill cut off between batches must resume, without indexing any row twice.
function interruptedFillChecks() {
  const messageSearch = require('../message-search');
  const db = openDatabase(':memory:');
  db.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, type TEXT, content TEXT)');
  const add = () => db.prepare("INSERT INTO messages (session_id, role, type, content) VALUES ('s','user','text','needle')").run();
  const hits = () => db.prepare("SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH 'needle'").get().n;
  for (let i = 0; i < 6; i++) add();
  let commits = 0;
  const flaky = { prepare: sql => db.prepare(sql), exec: sql => { if (sql === 'COMMIT' && ++commits === 2) throw new Error('killed'); return db.exec(sql); } };
  messageSearch.install(flaky, { batch: 2 });
  check('the interrupted fill indexed only its first batch', hits(), 2);
  add(); // written while the index is incomplete: the trigger takes it
  messageSearch.install(db, { batch: 2 });
  check('the next boot indexes the rest, each row once', hits(), 7);
  let corrupt = null;
  try { db.prepare("INSERT INTO messages_fts(messages_fts, rank) VALUES ('integrity-check', 1)").run(); } catch (e) { corrupt = e.message; }
  check('the index matches its content table', corrupt, null);
}

(async () => {
  interruptedFillChecks();
  if (await canConnect('127.0.0.1', PORT, 500)) {
    console.error(`port ${PORT} is already in use — refusing to run against someone else's server. Set TEST_PORT.`);
    process.exit(1);
  }

  // ── boot 1: create the schema, then stop so messages can be written behind the
  //    index's back — that is what an upgrade looks like ──────────────────────────
  startServer();
  try {
    if (!await waitUp()) { console.error('server never came up:\n' + srvLog); process.exit(1); }
    const setup = await api('POST', '/api/auth/setup', { password: PW, displayName: 'Owner' });
    TOKEN = setup.cookieToken || (await api('POST', '/api/auth/login', { password: PW })).cookieToken;
  } finally {
    await stopServer();
  }
  check('authenticated for the search endpoint', typeof TOKEN === 'string' && TOKEN.length > 0, true);

  // ── seed an "old" database: sessions + messages, and NO index at all ───────────
  const seed = openDatabase(DB_PATH);
  seed.exec(`
    DROP TRIGGER IF EXISTS messages_fts_ai;
    DROP TRIGGER IF EXISTS messages_fts_ad;
    DROP TRIGGER IF EXISTS messages_fts_au;
    DROP TABLE IF EXISTS messages_fts;
    DELETE FROM message_search_meta;
  `);
  const wdAlpha = path.join(APP_DIR, 'alpha');
  const wdBeta = path.join(APP_DIR, 'beta');
  fs.mkdirSync(wdAlpha, { recursive: true });
  fs.mkdirSync(wdBeta, { recursive: true });
  const insSess = seed.prepare("INSERT INTO sessions (id,title,workdir,updated_at) VALUES (?,?,?,datetime('now'))");
  const insMsg = seed.prepare('INSERT INTO messages (session_id,role,type,content,tool_name) VALUES (?,?,?,?,?)');
  insSess.run('sess-alpha', 'Fix the deploy pipeline', wdAlpha);
  insSess.run('sess-beta', 'Unrelated planning chat', wdBeta);
  insMsg.run('sess-alpha', 'user', 'text', 'the nginx websocket timeout keeps firing in production', null);
  insMsg.run('sess-alpha', 'assistant', 'text', 'we raised proxy_read_timeout and the handshake held', null);
  insMsg.run('sess-alpha', 'assistant', 'tool', 'API_KEY_SHOULD_NOT_BE_INDEXED', 'Bash');
  insMsg.run('sess-alpha', 'assistant', 'thinking', 'reasoning-only-token nginx', null);
  insMsg.run('sess-beta', 'user', 'text', 'nginx came up in the other project too', null);
  seed.close();

  // ── boot 2: the upgrade path. The index is gone, so this boot has to create it
  //    and FILL it from the rows that are already there ──────────────────────────
  startServer();
  try {
    if (!await waitUp()) { console.error('server never came back up:\n' + srvLog); process.exit(1); }
    // The two workdirs have to be REGISTERED projects for a project id to resolve to
    // one, which is what the filter test below needs.
    await api('POST', '/api/projects', { name: 'alpha', workdir: wdAlpha });
    await api('POST', '/api/projects', { name: 'beta', workdir: wdBeta });

    console.log('\n— the upgrade: message bodies written before the index —');
    const old = await search('q=proxy_read_timeout');
    check('a word that appears only in a message body finds its chat', old.json?.results?.length, 1);
    check('the hit names the chat it came from', old.json?.results?.[0]?.title, 'Fix the deploy pipeline');
    check('the hit carries the session id the UI opens', old.json?.results?.[0]?.session_id, 'sess-alpha');
    check('the hit carries the project name', old.json?.results?.[0]?.project_name, 'alpha');
    check('the hit carries a role and a timestamp',
      [typeof old.json?.results?.[0]?.role, typeof old.json?.results?.[0]?.created_at], ['string', 'string']);

    console.log('\n— the mirror is filtered: tool rows and thinking stay out —');
    check('a tool row is not searchable', (await search('q=API_KEY_SHOULD_NOT_BE_INDEXED')).json?.results?.length, 0);
    check('thinking is not searchable', (await search('q=reasoning-only-token')).json?.results?.length, 0);
    // Positive control for both: the same word IS found where it belongs.
    check('the same word is found in a real message body', (await search('q=nginx')).json?.results?.length, 2);

    console.log('\n— the snippet says why the row matched —');
    const snip = (await search('q=websocket')).json?.results?.[0]?.snippet || '';
    check('the snippet marks the hit with the control-byte pair', /\u0001websocket\u0002/.test(snip), true);
    check('the snippet is the message text, not the title', snip.includes('keeps firing in production'), true);

    console.log('\n— a live write is indexed through the trigger —');
    const live = openDatabase(DB_PATH);
    live.prepare('INSERT INTO sessions (id,title,workdir) VALUES (?,?,?)').run('sess-live', 'Live chat', wdAlpha);
    live.prepare("INSERT INTO messages (session_id,role,type,content) VALUES ('sess-live','user','text','zebra crossing token')").run();
    live.close();
    const liveHit = await search('q=zebra');
    check('a message written after the fill is found immediately', liveHit.json?.results?.length, 1);
    check('and it belongs to the chat that was just written', liveHit.json?.results?.[0]?.session_id, 'sess-live');

    console.log('\n— a query is never FTS5 syntax, and never a 500 —');
    for (const raw of ['"', '*', 'NEAR(', '-', ':', 'AND', 'nginx OR deploy', 'a" OR "b', '(', ')', '^', 'foo*', 'col:x', "it's", '\u0001']) {
      const r = await search('q=' + encodeURIComponent(raw));
      check(`operator query answers 200: ${JSON.stringify(raw)}`, r.status, 200);
      check(`operator query answers a list: ${JSON.stringify(raw)}`, Array.isArray(r.json?.results), true);
    }
    // The operators are searched for as TEXT: "nginx OR deploy" has no such message,
    // and "nginx" alone has two — so a parser that honoured OR would return them.
    check('OR is a word, not an operator', (await search('q=' + encodeURIComponent('nginx OR deploy'))).json?.results?.length, 0);
    check('positive control for the same term', (await search('q=nginx')).json?.results?.length, 2);

    console.log('\n— empty and short queries cost nothing —');
    check('one character returns nothing', (await search('q=n')).json?.results?.length, 0);
    check('blank returns nothing', (await search('q=%20%20')).json?.results?.length, 0);

    console.log('\n— the project filter narrows and does not leak —');
    const projects = (await api('GET', '/api/projects')).json || [];
    const alpha = (Array.isArray(projects) ? projects : []).find(p => p.name === 'alpha');
    check('the alpha project resolves to an id', typeof alpha?.id, 'string');
    const pAlpha = await search('q=nginx&project=' + encodeURIComponent(alpha.id));
    check('the project filter keeps only its own project', pAlpha.json?.results?.length, 1);
    check('and it is the alpha chat', pAlpha.json?.results?.[0]?.session_id, 'sess-alpha');
    const pUnknown = await search('q=nginx&project=does-not-exist');
    check('an unknown project is refused, not silently treated as all', pUnknown.status, 400);

    console.log('\n— a deleted chat leaves the results —');
    const del = await api('DELETE', '/api/sessions/sess-live');
    check('the chat was deleted', del.status, 200);
    check('its messages are gone from the results', (await search('q=zebra')).json?.results?.length, 0);
    // Positive control: the other chat is untouched.
    check('the other chat still answers', (await search('q=nginx')).json?.results?.length, 2);

    console.log('\n— the endpoint is behind the auth wall —');
    const noAuth = await search('q=nginx', { noAuth: true });
    check('an unauthenticated request is refused', noAuth.status, 401);
  } finally {
    await stopServer();
  }

  // ── the fill runs once: a second boot must not re-index ────────────────────────
  const after = openDatabase(DB_PATH);
  const marked = after.prepare("SELECT value FROM message_search_meta WHERE key='fill'").get();
  // messages_fts is an EXTERNAL CONTENT table: a plain scan of it reads `messages`, so
  // COUNT(*) there would count every row, tool rows included, and prove nothing. The
  // docsize shadow table holds one row per INDEXED document, which is the number this
  // asserts. (Five messages exist; three are conversation.)
  const indexed = after.prepare('SELECT COUNT(*) AS n FROM messages_fts_docsize').get().n;
  const total = after.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
  after.close();
  check('the fill flag is recorded', marked?.value, 'done');
  check('every message row of the seeded chats is still there', total, 5);
  check('the index holds only the conversation rows', indexed, 3);

  console.log(fail ? `\n${pass} passed, ${fail} FAILED` : `\nall ${pass} checks passed`);
  process.exit(fail ? 1 : 0);
})();
