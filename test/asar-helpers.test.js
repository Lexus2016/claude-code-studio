// A spawned helper must live OUTSIDE app.asar — desktop regression, v7.10.0.
//
// The failure this file exists to stop leaves no error anywhere a user or a developer
// looks. In the packaged app `__dirname` is `…/Resources/app.asar/`. server.js runs
// under Electron (`utilityProcess.fork`), whose patched `fs` reads that archive
// transparently — so every path server.js builds LOOKS valid. But the MCP helpers and
// the interrupt hook are handed to NODE_CMD, a plain system `node`, which has no asar
// support at all:
//
//   $ node "/Applications/Claude Code Studio.app/Contents/Resources/app.asar/mcp-bots.js"
//   Error: Cannot find module '…/app.asar/mcp-bots.js'   (MODULE_NOT_FOUND)
//
// The `claude` CLI reports an MCP server that failed to start as nothing at all — the
// tool is simply absent from the model's tool list. Shipped result: `message_bot`,
// `check_user_messages`, `ask_user`, `notify_user` and `set_ui_state` were silently
// missing from every desktop turn, while the system prompt kept telling the model to
// use them.
//
// Two layers, both pinned here, because fixing only the first moves the error one
// level deeper: the unpacked mcp-bots.js still died on `Cannot find module './bots.js'`.
//
// Run: node test/asar-helpers.test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRV = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

let pass = 0, fail = 0;
function check(label, fn) {
  try { fn(); pass++; console.log(`  ok   ${label}`); }
  catch (e) { fail++; console.error(`  FAIL ${label} — ${e.message}`); }
}

// ── 1. helperPath() itself ───────────────────────────────────────────────────
// Extracted as source rather than required: server.js boots a whole HTTP server on
// require. Same technique as test/ask-user-question.test.js.
const m = SRV.match(/const ASAR_SEG = [\s\S]*?\nfunction helperPath\([\s\S]*?\n}/);
assert.ok(m, 'helperPath() not found in server.js — did it get renamed?');
const helperPath = new Function('path', '__dirname', `${m[0]}\nreturn helperPath;`);

const posix = helperPath(path.posix, '/Applications/App.app/Contents/Resources/app.asar');
const win = helperPath(path.win32, 'C:\\Users\\a\\AppData\\Local\\App\\resources\\app.asar');
const web = helperPath(path.posix, '/srv/claude-code-studio');

check('desktop: mcp helper is redirected to app.asar.unpacked', () => {
  assert.strictEqual(
    posix('mcp-bots.js'),
    '/Applications/App.app/Contents/Resources/app.asar.unpacked/mcp-bots.js');
});
check('desktop: a nested hook path is redirected too', () => {
  assert.strictEqual(
    posix('hooks', 'check-interrupt.js'),
    '/Applications/App.app/Contents/Resources/app.asar.unpacked/hooks/check-interrupt.js');
});
check('windows: the separator is not hardcoded to /', () => {
  assert.strictEqual(
    win('mcp-notify.js'),
    'C:\\Users\\a\\AppData\\Local\\App\\resources\\app.asar.unpacked\\mcp-notify.js');
});
check('web/docker: untouched — no app.asar in the path', () => {
  assert.strictEqual(web('mcp-notify.js'), '/srv/claude-code-studio/mcp-notify.js');
});
check('a directory merely NAMED app.asar-something is not rewritten', () => {
  // `.replace` on a bare substring would corrupt this one.
  assert.strictEqual(
    helperPath(path.posix, '/home/u/app.asarcheck')('mcp-notify.js'),
    '/home/u/app.asarcheck/mcp-notify.js');
});

