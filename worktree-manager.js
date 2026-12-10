'use strict';
/**
 * Git-worktree-per-session isolation. See docs/superpowers/specs/2026-08-25-worktree-isolation-design.md
 *
 * Every chat/terminal session and every autonomous (Kanban) task gets its own
 * git worktree, so the three write channels into a project's workdir (the
 * `claude` CLI subprocess, a raw tmux pane, the Telegram bot) can never
 * collide on the same files — a soft file-lock cannot cover the tmux pane
 * (no interposition point), but a separate directory holds for all three by
 * construction, with zero extra plumbing at each write site.
 */

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { buildReview, parseGitVersion, supportsMergeTree, classifyMergeTree } = require('./git-review');

let _gitAvailable = null;
function gitAvailable() {
  if (_gitAvailable !== null) return _gitAvailable;
  try {
    execFileSync('git', ['--version'], { stdio: ['ignore', 'ignore', 'ignore'], timeout: 10000 });
    _gitAvailable = true;
  } catch {
    _gitAvailable = false;
  }
  return _gitAvailable;
}
// Test-only: force a re-probe.
function _resetGitAvailableCache() { _gitAvailable = null; }

// Every call here is a SYNCHRONOUS child process: while one runs, the whole studio — every chat,
// every socket — is stopped. With no timeout a git that never returns (a hook waiting on a
// network call, a lock held by a dead editor, a stalled network mount) stops the process for
// good, and a restart is the only cure. Two budgets, both overridable; 0 turns a budget off.
//   light  — reads and bookkeeping (status, rev-parse, rev-list, worktree list/prune, ...): 60 s
//   heavy  — anything that writes the tree or runs a hook (add, commit, merge, checkout, init,
//            worktree add/remove): 10 min. A repository checkout or a slow pre-commit hook is
//            legitimate work, so this one is long on purpose.
// SIGTERM, not SIGKILL: git removes its own lock files on it and signals the hooks it started.
const GIT_LIGHT_TIMEOUT_MS = 60000;
const GIT_HEAVY_TIMEOUT_MS = 600000;
const GIT_HEAVY = new Set(['add', 'commit', 'merge', 'checkout', 'init', 'rebase', 'reset', 'clean']);

function _envMs(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

// The subcommand of an argv: the first word that is not an option and not the value of `-c`
// (the identity arguments put `-c user.name=...` in front of it). Pure.
function _gitSubcommand(args) {
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '-c' || a === '-C') { i++; continue; }
    if (a.startsWith('-')) continue;
    return a;
  }
  return '';
}

function _gitIsHeavy(args) {
  const sub = _gitSubcommand(args);
  return GIT_HEAVY.has(sub) || (sub === 'worktree' && (args.includes('add') || args.includes('remove')));
}

// The time budget for one git call, in ms; 0 = unlimited. Pure given the environment.
function _gitTimeoutFor(args) {
  return _gitIsHeavy(args) ? _envMs('CCS_GIT_HEAVY_TIMEOUT_MS', GIT_HEAVY_TIMEOUT_MS) : _envMs('CCS_GIT_TIMEOUT_MS', GIT_LIGHT_TIMEOUT_MS);
}

// The output exactly as git printed it. `_git` trims, which is right for a branch name or a status and wrong for
// a diff (a blank context line IS " ") or a NUL-separated list (the last path may end in a space).
function _gitRun(args, cwd, opts = {}) {
  const timeout = _gitTimeoutFor(args);
  try {
    return execFileSync('git', args, {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      // The studio is a server: a credential question has nobody to answer it.
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      ...(timeout > 0 ? { timeout } : {}),
      ...opts,
    });
  } catch (e) {
    // The generic text is "spawnSync git ETIMEDOUT": true, and names neither the command nor the
    // budget. Callers mostly treat any throw as "could not read" (the safe direction), so the
    // message is for the person reading the log.
    if (e && e.code === 'ETIMEDOUT') {
      const ms = opts.timeout || timeout;
      e.message = `git ${_gitSubcommand(args) || args.join(' ')} timed out after ${ms >= 10000 ? Math.round(ms / 1000) + 's' : ms + 'ms'} in ${cwd}`
        + ` (${_gitIsHeavy(args) ? 'CCS_GIT_HEAVY_TIMEOUT_MS' : 'CCS_GIT_TIMEOUT_MS'}; 0 disables)`;
    }
    throw e;
  }
}
function _git(args, cwd, opts = {}) { return _gitRun(args, cwd, opts).trim(); }
function _gitOk(args, cwd) {
  try { _git(args, cwd); return true; } catch { return false; }
}

