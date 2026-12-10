// The merge review's parsers (release 9.0.0, track R) on literal git output.
//
// What the dialog shows is only as honest as these: a cap that is not announced, a conflict check that reads
// "could not run" as "clean", or a file line that is treated as markup would each make the review lie.
//
// Run: node test/git-review.test.js
'use strict';
const assert = require('assert');
const R = require('../git-review');

let pass = 0, fail = 0;
function check(label, fn) {
  try { fn(); pass++; console.log(`  ok   ${label}`); }
  catch (e) { fail++; console.error(`  FAIL ${label}\n       ${String(e.message).split('\n').slice(0, 4).join('\n       ')}`); }
}
const eq = assert.deepStrictEqual;

console.log('numstat');
check('one record per file, binary is "-\\t-", a path with spaces and a newline survives (-z)', () => {
  const out = ['3\t1\ta.txt', '-\t-\tlogo.png', '0\t12\tdir/my file\n2.txt', ''].join('\0');
  eq(R.parseNumstat(out), [
    { path: 'a.txt', add: 3, del: 1, binary: false },
    { path: 'logo.png', add: 0, del: 0, binary: true },
    { path: 'dir/my file\n2.txt', add: 0, del: 12, binary: false },
  ]);
});
check('empty, undefined and rubbish give no files and never throw', () => {
  eq(R.parseNumstat(''), []); eq(R.parseNumstat(undefined), []); eq(R.parseNumstat(null), []);
  eq(R.parseNumstat('not a record\0still not\0'), []);
});

console.log('\nunified diff');
const PATCH = [
  'diff --git a/a.txt b/a.txt',
  'index 1111111..2222222 100644',
  '--- a/a.txt',
  '+++ b/a.txt',
  '@@ -1,3 +1,3 @@ function f() {',
  ' keep',
  '-old line',
  '+new line',
  ' tail',
  '\\ No newline at end of file',
  'diff --git a/new.txt b/new.txt',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/new.txt',
  '@@ -0,0 +1,2 @@',
  '+hello',
  '+world',
  'diff --git a/gone.txt b/gone.txt',
  'deleted file mode 100644',
  'index 4444444..0000000',
  '--- a/gone.txt',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-bye',
  'diff --git a/logo.png b/logo.png',
  'index 5555555..6666666 100644',
  'Binary files a/logo.png and b/logo.png differ',
  'diff --git a/run.sh b/run.sh',
  'old mode 100644',
  'new mode 100755',
  '',
].join('\n');

check('status comes from the header lines, rows carry their sign, the no-newline marker is not a row', () => {
  const s = R.parseUnifiedDiff(PATCH);
  eq(s.map(x => x.status), ['modified', 'added', 'deleted', 'modified', 'mode']);
  eq(s[0].hunks[0].head, '@@ -1,3 +1,3 @@ function f() {');
  eq(s[0].hunks[0].rows, [{ k: ' ', t: 'keep' }, { k: '-', t: 'old line' }, { k: '+', t: 'new line' }, { k: ' ', t: 'tail' }]);
  eq(s[1].hunks[0].rows.map(r => r.k + r.t), ['+hello', '+world']);
  eq(s[2].hunks[0].rows, [{ k: '-', t: 'bye' }]);
});
check('a binary file has no hunks and says so; a mode-only change has none either', () => {
  const s = R.parseUnifiedDiff(PATCH);
  eq([s[3].binary, s[3].hunks.length], [true, 0]);
  eq([s[4].binary, s[4].hunks.length, s[4].status], [false, 0, 'mode']);
});
check('a CONTENT line that looks like a header or a hunk is content, not structure', () => {
  const text = ['diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -1,3 +1,3 @@',
    '+diff --git a/evil b/evil', '+@@ -9 +9 @@', '-+++ b/evil', ' --- a/evil'].join('\n');
  const s = R.parseUnifiedDiff(text);
  eq(s.length, 1);
  eq(s[0].hunks.length, 1);
  eq(s[0].hunks[0].rows.map(r => r.k + r.t), ['+diff --git a/evil b/evil', '+@@ -9 +9 @@', '-+++ b/evil', ' --- a/evil']);
});
check('CRLF is shown without the carriage return; a very long line is cut with an ellipsis, not mid-surrogate', () => {
  const long = 'x'.repeat(R.LIMITS.line - 1) + '😀' + 'tail';
  const text = ['diff --git a/x b/x', '@@ -1 +1 @@', '+crlf line\r', '+' + long].join('\n');
  const rows = R.parseUnifiedDiff(text)[0].hunks[0].rows;
  eq(rows[0].t, 'crlf line');
  assert.ok(rows[1].t.endsWith('…'));
  assert.ok(rows[1].t.length <= R.LIMITS.line + 1);
  assert.ok(!/[\uD800-\uDBFF]…$/.test(rows[1].t), 'half a surrogate pair before the ellipsis');
});
check('rows stay text: markup in a line is not interpreted, only carried', () => {
  const rows = R.parseUnifiedDiff(['diff --git a/x b/x', '@@ -1 +1 @@', '+<img src=x onerror=alert(1)>', '+<script>alert(2)</script>'].join('\n'))[0].hunks[0].rows;
  eq(rows.map(r => r.t), ['<img src=x onerror=alert(1)>', '<script>alert(2)</script>']);
});

