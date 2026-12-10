// `npm run release` pushes a commit and a tag; the tag builds Windows/Linux, publishes a GitHub
// Release and, through the updater, reaches every installed copy. This pins the refusals that stand
// between a mistake and that, and the release page's notes.
//
// Four layers, because each catches what the others cannot:
//  1. the pure rules (scripts/release-guards.js), one refusal at a time;
//  2. the CHANGELOG section reader (scripts/changelog-section.js) on the real CHANGELOG.md;
//  3. the workflow step that builds the notes, EXECUTED in bash against a scratch repository — it
//     is the one piece of CI that cannot be run any other way before a tag exists;
//  4. the real script, `scripts/release.js`, run in a scratch repository with a bare `origin`:
//     the refusals change nothing (same HEAD, same package.json, no tag anywhere), and a clean
//     release leaves the commit and the tag on origin.
//
// Run: node test/release-guards.test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

let pass = 0, fail = 0;
function check(label, fn) {
  try { fn(); pass++; console.log(`  ok   ${label}`); }
  catch (e) { fail++; console.error(`  FAIL ${label} — ${e.message}`); }
}

const ROOT = path.join(__dirname, '..');
const G = require('../scripts/release-guards.js');
const S = require('../scripts/changelog-section.js');

// ── 1. the rules ─────────────────────────────────────────────────────────────
console.log('\nrules (scripts/release-guards.js):');
const OK = {
  version: '9.1.0', current: '9.0.0', branch: 'main', dirty: [], ahead: 0, behind: 0,
  localTag: false, remoteTag: false,
  changelog: '# Changelog\n\n## 9.1.0\n\nnotes\n',
  readmes: { 'README.md': '> **v9.1.0** — x', 'README_UA.md': '> **v9.1.0** — x', 'README_RU.md': '> **v9.1.0** — x' },
};
const P = (over) => G.releaseProblems({ ...OK, ...over });

