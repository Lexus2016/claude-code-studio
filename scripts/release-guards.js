/**
 * scripts/release-guards.js — the refusals of `npm run release`, as pure functions
 *
 * `npm run release` pushes a commit and a tag. The tag starts the Windows/Linux build and
 * the GitHub Release, and the desktop updater then offers it to every installed copy, so
 * none of it can be taken back quietly. Until 9.1.0 the script checked one thing — a clean
 * tree — and `git push origin main` pushed LOCAL main whatever branch was checked out, so a
 * release started on a feature branch tagged a commit that was never on main.
 *
 * Every rule here is a fact the caller reads from git and hands over, so the rules are
 * tested without a repository (test/release-guards.test.js).
 */

'use strict';

function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

// True only when `a` is a higher version than `b`. Anything that is not x.y.z is not higher.
function semverGreater(a, b) {
  const x = parseSemver(a), y = parseSemver(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// `## 9.0.0` or `## [9.0.0]`, optionally followed by a date or a title.
function changelogHasSection(text, version) {
  return new RegExp(`^##\\s+\\[?${esc(version)}\\]?(\\s|$)`, 'm').test(String(text || ''));
}

// The banner line each README carries inside its "Release and upgrade notes" block.
function bannerPresent(text, version) {
  return new RegExp(`^>\\s+\\*\\*v${esc(version)}\\*\\*`, 'm').test(String(text || ''));
}

// What `git status --porcelain` may show on a release: the version files, modified — that is
// what an earlier run that stopped after the bump leaves. Untracked files count (`??`), and so
// does a package.json anywhere else in the tree (the old test was "ends with package.json").
const VERSION_FILES = new Set(['package.json', 'package-lock.json']);
function unexpectedChanges(porcelainLines) {
  return (porcelainLines || []).filter((l) => {
    const status = l.slice(0, 2).trim();
    const file = l.slice(3);
    return !(status === 'M' && VERSION_FILES.has(file));
  });
}

/**
 * @param {object} f   facts read from git and the working tree
 * @param {string} f.version        the version being released
 * @param {string} f.current        the version in package.json AT HEAD (not the working tree: an
 *                                  aborted run may have bumped it already)
 * @param {string} f.branch         the checked-out branch ('' when detached)
 * @param {string[]} f.dirty        `git status --porcelain` lines
 * @param {number|null} f.ahead     commits HEAD has that origin/main does not (null = unknown)
 * @param {number|null} f.behind    commits origin/main has that HEAD does not (null = unknown)
 * @param {boolean} f.localTag      the tag already exists here
 * @param {boolean|null} f.remoteTag the tag already exists on origin (null = could not ask)
 * @param {string} f.changelog      CHANGELOG.md text
 * @param {Object<string,string>} f.readmes  file name → text, the three README files
 * @param {boolean} [f.skipNotes]   the release notes are checked unless the caller opted out
 * @returns {string[]} one human sentence per problem; empty means go
 */
function releaseProblems(f) {
  const out = [];
  const tag = `v${f.version}`;
  if (!parseSemver(f.version)) out.push(`"${f.version}" is not a version (x.y.z)`);
  else if (!semverGreater(f.version, f.current)) out.push(`${f.version} is not higher than the current ${f.current}`);

  if (f.branch !== 'main') out.push(`HEAD is on ${f.branch ? `branch "${f.branch}"` : 'no branch'}, not main — the tag would name a commit that is not on main`);

  const bad = unexpectedChanges(f.dirty);
  if (bad.length) out.push(`the working tree has changes besides the version files:\n${bad.map((l) => `    ${l}`).join('\n')}`);

  if (f.ahead === null || f.behind === null) out.push('could not compare HEAD with origin/main — is origin reachable?');
  else {
    if (f.behind > 0) out.push(`origin/main has ${f.behind} commit(s) HEAD does not — pull first`);
    if (f.ahead > 0) out.push(`HEAD has ${f.ahead} commit(s) origin/main does not — push them and let CI pass before releasing; the release push would publish them unreviewed`);
  }

  if (f.localTag) out.push(`the tag ${tag} already exists locally`);
  if (f.remoteTag === null) out.push(`could not ask origin whether ${tag} exists`);
  else if (f.remoteTag) out.push(`the tag ${tag} already exists on origin`);

  if (!f.skipNotes) {
    if (!changelogHasSection(f.changelog, f.version)) out.push(`CHANGELOG.md has no "## ${f.version}" section — the release page is built from it`);
    for (const [name, text] of Object.entries(f.readmes || {})) {
      if (!bannerPresent(text, f.version)) out.push(`${name} has no "> **v${f.version}** —" banner in its release notes block`);
    }
  }
  return out;
}

module.exports = { parseSemver, semverGreater, changelogHasSection, bannerPresent, unexpectedChanges, releaseProblems };
