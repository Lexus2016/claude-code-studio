// The merge review (release 9.0.0, track R) — end to end, on real repositories.
//
// GET /api/sessions/:id/git-review answers "what does this chat's branch change, and would merging it
// conflict?" before the user presses Merge. This boots a REAL server against a throwaway APP_DIR and a real
// project repo, makes real worktree-isolated sessions, puts real commits on their branches and on the default
// branch, and asks. Then it MERGES, to check the prediction against what git really does.
//
// What it pins:
//   - the diff: modified / added / deleted / binary, with the rows of a file and exact totals;
//   - uncommitted work in the worktree is not in the review (and the review says the tree is dirty);
//   - a conflicting branch is reported as a conflict naming the file, a clean one as clean — and the real
//     merge agrees with both;
//   - a 5 000-line file is cut and the cut is announced, the totals still count it;
//   - the request cannot choose a path or a ref (extra query parameters change nothing);
//   - the review changes nothing: same HEAD, same refs, same status in the project and in the worktree;
//   - "could not check" is never "clean": an old git and a merge-tree that fails both answer `unknown`
//     (and the diff is still there), through a fake `git` on PATH.
//
// Run: node test/git-review-api.test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const openDatabase = require('../db-adapter');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch { fail++; console.error(`  FAIL ${label}\n       expected ${JSON.stringify(expected)}\n       got      ${JSON.stringify(actual)}`.slice(0, 700)); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const PORT = Number(process.env.TEST_PORT || 4583);
const BASE = `http://127.0.0.1:${PORT}`;

const APP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-review-app-'));
const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-review-home-'));
const FAKE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-review-fakegit-'));
process.on('exit', () => { for (const d of [APP_DIR, HOME_DIR, FAKE_DIR]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} } });
fs.mkdirSync(path.join(APP_DIR, 'data'), { recursive: true });
fs.writeFileSync(path.join(APP_DIR, 'config.json'), JSON.stringify({ mcpServers: {}, skills: {} }));
const WORKDIR = path.join(APP_DIR, 'workspace');
const PROJ = path.join(WORKDIR, 'proj');
fs.mkdirSync(PROJ, { recursive: true });

const ID = ['-c', 'user.email=ci-test-noreply', '-c', 'user.name=Test'];
const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commitAll = (cwd, msg) => { git(['add', '-A'], cwd); git([...ID, 'commit', '-qm', msg], cwd); };

// A `git` that can pretend to be old, or to fail in merge-tree, decided by a file so the test can flip it
// without rebooting the server. Everything else goes to the real binary.
const REAL_GIT = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
fs.writeFileSync(path.join(FAKE_DIR, 'git'), [
  '#!/bin/sh',
  'MODE=$(cat "$(dirname "$0")/mode" 2>/dev/null)',
  'if [ "$MODE" = "old" ] && [ "$1" = "--version" ]; then echo "git version 2.30.1"; exit 0; fi',
  'if [ "$MODE" = "mt2" ] && [ "$1" = "merge-tree" ]; then echo "fatal: simulated failure" >&2; exit 2; fi',
  `exec "${REAL_GIT}" "$@"`, ''].join('\n'), { mode: 0o755 });
const setMode = m => fs.writeFileSync(path.join(FAKE_DIR, 'mode'), m);

let child = null, srvLog = '';
function boot() {
  srvLog = '';
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), CCS_DESKTOP: '1', APP_DIR, WORKDIR, HOME: HOME_DIR, PATH: FAKE_DIR + path.delimiter + process.env.PATH },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.exited = false;
  child.on('exit', () => { child.exited = true; });
  child.stdout.on('data', d => { srvLog += d; });
  child.stderr.on('data', d => { srvLog += d; });
}
async function up() {
  for (let i = 0; i < 80 && !child.exited; i++) {
    try { if ((await fetch(BASE + '/api/health')).ok) break; } catch {}
    await sleep(250);
  }
  if (child.exited || !srvLog.includes('server started')) die(`server on ${PORT} did not start`);
}
async function stop() {
  if (!child || child.exited) return;
  child.kill('SIGTERM');
  for (let i = 0; i < 40 && !child.exited; i++) await sleep(100);
  if (!child.exited) { child.kill('SIGKILL'); await sleep(200); }
}
process.on('exit', () => { if (child && !child.exited) try { child.kill('SIGKILL'); } catch {} });
function die(msg) { console.error(msg); if (srvLog) console.error(srvLog.slice(-2000)); if (child) try { child.kill('SIGKILL'); } catch {} process.exit(1); }