check('semver: only a strictly higher x.y.z is greater', () => {
  assert.strictEqual(G.semverGreater('9.0.1', '9.0.0'), true);
  assert.strictEqual(G.semverGreater('9.10.0', '9.9.9'), true, 'numeric, not lexical');
  assert.strictEqual(G.semverGreater('9.0.0', '9.0.0'), false);
  assert.strictEqual(G.semverGreater('8.9.9', '9.0.0'), false);
  assert.strictEqual(G.semverGreater('9.0.0-rc1', '8.0.0'), false, 'a pre-release is not an x.y.z');
  assert.strictEqual(G.semverGreater('', '1.0.0'), false);
});
check('a release that satisfies every rule has no problems', () => assert.deepStrictEqual(P({}), []));
check('not on main → refused, and the reason names why it matters', () => {
  const p = P({ branch: 'feat/x' });
  assert.strictEqual(p.length, 1);
  assert.ok(/feat\/x/.test(p[0]) && /not on main/.test(p[0]), p[0]);
});
check('a detached HEAD ("") is refused as "no branch", not read as main', () => {
  const p = P({ branch: '' });
  assert.ok(p.length === 1 && /no branch/.test(p[0]), p.join('|'));
});
check('a version that is not higher than HEAD\'s is refused', () => {
  assert.ok(P({ version: '9.0.0' }).some((x) => /not higher/.test(x)));
  assert.ok(P({ version: '8.0.0' }).some((x) => /not higher/.test(x)));
  assert.ok(P({ version: 'nine' }).some((x) => /not a version/.test(x)));
});
check('the working tree: only the two version files, modified, are tolerated', () => {
  assert.deepStrictEqual(P({ dirty: [' M package.json', 'M  package-lock.json'] }), [], 'an aborted earlier run leaves exactly this');
  for (const bad of [' M server.js', '?? notes.txt', '?? sub/package.json', ' M sub/package.json', 'A  package.json', ' D package.json', 'UU package.json']) {
    const p = P({ dirty: [bad] });
    assert.ok(p.length === 1 && p[0].includes(bad), `${JSON.stringify(bad)} → ${p.join('|')}`);
  }
});
check('ahead of origin/main → refused (the release push would publish those commits unreviewed)', () => {
  const p = P({ ahead: 2 });
  assert.ok(p.length === 1 && /2 commit/.test(p[0]) && /push them/.test(p[0]), p.join('|'));
});
check('behind origin/main → refused', () => {
  const p = P({ behind: 3 });
  assert.ok(p.length === 1 && /3 commit/.test(p[0]) && /pull first/.test(p[0]), p.join('|'));
});
check('"could not compare" is a refusal, never "level"', () => {
  assert.ok(P({ ahead: null, behind: null }).some((x) => /could not compare/.test(x)));
  assert.ok(P({ ahead: 0, behind: null }).some((x) => /could not compare/.test(x)));
});
check('a tag that exists here or on origin is refused; one that could not be asked about is refused', () => {
  assert.ok(P({ localTag: true }).some((x) => /already exists locally/.test(x)));
  assert.ok(P({ remoteTag: true }).some((x) => /already exists on origin/.test(x)));
  assert.ok(P({ remoteTag: null }).some((x) => /could not ask origin/.test(x)));
});
check('the release notes: the CHANGELOG section and each README banner, named', () => {
  assert.ok(P({ changelog: '# Changelog\n\n## 9.0.0\n' }).some((x) => /CHANGELOG\.md has no "## 9\.1\.0"/.test(x)));
  const p = P({ readmes: { ...OK.readmes, 'README_UA.md': '> **v9.0.0** — old' } });
  assert.ok(p.length === 1 && /README_UA\.md/.test(p[0]), p.join('|'));
  // 9.1 is not 9.10, and a similar number in prose is not the banner
  assert.ok(P({ changelog: '## 9.10.0\n' }).some((x) => /CHANGELOG/.test(x)), '9.1.0 must not match 9.10.0');
  assert.ok(P({ readmes: { ...OK.readmes, 'README.md': 'see v9.1.0 in the text' } }).some((x) => /README\.md/.test(x)), 'prose is not a banner');
});
check('skipNotes skips ONLY the notes', () => {
  assert.deepStrictEqual(P({ changelog: '', readmes: {}, skipNotes: true }), []);
  assert.ok(P({ changelog: '', readmes: {}, skipNotes: true, branch: 'x' }).length === 1, 'the branch rule still applies');
});
check('every problem is reported together, not one at a time', () => {
  const p = P({ branch: 'x', dirty: ['?? a'], behind: 1, localTag: true, changelog: '' });
  assert.ok(p.length >= 5, p.join('|'));
});
check('the heading forms the project uses are all recognised', () => {
  assert.strictEqual(G.changelogHasSection('## 9.0.0\n', '9.0.0'), true);
  assert.strictEqual(G.changelogHasSection('## [9.0.0] - 2026-12-10\n', '9.0.0'), true);
  assert.strictEqual(G.changelogHasSection('## 9.0.0 — The big one\n', '9.0.0'), true);
  assert.strictEqual(G.changelogHasSection('### 9.0.0\n', '9.0.0'), false, 'level 3 is not a release heading');
});