// ── 2. no spawn site bypasses it ─────────────────────────────────────────────
// One re-introduced `path.join(__dirname, 'mcp-….js')` is one tool missing on desktop,
// and nothing in the app says so.
check('server.js builds no spawned-helper path with a raw path.join(__dirname…)', () => {
  const raw = SRV.match(/path\.join\(__dirname, *'(?:mcp-[a-z-]+\.js|hooks')/g) || [];
  assert.deepStrictEqual(raw, [], `raw path.join spawn sites left: ${raw.join(', ')}`);
});
check('every mcp-*.js in the repo has a helperPath() spawn site', () => {
  const shipped = fs.readdirSync(ROOT).filter(f => /^mcp-[a-z-]+\.js$/.test(f));
  // mcp-task-manager.js and the four _ccs_* helpers are all spawned from server.js.
  // mcp-ccs.js (#150) is the one exception and must stay one: it is the client for an
  // OUTSIDE agent, started by someone else's MCP host against /api/external/v1, so a
  // spawn site here would be a bug, not a fix. The asarUnpack glob still covers it.
  const spawned = shipped.filter(f => f !== 'mcp-ccs.js');
  const missing = spawned.filter(f => !SRV.includes(`helperPath('${f}')`));
  assert.deepStrictEqual(missing, [], `never spawned via helperPath: ${missing.join(', ')}`);
});

// ── 3. asarUnpack covers the transitive requires ─────────────────────────────
const YML = fs.readFileSync(path.join(ROOT, 'electron-builder.yml'), 'utf8');
const unpack = (YML.match(/asarUnpack:\n((?:\s*(?:#.*|-.*)\n)+)/) || [, ''])[1]
  .split('\n').map(l => l.trim()).filter(l => l.startsWith('- '))
  .map(l => l.slice(2).replace(/^"|"$/g, ''));

check('asarUnpack lists the helper entry points and the hooks', () => {
  assert.ok(unpack.includes('mcp-*.js'), 'mcp-*.js missing from asarUnpack');
  assert.ok(unpack.includes('hooks/**'), 'hooks/** missing from asarUnpack');
});
check('every local require() of a spawned helper is unpacked as well', () => {
  const entries = [
    ...fs.readdirSync(ROOT).filter(f => /^mcp-[a-z-]+\.js$/.test(f)),
    ...fs.readdirSync(path.join(ROOT, 'hooks')).filter(f => f.endsWith('.js')).map(f => `hooks/${f}`),
  ];
  const covered = (rel) => unpack.some(g =>
    g === rel ||
    (g === 'mcp-*.js' && /^mcp-[a-z-]+\.js$/.test(rel)) ||
    (g === 'hooks/**' && rel.startsWith('hooks/')));
  const missing = [];
  for (const rel of entries) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const r of src.match(/require\('\.\/[^']+'\)/g) || []) {
      const dep = r.slice(11, -2);                       // require('./x.js') → x.js
      const target = path.posix.join(path.posix.dirname(rel), dep);
      if (!covered(target)) missing.push(`${rel} → ${target}`);
    }
  }
  assert.deepStrictEqual(missing, [], `required but left inside app.asar: ${missing.join(', ')}`);
});

// ── 4. what the bundle leaves out ────────────────────────────────────────────
// test/ is ~2 MB of a ~45 MB app and nothing at runtime reads it. The exclusion is only safe while that
// stays true, so the two halves are pinned together.
const FILES = (YML.match(/\nfiles:\n((?:\s*(?:#.*|-.*)\n)+)/) || [, ''])[1]
  .split('\n').map(l => l.trim()).filter(l => l.startsWith('- '))
  .map(l => l.slice(2).replace(/^"|"$/g, ''));
check('the bundle excludes the test suite', () => assert.ok(FILES.includes('!test/**'), '!test/** missing from files:'));
check('...and keeps what is documented as user-facing: scripts/ (api-token.js) and the runtime itself', () => {
  assert.ok(!FILES.includes('!scripts/**'), 'scripts/api-token.js is named in user-facing text');
  assert.ok(FILES.includes('**/*'));
});
check('no file that ships requires or opens anything under test/', () => {
  const shipped = [
    ...fs.readdirSync(ROOT).filter(f => f.endsWith('.js')),
    ...['electron', 'hooks'].flatMap(d => fs.readdirSync(path.join(ROOT, d)).filter(f => f.endsWith('.js')).map(f => `${d}/${f}`)),
  ];
  const hits = [];
  for (const rel of shipped) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    if (/require\(['"`]\.{1,2}\/test\b|(?:join|resolve)\([^)]*['"`]test['"`]|['"`]\.{0,2}\/?test\/[\w.-]+['"`]/.test(code)) hits.push(rel);
  }
  assert.deepStrictEqual(hits, [], `a shipped file reads test/: ${hits.join(', ')}`);
});

console.log(`\nasar-helpers: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