/** Read a git config value, or '' when it is unset — `_git` throws on a missing key,
 *  and an exception is not an answer to "is there an identity here". */
function _gitRead(args, cwd) {
  try { return _git(args, cwd); } catch { return ''; }
}

/** Identity to hand a commit-creating git command when the machine has none.
 *
 *  Git only invents `user@host` when it can build a plausible address from the
 *  hostname; a bare CI runner or a container refuses with "Author identity unknown
 *  / Please tell me who you are" and the commit fails. Reproduced in a Linux
 *  container, which is also what the project's own Dockerfile produces: git
 *  installed, no identity configured.
 *
 *  Returns EMPTY when a real identity exists: a commit in the user's own project
 *  must stay attributed to the user, and `-c` would override it.
 *
 *  BOTH halves are checked, and both must be NON-EMPTY. `git config user.email`
 *  exits 0 for a key explicitly set to the empty string, so testing the exit code
 *  alone accepted `user.email = ""` as an identity and produced a commit with an
 *  empty author — verified in the container before this was tightened. */
function _identityArgs(dir) {
  const email = _gitRead(['config', 'user.email'], dir);
  const name = _gitRead(['config', 'user.name'], dir);
  if (email && name) return [];
  return ['-c', 'user.email=claude-code-studio@localhost', '-c', 'user.name=Claude Code Studio'];
}


function hasGitRepo(dir) {
  try { return fs.existsSync(path.join(dir, '.git')); } catch { return false; }
}

/**
 * Idempotent: git init (if needed) + an initial commit (if the repo has no
 * commits yet) — `git worktree add -b` needs an existing ref to branch from.
 * Never touches an already-initialized repo beyond reading its HEAD.
 */
// Only written when the directory has no .gitignore of its own AND is about to
// get its first-ever commit — a project that already tracks history keeps
// whatever .gitignore (or lack of one) it already chose. Without this, an
// auto `git add -A` on a never-before-versioned directory commits .env,
// node_modules/ and any local secrets straight into history, permanently.
const _BOOTSTRAP_GITIGNORE = `# Auto-created by Claude Code Studio before its first commit.
node_modules/
.env
.env.*
!.env.example
.DS_Store
`;

function ensureGitInitialized(dir) {
  if (!hasGitRepo(dir)) {
    _git(['init'], dir);
  }
  let hasCommit = _gitOk(['rev-parse', '--verify', 'HEAD'], dir);
  if (!hasCommit) {
    const gitignorePath = path.join(dir, '.gitignore');
    if (!fs.existsSync(gitignorePath)) {
      fs.writeFileSync(gitignorePath, _BOOTSTRAP_GITIGNORE);
    }
    _git(['add', '-A', '--', '.'], dir);
    // --allow-empty: an empty project still needs a ref for worktrees to branch from.
    _git([..._identityArgs(dir), 'commit', '--allow-empty', '-m', 'Initial commit (auto-created by Claude Code Studio)'], dir);
  }
  return getDefaultBranch(dir);
}

function getDefaultBranch(dir) {
  return _git(['rev-parse', '--abbrev-ref', 'HEAD'], dir);
}

function branchNameFor(kind, id) {
  return `ccs/${kind}-${id}`;
}

function worktreePath(appDir, projectId, unitId) {
  return path.join(appDir, 'data', 'worktrees', String(projectId), String(unitId));
}