// ── 2. the section reader ────────────────────────────────────────────────────
console.log('\nCHANGELOG section (scripts/changelog-section.js):');
const CHANGELOG = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
const CURRENT = require('../package.json').version;
// The notes for the NEXT release are committed BEFORE `npm run release` bumps package.json (the script
// refuses without them), so for a while the newest CHANGELOG section is ahead of package.json. The check
// that holds in both states: the top section is not older than the package, and every README's banner
// names exactly that section. (The first version asked for a banner for package.json's own version and
// failed the moment the next release's notes were committed.)
check('the real CHANGELOG: its newest section is not behind package.json, and the three READMEs\' banners name it', () => {
  const top = (/^##\s+\[?(\d+\.\d+\.\d+)\]?(?:\s|$)/m.exec(CHANGELOG) || [])[1];
  assert.ok(top, 'no "## x.y.z" heading in CHANGELOG.md');
  assert.ok(top === CURRENT || G.semverGreater(top, CURRENT), `the newest section is ${top}, behind package.json ${CURRENT}`);
  assert.ok(G.changelogHasSection(CHANGELOG, top));
  for (const f of ['README.md', 'README_UA.md', 'README_RU.md']) {
    assert.ok(G.bannerPresent(fs.readFileSync(path.join(ROOT, f), 'utf8'), top), `${f} has no banner for ${top}`);
  }
});
check('a section ends at the next level-2 heading and the heading line itself is dropped', () => {
  const t = '# C\n\n## 2.0.0\n\n### New\n\ntwo\n\n## 1.0.0\n\none\n';
  assert.strictEqual(S.changelogSection(t, '2.0.0'), '### New\n\ntwo');
  assert.strictEqual(S.changelogSection(t, '1.0.0'), 'one', 'the last section runs to the end');
  assert.strictEqual(S.changelogSection(t, '3.0.0'), '', 'absent → empty, which makes the workflow fall back to the commit list');
  assert.strictEqual(S.changelogSection('', '1.0.0'), '');
  assert.strictEqual(S.changelogSection(undefined, '1.0.0'), '');
});
check('a "## " inside a fenced code block is not a heading', () => {
  const t = '## 2.0.0\n\nrun:\n\n```\n## not a heading\n```\n\nafter\n\n## 1.0.0\nold\n';
  const s = S.changelogSection(t, '2.0.0');
  assert.ok(s.includes('## not a heading') && s.includes('after') && !s.includes('old'), s);
});
check('9.0.0 on the real file: its own text, none of 8.1.0\'s', () => {
  const s = S.changelogSection(CHANGELOG, '9.0.0');
  assert.ok(s.startsWith('### The chat shows the whole turn'), s.slice(0, 80));
  assert.ok(!/^## /m.test(s), 'a level-2 heading leaked into the section');
  const old = S.changelogSection(CHANGELOG, '8.1.0');
  assert.ok(old.length > 100 && !old.includes('The chat shows the whole turn'));
});
check('the body is capped below GitHub\'s limit and says so', () => {
  const long = '## 1.0.0\n\n' + 'word '.repeat(40000) + '\n\n## 0.9.0\n';
  const s = S.changelogSection(long, '1.0.0');
  assert.ok(s.length <= S.MAX_CHARS + 60, String(s.length));
  assert.ok(s.endsWith('(the rest is in CHANGELOG.md)'));
  assert.ok(S.MAX_CHARS < 125000, 'GitHub refuses a release body over 125 000 characters');
});
check('the command line: a version with or without "v"; absent → no output; no argument → usage', () => {
  const run = (...a) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'changelog-section.js'), ...a], { encoding: 'utf8' });
  assert.strictEqual(run('9.0.0').stdout.trim(), S.changelogSection(CHANGELOG, '9.0.0'));
  assert.strictEqual(run('v9.0.0').stdout.trim(), S.changelogSection(CHANGELOG, '9.0.0'));
  assert.strictEqual(run('99.99.99').stdout, '');
  assert.strictEqual(run().status, 2);
});

// ── 3. the workflow step, executed ───────────────────────────────────────────
console.log('\nrelease notes step (.github/workflows/release.yml), run in bash:');
const WF = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
const stepBlock = (() => {
  const i = WF.indexOf('- name: Generate changelog');
  const run = WF.indexOf('run: |\n', i);
  const end = WF.indexOf('\n      - name:', run);
  return WF.slice(run + 'run: |\n'.length, end).split('\n').map((l) => l.replace(/^ {10}/, '')).join('\n');
})();
const hasBash = spawnSync('bash', ['--version']).status === 0;

