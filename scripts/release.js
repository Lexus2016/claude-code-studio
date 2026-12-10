#!/usr/bin/env node
/**
 * scripts/release.js — one-command release
 *
 * Usage:
 *   npm run release 5.19.0
 *   npm run release patch     (5.18.1 → 5.18.2)
 *   npm run release minor     (5.18.1 → 5.19.0)
 *   npm run release major     (5.18.1 → 6.0.0)
 *   npm run release 5.19.0 -- --skip-notes-check     (no CHANGELOG / README check)
 *
 * What it does:
 *   0. Refuses unless every rule in scripts/release-guards.js holds: on main, level with
 *      origin/main, nothing else uncommitted, a higher version, a tag nobody has used, and the
 *      CHANGELOG.md section plus the three README banners already committed. All problems are
 *      printed at once, before anything is changed.
 *   1. Bumps version in package.json and package-lock.json
 *   2. Commits: "chore: release v5.19.0"
 *   3. Tags: v5.19.0
 *   4. Pushes commit + tag → GitHub Actions creates the Release automatically, with the
 *      CHANGELOG.md section of that version as its notes, and builds the Windows/Linux
 *      desktop apps (release-desktop.yml)
 *
 * Before it: commit the CHANGELOG.md section and the `> **vX.Y.Z** —` line of the three READMEs.
 * After it: `npm run release:mac` on the Mac that holds the Developer ID certificate. macOS is
 * never built in CI (docs/electron-desktop/MAC-SIGNING.md). It waits up to 15 minutes for the
 * GitHub Release to exist.
 */

'use strict';

const { execSync, execFileSync } = require('child_process');
const path = require('path');
const fs   = require('fs');
const guards = require('./release-guards');

const ROOT = path.resolve(__dirname, '..');
const PKG  = path.join(ROOT, 'package.json');
const LOCK = path.join(ROOT, 'package-lock.json');
const READMES = ['README.md', 'README_UA.md', 'README_RU.md'];

// ── Helpers ───────────────────────────────────────────────────────────────────

function run(cmd, opts = {}) {
  console.log(`  → ${cmd}`);
  execSync(cmd, { cwd: ROOT, stdio: 'inherit', ...opts });
}

// A git read. Returns null when git fails — the guards turn "unknown" into a refusal; they
// never read it as "fine" (the old check wrapped the whole thing in `catch {}` and went on).
function git(args) {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
  } catch { return null; }
}

function bumpVersion(part, from) {
  const [major, minor, patch] = from.split('.').map(Number);
  if (part === 'major') return `${major + 1}.0.0`;
  if (part === 'minor') return `${major}.${minor + 1}.0`;
  if (part === 'patch') return `${major}.${minor}.${patch + 1}`;
  throw new Error(`Unknown bump type: ${part}`);
}

function readOr(file, fallback = '') {
  try { return fs.readFileSync(path.join(ROOT, file), 'utf8'); } catch { return fallback; }
}

// ── Main ──────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const skipNotes = args.includes('--skip-notes-check');
const arg = args.find((a) => !a.startsWith('--'));

if (!arg) {
  console.error('Usage: npm run release <version|patch|minor|major> [-- --skip-notes-check]');
  console.error('Example: npm run release 5.19.0');
  process.exit(1);
}

// The version to start from is the one COMMITTED, not the working tree's: a run that stopped
// after the bump leaves package.json changed, and "patch" must not bump it twice.
const headPkg = git(['show', 'HEAD:package.json']);
const current = headPkg ? JSON.parse(headPkg).version : JSON.parse(fs.readFileSync(PKG, 'utf8')).version;

let version;
if (['patch', 'minor', 'major'].includes(arg)) {
  version = bumpVersion(arg, current);
} else if (/^\d+\.\d+\.\d+$/.test(arg)) {
  version = arg;
} else {
  console.error(`Invalid version: "${arg}". Use semver (e.g. 5.19.0) or patch/minor/major.`);
  process.exit(1);
}

const tag = `v${version}`;
console.log(`\n🚀 Releasing ${tag} (current: ${current})\n`);

// 0. Every refusal, together, before anything is touched.
git(['fetch', '--quiet', 'origin', 'main']);
const counts = (git(['rev-list', '--left-right', '--count', 'origin/main...HEAD']) || '').trim().split(/\s+/).map(Number);
const lsRemote = git(['ls-remote', '--tags', 'origin', `refs/tags/${tag}`]);
const problems = guards.releaseProblems({
  version,
  current,
  branch: (git(['rev-parse', '--abbrev-ref', 'HEAD']) || '').trim().replace(/^HEAD$/, ''),
  dirty: (git(['status', '--porcelain']) || '').split('\n').filter(Boolean),
  behind: counts.length === 2 && counts.every(Number.isFinite) ? counts[0] : null,
  ahead:  counts.length === 2 && counts.every(Number.isFinite) ? counts[1] : null,
  localTag: !!(git(['tag', '--list', tag]) || '').trim(),
  remoteTag: lsRemote === null ? null : !!lsRemote.trim(),
  changelog: readOr('CHANGELOG.md'),
  readmes: Object.fromEntries(READMES.map((f) => [f, readOr(f)])),
  skipNotes,
});
if (git(['status', '--porcelain']) === null) problems.push('could not read the working tree state (git status failed)');
if (problems.length) {
  console.error('⛔ Not releasing:\n');
  problems.forEach((p) => console.error(`  • ${p}`));
  console.error('\nNothing was changed.');
  process.exit(1);
}
console.log('  ✓ on main, level with origin/main, version and tag free' + (skipNotes ? ', notes check SKIPPED' : ', CHANGELOG section and README banners present'));

// 1. Update package.json, and the lockfile's two copies of the same number — v7.18.1
//    shipped with the lockfile still saying 7.18.0 and needed a follow-up commit.
const pkg = JSON.parse(fs.readFileSync(PKG, 'utf8'));
pkg.version = version;
fs.writeFileSync(PKG, JSON.stringify(pkg, null, 2) + '\n');
console.log(`✓ package.json → ${version}`);
const lock = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
lock.version = version;
if (lock.packages && lock.packages['']) lock.packages[''].version = version;
fs.writeFileSync(LOCK, JSON.stringify(lock, null, 2) + '\n');
console.log(`✓ package-lock.json → ${version}`);

// 2. Commit + tag
run(`git add package.json package-lock.json`);
run(`git commit -m "chore: release ${tag}"`);
run(`git tag ${tag}`);
console.log(`✓ Committed and tagged ${tag}`);

// 3. Push commit + tag
run(`git push origin main`);
run(`git push origin ${tag}`);

console.log(`\n✅ Done! GitHub Actions will create the release automatically.`);
console.log(`   https://github.com/Lexus2016/claude-code-studio/releases/tag/${tag}\n`);
// CI builds Windows/Linux only; macOS needs the Developer ID certificate and the
// notarytool profile from this Mac's keychain (docs/electron-desktop/MAC-SIGNING.md).
console.log(`🍎 macOS is not built by CI. On the Mac with the Developer ID certificate run:`);
console.log(`   npm run release:mac\n`);