// path.resolve() does not resolve symlinks (e.g. macOS /var -> /private/var,
// which os.tmpdir() returns), so a plain resolve() comparison can miss an
// already-registered worktree and cause ensureWorktree() to prune/recreate
// one git still tracks. realpathSync throws on a path that doesn't exist yet.
function _real(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function _listWorktrees(projectDir) {
  let out;
  try { out = _git(['worktree', 'list', '--porcelain'], projectDir); } catch { return []; }
  const entries = [];
  let cur = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) { if (cur) entries.push(cur); cur = { worktree: line.slice(9) }; }
    else if (line.startsWith('branch ')) { if (cur) cur.branch = line.slice(7).replace(/^refs\/heads\//, ''); }
    else if (line === 'bare' || line === 'detached') { if (cur) cur.detached = true; }
  }
  if (cur) entries.push(cur);
  return entries;
}

/**
 * Create (or reuse) the worktree for one session/task. Safe to call again for
 * the same unit — e.g. after a server restart with the row already in SQLite.
 */
function ensureWorktree({ projectDir, worktreeDir, branch }) {
  // Must also confirm the directory is still on disk with a real `.git` link
  // — git's own registration survives an out-of-band removal (independent
  // Docker volume reset/restore, manual cleanup, disk pruning) and reports it
  // as merely 'prunable', which would otherwise short-circuit this function
  // into returning a workdir that does not exist (or, after a restore that
  // recreates an empty directory at the same path, one that is not actually a
  // usable worktree), permanently stranding the session/task.
  const existing = _listWorktrees(projectDir).find(w => _real(w.worktree) === _real(worktreeDir));
  if (existing && fs.existsSync(path.join(worktreeDir, '.git'))) return { created: false, path: worktreeDir, branch: existing.branch || branch };

  // Missing registration (or a missing .git link) does not mean the contents are
  // disposable: a restored directory may contain the only copy of uncommitted work.
  // Only an empty directory is safe to recover automatically. rmdir, never rm -rf,
  // also refuses a file that appears between the check and removal.
  if (fs.existsSync(worktreeDir)) {
    if (!fs.lstatSync(worktreeDir).isDirectory() || fs.readdirSync(worktreeDir).length) {
      throw new Error(`Refusing to replace non-empty worktree directory with existing files: ${worktreeDir}`);
    }
    fs.rmdirSync(worktreeDir);
  }
  // A directory can disappear while git still holds its registration. Prune that
  // stale entry before adding the replacement, retaining its existing branch.
  try { _git(['worktree', 'prune'], projectDir); } catch { /* best effort */ }
  fs.mkdirSync(path.dirname(worktreeDir), { recursive: true });

  const branchExists = _gitOk(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], projectDir);
  if (branchExists) {
    _git(['worktree', 'add', worktreeDir, branch], projectDir);
  } else {
    _git(['worktree', 'add', worktreeDir, '-b', branch], projectDir);
  }
  return { created: true, path: worktreeDir, branch };
}

// realpathSync.native, not _real(): the JS realpath keeps the caller's letter case, so on
// macOS/Windows `/Users/x` and `/users/x` — one directory — would compare unequal.
function _realNative(p) {
  try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
}

// True when worktreeDir is not a tree a unit can own: the project itself, a directory
// that contains it, or any repository's MAIN worktree (its `.git` is a directory; a
// linked tree's is a file). Session rows exist whose workdir IS the project root
// (found on a real install; origin not traced).
function _isProtectedDir(worktreeDir, projectDir) {
  const wt = _realNative(worktreeDir);
  const proj = _realNative(projectDir);
  if (wt === proj || proj.startsWith(wt.endsWith(path.sep) ? wt : wt + path.sep)) return true;
  try { return fs.lstatSync(path.join(worktreeDir, '.git')).isDirectory(); } catch { return false; }
}

/** Never a bare rm -rf — always through git so `.git/worktrees/<name>` never goes stale.
 *  A protected directory (see _isProtectedDir) is never removed: git refuses a main
 *  worktree, and the --force fallback below is an rm -rf that would take the project
 *  with it. With force only the unit's branch goes; without, it is an error so a caller
 *  cannot count the tree as removed. */
function removeWorktree({ projectDir, worktreeDir, branch, force = false }) {
  if (_isProtectedDir(worktreeDir, projectDir)) {
    if (!force) throw new Error(`refusing to remove a project or main worktree: ${worktreeDir}`);
    if (branch) {
      try { _git(['branch', '-D', branch], projectDir); } catch { /* checked out, or never existed */ }
    }
    return;
  }
  const args = ['worktree', 'remove', worktreeDir];
  if (force) args.push('--force');
  try {
    _git(args, projectDir);
  } catch (e) {
    if (!force) throw e;
    // Directory already gone / never registered — prune stale bookkeeping and move on.
    try { _git(['worktree', 'prune'], projectDir); } catch { /* best effort */ }
    if (fs.existsSync(worktreeDir)) fs.rmSync(worktreeDir, { recursive: true, force: true });
  }
  if (branch) {
    try { _git(['branch', '-D', branch], projectDir); } catch { /* merged already, or never existed */ }
  }
}