// GitHub's own reading of a multi-line output: `name<<DELIM` … `DELIM`.
function readOutput(text, name) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.startsWith(`${name}<<`));
  if (start < 0) return null;
  const delim = lines[start].slice(name.length + 2);
  const end = lines.indexOf(delim, start + 1);
  if (end < 0) return null;
  return lines.slice(start + 1, end).join('\n');
}
function runStep(cwd, version) {
  const out = path.join(cwd, 'gh-output.txt');
  fs.writeFileSync(out, '');
  const r = spawnSync('bash', ['-e', '-c', stepBlock], { cwd, encoding: 'utf8', env: { ...process.env, VERSION: version, GITHUB_OUTPUT: out } });
  return { r, text: fs.readFileSync(out, 'utf8') };
}
function scratchRepo(changelog) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-notes-'));
  fs.mkdirSync(path.join(d, 'scripts'));
  fs.copyFileSync(path.join(ROOT, 'scripts', 'changelog-section.js'), path.join(d, 'scripts', 'changelog-section.js'));
  fs.writeFileSync(path.join(d, 'CHANGELOG.md'), changelog);
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const g = (...a) => spawnSync('git', a, { cwd: d, env, encoding: 'utf8' });
  g('init', '-q'); g('add', '-A'); g('commit', '-q', '-m', 'first');
  g('tag', 'v1.0.0'); fs.writeFileSync(path.join(d, 'x'), '1'); g('add', '-A'); g('commit', '-q', '-m', 'a fix since 1.0.0');
  return d;
}
if (!hasBash) console.log('  (bash not available — skipped)');
else {
  check('the step is found and takes the version from the environment, not from an expression', () => {
    assert.ok(stepBlock.includes('changelog-section.js') && stepBlock.length > 200, 'could not read the step');
    assert.ok(!/\$\{\{/.test(stepBlock), 'a ${{ }} expression inside the script is shell injection by tag name');
  });
  check('a version with a CHANGELOG section: the output is that section', () => {
    const d = scratchRepo('# C\n\n## 1.1.0\n\n### What changed\n\nthe notes\n\n## 1.0.0\n\nold\n');
    const { r, text } = runStep(d, 'v1.1.0');
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(readOutput(text, 'CHANGELOG'), '### What changed\n\nthe notes');
  });
  check('a line that says EOF inside the notes cannot end the output early', () => {
    const d = scratchRepo('## 1.1.0\n\nbefore\nEOF\nCCS_NOTES_\nafter\n\n## 1.0.0\n');
    const { r, text } = runStep(d, 'v1.1.0');
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(readOutput(text, 'CHANGELOG'), 'before\nEOF\nCCS_NOTES_\nafter');
  });
  check('no section for the version: the commit subjects since the previous tag, as before', () => {
    const d = scratchRepo('## 1.0.0\n\nold\n');
    const { r, text } = runStep(d, 'v1.0.1');
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(readOutput(text, 'CHANGELOG'), '- a fix since 1.0.0');
  });
  check('the previous tag is found by exact name: a tag that merely CONTAINS the released one (v1.0.1-rc1) is a candidate, not the release itself', () => {
    const d = scratchRepo('## 1.0.0\n');
    const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
    const g = (...a) => spawnSync('git', a, { cwd: d, env });
    g('tag', 'v1.0.1-rc1');                                         // on "a fix since 1.0.0"
    fs.writeFileSync(path.join(d, 'y'), '2'); g('add', '-A'); g('commit', '-q', '-m', 'after the rc');
    g('tag', 'v1.0.1');                                             // the tag being released
    const { r, text } = runStep(d, 'v1.0.1');
    assert.strictEqual(r.status, 0, r.stderr);
    // the newest tag that is not EXACTLY v1.0.1 is the rc, so only what came after it is listed;
    // a substring match would drop the rc too and list "a fix since 1.0.0" as well
    assert.strictEqual(readOutput(text, 'CHANGELOG'), '- after the rc');
  });
}
check('the Create step still builds the page from that output (and still tolerates an existing release)', () => {
  assert.ok(/\$\{process\.env\.CHANGELOG\}/.test(WF), 'the release body no longer uses the notes');
  assert.ok(/already_exists/.test(WF), 'a manually created release must still be skipped, not failed');
});

// ── 4. the real script, in a scratch repository ──────────────────────────────
console.log('\nscripts/release.js, run against a scratch repository with its own origin:');
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_TERMINAL_PROMPT: '0' };
const gitIn = (cwd, ...a) => spawnSync('git', a, { cwd, env: GIT_ENV, encoding: 'utf8' });
const BANNERS = (v) => `# R\n\n> **v${v}** — notes\n`;

function scratchRelease({ notesFor = '1.0.1' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-rel-'));
  const origin = path.join(tmp, 'origin.git'), work = path.join(tmp, 'work');
  spawnSync('git', ['init', '-q', '--bare', origin], { env: GIT_ENV });
  spawnSync('git', ['--git-dir', origin, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { env: GIT_ENV });
  fs.mkdirSync(path.join(work, 'scripts'), { recursive: true });
  for (const f of ['release.js', 'release-guards.js']) fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(work, 'scripts', f));
  fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }, null, 2) + '\n');
  fs.writeFileSync(path.join(work, 'package-lock.json'), JSON.stringify({ name: 'x', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'x', version: '1.0.0' } } }, null, 2) + '\n');
  fs.writeFileSync(path.join(work, 'CHANGELOG.md'), `# Changelog\n\n## ${notesFor}\n\nnotes\n\n## 1.0.0\n\nfirst\n`);
  for (const f of ['README.md', 'README_UA.md', 'README_RU.md']) fs.writeFileSync(path.join(work, f), BANNERS(notesFor));
  gitIn(work, 'init', '-q'); gitIn(work, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  gitIn(work, 'add', '-A'); gitIn(work, 'commit', '-q', '-m', 'initial');
  gitIn(work, 'remote', 'add', 'origin', origin); gitIn(work, 'push', '-q', '-u', 'origin', 'main');
  return { tmp, origin, work };
}
const release = (work, ...a) => spawnSync(process.execPath, [path.join(work, 'scripts', 'release.js'), ...a], { cwd: work, env: GIT_ENV, encoding: 'utf8' });
const head = (w) => gitIn(w, 'rev-parse', 'HEAD').stdout.trim();
const pkgVersion = (w) => JSON.parse(fs.readFileSync(path.join(w, 'package.json'), 'utf8')).version;
const remoteTags = (origin) => spawnSync('git', ['--git-dir', origin, 'tag', '-l'], { encoding: 'utf8' }).stdout.trim();
// A refusal must change NOTHING: same commit, same version files, no tag here or on origin.
function assertUntouched(s, before) {
  assert.strictEqual(head(s.work), before.head, 'HEAD moved');
  assert.strictEqual(pkgVersion(s.work), before.ver, 'package.json was rewritten');
  assert.strictEqual(remoteTags(s.origin), '', 'a tag reached origin');
  assert.strictEqual(gitIn(s.work, 'tag', '-l').stdout.trim(), '', 'a tag was created locally');
}
const snap = (s) => ({ head: head(s.work), ver: pkgVersion(s.work) });

