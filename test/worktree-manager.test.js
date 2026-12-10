// worktree-manager.js — the git primitives behind per-session/per-task isolation.
//
// What has to hold, and what breaks if it doesn't:
//   - ensureGitInitialized() must leave a resolvable ref behind even for an EMPTY
//     project — `git worktree add -b` fails with no commit to branch from.
//   - ensureWorktree() must be idempotent: a server restart re-runs session setup
//     against a worktree that may already exist and be registered.
//   - mergeBranch() must NEVER leave the shared project root mid-conflict — a
//     merge --abort on failure is what lets the NEXT session's merge proceed.
//   - getStatus() reports green/amber/red from git state only; 'purple' (merge
//     conflict) is a caller-side flag because a conflict happens in the shared
//     root, not in the worktree being inspected.
//
// Run: node test/worktree-manager.test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const WM = require('../worktree-manager');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch (e) { fail++; console.error(`  FAIL ${label} — ${e.message}`); }
}

function tmpDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ccs-wm-${name}-`));
  return dir;
}
function git(args, cwd) { return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim(); }
function initTestIdentity(dir) {
  if (!fs.existsSync(path.join(dir, '.git'))) { try { git(['init'], dir); } catch { /* already a repo, or worktree */ } }
  git(['config', 'user.email', 'ci-test-noreply'], dir);
  git(['config', 'user.name', 'Test'], dir);
}

async function main() {

console.log('gitAvailable():');
{
  check('reports true when the git binary resolves (it is on PATH in CI/dev)', WM.gitAvailable(), true);
}

console.log('\nensureGitInitialized():');
{
  const dir = tmpDir('init-empty');
  const branch = WM.ensureGitInitialized(dir);
  check('returns a resolvable branch name for an EMPTY project', typeof branch, 'string');
  check('HEAD now resolves (a ref exists to branch worktrees from)',
    (() => { try { git(['rev-parse', '--verify', 'HEAD'], dir); return true; } catch { return false; } })(), true);

  const dir2 = tmpDir('init-existing-files');
  fs.writeFileSync(path.join(dir2, 'a.txt'), 'hello');
  const branch2 = WM.ensureGitInitialized(dir2);
  check('a project with real files gets those files in the initial commit', typeof branch2, 'string');
  check('the file is tracked after auto-init', git(['ls-files'], dir2).split('\n').includes('a.txt'), true);

  const dir3 = tmpDir('init-idempotent');
  WM.ensureGitInitialized(dir3);
  const commitCountBefore = git(['rev-list', '--count', 'HEAD'], dir3);
  WM.ensureGitInitialized(dir3);
  const commitCountAfter = git(['rev-list', '--count', 'HEAD'], dir3);
  check('calling it again on an already-initialized repo adds no commits', commitCountAfter, commitCountBefore);

  const dir4 = tmpDir('init-gitignore-bootstrap');
  fs.writeFileSync(path.join(dir4, '.env'), 'SECRET=abc123\n');
  fs.writeFileSync(path.join(dir4, 'a.txt'), 'hello');
  WM.ensureGitInitialized(dir4);
  check('a .gitignore is auto-created before the first commit',
    fs.existsSync(path.join(dir4, '.gitignore')), true);
  const tracked4 = git(['ls-files'], dir4).split('\n');
  check('.env is excluded from the initial commit', tracked4.includes('.env'), false);
  check('.gitignore itself is committed', tracked4.includes('.gitignore'), true);
  check('unrelated real files still get committed', tracked4.includes('a.txt'), true);

  const dir5 = tmpDir('init-gitignore-preexisting');
  fs.writeFileSync(path.join(dir5, '.gitignore'), 'custom-ignore-rule\n');
  fs.writeFileSync(path.join(dir5, '.env'), 'SECRET=abc123\n');
  WM.ensureGitInitialized(dir5);
  check("a project's own pre-existing .gitignore is left untouched",
    fs.readFileSync(path.join(dir5, '.gitignore'), 'utf8'), 'custom-ignore-rule\n');
  check('.env still gets committed when the project chose its own .gitignore without that rule',
    git(['ls-files'], dir5).split('\n').includes('.env'), true);
}

console.log('\nensureWorktree() / removeWorktree():');
{
  const projectDir = tmpDir('project');
  initTestIdentity(projectDir);
  const defaultBranch = WM.ensureGitInitialized(projectDir);
  const worktreeDir = path.join(tmpDir('worktrees-root'), 'session-1');
  const branch = WM.branchNameFor('session', '1');

  const first = WM.ensureWorktree({ projectDir, worktreeDir, branch });
  check('first call creates the worktree', first.created, true);
  check('the worktree directory now exists on disk', fs.existsSync(worktreeDir), true);
  initTestIdentity(worktreeDir);

  const second = WM.ensureWorktree({ projectDir, worktreeDir, branch });
  check('a second call against the same unit is a no-op, not an error', second.created, false);

  WM.removeWorktree({ projectDir, worktreeDir, branch });
  check('removeWorktree deletes the directory', fs.existsSync(worktreeDir), false);
  check("removeWorktree also deletes the session's branch", git(['branch', '--list', branch], projectDir), '');

  // Re-creating after removal must work — this is what a fresh session for the
  // same slot (or a retried creation after a crash) needs.
  const third = WM.ensureWorktree({ projectDir, worktreeDir, branch });
  check('re-creating after a clean removal succeeds', third.created, true);
  check('branch matches the requested default branch scheme', third.branch, branch);
  void defaultBranch;
}

console.log('\ngetStatus() — green/amber/red from git state:');
{
  const projectDir = tmpDir('project-status');
  initTestIdentity(projectDir);
  const defaultBranch = WM.ensureGitInitialized(projectDir);
  const worktreeDir = path.join(tmpDir('worktrees-status'), 'session-2');
  const branch = WM.branchNameFor('session', '2');
  WM.ensureWorktree({ projectDir, worktreeDir, branch });
  initTestIdentity(worktreeDir);

  const clean = WM.getStatus({ worktreeDir, defaultBranch });
  check('a freshly created, untouched worktree is amber (clean, not merged)', clean.state, 'amber');

  fs.writeFileSync(path.join(worktreeDir, 'new.txt'), 'x');
  const dirty = WM.getStatus({ worktreeDir, defaultBranch });
  check('an uncommitted change makes it red', dirty.state, 'red');

  WM.commitAll({ worktreeDir, message: 'add new.txt' });
  const cleanAgain = WM.getStatus({ worktreeDir, defaultBranch });
  check('committing turns it back to amber', cleanAgain.state, 'amber');
}

console.log('\ncommitAll():');
{
  const projectDir = tmpDir('project-commit');
  initTestIdentity(projectDir);
  WM.ensureGitInitialized(projectDir);
  const worktreeDir = path.join(tmpDir('worktrees-commit'), 'session-3');
  const branch = WM.branchNameFor('session', '3');
  WM.ensureWorktree({ projectDir, worktreeDir, branch });
  initTestIdentity(worktreeDir);

  const noop = WM.commitAll({ worktreeDir, message: 'nothing to commit' });
  check('nothing to commit is reported, not silently accepted as a commit', noop.committed, false);

  fs.writeFileSync(path.join(worktreeDir, 'f.txt'), 'content');
  const real = WM.commitAll({ worktreeDir, message: 'add f.txt' });
  check('a real change is committed', real.committed, true);
}

console.log('\nhasUnmergedWork():');
{
  const projectDir = tmpDir('project-unmerged');
  initTestIdentity(projectDir);
  const defaultBranch = WM.ensureGitInitialized(projectDir);
  const worktreeDir = path.join(tmpDir('worktrees-unmerged'), 'session-4');
  const branch = WM.branchNameFor('session', '4');
  WM.ensureWorktree({ projectDir, worktreeDir, branch });
  initTestIdentity(worktreeDir);

  check('a fresh worktree with no commits of its own has no unmerged work',
    WM.hasUnmergedWork({ worktreeDir, projectDir, defaultBranch, branch }), false);

  fs.writeFileSync(path.join(worktreeDir, 'g.txt'), 'x');
  check('an uncommitted change counts as unmerged work (would be lost on delete)',
    WM.hasUnmergedWork({ worktreeDir, projectDir, defaultBranch, branch }), true);

  WM.commitAll({ worktreeDir, message: 'add g.txt' });
  check('a committed-but-not-merged change still counts as unmerged work',
    WM.hasUnmergedWork({ worktreeDir, projectDir, defaultBranch, branch }), true);
}

// Rows exist whose workdir IS the project root (git_root === workdir) with a
// ccs/session-* branch that was never created — found on a real install. Such a chat
// owns no tree, so the root's state is the project's business, and the branch is the
// only thing it can own. The old verdict ran `rev-list main..<absent branch>`, which
// throws, and read that as "unknown → keep": the chat could never be deleted.
console.log('\nhasUnmergedWork() — a unit whose workdir is the project root itself:');
{
  const projectDir = tmpDir('project-rootrow');
  initTestIdentity(projectDir);
  const defaultBranch = WM.ensureGitInitialized(projectDir);
  const branch = WM.branchNameFor('session', 'rootrow');
  const args = { worktreeDir: projectDir, projectDir, defaultBranch, branch };

  check('clean root and no branch → nothing to lose', WM.hasUnmergedWork(args), false);
  fs.writeFileSync(path.join(projectDir, 'wip.txt'), 'x');
  check("the root's uncommitted files belong to the project, not to this chat", WM.hasUnmergedWork(args), false);

  git(['checkout', '-q', '-b', branch], projectDir);
  git(['add', 'wip.txt'], projectDir);
  git(['commit', '-q', '-m', 'on the session branch'], projectDir);
  git(['checkout', '-q', defaultBranch], projectDir);
  check("…but commits on the chat's OWN branch still count", WM.hasUnmergedWork(args), true);
}

// removeWorktree(force:true) falls back to an rm -rf when `git worktree remove` fails —
// and git refuses to remove a MAIN worktree. Handed a row whose workdir is the project
// root, that fallback deleted the project. It must refuse anything that is, or contains,
// the project, and any directory whose `.git` is a directory (a main worktree; a linked
// tree's `.git` is a file).
console.log('\nremoveWorktree() — never removes a project or a main worktree:');
{
  const projectDir = tmpDir('project-norm');
  initTestIdentity(projectDir);
  WM.ensureGitInitialized(projectDir);
  fs.writeFileSync(path.join(projectDir, 'keep.txt'), 'project file');
  const branch = WM.branchNameFor('session', 'norm');
  git(['branch', branch], projectDir);

  WM.removeWorktree({ projectDir, worktreeDir: projectDir, branch, force: true });
  check('force-removing the project root as a "worktree" leaves the project on disk',
    [fs.existsSync(path.join(projectDir, 'keep.txt')), fs.existsSync(path.join(projectDir, '.git'))], [true, true]);
  check("…while the chat's own branch is still deleted", git(['branch', '--list', branch], projectDir), '');

  let threw = false;
  try { WM.removeWorktree({ projectDir, worktreeDir: projectDir, branch, force: false }); } catch { threw = true; }
  check('without force it is an error, so a caller cannot count it as removed', threw, true);

  // A worktreeDir that CONTAINS the project. Built inside a temp dir of our own: if the
  // guard ever fails, only this test's scratch directory is lost.
  const outer = tmpDir('outer');
  const inner = path.join(outer, 'proj');
  fs.mkdirSync(inner);
  initTestIdentity(inner);
  WM.ensureGitInitialized(inner);
  WM.removeWorktree({ projectDir: inner, worktreeDir: outer, branch: null, force: true });
  check('a directory that contains the project is refused', fs.existsSync(path.join(inner, '.git')), true);

  const otherRepo = tmpDir('other-repo');
  initTestIdentity(otherRepo);
  WM.ensureGitInitialized(otherRepo);
  WM.removeWorktree({ projectDir, worktreeDir: otherRepo, branch: null, force: true });
  check("another repository's main worktree is refused", fs.existsSync(path.join(otherRepo, '.git')), true);
}

console.log('\nmergeBranch():');
{
  const projectDir = tmpDir('project-merge');
  initTestIdentity(projectDir);
  const defaultBranch = WM.ensureGitInitialized(projectDir);
  const worktreeDir = path.join(tmpDir('worktrees-merge'), 'session-5');
  const branch = WM.branchNameFor('session', '5');
  WM.ensureWorktree({ projectDir, worktreeDir, branch });
  initTestIdentity(worktreeDir);
  fs.writeFileSync(path.join(worktreeDir, 'h.txt'), 'x');
  WM.commitAll({ worktreeDir, message: 'add h.txt' });

  const result = await WM.mergeBranch({ projectDir, defaultBranch, branch });
  check('a clean merge reports ok', result.ok, true);
  check('the file lands in the shared project root after merge', fs.existsSync(path.join(projectDir, 'h.txt')), true);
  check('the project root stays on the default branch after merging', git(['branch', '--show-current'], projectDir), defaultBranch);
}

console.log('\nmergeBranch() — conflict aborts instead of leaving the root mid-conflict:');
{
  const projectDir = tmpDir('project-conflict');
  initTestIdentity(projectDir);
  fs.writeFileSync(path.join(projectDir, 'shared.txt'), 'original\n');
  const defaultBranch = WM.ensureGitInitialized(projectDir);

  const worktreeDir = path.join(tmpDir('worktrees-conflict'), 'session-6');
  const branch = WM.branchNameFor('session', '6');
  WM.ensureWorktree({ projectDir, worktreeDir, branch });
  initTestIdentity(worktreeDir);
  fs.writeFileSync(path.join(worktreeDir, 'shared.txt'), 'from the session branch\n');
  WM.commitAll({ worktreeDir, message: 'change shared.txt in session branch' });

  // Diverge the root itself so the merge is a genuine conflict, not a fast-forward.
  fs.writeFileSync(path.join(projectDir, 'shared.txt'), 'changed on main meanwhile\n');
  git(['add', '-A'], projectDir);
  git(['commit', '-m', 'change shared.txt on main'], projectDir);

  const result = await WM.mergeBranch({ projectDir, defaultBranch, branch });
  check('a real conflict is reported, not silently swallowed', result.ok, false);
  check('and flagged specifically as a conflict', result.conflict, true);
  check('the root is left clean — no half-finished merge for the next session to trip over',
    git(['status', '--porcelain'], projectDir), '');
  check('no MERGE_HEAD left behind', (() => {
    try { git(['rev-parse', '--verify', 'MERGE_HEAD'], projectDir); return true; } catch { return false; }
  })(), false);
}

console.log('\nmergeBranch() — serializes concurrent merges into the same project root:');
{
  const projectDir = tmpDir('project-serial');
  initTestIdentity(projectDir);
  const defaultBranch = WM.ensureGitInitialized(projectDir);

  const units = ['a', 'b', 'c'];
  const branches = [];
  for (const u of units) {
    const worktreeDir = path.join(tmpDir(`worktrees-serial-${u}`), `session-${u}`);
    const branch = WM.branchNameFor('session', u);
    WM.ensureWorktree({ projectDir, worktreeDir, branch });
    initTestIdentity(worktreeDir);
    fs.writeFileSync(path.join(worktreeDir, `${u}.txt`), u);
    WM.commitAll({ worktreeDir, message: `add ${u}.txt` });
    branches.push(branch);
  }

  const results = await Promise.all(branches.map(branch => WM.mergeBranch({ projectDir, defaultBranch, branch })));
  check('every independent, non-conflicting merge succeeds despite running concurrently',
    results.every(r => r.ok), true);
  check('all three files land in the root — none of the concurrent merges clobbered another',
    units.every(u => fs.existsSync(path.join(projectDir, `${u}.txt`))), true);
}

// ── A machine with no git identity must still bootstrap, and be attributable ──
// `git commit` invents user@host only when it can build a plausible address from
// the hostname; a bare container refuses with "unable to auto-detect email
// address". setupUnitWorktree() runs inside POST /api/tasks, so that failure took
// the whole request down with it. The official Docker image is exactly such a
// machine: git installed, no identity set.
//
// Asserting "it did not throw" is NOT enough — a developer machine auto-detects
// and passes either way, which is how a green test can hide a broken fix. The
// pin is the AUTHOR: with the fallback the commit is ours, without it the commit
// is whatever git guessed (or there is no commit at all).
console.log('\nbootstrapping without a configured git identity:');
{
  const os2 = require('os'), fs2 = require('fs'), path2 = require('path');
  const { execFileSync } = require('child_process');
  const dir = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'wm-noident-'));
  const saved = { g: process.env.GIT_CONFIG_GLOBAL, s: process.env.GIT_CONFIG_SYSTEM };
  try {
    process.env.GIT_CONFIG_GLOBAL = '/dev/null';
    process.env.GIT_CONFIG_SYSTEM = '/dev/null';
    let branch = null, threw = null;
    try { branch = WM.ensureGitInitialized(dir); } catch (e) { threw = e; }
    check('it does not throw', threw === null, true);
    check('and reports a branch', typeof branch === 'string' && branch.length > 0, true);
    const author = execFileSync('git', ['log', '-1', '--format=%ae'], { cwd: dir, encoding: 'utf8' }).trim();
    check('the bootstrap commit is attributed to the studio, not to a guessed address',
      author, 'claude-code-studio@localhost');

    // `git config user.email` EXITS 0 for a key explicitly set to "", so testing the
    // exit code alone accepted an empty identity and produced a commit with an empty
    // author. Verified in a container before this was tightened.
    const dir2 = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'wm-emptyident-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir2, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', ''], { cwd: dir2, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', ''], { cwd: dir2, stdio: 'ignore' });
      WM.ensureGitInitialized(dir2);
      const a2 = execFileSync('git', ['log', '-1', '--format=%ae'], { cwd: dir2, encoding: 'utf8' }).trim();
      check('an EMPTY user.email does not count as an identity', a2, 'claude-code-studio@localhost');
    } finally { try { fs2.rmSync(dir2, { recursive: true, force: true }); } catch {} }
  } finally {
    if (saved.g === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved.g;
    if (saved.s === undefined) delete process.env.GIT_CONFIG_SYSTEM; else process.env.GIT_CONFIG_SYSTEM = saved.s;
    try { fs2.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

// A project that DOES have an identity must keep it — a bootstrap commit in the
// user's own repo belongs to the user, not to us.
console.log('\nan existing identity is never overridden:');
{
  const os2 = require('os'), fs2 = require('fs'), path2 = require('path');
  const { execFileSync } = require('child_process');
  const dir = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'wm-ident-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'someone@example.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Someone'], { cwd: dir, stdio: 'ignore' });
    WM.ensureGitInitialized(dir);
    const author = execFileSync('git', ['log', '-1', '--format=%ae'], { cwd: dir, encoding: 'utf8' }).trim();
    check('the project owner authored the bootstrap commit', author, 'someone@example.com');
  } finally {
    try { fs2.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

// ── Who inherits a worktree, and who must never remove one ─────────────────
// Isolation is not "every creator gets a tree". Three sites CONTINUE work that
// already has one, and each of them dropped the metadata that says so. Pinned as
// source text (the technique test/render/script-scope.test.mjs uses) because the
// property is which columns a call site carries, not what a pure function returns.
console.log('\ncontinuation sites inherit instead of minting a second tree:');
{
  const fs2 = require('fs'), path2 = require('path');
  const SRV = fs2.readFileSync(path2.join(__dirname, '..', 'server.js'), 'utf8');
  const near = (anchor, span = 900) => { const i = SRV.indexOf(anchor); return i === -1 ? null : SRV.slice(i, i + span); };

  // A compact continues the same conversation in the same tree. Copying `workdir`
  // alone left it sharing a directory it did not know it shared.
  const cmp = near("const compactTitle =");
  check('compact copies git_root/git_branch, not just workdir',
    cmp !== null && /setSessionGit\.run\(sess\.workdir, sess\.git_root, sess\.git_branch, newId\)/.test(cmp), true);

  // The task already has a worktree from POST /api/tasks; its session is a sidecar.
  const st = near("stmts.setTaskSession.run(sessionId, task.id)", 1200);
  const stBack = SRV.slice(Math.max(0, SRV.indexOf("stmts.setTaskSession.run(sessionId, task.id)") - 900), SRV.indexOf("stmts.setTaskSession.run(sessionId, task.id)"));
  check('startTask copies the task git columns onto its sidecar session',
    /setSessionGit\.run\(task\.workdir, task\.git_root, task\.git_branch, sessionId\)/.test(stBack), true);

  // An export from an isolated session carries a worktree path that exists only on
  // the machine it came from — and only until that worktree is removed.
  const imp = near("String(session.title || 'Imported session')", 1200);
  check('JSON import stores the PROJECT root, never the exported worktree',
    imp !== null && /session\.git_root \|\| session\.workdir \|\| null/.test(imp), true);
  check('and it does not mint a worktree for imported history',
    imp !== null && !/setupUnitWorktree/.test(imp), true);
}

console.log('\na shared worktree is not removed while another session uses it:');
{
  const fs2 = require('fs'), path2 = require('path');
  const SRV = fs2.readFileSync(path2.join(__dirname, '..', 'server.js'), 'utf8');
  const i = SRV.indexOf("removeWorktree failed on session delete");
  const win = i === -1 ? '' : SRV.slice(Math.max(0, i - 1200), i);
  // force:true means a removal that should not have happened reports no error at all,
  // so the guard has to come BEFORE the call rather than being cleaned up after.
  check('the delete path asks whether the worktree is still in use',
    /_worktreeStillInUseExcluding\(s\.workdir, batch\)/.test(win), true);
  check('and asks before removeWorktree, not after',
    win.indexOf('_worktreeStillInUse(') < win.indexOf('WM.removeWorktree'), true);
}

// ── Telegram is the third write channel, and it inserts its own SQL ─────────
// Without isolation a Telegram chat writes into the project root while a browser
// chat in the same project writes into its own worktree — and the browser's merge
// lands on top of Telegram's uncommitted work. telegram-bot.js does not require
// server.js, so the policy is INJECTED; these pins are what keep the two halves
// from drifting apart silently.
console.log('\nTelegram creators are isolated through an injected policy:');
{
  const fs2 = require('fs'), path2 = require('path');
  const TB = fs2.readFileSync(path2.join(__dirname, '..', 'telegram-bot.js'), 'utf8');
  const SRV = fs2.readFileSync(path2.join(__dirname, '..', 'server.js'), 'utf8');

  // Six creators: five sessions and one task.
  const FORUM = fs2.readFileSync(path2.join(__dirname, '..', 'telegram-bot-forum.js'), 'utf8');
  const calls = (TB.match(/this\._isolate\(/g) || []).length;
  check('every direct Telegram creator calls the isolation hook', calls, 6);
  // Forum topics create through the SHARED prepared statements on the facade, so
  // they bypass _isolate() entirely unless the hook travels with them. A count of
  // six looked complete and hid three creators in the other file.
  check('the facade carries the hook', /isolate: this\._isolate\.bind\(this\)/.test(TB), true);
  check('every forum creator uses it', (FORUM.match(/_api\.isolate\?\./g) || []).length, 3);
  check('and none of them is duplicated',
    !/isolate\?\.\([^)]*\);\s*\n\s*this\._api\.isolate\?\./.test(FORUM), true);
  check('sessions and tasks are told apart',
    /_isolate\('session'/.test(TB) && /_isolate\('task'/.test(TB), true);

  // A bot reply must not fail because git is missing on the host.
  const h = TB.slice(TB.indexOf('  _isolate(kind, id, workdir) {'));
  const hBody = h.slice(0, h.indexOf('\n  }') + 4);
  check('the hook never throws out of a bot turn', /catch \(e\)/.test(hBody), true);
  check('and is a no-op when no injector was provided',
    /if \(!this\.isolateUnit/.test(hBody), true);

  // Injected, not imported — and defined once, not copied per construction site.
  check('server.js injects it at every TelegramBot construction',
    (SRV.match(/isolateUnit: _isolateTelegramUnit/g) || []).length,
    (SRV.match(/new TelegramBot\(db/g) || []).length);
  check('the policy is defined once', (SRV.match(/function _isolateTelegramUnit/g) || []).length, 1);
  // Writing the row's git columns is what makes the unit READ as isolated to the
  // git chip, the status/commit/merge endpoints and the delete path.
  const inj = SRV.slice(SRV.indexOf('function _isolateTelegramUnit'));
  const injBody = inj.slice(0, inj.indexOf('\n}\n') + 3);
  check('it records the git columns for a task', /setTaskGit\.run/.test(injBody), true);
  check('and for a session', /setSessionGit\.run/.test(injBody), true);
}

// MCP create_task deliberately does NOT mint a worktree.
// Review showed minting there ARMS the auto-merge in startTask (it keys on
// git_root+git_branch, which were NULL for MCP children), walks past the chain
// workdir lock, and breaks get_task_result/cancel_task, which still compare a raw
// workdir where list_tasks already uses COALESCE. It belongs to the chain bundle.
console.log('\nMCP create_task stays unisolated, on purpose:');
{
  const fs2 = require('fs'), path2 = require('path');
  const SRV = fs2.readFileSync(path2.join(__dirname, '..', 'server.js'), 'utf8');
  const i2 = SRV.indexOf("const workdir = callerTask?.git_root || callerTask?.workdir || null;");
  const win = i2 === -1 ? '' : SRV.slice(i2, i2 + 1800);
  check('it inherits the caller PROJECT, never the caller worktree',
    /callerTask\?\.git_root \|\| callerTask\?\.workdir/.test(win), true);
  check('and does not mint a worktree', /setupUnitWorktree/.test(win), false);
  check('the reason is recorded where the next person will look',
    /chain bundle|auto-merge/.test(win), true);
}

// Every removal site refcounts, and counts BOTH tables.
console.log('\nno worktree is removed while another unit lives in it:');
{
  const fs2 = require('fs'), path2 = require('path');
  const SRV = fs2.readFileSync(path2.join(__dirname, '..', 'server.js'), 'utf8');
  // Two variants, deliberately: the single-unit rule and a BATCH-aware one. Excluding
  // only the current row lets an origin and its compact, deleted together, each see
  // the other as a holder — both keep the tree, then both vanish.
  check('the single-unit rule exists once', (SRV.match(/function _worktreeStillInUse\(/g) || []).length, 1);
  check('and the batch rule exists once', (SRV.match(/function _worktreeStillInUseExcluding\(/g) || []).length, 1);
  check('session teardown uses the batch rule', /_worktreeStillInUseExcluding\(s\.workdir, batch\)/.test(SRV), true);
  check('and removes a shared tree only once per batch', /done\.has\(s\.workdir\)/.test(SRV), true);
  const h = SRV.slice(SRV.indexOf('function _worktreeStillInUse('));
  const hBody = h.slice(0, h.indexOf('\n}\n') + 3);
  // Counting only sessions missed the case that destroys work: a RECURRING task
  // survives its session's deletion and its auto-merge is skipped, so the worktree
  // is its live cwd.
  check('it counts sessions', /FROM sessions WHERE workdir=/.test(hBody), true);
  check('and tasks', /FROM tasks\s+WHERE workdir=/.test(hBody), true);
  // FOUR removal sites, not three. The auto-merge in startTask was missed in the
  // first pass and the count of 4 (1 def + 3 uses) made the gap look complete —
  // the task's own sidecar session, and any compact of it, live in that same tree.
  // 1 definition + 2 call sites: task auto-merge and task delete. Every SESSION
  // delete — single, bulk and expiry — goes through teardownSessions(), which uses the
  // batch variant (a batch of one is the single delete), and a COMPLETED CHAIN uses its
  // own — the plain refcount counts the chain's own members and session, so it answered
  // "in use" forever and the tree was never removed while the next cycle minted another.
  check('the single-unit rule guards the two task sites', (SRV.match(/_worktreeStillInUse\(/g) || []).length, 3);
  check('a completed chain uses the chain-aware variant',
    /_chainWorktreeStillInUse\(chain, allChainTasks\)/.test(SRV), true);
  check('which exists once', (SRV.match(/function _chainWorktreeStillInUse\(/g) || []).length, 1);
  check('including the auto-merge removal', /_worktreeStillInUse\(task\.workdir, \{ exceptTask: task\.id \}\)/.test(SRV), true);
  // A failed COUNT must not authorise removeWorktree(force:true): leaving a stale
  // tree is recoverable, deleting a live one is not.
  check('a failed check keeps the tree, never removes it',
    /catch \(e\) \{[\s\S]*?return true;\s*\}/.test(hBody) && !/catch[\s\S]*?return false;/.test(hBody), true);
  // Read before the cascade, the count still saw rows this delete is about to remove.
  // The single delete was fixed first and the bulk one was left behind, and expiry
  // never removed a tree at all — three copies drift. There is one teardown now, and
  // these pins are what keep it one.
  const td = SRV.slice(SRV.indexOf('function teardownSessions('));
  const tdBody = td.slice(0, td.indexOf('\n}\n') + 3);
  check('session teardown counts AFTER its cascade',
    tdBody.indexOf('stmts.deleteTasksBySession.run(id);') > 0 &&
    tdBody.indexOf('})();') < tdBody.indexOf('_worktreeStillInUseExcluding(s.workdir, batch)'), true);
  check('the teardown is defined once', (SRV.match(/function teardownSessions\(/g) || []).length, 1);
  check('and all three doors use it — delete, bulk delete, expiry',
    [/teardownSessions\(\[sessRow\], \{ deleteTasks: true \}\)/, /teardownSessions\(sessRows, \{ deleteTasks: true \}\)/,
     /teardownSessions\(doomed, \{ deleteTasks: false \}\)/].map(re => re.test(SRV)), [true, true, true]);
  check('no other code path removes a session worktree',
    (SRV.match(/removeWorktree failed on (session|bulk) delete/g) || []).length, 1);
  check('expiry never deletes sessions behind the teardown\'s back',
    /DELETE FROM sessions WHERE updated_at/.test(SRV), false);
}

// ── A chain shares ONE tree and merges ONCE ────────────────────────────────
// Per-task trees inside a chain would have to be minted at startTask(), after the
// previous member's merge, so member N+1 branches from a default that already
// contains member N. That is a different helper contract, and it fights the single
// --resume session a chain runs on. Shared tree, one merge at the end.
console.log('\na chain shares one worktree and merges once:');
{
  const fs2 = require('fs'), path2 = require('path');
  const SRV = fs2.readFileSync(path2.join(__dirname, '..', 'server.js'), 'utf8');

  check('the chain owns git columns of its own',
    /ALTER TABLE task_chains ADD COLUMN git_root/.test(SRV) && /ADD COLUMN git_branch/.test(SRV), true);
  check('and a statement to set them', /setChainGit: db\.prepare/.test(SRV), true);
  // ALL FOUR doors that create a chain go through one helper: REST, MCP create_chain,
  // and both dispatch paths. Three of them were unisolated while REST was not — the
  // exact split this feature exists to remove, and open-coding it four times is how
  // that happens again.
  check('the chain-tree helper exists once', (SRV.match(/function setupChainWorktree\(/g) || []).length, 1);
  check('and every chain door uses it', (SRV.match(/setupChainWorktree\(/g) || []).length, 5);
  check('every door records the columns on the chain', (SRV.match(/\.applyChain\(\)/g) || []).length, 4);
  check('and on its session', (SRV.match(/\.applySession\(/g) || []).length, 4);
  // Members must inherit too, or they vanish from the project board — getTasks
  // resolves a project with COALESCE(git_root, workdir). Three doors create their
  // members inline; the REST door adds them through a separate endpoint, which
  // carries the columns itself (pinned below).
  check('members of the three inline doors inherit the tree',
    (SRV.match(/_(m|d|wd)chain\.applyTask\(taskId\)/g) || []).length, 3);

  // THE INVARIANT THIS BUNDLE EXISTS FOR. Without the !chain_id gate, member N
  // merges and removes the tree, and member N+1 starts in a directory that is gone.
  check('a chain member never merges on its own',
    /if \(!task\.chain_id && task\.git_root && task\.git_branch\)/.test(SRV), true);
  check('the chain merges in the allDone block instead',
    /mergeBranch\(\{ projectDir: chain\.git_root/.test(SRV), true);
  check('and commits first, or uncommitted member work is lost on removal',
    SRV.indexOf('commitAll({ worktreeDir: chain.workdir') < SRV.indexOf('mergeBranch({ projectDir: chain.git_root'), true);

  // The previous cycle's tree was merged and removed, so re-arming into it would
  // point the whole next run at a directory that no longer exists.
  // The function contains early-return guards at two-space indent, so slicing on the
  // first "\n  }" cuts it off before the part being pinned. Slice to the NEXT
  // top-level declaration instead.
  const snStart = SRV.indexOf('function scheduleNextChainRun');
  const snEnd = SRV.indexOf('\n  function processQueue(', snStart);
  const snBody = SRV.slice(snStart, snEnd > snStart ? snEnd : snStart + 4000);
  check('a recurring chain mints a NEW tree for the next cycle',
    /setupUnitWorktree\('chain', `\$\{chain\.id\}-\$\{next\}`/.test(snBody), true);
  check('the unit id carries the run, not just the chain id',
    /\$\{chain\.id\}-\$\{next\}/.test(snBody), true);
  check('and the members are re-armed into that tree, not the old one',
    /UPDATE tasks SET status='todo'[^`]*workdir=\?/.test(snBody), true);
  // Minting shells out to git; a transaction is not the place for that.
  check('the tree is minted outside the transaction',
    snBody.indexOf('setupUnitWorktree(') < snBody.indexOf('db.transaction('), true);
}