// True/false only when git ANSWERED. for-each-ref succeeds with no output for an absent
// ref, where `rev-parse --verify` exits non-zero for both "absent" and "not a repository" —
// and a failure here must keep throwing so hasUnmergedWork() reads it as unknown.
function _branchExists(projectDir, branch) {
  if (!branch) return false;
  const ref = `refs/heads/${branch}`;
  return _git(['for-each-ref', '--format=%(refname)', ref], projectDir).split('\n').includes(ref);
}

/**
 * Returns whether the unit's worktree has unmerged commits and/or
 * uncommitted changes — used to gate archive/delete on real data loss.
 */
function hasUnmergedWork({ worktreeDir, projectDir, defaultBranch, branch }) {
  try {
    if (_realNative(worktreeDir) === _realNative(projectDir)) {
      // The unit owns no tree: the root's uncommitted files belong to the project and
      // to every chat working in it. Only the unit's own branch can hold its work.
      if (!_branchExists(projectDir, branch)) return false;
    } else if (fs.existsSync(worktreeDir)) {
      const dirty = _git(['status', '--porcelain'], worktreeDir).length > 0;
      if (dirty) return true;
    } else if (!_branchExists(projectDir, branch)) {
      // Neither a tree nor a branch is left: the unit was merged and removed (its
      // session row keeps git_branch — nothing clears it) or never got a worktree.
      // That is "nothing to lose", not "unknown".
      return false;
    }
    // A removed directory can still own committed work through its branch. The
    // deletion path removes that branch too, so it must be checked in either case.
    const ahead = _git(['rev-list', '--count', `${defaultBranch}..${branch}`], projectDir);
    return !/^\d+$/.test(ahead) || Number(ahead) > 0;
  } catch { return true; } // Unknown is not permission to destroy the only copy.
}

/**
 * Remove every unit worktree under `<appDir>/data/worktrees` that no database row
 * owns any more — the trees that leaked before session expiry learned to remove its
 * own (SESSION_TTL_DAYS deleted the row and left the tree). The caller supplies
 * `isReferenced(dir)`; this module does not read the database.
 *
 * Deliberately more cautious than removeWorktree(force:true), because nobody is
 * watching and nobody confirmed anything:
 *   - a tree younger than `minAgeMs` is kept — creation writes the tree first and
 *     the owning row a moment later, and a clean fresh tree looks exactly like an
 *     orphan in between;
 *   - a tree with uncommitted changes, or commits its project's current branch does
 *     not have, is kept and reported, never discarded;
 *   - a tree whose project or branch cannot be read is kept (fail safe);
 *   - removal is `git worktree remove` WITHOUT --force, so git itself refuses a tree
 *     that changed between the check and the call.
 * @returns {{ removed: string[], kept: Array<{dir: string, reason: string}> }}
 */
function pruneOrphanWorktrees({ appDir, isReferenced, minAgeMs = 60 * 60 * 1000, now = Date.now() }) {
  const out = { removed: [], kept: [] };
  const root = path.join(appDir, 'data', 'worktrees');
  let projects;
  try { projects = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()); }
  catch { return out; }   // no worktrees directory yet
  for (const proj of projects) {
    const projDir = path.join(root, proj.name);
    let units;
    try { units = fs.readdirSync(projDir, { withFileTypes: true }).filter(d => d.isDirectory()); }
    catch { continue; }
    for (const unit of units) {
      const dir = path.join(projDir, unit.name);
      const keep = (reason) => out.kept.push({ dir, reason });
      if (isReferenced(dir)) continue;
      try { if (now - fs.statSync(dir).mtimeMs < minAgeMs) { keep('recent'); continue; } }
      catch { continue; }
      let projectDir, branch;
      try {
        // A linked worktree's common dir is the main repository's `.git`.
        projectDir = path.dirname(path.resolve(dir, _git(['rev-parse', '--git-common-dir'], dir)));
        branch = _git(['branch', '--show-current'], dir);
      } catch { keep('not a git worktree'); continue; }
      if (!branch) { keep('detached HEAD'); continue; }
      try {
        if (hasUnmergedWork({ worktreeDir: dir, projectDir, defaultBranch: getDefaultBranch(projectDir), branch })) {
          keep('unmerged or uncommitted work'); continue;
        }
        removeWorktree({ projectDir, worktreeDir: dir, branch, force: false });
        out.removed.push(dir);
      } catch (e) { keep(`git refused: ${String(e?.stderr || e?.message || e).trim().split('\n')[0]}`); }
    }
    try { fs.rmdirSync(projDir); } catch { /* not empty — still holds live trees */ }
  }
  return out;
}