check('a clean release on main: version files bumped, the commit and the tag are on origin', () => {
  const s = scratchRelease();
  const r = release(s.work, '1.0.1');
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.strictEqual(pkgVersion(s.work), '1.0.1');
  const lock = JSON.parse(fs.readFileSync(path.join(s.work, 'package-lock.json'), 'utf8'));
  assert.deepStrictEqual([lock.version, lock.packages[''].version], ['1.0.1', '1.0.1'], 'the lockfile keeps its two copies in step');
  assert.strictEqual(remoteTags(s.origin), 'v1.0.1');
  const originMain = spawnSync('git', ['--git-dir', s.origin, 'log', '-1', '--format=%s', 'main'], { encoding: 'utf8' }).stdout.trim();
  assert.strictEqual(originMain, 'chore: release v1.0.1');
  assert.strictEqual(spawnSync('git', ['--git-dir', s.origin, 'rev-parse', 'v1.0.1^{commit}'], { encoding: 'utf8' }).stdout.trim(), head(s.work), 'the tag names the pushed commit');
  assert.strictEqual(gitIn(s.work, 'status', '--porcelain').stdout.trim(), '');
});
check('"patch" bumps from the committed version', () => {
  const s = scratchRelease();
  const r = release(s.work, 'patch');
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.strictEqual(remoteTags(s.origin), 'v1.0.1');
});
check('on a feature branch → refused, nothing changed (the old script tagged a commit that was never on main)', () => {
  const s = scratchRelease(); gitIn(s.work, 'checkout', '-q', '-b', 'feat/x');
  fs.writeFileSync(path.join(s.work, 'f'), '1'); gitIn(s.work, 'add', '-A'); gitIn(s.work, 'commit', '-q', '-m', 'feature');
  const before = snap(s);
  const r = release(s.work, '1.0.1');
  assert.strictEqual(r.status, 1);
  assert.ok(/not on main/.test(r.stderr) && /Nothing was changed/.test(r.stderr), r.stderr);
  assertUntouched(s, before);
});
check('a detached HEAD → refused', () => {
  const s = scratchRelease(); gitIn(s.work, 'checkout', '-q', '--detach');
  const before = snap(s); const r = release(s.work, '1.0.1');
  assert.strictEqual(r.status, 1); assert.ok(/no branch/.test(r.stderr), r.stderr); assertUntouched(s, before);
});
check('an untracked file → refused, and it is named', () => {
  const s = scratchRelease(); fs.writeFileSync(path.join(s.work, 'junk.txt'), 'x');
  const before = snap(s); const r = release(s.work, '1.0.1');
  assert.strictEqual(r.status, 1); assert.ok(/\?\? junk\.txt/.test(r.stderr), r.stderr); assertUntouched(s, before);
});
check('a modified tracked file → refused', () => {
  const s = scratchRelease(); fs.appendFileSync(path.join(s.work, 'README.md'), 'edit\n');
  const before = snap(s); const r = release(s.work, '1.0.1');
  assert.strictEqual(r.status, 1); assert.ok(/ M README\.md/.test(r.stderr), r.stderr); assertUntouched(s, before);
});
check('a local commit origin does not have → refused', () => {
  const s = scratchRelease(); fs.writeFileSync(path.join(s.work, 'f'), '1'); gitIn(s.work, 'add', '-A'); gitIn(s.work, 'commit', '-q', '-m', 'unpushed');
  const before = snap(s); const r = release(s.work, '1.0.1');
  assert.strictEqual(r.status, 1); assert.ok(/1 commit\(s\) origin\/main does not/.test(r.stderr), r.stderr); assertUntouched(s, before);
});
check('origin has a commit this checkout does not → refused (the script fetches first, so it knows)', () => {
  const s = scratchRelease();
  const other = path.join(s.tmp, 'other'); spawnSync('git', ['clone', '-q', s.origin, other], { env: GIT_ENV });
  fs.writeFileSync(path.join(other, 'f'), '1'); gitIn(other, 'add', '-A'); gitIn(other, 'commit', '-q', '-m', 'someone else'); gitIn(other, 'push', '-q', 'origin', 'main');
  const before = snap(s); const r = release(s.work, '1.0.1');
  assert.strictEqual(r.status, 1); assert.ok(/pull first/.test(r.stderr), r.stderr); assertUntouched(s, before);
});
check('a tag already on origin → refused', () => {
  const s = scratchRelease();
  gitIn(s.work, 'tag', 'v1.0.1'); gitIn(s.work, 'push', '-q', 'origin', 'v1.0.1'); gitIn(s.work, 'tag', '-d', 'v1.0.1');
  const r = release(s.work, '1.0.1');
  assert.strictEqual(r.status, 1); assert.ok(/already exists on origin/.test(r.stderr), r.stderr);
  assert.strictEqual(pkgVersion(s.work), '1.0.0'); assert.strictEqual(remoteTags(s.origin), 'v1.0.1', 'origin\'s tag is untouched');
});
check('the version already released, or lower → refused', () => {
  const s = scratchRelease(); const before = snap(s);
  for (const v of ['1.0.0', '0.9.0']) { const r = release(s.work, v); assert.strictEqual(r.status, 1, v); assert.ok(/not higher/.test(r.stderr), r.stderr); }
  assertUntouched(s, before);
});
check('not a version → refused before any git call matters', () => {
  const s = scratchRelease(); const r = release(s.work, 'banana');
  assert.strictEqual(r.status, 1); assert.ok(/Invalid version/.test(r.stderr), r.stderr);
});
check('no CHANGELOG section and no README banners → ONE refusal listing all four, nothing changed', () => {
  const s = scratchRelease(); const before = snap(s);
  const r = release(s.work, '1.0.2');
  assert.strictEqual(r.status, 1);
  const bullets = (r.stderr.match(/^  • /gm) || []).length;
  assert.strictEqual(bullets, 4, r.stderr);
  assert.ok(/CHANGELOG\.md/.test(r.stderr) && /README\.md/.test(r.stderr) && /README_UA\.md/.test(r.stderr) && /README_RU\.md/.test(r.stderr), r.stderr);
  assertUntouched(s, before);
});
check('--skip-notes-check releases without them (and says it skipped)', () => {
  const s = scratchRelease(); const r = release(s.work, '1.0.2', '--skip-notes-check');
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.ok(/notes check SKIPPED/.test(r.stdout));
  assert.strictEqual(remoteTags(s.origin), 'v1.0.2');
});
check('a run that stopped after the bump can be repeated: "patch" starts from HEAD\'s version, not the working tree\'s', () => {
  const s = scratchRelease();
  const p = JSON.parse(fs.readFileSync(path.join(s.work, 'package.json'), 'utf8')); p.version = '1.0.1';
  fs.writeFileSync(path.join(s.work, 'package.json'), JSON.stringify(p, null, 2) + '\n');
  const r = release(s.work, 'patch');
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.strictEqual(remoteTags(s.origin), 'v1.0.1', 'must be 1.0.1, not a second bump to 1.0.2');
});

// ── the script's own order ───────────────────────────────────────────────────
console.log('\nscript order:');
const REL = fs.readFileSync(path.join(ROOT, 'scripts', 'release.js'), 'utf8');
const RCODE = REL.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*\*)/.test(l)).join('\n');
check('every refusal comes before the first write, the commit and the push', () => {
  const refuse = RCODE.indexOf('process.exit(1);\n}\nconsole.log(\'  ✓ on main');
  const write = RCODE.indexOf('fs.writeFileSync(PKG');
  const commit = RCODE.indexOf('git commit');
  const push = RCODE.indexOf('git push origin main');
  assert.ok(refuse > 0 && write > refuse && commit > write && push > commit, [refuse, write, commit, push].join(' '));
});
check('git failures are not swallowed: no empty catch around the guards', () => {
  assert.ok(!/catch \{\}/.test(RCODE), 'an empty catch is back in release.js');
});
check('the push is of main only, after the tag exists locally, and the tag is pushed last', () => {
  assert.ok(RCODE.indexOf('git tag ${tag}') < RCODE.indexOf('git push origin main') && RCODE.indexOf('git push origin main') < RCODE.indexOf('git push origin ${tag}'));
});

console.log(`\nrelease-guards: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
