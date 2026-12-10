'use strict';
/**
 * The merge review (release 9.0.0, track R): `git diff` and `git merge-tree` output turned into what
 * the review dialog draws. Pure — no git, no fs — so every rule is tested on literal text;
 * worktree-manager.js is what runs git.
 *
 * Three rules this module exists to keep:
 *  - A cap is ANNOUNCED. A branch can add a 50 000-line file; the dialog gets a bounded answer that says what
 *    it left out, never a quietly shortened one (the totals always count everything).
 *  - "Could not check" is not "no conflicts". classifyMergeTree has three outcomes and the third, `unknown`,
 *    is what an old git, a missing ref or any unexpected exit code answers. Only exit 0 is `clean`.
 *  - A line of a file is data. Rows carry text for the page to put in with textContent; nothing here builds markup.
 */

const LIMITS = Object.freeze({
  files: 300,          // files listed with their patch
  rowsPerFile: 400,    // rows kept for one file (then a `more` row says how many were left out)
  rowsTotal: 3000,     // rows across the whole review
  line: 2000,          // characters of one line (a minified bundle is one line)
  head: 200,           // characters of a hunk header
  conflictFiles: 50,   // conflicted paths named
});

// `git diff --numstat -z --no-renames`: "<add>\t<del>\t<path>\0" per file; a binary file is "-\t-".
function parseNumstat(out) {
  const files = [];
  for (const rec of String(out == null ? '' : out).split('\0')) {
    if (!rec) continue;
    const m = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(rec);
    if (!m) continue;
    const binary = m[1] === '-' && m[2] === '-';
    files.push({ path: m[3], add: binary ? 0 : Number(m[1]), del: binary ? 0 : Number(m[2]), binary });
  }
  return files;
}

function _cutLine(s) {
  s = String(s).replace(/\r$/, '');
  if (s.length <= LIMITS.line) return s;
  let kept = s.slice(0, LIMITS.line);
  const last = kept.charCodeAt(kept.length - 1);
  if (last >= 0xD800 && last <= 0xDBFF) kept = kept.slice(0, -1);      // never end on half a surrogate pair
  return kept + '…';
}

/**
 * The unified diff, as one section per file in the order git printed them, each `{ status, binary, hunks }`.
 * `status` comes from the header lines before the first hunk. Rows are `{ k: '+' | '-' | ' ', t }` plus, when a
 * file hit its cap, one `{ k: 'more', n }` at the end of its last hunk.
 * `budget` is shared between the sections: `{ rows }` left in total, so the cap applies to the review, not per file.
 */
function parseUnifiedDiff(text, budget) {
  const b = budget || { rows: LIMITS.rowsTotal };
  const sections = [];
  let cur = null, hunk = null;
  const closeSection = () => {
    if (cur && cur.more > 0 && cur.hunks.length) cur.hunks[cur.hunks.length - 1].rows.push({ k: 'more', n: cur.more });
  };
  for (const line of String(text == null ? '' : text).split('\n')) {
    // Content lines always start with ' ', '+', '-' or '\', so an unprefixed "diff --git " is always a header.
    if (line.startsWith('diff --git ')) {
      closeSection();
      cur = { status: 'modified', binary: false, hunks: [], rows: 0, more: 0 };
      sections.push(cur);
      hunk = null;
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('@@')) {
      hunk = { head: line.length > LIMITS.head ? line.slice(0, LIMITS.head) + '…' : line, rows: [] };
      cur.hunks.push(hunk);
      continue;
    }
    if (!hunk) {                                           // still in the file's header
      if (line.startsWith('new file mode')) cur.status = 'added';
      else if (line.startsWith('deleted file mode')) cur.status = 'deleted';
      else if ((line.startsWith('old mode') || line.startsWith('new mode')) && cur.status === 'modified') cur.status = 'mode';
      else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) cur.binary = true;
      continue;
    }
    const c = line.charAt(0);
    if (c !== '+' && c !== '-' && c !== ' ') continue;     // `\ No newline at end of file`, the trailing empty element
    if (cur.rows >= LIMITS.rowsPerFile || b.rows <= 0) { cur.more++; if (b.rows <= 0) b.exhausted = true; continue; }
    cur.rows++; b.rows--;
    hunk.rows.push({ k: c, t: _cutLine(line.slice(1)) });
  }
  closeSection();
  return sections;
}

/**
 * The whole review from the two git outputs. `patchCut` says the unified diff was cut at a byte cap, so a file
 * that has no section (or whose last section may be incomplete) is reported as such instead of as unchanged.
 */
function buildReview({ numstat, patch, patchCut }) {
  const stats = parseNumstat(numstat);
  const budget = { rows: LIMITS.rowsTotal };
  const sections = parseUnifiedDiff(patch, budget);
  const totals = { files: stats.length, add: 0, del: 0, binary: 0 };
  const files = [];
  stats.forEach((s, i) => {
    totals.add += s.add; totals.del += s.del; if (s.binary) totals.binary++;
    if (i >= LIMITS.files) return;
    const sec = sections[i];
    const f = { path: s.path, status: sec ? sec.status : 'modified', add: s.add, del: s.del, binary: s.binary || !!(sec && sec.binary), hunks: sec ? sec.hunks : null };
    if (!sec && !f.binary) f.omitted = true;                              // no patch for it: capped, or the text stopped first
    if (patchCut && i === sections.length - 1) f.cut = true;              // the last section may be incomplete
    if (f.binary) f.hunks = [];
    files.push(f);
  });
  return {
    files,
    totals,
    truncated: {
      bytes: !!patchCut,
      rows: !!budget.exhausted || files.some(f => f.hunks && f.hunks.some(h => h.rows.some(r => r.k === 'more'))),
      files: Math.max(0, stats.length - files.length),
    },
  };
}

// "git version 2.54.0 (Apple Git-157)" -> [2, 54, 0]; null when it does not look like that.
function parseGitVersion(text) {
  const m = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(String(text == null ? '' : text));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : null;
}
// `git merge-tree --write-tree` (a real merge without touching a worktree) arrived in 2.38.
function supportsMergeTree(version) {
  if (!Array.isArray(version)) return false;
  return version[0] > 2 || (version[0] === 2 && version[1] >= 38);
}

/**
 * The verdict of `git merge-tree --write-tree --name-only --no-messages <default> <branch>`.
 * Exit 0 is a clean merge, exit 1 is conflicts (stdout: the tree id, then the conflicted paths up to a blank line),
 * ANYTHING else — an old git, a missing ref, a killed process, no exit code at all — is `unknown`.
 */
function classifyMergeTree({ status, stdout, stderr }) {
  if (status === 0) return { state: 'clean' };
  if (status === 1) {
    const all = String(stdout == null ? '' : stdout).split('\n');
    all.shift();                                                           // the tree id
    const names = [];
    for (const l of all) { if (l === '') break; if (!names.includes(l)) names.push(l); }
    return { state: 'conflict', files: names.slice(0, LIMITS.conflictFiles), more: Math.max(0, names.length - LIMITS.conflictFiles) };
  }
  const line = String(stderr == null ? '' : stderr).split('\n').map(s => s.trim()).find(Boolean) || '';
  return { state: 'unknown', reason: (line || (status == null ? 'git did not run' : 'git exited with ' + status)).slice(0, 200) };
}

module.exports = { LIMITS, parseNumstat, parseUnifiedDiff, buildReview, parseGitVersion, supportsMergeTree, classifyMergeTree };