/**
 * green/amber/red only — a merge CONFLICT happens in the shared project
 * root (projectDir), not in this worktree, so 'purple' is not derivable
 * from git state here. Callers overlay 'purple' from a stored conflict flag
 * set by mergeBranch() below, cleared on the next successful merge attempt.
 */
/** Bring a task's worktree up to date with the default branch — but only when the task has
 *  done nothing of its own yet.
 *
 *  A task's worktree is cut when its CARD is created, from the project root's HEAD at that
 *  moment. A task that depends on another is created BEFORE that other task runs and merges, so
 *  when it finally starts it is looking at the code as it was then: the dependency's work is on
 *  the default branch but not in the tree the agent is standing in, and the later merge is a
 *  needless divergence. The dependency gate released it because the other card is `done`; this
 *  makes that mean what it says for the code.
 *
 *  Fast-forward only, and only when it cannot cost anything: the tree is on the task's own
 *  branch, is clean, and the branch holds no commit of its own. Anything else (a retry that
 *  already committed, a dirty tree, a stray checkout) is left exactly as it is — the safe
 *  direction, because the alternative is a merge into work in progress. Never throws: a failure
 *  here is the old behaviour, not a failed task.
 *  Returns { synced, reason, behind? } where reason is why nothing moved. */
function syncWorktreeToDefault({ worktreeDir, projectDir, defaultBranch, branch }) {
  try {
    if (!worktreeDir || !projectDir || !defaultBranch || !branch) return { synced: false, reason: 'incomplete' };
    if (!fs.existsSync(worktreeDir) || _realNative(worktreeDir) === _realNative(projectDir)) return { synced: false, reason: 'no-worktree' };
    if (_git(['branch', '--show-current'], worktreeDir) !== branch) return { synced: false, reason: 'wrong-branch' };
    if (_git(['status', '--porcelain'], worktreeDir).length > 0) return { synced: false, reason: 'dirty' };
    const ahead = _git(['rev-list', '--count', `${defaultBranch}..${branch}`], projectDir);
    const behind = _git(['rev-list', '--count', `${branch}..${defaultBranch}`], projectDir);
    if (!/^\d+$/.test(ahead) || !/^\d+$/.test(behind)) return { synced: false, reason: 'error', error: 'unreadable commit counts' };
    if (Number(ahead) > 0) return { synced: false, reason: 'has-own-commits' };
    if (Number(behind) === 0) return { synced: false, reason: 'up-to-date' };
    _git(['merge', '--ff-only', defaultBranch], worktreeDir);
    return { synced: true, reason: 'fast-forwarded', behind: Number(behind) };
  } catch (e) {
    return { synced: false, reason: 'error', error: String(e && e.message || e).slice(0, 300) };
  }
}

function getStatus({ worktreeDir, defaultBranch }) {
  const branch = _git(['branch', '--show-current'], worktreeDir);
  if (!branch || branch === defaultBranch) return { state: 'green', branch: branch || defaultBranch, dirty: false };
  const dirty = _git(['status', '--porcelain'], worktreeDir).length > 0;
  return { state: dirty ? 'red' : 'amber', branch, dirty };
}

function commitAll({ worktreeDir, message }) {
  const dirty = _git(['status', '--porcelain'], worktreeDir).length > 0;
  if (!dirty) return { committed: false };
  _git(['add', '-A', '--', '.'], worktreeDir);
  _git([..._identityArgs(worktreeDir), 'commit', '-m', message], worktreeDir);
  return { committed: true };
}

// Serializes merges per project root so two sessions' merges never race each
// other in the shared main worktree — tractable because merges are already
// server-orchestrated, unlike the file-write channels this feature protects.
const _mergeQueues = new Map();
function _enqueue(key, fn) {
  const prev = _mergeQueues.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  _mergeQueues.set(key, next.catch(() => {}));
  return next;
}

/**
 * Merge `branch` into `defaultBranch` inside projectDir (the shared main
 * worktree — never a session worktree). On conflict, aborts immediately so
 * the shared root is never left mid-conflict for other sessions/merges.
 */