async function api(method, url, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

(async () => {
  setMode('real');
  // ── the project: a.txt (10 lines), b.txt, a binary file ──
  git(['init', '-q'], PROJ);
  fs.writeFileSync(path.join(PROJ, 'a.txt'), Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
  fs.writeFileSync(path.join(PROJ, 'b.txt'), 'one\ntwo\nthree\n');
  fs.writeFileSync(path.join(PROJ, 'bin.dat'), Buffer.from([0, 1, 2, 0, 255, 0]));
  commitAll(PROJ, 'init');
  const defaultBranch = git(['rev-parse', '--abbrev-ref', 'HEAD'], PROJ);

  boot(); await up();
  if ((await api('POST', '/api/projects', { name: 'proj', workdir: PROJ })).status !== 200) die('could not register the project');
  const ids = {};
  for (const key of ['clean', 'conflict', 'big', 'empty', 'plain']) {
    const r = await api('POST', '/api/sessions', { title: key, workdir: PROJ });
    if (r.status !== 200 || !r.json?.id) die(`could not create session ${key}: ${r.text}`);
    ids[key] = r.json.id;
  }
  await stop();

  const db = openDatabase(path.join(APP_DIR, 'data', 'chats.db'));
  const rows = {};
  for (const k of Object.keys(ids)) rows[k] = db.prepare('SELECT id, workdir, git_root, git_branch FROM sessions WHERE id=?').get(ids[k]);
  // `plain` stands for a chat with no worktree isolation (a remote one, or no git at all).
  db.prepare('UPDATE sessions SET git_root=NULL, git_branch=NULL WHERE id=?').run(ids.plain);
  db.close();
  for (const k of ['clean', 'conflict', 'big', 'empty']) {
    if (!rows[k] || !rows[k].git_root || !rows[k].workdir || !rows[k].git_branch) die(`session ${k} was not worktree-isolated: ${JSON.stringify(rows[k])}`);
  }

  // ── real work on the branches ──
  const W = k => rows[k].workdir;
  // clean: touches line 2 of a.txt, adds c.txt, deletes b.txt, adds a binary file — then leaves an UNCOMMITTED file
  fs.writeFileSync(path.join(W('clean'), 'a.txt'), fs.readFileSync(path.join(W('clean'), 'a.txt'), 'utf8').replace('line 2\n', 'line 2 CHANGED\n'));
  fs.writeFileSync(path.join(W('clean'), 'c.txt'), 'x\ny\nz\n');
  fs.rmSync(path.join(W('clean'), 'b.txt'));
  fs.writeFileSync(path.join(W('clean'), 'logo.bin'), Buffer.from([0, 0, 1, 2, 3, 0]));
  commitAll(W('clean'), 'the clean change');
  fs.writeFileSync(path.join(W('clean'), 'scratch.txt'), 'not committed\n');
  // conflict: touches line 5 of a.txt, which main changes too
  fs.writeFileSync(path.join(W('conflict'), 'a.txt'), fs.readFileSync(path.join(W('conflict'), 'a.txt'), 'utf8').replace('line 5\n', 'line 5 MINE\n'));
  commitAll(W('conflict'), 'my line 5');
  // big: a 5 000-line file, with one very long line in it
  fs.writeFileSync(path.join(W('big'), 'big.txt'), Array.from({ length: 5000 }, (_, i) => i === 7 ? 'L'.repeat(5000) : `row ${i}`).join('\n') + '\n');
  commitAll(W('big'), 'a big file');
  // main moves on: line 5 of a.txt, differently
  fs.writeFileSync(path.join(PROJ, 'a.txt'), fs.readFileSync(path.join(PROJ, 'a.txt'), 'utf8').replace('line 5\n', 'line 5 THEIRS\n'));
  commitAll(PROJ, 'main changes line 5');

  const snapshot = () => ({
    head: git(['rev-parse', 'HEAD'], PROJ),
    refs: git(['for-each-ref', '--format=%(refname) %(objectname)'], PROJ),
    projStatus: git(['status', '--porcelain'], PROJ),
    wtStatus: git(['status', '--porcelain'], W('clean')),
  });
  const before = snapshot();

  boot(); await up();
  const review = id => api('GET', `/api/sessions/${id}/git-review`);

  console.log('— the diff of a branch —');
  const c = await review(ids.clean);
  check('answers 200 with the branch and the base it was compared with', [c.status, c.json?.branch, c.json?.base], [200, rows.clean.git_branch, defaultBranch]);
  check('files, in git\'s order, with their status', c.json?.files.map(f => [f.path, f.status, f.binary]),
    [['a.txt', 'modified', false], ['b.txt', 'deleted', false], ['c.txt', 'added', false], ['logo.bin', 'added', true]]);
  check('exact counts per file', c.json?.files.map(f => [f.add, f.del]), [[1, 1], [0, 3], [3, 0], [0, 0]]);
  check('totals', c.json?.totals, { files: 4, add: 4, del: 4, binary: 1 });
  const a = c.json?.files[0];
  check('a modified file: the removed line, the added line, and context around them', a?.hunks[0].rows.filter(r => r.k !== ' ').map(r => r.k + r.t), ['-line 2', '+line 2 CHANGED']);
  check('… with a hunk header carrying the line numbers', /^@@ -\d+,\d+ \+\d+,\d+ @@/.test(a?.hunks[0].head || ''), true);
  check('an added file is all + rows', c.json?.files[2].hunks[0].rows.map(r => r.k + r.t), ['+x', '+y', '+z']);
  check('a binary file has no rows and says it is binary', [c.json?.files[3].binary, c.json?.files[3].hunks], [true, []]);
  check('uncommitted work is not in the review', c.json?.files.some(f => f.path === 'scratch.txt'), false);
  check('… and the review says the tree has uncommitted changes (the chip state is "red")', c.json?.status?.state, 'red');
  check('nothing was cut', c.json?.truncated, { bytes: false, rows: false, files: 0 });

  console.log('\n— the conflict check —');
  check('a branch that merges cleanly is clean', c.json?.check, { state: 'clean' });
  const x = await review(ids.conflict);
  check('a branch that conflicts with the default branch says so and names the file', x.json?.check, { state: 'conflict', files: ['a.txt'], more: 0 });
  check('the conflicting branch still has its own diff', x.json?.files.map(f => f.path), ['a.txt']);

  console.log('\n— caps are announced —');
  const big = await review(ids.big);
  const bf = big.json?.files[0];
  const bigRows = bf?.hunks.reduce((n, h) => n + h.rows.filter(r => r.k !== 'more').length, 0);
  const bigMore = bf?.hunks.flatMap(h => h.rows).find(r => r.k === 'more');
  check('a 5 000-line file keeps 400 rows and a `more` row counts the other 4 600', [bigRows, bigMore], [400, { k: 'more', n: 4600 }]);
  check('the totals still count every line', big.json?.totals, { files: 1, add: 5000, del: 0, binary: 0 });
  check('the review says rows were cut', big.json?.truncated.rows, true);
  check('a very long line is cut, with an ellipsis', bf?.hunks[0].rows[7].t.length <= 2001 && bf?.hunks[0].rows[7].t.endsWith('…'), true);
  check('the answer is bounded however big the branch', big.text.length < 100000, true);

  console.log('\n— edge cases and refusals —');
  const e = await review(ids.empty);
  check('a branch with no commits is an empty review, clean', [e.json?.files, e.json?.totals.files, e.json?.check], [[], 0, { state: 'clean' }]);
  check('a chat without worktree isolation is refused', (await review(ids.plain)).status, 400);
  check('an unknown session is a 404', (await review('nosuchsession')).status, 404);
  const steered = await api('GET', `/api/sessions/${ids.clean}/git-review?branch=${defaultBranch}&base=${rows.conflict.git_branch}&dir=/etc&cwd=/&ref=--output%3D/tmp/pwned`);
  check('the request cannot choose a branch, a base or a directory — extra parameters change nothing',
    [steered.status, steered.json?.branch, steered.json?.files.map(f => f.path)], [200, rows.clean.git_branch, ['a.txt', 'b.txt', 'c.txt', 'logo.bin']]);
  check('the review changed nothing: same HEAD, same refs, same status in the project and in the worktree', snapshot(), before);

  console.log('\n— "could not check" is never "clean" —');
  setMode('mt2');
  const f = await review(ids.clean);
  check('a merge-tree that fails says unknown and says why', f.json?.check, { state: 'unknown', reason: 'fatal: simulated failure' });
  check('… while the diff is still there', f.json?.files.length, 4);
  setMode('real');

  console.log('\n— the prediction against the real merge —');
  const mc = await api('POST', `/api/sessions/${ids.conflict}/git-merge`);
  check('predicted conflict → the merge really conflicts, and is refused', [mc.status, mc.json?.ok, mc.json?.conflict], [200, false, true]);
  check('… and the project is left as it was (no merge in progress, same HEAD)', [fs.existsSync(path.join(PROJ, '.git', 'MERGE_HEAD')), git(['rev-parse', 'HEAD'], PROJ)], [false, before.head]);
  const mk = await api('POST', `/api/sessions/${ids.clean}/git-merge`);
  check('predicted clean → the merge really succeeds', [mk.status, mk.json?.ok], [200, true]);
  const after = await review(ids.clean);
  check('after the merge the branch has nothing left to review', [after.json?.files, after.json?.check], [[], { state: 'clean' }]);
  await stop();

  console.log('\n— an old git —');
  setMode('old');
  boot(); await up();
  const old = await review(ids.big);
  check('git before 2.38 cannot predict: unknown, with the reason', old.json?.check, { state: 'unknown', reason: 'needs git 2.38 or newer' });
  check('… and the diff is unaffected', [old.status, old.json?.files.length, old.json?.totals.add], [200, 1, 5000]);
  await stop();

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => die(e.stack || String(e)));