console.log('\ncaps are announced');
function bigPatch(files, rowsEach) {
  const out = [];
  for (let f = 0; f < files; f++) {
    out.push(`diff --git a/f${f}.txt b/f${f}.txt`, 'new file mode 100644', `--- /dev/null`, `+++ b/f${f}.txt`, `@@ -0,0 +1,${rowsEach} @@`);
    for (let i = 0; i < rowsEach; i++) out.push('+line ' + i);
  }
  return out.join('\n') + '\n';
}
check('a file over the per-file cap keeps the cap and ends with a `more` row that counts the rest', () => {
  const s = R.parseUnifiedDiff(bigPatch(1, R.LIMITS.rowsPerFile + 37));
  const rows = s[0].hunks[0].rows;
  eq(rows.length, R.LIMITS.rowsPerFile + 1);
  eq(rows[rows.length - 1], { k: 'more', n: 37 });
});
check('the whole review has a budget: later files get only their header and a `more` row, and the review says rows were cut', () => {
  const files = 12, each = R.LIMITS.rowsPerFile;                  // 12 x 400 = 4800 > 3000
  const numstat = Array.from({ length: files }, (_, i) => `${each}\t0\tf${i}.txt\0`).join('');
  const r = R.buildReview({ numstat, patch: bigPatch(files, each), patchCut: false });
  const kept = r.files.reduce((n, f) => n + f.hunks.reduce((m, h) => m + h.rows.filter(x => x.k !== 'more').length, 0), 0);
  eq(kept, R.LIMITS.rowsTotal);
  eq(r.truncated.rows, true);
  eq(r.totals, { files, add: files * each, del: 0, binary: 0 });    // the totals count EVERYTHING
  const last = r.files[files - 1];
  eq(last.hunks[0].rows, [{ k: 'more', n: each }]);
});
check('files past the file cap are counted, not listed, and the review says how many', () => {
  const n = R.LIMITS.files + 25;
  const numstat = Array.from({ length: n }, (_, i) => `1\t0\tf${i}.txt\0`).join('');
  const r = R.buildReview({ numstat, patch: '', patchCut: false });
  eq([r.files.length, r.totals.files, r.truncated.files], [R.LIMITS.files, n, 25]);
});
check('a patch cut at the byte cap: files after the cut say they have no patch, the last one says it is incomplete', () => {
  const numstat = '2\t0\ta.txt\0' + '2\t0\tb.txt\0' + '2\t0\tc.txt\0';
  const patch = bigPatch(2, 2);                                    // sections for a and b only (named f0/f1, pairing is by order)
  const r = R.buildReview({ numstat, patch, patchCut: true });
  eq(r.truncated.bytes, true);
  eq([r.files[0].omitted, r.files[1].omitted, r.files[2].omitted], [undefined, undefined, true]);
  eq([r.files[0].cut, r.files[1].cut, r.files[2].cut], [undefined, true, undefined]);
  eq(r.files[2].hunks, null);
});
check('a clean review has nothing flagged', () => {
  const r = R.buildReview({ numstat: '1\t1\ta.txt\0', patch: PATCH.split('diff --git a/new.txt')[0], patchCut: false });
  eq(r.truncated, { bytes: false, rows: false, files: 0 });
});
check('an empty branch is an empty review, not an error', () => {
  const r = R.buildReview({ numstat: '', patch: '', patchCut: false });
  eq([r.files, r.totals], [[], { files: 0, add: 0, del: 0, binary: 0 }]);
});

console.log('\nthe conflict check');
check('exit 0 is clean — and ONLY exit 0', () => {
  eq(R.classifyMergeTree({ status: 0, stdout: 'abc123\n' }), { state: 'clean' });
  for (const status of [2, 128, 129, -1, null, undefined]) {
    assert.strictEqual(R.classifyMergeTree({ status, stdout: '', stderr: 'boom' }).state, 'unknown', 'status ' + status);
  }
});
check('exit 1 is a conflict and lists each path once, up to the blank line before the messages', () => {
  const out = 'deadbeef\na.txt\nsub/b.txt\na.txt\n\nAuto-merging a.txt\nCONFLICT (content): Merge conflict in a.txt\n';
  eq(R.classifyMergeTree({ status: 1, stdout: out }), { state: 'conflict', files: ['a.txt', 'sub/b.txt'], more: 0 });
});
check('a very long conflict list is capped and says how many were left out', () => {
  const names = Array.from({ length: R.LIMITS.conflictFiles + 7 }, (_, i) => `f${i}.txt`);
  const r = R.classifyMergeTree({ status: 1, stdout: 'tree\n' + names.join('\n') + '\n' });
  eq([r.files.length, r.more], [R.LIMITS.conflictFiles, 7]);
});
check('unknown carries the first line git said, bounded; without stderr it says what the exit was', () => {
  eq(R.classifyMergeTree({ status: 128, stdout: '', stderr: '\n  fatal: bad object x\nmore\n' }), { state: 'unknown', reason: 'fatal: bad object x' });
  eq(R.classifyMergeTree({ status: 2 }).reason, 'git exited with 2');
  eq(R.classifyMergeTree({ status: null }).reason, 'git did not run');
  assert.ok(R.classifyMergeTree({ status: 128, stderr: 'x'.repeat(5000) }).reason.length <= 200);
});
check('git versions: merge-tree --write-tree needs 2.38', () => {
  eq(R.parseGitVersion('git version 2.54.0 (Apple Git-157)'), [2, 54, 0]);
  eq(R.parseGitVersion('git version 2.39.5'), [2, 39, 5]);
  eq(R.parseGitVersion('git version 2.30'), [2, 30, 0]);
  eq(R.parseGitVersion('nonsense'), null);
  eq([[2, 37, 9], [2, 38, 0], [2, 39, 5], [3, 0, 0], [1, 99, 0], null].map(R.supportsMergeTree), [false, true, true, true, false, false]);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