function mergeBranch({ projectDir, defaultBranch, branch }) {
  return _enqueue(path.resolve(projectDir), async () => {
    // Only abort a merge this call started. A user's unfinished merge may contain
    // hours of manual conflict resolution that `merge --abort` would discard when
    // git refuses our new merge below.
    if (_gitOk(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], projectDir)) {
      return { ok: false, conflict: true, message: 'A merge is already in progress in the project. Finish or abort it before merging this worktree.' };
    }
    const current = _git(['rev-parse', '--abbrev-ref', 'HEAD'], projectDir);
    if (current !== defaultBranch) _git(['checkout', defaultBranch], projectDir);
    try {
      // A --no-ff merge writes a merge COMMIT, so it needs an author just as much.
      _git([..._identityArgs(projectDir), 'merge', '--no-ff', '--no-edit', branch], projectDir);
      return { ok: true };
    } catch (e) {
      try { _git(['merge', '--abort'], projectDir); } catch { /* nothing to abort */ }
      return { ok: false, conflict: true, message: e.stderr || e.message };
    }
  });
}

// ─── The merge review (release 9.0.0, track R) ────────────────────────────────────────────────────────────
// Read-only: `diff` and `merge-tree` look at commits, never at a worktree or the index, so nothing here can
// leave the shared project root mid-anything. A branch name is never an option (a leading `-` is refused) and the
// trailing `--` keeps it from being read as a path.
const REVIEW_MAX_BYTES = 2 * 1024 * 1024;

function _refOk(name) { return typeof name === 'string' && name.length > 0 && name.length <= 250 && !name.startsWith('-') && !/[\s\0]/.test(name); }

function reviewDiff({ projectDir, defaultBranch, branch, maxBytes = REVIEW_MAX_BYTES }) {
  if (!_refOk(defaultBranch) || !_refOk(branch)) throw new Error('invalid branch name');
  for (const ref of [defaultBranch, branch]) {
    if (!_gitOk(['rev-parse', '--verify', '--quiet', ref + '^{commit}'], projectDir)) throw new Error(`branch "${ref}" does not exist in the project`);
  }
  const range = `${defaultBranch}...${branch}`;
  const base = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
  const numstat = _gitRun([...base, '--numstat', '-z', range, '--'], projectDir, { maxBuffer: 8 * 1024 * 1024 });
  let patch = '', patchCut = false;
  try {
    patch = _gitRun([...base, '-U3', range, '--'], projectDir, { maxBuffer: maxBytes });
  } catch (e) {
    // Past the cap node kills git and hands back what it had: cut at a line end and say so.
    if (e && e.code === 'ENOBUFS' && typeof e.stdout === 'string') {
      patch = e.stdout.slice(0, Math.max(0, e.stdout.lastIndexOf('\n') + 1));
      patchCut = true;
    } else throw e;
  }
  return buildReview({ numstat, patch, patchCut });
}

let _mergeTreeOk = null;                              // git >= 2.38, asked once per process
function _gitHasMergeTree() {
  if (_mergeTreeOk === null) {
    try { _mergeTreeOk = supportsMergeTree(parseGitVersion(_gitRun(['--version'], process.cwd()))); } catch { _mergeTreeOk = false; }
  }
  return _mergeTreeOk;
}
function _resetMergeTreeCache() { _mergeTreeOk = null; }

/** Would merging `branch` into `defaultBranch` conflict? `{ state: 'clean' | 'conflict' | 'unknown', … }`.
 *  Only a clean exit says clean: an old git, an error or a timeout is `unknown`, and Merge then behaves as it always did. */
function mergeCheck({ projectDir, defaultBranch, branch }) {
  if (!_refOk(defaultBranch) || !_refOk(branch)) return { state: 'unknown', reason: 'invalid branch name' };
  if (!_gitHasMergeTree()) return { state: 'unknown', reason: 'needs git 2.38 or newer' };
  try {
    return classifyMergeTree({ status: 0, stdout: _gitRun(['merge-tree', '--write-tree', '--name-only', '--no-messages', defaultBranch, branch], projectDir) });
  } catch (e) {
    return classifyMergeTree({ status: typeof e.status === 'number' ? e.status : null, stdout: e.stdout, stderr: e.stderr || e.message });
  }
}

module.exports = {
  reviewDiff, mergeCheck, _resetMergeTreeCache, _gitRun,
  gitAvailable, _resetGitAvailableCache, _git, _gitTimeoutFor, _gitSubcommand,
  hasGitRepo, ensureGitInitialized, getDefaultBranch,
  branchNameFor, worktreePath,
  ensureWorktree, removeWorktree, hasUnmergedWork, pruneOrphanWorktrees,
  getStatus, commitAll, mergeBranch, syncWorktreeToDefault,
};