// The chain's own members must not keep its tree alive after it completes.
console.log('\na completed chain does not hold its own tree hostage:');
{
  const fs2 = require('fs'), path2 = require('path');
  const SRV = fs2.readFileSync(path2.join(__dirname, '..', 'server.js'), 'utf8');
  const h = SRV.slice(SRV.indexOf('function _chainWorktreeStillInUse('));
  const hBody = h.slice(0, h.indexOf('\n}\n') + 3);
  check('the chain session does not count', /id !== chain\.session_id/.test(hBody), true);
  check('nor do the chain members', /t\.chain_id !== chain\.id/.test(hBody), true);
  check('and it fails safe like the others', /return true;\s*\n\s*\}/.test(hBody), true);
}

// Members must stay visible in their own project's board.
console.log('\nchain members remain visible under their project:');
{
  const fs2 = require('fs'), path2 = require('path');
  const SRV = fs2.readFileSync(path2.join(__dirname, '..', 'server.js'), 'utf8');
  // `workdir` is the worktree once a chain is isolated, so a filter naming the
  // project root stops matching unless git_root is present and COALESCEd.
  check('members carry the chain git columns',
    /setTaskGit\.run\(chain\.workdir, chain\.git_root, chain\.git_branch, taskId\)/.test(SRV), true);
  check('the chain listing resolves the project the way the task listing does',
    /task_chains WHERE \(@w IS NULL OR COALESCE\(git_root, workdir\) = @w\)/.test(SRV), true);
  // Giving members git columns is only safe because BOTH the merge and the removal
  // are gated on chain membership rather than on those columns being absent.
  check('the per-task removal is gated on chain membership too',
    /if \(task\.chain_id\) \{[\s\S]{0,400}?worktree kept — a chain member finished/.test(SRV), true);
}

// ── The chain merge must never destroy uncommitted member work ─────────────
// The worst defect review found on this branch, and it was on the HAPPY path: a
// swallowed commitAll failure meant the merge carried only what was already
// committed and the removal deleted the rest, with force:true reporting nothing.
console.log('\na failed commit stops the merge and the removal:');
{
  const fs2 = require('fs'), path2 = require('path');
  const SRV = fs2.readFileSync(path2.join(__dirname, '..', 'server.js'), 'utf8');
  const i2 = SRV.indexOf('let _committed = true;');
  const win = i2 === -1 ? '' : SRV.slice(i2, i2 + 900);
  check('the commit failure is captured, not swallowed', /catch \(e\) \{ _committed = false;/.test(win), true);
  check('and the merge does not run without it', /_committed\s*\n?\s*\? await WM\.mergeBranch/.test(win), true);
  check('a failed commit leaves the merge not-ok, so nothing is removed', /: \{ ok: false \}/.test(win), true);

  // Re-arming over a conflict abandons a branch whose commits are real work.
  check('recurrence re-arms only when the cycle landed', /chain\.recurrence && _chainLanded/.test(SRV), true);
  check('and says so when it does not', /recurrence NOT re-armed/.test(SRV), true);

  // The members carried the PREVIOUS cycle's branch name, so hasUnmergedWork()
  // on a member delete inspected a branch that no longer owned that tree.
  check('re-arm moves members onto the new branch, not just the new path',
    /UPDATE tasks SET status='todo'[^`]*git_root=\?, git_branch=\?/.test(SRV), true);

  // Degrading to the project root is only defensible for "no git here".
  check('the WS door degrades only on GIT_UNAVAILABLE', /e\?\.code !== 'GIT_UNAVAILABLE'/.test(SRV), true);
  check('and reports anything else instead of claiming success',
    /Could not prepare an isolated worktree/.test(SRV), true);

  // A parent got 403 on the result of the task it had just created.
  check('both MCP project guards resolve through git_root',
    (SRV.match(/git_root \|\| \w+\.workdir \|\| null\) !== \(task\.git_root/g) || []).length, 2);
}

// ── pruneOrphanWorktrees: the reconciliation behind session expiry ──────────
// The end-to-end half (expiry at boot, a dirty tree, a fresh orphan) lives in
// test/session-expiry.test.js. These are the cases it does not reach.
{
  console.log('\n— pruneOrphanWorktrees —');
  const app = tmpDir('orph-app');
  const proj = tmpDir('orph-proj');
  initTestIdentity(proj);
  fs.writeFileSync(path.join(proj, 'f.txt'), 'x\n');
  git(['add', '.'], proj); git(['commit', '-qm', 'init'], proj);
  const slug = path.join(app, 'data', 'worktrees', 'p1');
  const mk = (name) => { const d = path.join(slug, name); git(['worktree', 'add', '-q', d, '-b', `ccs/${name}`], proj); return d; };
  const owned = mk('session-owned');
  const merged = mk('session-merged');
  const ahead = mk('session-ahead');
  initTestIdentity(ahead);
  fs.writeFileSync(path.join(ahead, 'new.txt'), 'y\n');
  git(['add', '.'], ahead); git(['commit', '-qm', 'unmerged work'], ahead);
  const notGit = path.join(slug, 'session-notgit'); fs.mkdirSync(notGit);
  const later = Date.now() + 2 * 3600 * 1000;   // everything reads as old
  const r = WM.pruneOrphanWorktrees({ appDir: app, isReferenced: d => d === owned, now: later });
  const reason = d => (r.kept.find(k => k.dir === d) || {}).reason || null;
  check('a tree a row owns is not even inspected', [fs.existsSync(owned), reason(owned)], [true, null]);
  check('a clean, merged orphan is removed', [r.removed.includes(merged), fs.existsSync(merged)], [true, false]);
  check('…and its branch with it', git(['branch', '--list', 'ccs/session-merged'], proj), '');
  check('an orphan with COMMITTED but unmerged work is kept', [fs.existsSync(ahead), reason(ahead)], [true, 'unmerged or uncommitted work']);
  check('…and so is its branch', git(['branch', '--list', 'ccs/session-ahead'], proj).replace(/^[*+ ]+/, ''), 'ccs/session-ahead');
  check('a directory that is not a worktree is kept, not rm -rf\'d', [fs.existsSync(notGit), reason(notGit)], [true, 'not a git worktree']);
  check('no worktrees directory at all is not an error',
    WM.pruneOrphanWorktrees({ appDir: tmpDir('orph-empty'), isReferenced: () => false }), { removed: [], kept: [] });
}

// ── A dependent task starts on the code its dependency produced (9.0.0 plan, pack A item 2) ──
// A task's worktree is cut when its CARD is created. A task that depends on another is created
// before that one runs and merges, so when the dependency gate finally lets it start, the code it
// depends on is on the default branch but not in the tree the agent stands in.
console.log('\nsyncWorktreeToDefault():');
{
  function scene(name) {
    const proj = tmpDir('sync-' + name);
    fs.writeFileSync(path.join(proj, 'a.txt'), 'base\n');
    const def = WM.ensureGitInitialized(proj);
    initTestIdentity(proj);
    const wt = path.join(tmpDir('sync-wt-' + name), 'task-t2');
    const branch = 'ccs/task-t2';
    WM.ensureWorktree({ projectDir: proj, worktreeDir: wt, branch });
    const advance = (file) => {           // what the dependency's auto-merge does to the default branch
      fs.writeFileSync(path.join(proj, file), file + '\n');
      git(['add', '-A'], proj); git(['commit', '-m', 'dependency ' + file], proj);
    };
    return { proj, def, wt, branch, advance, head: d => git(['rev-parse', 'HEAD'], d), args: () => ({ worktreeDir: wt, projectDir: proj, defaultBranch: def, branch }) };
  }

  const a = scene('ff');
  a.advance('dep.txt');
  check('before: the dependent worktree does NOT have the dependency\'s file', fs.existsSync(path.join(a.wt, 'dep.txt')), false);
  const r1 = WM.syncWorktreeToDefault(a.args());
  check('a clean worktree with no commits of its own is fast-forwarded, and says how far', [r1.synced, r1.reason, r1.behind], [true, 'fast-forwarded', 1]);
  check('after: it has the file, and sits exactly on the default branch\'s tip', [fs.existsSync(path.join(a.wt, 'dep.txt')), a.head(a.wt) === a.head(a.proj)], [true, true]);
  check('it stays on its own branch (a fast-forward, not a checkout)', git(['branch', '--show-current'], a.wt), a.branch);
  check('a second call has nothing to do', WM.syncWorktreeToDefault(a.args()).reason, 'up-to-date');
  a.advance('dep2.txt'); a.advance('dep3.txt');
  check('several commits behind are all picked up', [WM.syncWorktreeToDefault(a.args()).behind, fs.existsSync(path.join(a.wt, 'dep3.txt'))], [2, true]);

  const dirty = scene('dirty');
  fs.writeFileSync(path.join(dirty.wt, 'wip.txt'), 'work in progress\n');
  dirty.advance('dep.txt');
  const before = dirty.head(dirty.wt);
  check('uncommitted work in the tree is never touched', [WM.syncWorktreeToDefault(dirty.args()).reason, dirty.head(dirty.wt) === before, fs.readFileSync(path.join(dirty.wt, 'wip.txt'), 'utf8')], ['dirty', true, 'work in progress\n']);

  const own = scene('own');
  initTestIdentity(own.wt);
  fs.writeFileSync(path.join(own.wt, 'mine.txt'), 'mine\n'); git(['add', '-A'], own.wt); git(['commit', '-m', 'task work'], own.wt);
  own.advance('dep.txt');
  const ownHead = own.head(own.wt);
  check('a task that already committed is left alone (the later merge reconciles it)', [WM.syncWorktreeToDefault(own.args()).reason, own.head(own.wt) === ownHead, fs.existsSync(path.join(own.wt, 'dep.txt'))], ['has-own-commits', true, false]);

  const strayed = scene('wrong');
  git(['checkout', '-b', 'something-else'], strayed.wt);
  strayed.advance('dep.txt');
  check('a tree on some other branch is left alone', WM.syncWorktreeToDefault(strayed.args()).reason, 'wrong-branch');

  const root = scene('root');
  check('a task that owns no tree (workdir is the project root) is never synced', WM.syncWorktreeToDefault({ ...root.args(), worktreeDir: root.proj }).reason, 'no-worktree');
  check('a missing directory is "no worktree", not an error', WM.syncWorktreeToDefault({ ...root.args(), worktreeDir: path.join(root.proj, 'nope') }).reason, 'no-worktree');
  check('incomplete input is refused, not guessed at', [WM.syncWorktreeToDefault({}).reason, WM.syncWorktreeToDefault({ ...root.args(), branch: '' }).reason], ['incomplete', 'incomplete']);
  let threw = false, bad = null;
  try { bad = WM.syncWorktreeToDefault({ ...root.args(), defaultBranch: 'no-such-branch' }); } catch { threw = true; }
  check('a git failure is reported, never thrown (the old behaviour, not a failed task)', [threw, bad && bad.synced, bad && bad.reason], [false, false, 'error']);
}

console.log('\nsyncDependentWorktree() — the server side:');
{
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const at = server.indexOf('function syncDependentWorktree(task) {');
  check('the server helper exists', at >= 0, true);
  const body = at >= 0 ? server.slice(at, server.indexOf('\n}\n', at) + 3) : '';
  const vm = require('vm');
  function load(wm) {
    const logs = [];
    const ctx = { WM: wm, log: { info: (m, d) => logs.push(['info', m, d]), warn: (m, d) => logs.push(['warn', m, d]) } };
    vm.createContext(ctx); vm.runInContext(body + '\nthis.f = syncDependentWorktree;', ctx);
    return { f: ctx.f, logs };
  }
  const base = { id: 't2', git_root: '/p', workdir: '/w', git_branch: 'ccs/task-t2', depends_on: '["t1"]' };
  let calls = [];
  const wm = { getDefaultBranch: () => 'main', syncWorktreeToDefault: (a) => { calls.push(a); return { synced: true, reason: 'fast-forwarded', behind: 2 }; } };
  const h = load(wm);
  check('a dependent task is synced against the default branch of its project', [h.f(base).synced, JSON.parse(JSON.stringify(calls[0]))], [true, { worktreeDir: '/w', projectDir: '/p', defaultBranch: 'main', branch: 'ccs/task-t2' }]);
  check('…and the catch-up is logged', h.logs.map(l => [l[0], l[1], l[2].commits]), [['info', 'dependent task worktree brought up to date', 2]]);
  calls = [];
  check('no dependencies → nothing to do', [h.f({ ...base, depends_on: null }), h.f({ ...base, depends_on: '[]' }), calls.length], [null, null, 0]);
  check('a chain member shares one tree with its predecessors → never synced', [h.f({ ...base, chain_id: 'c1' }), calls.length], [null, 0]);
  check('a task with no worktree of its own is skipped', [h.f({ ...base, git_root: null }), h.f({ ...base, workdir: null }), h.f({ ...base, git_branch: null }), calls.length], [null, null, null, 0]);
  check('unparseable depends_on is skipped, not thrown on', [h.f({ ...base, depends_on: '{oops' }), calls.length], [null, 0]);
  const boom = load({ getDefaultBranch: () => { throw new Error('no repo'); }, syncWorktreeToDefault: () => ({}) });
  check('a throwing manager is a warning and a null, never a failed task', [boom.f(base), boom.logs.map(l => l[0])], [null, ['warn']]);
  const err = load({ getDefaultBranch: () => 'main', syncWorktreeToDefault: () => ({ synced: false, reason: 'error', error: 'index.lock' }) });
  check('a reported git failure is a warning too', [err.f(base).reason, err.logs.map(l => l[0])], ['error', ['warn']]);
  const quiet = load({ getDefaultBranch: () => 'main', syncWorktreeToDefault: () => ({ synced: false, reason: 'dirty' }) });
  quiet.f(base);
  check('"nothing to do" reasons are silent', quiet.logs.length, 0);

  const iStart = server.indexOf('stmts.setTaskInProgress.run(task.id);\n    })();');
  const iSync = server.indexOf('syncDependentWorktree(task);', iStart);
  const iPrompt = server.indexOf('// Build prompt', iStart);
  check('startTask syncs after the task is marked running and BEFORE the prompt (and so the agent) looks at the tree',
    [iStart > 0, iSync > iStart, iSync < iPrompt], [true, true, true]);
  check('and it is called exactly once', (server.match(/syncDependentWorktree\(task\);/g) || []).length, 1);
}

// ── A git that never returns must not stop the studio (9.0.0 plan, pack A item 4) ─────────
// Every call is a SYNCHRONOUS child process, so a hung git froze every chat and socket until
// the process was restarted. `_git` now has a time budget, and a timeout reads as "could not
// read" — which every caller already treats as the safe direction.
console.log('\ngit time budget');
{
  const A = WM._gitSubcommand;
  check('the subcommand skips -c pairs and options (the identity args come first)',
    [A(['status', '--porcelain']), A(['-c', 'user.name=x', '-c', 'user.email=y', 'commit', '-m', 'm']), A(['-C', '/x', 'log']), A([])], ['status', 'commit', 'log', '']);

  const saved = { l: process.env.CCS_GIT_TIMEOUT_MS, h: process.env.CCS_GIT_HEAVY_TIMEOUT_MS };
  delete process.env.CCS_GIT_TIMEOUT_MS; delete process.env.CCS_GIT_HEAVY_TIMEOUT_MS;
  const T = WM._gitTimeoutFor;
  check('reads and bookkeeping get the short budget', [T(['status', '--porcelain']), T(['rev-list', '--count', 'a..b']), T(['worktree', 'list', '--porcelain']), T(['worktree', 'prune']), T(['for-each-ref'])], [60000, 60000, 60000, 60000, 60000]);
  check('anything that writes the tree or runs a hook gets the long one',
    [T(['add', '-A', '--', '.']), T(['-c', 'user.name=x', 'commit', '-m', 'm']), T(['merge', '--no-ff', 'b']), T(['checkout', 'main']), T(['init']), T(['worktree', 'add', 'd', '-b', 'b']), T(['worktree', 'remove', '--force', 'd'])],
    [600000, 600000, 600000, 600000, 600000, 600000, 600000]);
  process.env.CCS_GIT_TIMEOUT_MS = '5'; process.env.CCS_GIT_HEAVY_TIMEOUT_MS = '7';
  check('both budgets are overridable', [T(['status']), T(['commit'])], [5, 7]);
  process.env.CCS_GIT_TIMEOUT_MS = '0';
  check('0 turns a budget off (the old behaviour)', T(['status']), 0);
  for (const bad of ['abc', '-1', '', 'NaN']) {
    process.env.CCS_GIT_TIMEOUT_MS = bad;
    check(`a bad value (${JSON.stringify(bad)}) falls back to the default instead of becoming 0 or NaN`, T(['status']), 60000);
  }
  if (saved.l === undefined) delete process.env.CCS_GIT_TIMEOUT_MS; else process.env.CCS_GIT_TIMEOUT_MS = saved.l;
  if (saved.h === undefined) delete process.env.CCS_GIT_HEAVY_TIMEOUT_MS; else process.env.CCS_GIT_HEAVY_TIMEOUT_MS = saved.h;

  // A real hang: a `git` first on PATH that records its environment and then sleeps. `exec`, so
  // the sleeper IS the child that gets signalled (a grandchild holding the pipe would keep a
  // synchronous call waiting — git itself forwards SIGTERM to the hooks it started).
  const fakeDir = tmpDir('hung-git');
  const envFile = path.join(fakeDir, 'env.txt');
  fs.writeFileSync(path.join(fakeDir, 'git'), `#!/bin/sh\necho "$GIT_TERMINAL_PROMPT" > "${envFile}"\nexec sleep 30\n`, { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = fakeDir + path.delimiter + savedPath;
  process.env.CCS_GIT_TIMEOUT_MS = '600';
  const work = tmpDir('hung-work');
  try {
    const t0 = Date.now();
    let err = null;
    try { WM._git(['status', '--porcelain'], work); } catch (e) { err = e; }
    const took = Date.now() - t0;
    check('a git that never returns is cut off at its budget, not after 30 s', [!!err, took >= 500, took < 5000], [true, true, true]);
    check('…as a timeout that names the command, the budget and the knob', [err && err.code, /^git status timed out after 600ms in /.test(err ? err.message : ''), /CCS_GIT_TIMEOUT_MS; 0 disables/.test(err ? err.message : '')], ['ETIMEDOUT', true, true]);
    check('git is told nobody can answer a credential prompt', fs.readFileSync(envFile, 'utf8').trim(), '0');

    process.env.CCS_GIT_HEAVY_TIMEOUT_MS = '600';
    let herr = null; try { WM._git(['commit', '-m', 'x'], work); } catch (e) { herr = e; }
    check('a heavy call names the heavy knob', /git commit timed out after 600ms .*CCS_GIT_HEAVY_TIMEOUT_MS/.test(herr ? herr.message : ''), true);

    // The safe direction: an unreadable tree is treated as holding work, never as empty.
    const tree = tmpDir('hung-tree');
    check('hasUnmergedWork reads a timeout as "there may be work" and keeps the tree',
      WM.hasUnmergedWork({ worktreeDir: tree, projectDir: work, defaultBranch: 'main', branch: 'ccs/x' }), true);
    let gerr = null; try { WM.getStatus({ worktreeDir: tree, defaultBranch: 'main' }); } catch (e) { gerr = e; }
    check('a plain read surfaces as an error — the shape any other git failure already has — not as a hang', gerr && gerr.code, 'ETIMEDOUT');
  } finally {
    process.env.PATH = savedPath;
    delete process.env.CCS_GIT_TIMEOUT_MS; delete process.env.CCS_GIT_HEAVY_TIMEOUT_MS;
  }

  // And the real git is untouched by all of it.
  const real = tmpDir('real-git');
  WM.ensureGitInitialized(real);
  check('with a real git nothing changes: init, then a read', [WM.hasGitRepo(real), typeof WM.getDefaultBranch(real)], [true, 'string']);
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
}

main();
