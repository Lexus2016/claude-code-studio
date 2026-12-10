// The merge review dialog (release 9.0.0, track R): the real page functions, run without a browser.
//
// What the dialog must get right, and what a mutant here would break:
//   - "could not check" never reads as "no conflicts" (the check badge has three states and the third is the default);
//   - a cap is announced, a binary / omitted / cut file says so instead of showing an empty body;
//   - the body of a file is built when it is first opened — 300 files cost 300 headers;
//   - a language switch repaints without collapsing what the user opened;
//   - an answer that lands for an older opening of the dialog is dropped;
//   - Merge from the dialog is the chip's merge, and only for the chat the review was read for;
//   - everything a repository or git can say — a path, a branch name, a line of a file, git's own error — is text
//     (xss.test.mjs does not cover this path).
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadFn } from './_load.mjs';
import { makeDocument, el, foreignTags } from './_fakedom.mjs';

const HTML = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../public/index.html'), 'utf8');
const NAMES = ['grStatusKey', 'grSummary', '_grNote', '_grCheckEl', '_grDetailEl', '_grFileEl', 'renderGitReview', 'loadGitReview',
  '_grBegin', 'gitChipReview', 'closeGitReview', 'gitReviewMerge', '_diffRowEl', '_diffRowsEl'];
const LABELS = {
  'df.files': 'Files', 'df.more': 'More lines',
  'gr.title': 'Review before merge', 'gr.loading': 'Reading the branch…', 'gr.failed': 'Could not read the branch', 'gr.retry': 'Try again',
  'gr.nochanges': 'Nothing to merge', 'gr.clean': 'No conflicts', 'gr.conflict': 'Conflicts', 'gr.unknown': 'Conflict check unavailable',
  'gr.mergenote': 'Merging now would be refused', 'gr.dirty': 'Uncommitted changes are not part of this review',
  'gr.binary': 'Binary file', 'gr.omitted': 'Not shown', 'gr.cut': 'The rest of this file was not read', 'gr.filesmore': 'Files not listed',
  'gr.rowscut': 'The review shows the start of each file', 'gr.against': 'against',
  'gr.s.added': 'Added', 'gr.s.deleted': 'Deleted', 'gr.s.modified': 'Modified', 'gr.s.mode': 'Mode changed', 'git.err': 'Git error',
};
const TAGS = ['div', 'span', 'button', 'ul', 'li'];

function load(extra = {}) {
  const body = el('div'); const modal = el('div', 'modal-overlay hidden');
  const state = { body, modal, labels: { ...LABELS }, fetches: [], opened: 0, closed: 0, toasts: [], merged: 0, reply: null };
  Object.assign(globalThis, {
    document: makeDocument(),
    t: k => state.labels[k] || k,
    $i: id => ({ gitReviewBody: body, gitReviewModal: modal })[id] || null,
    openModalOverlay: () => { state.opened++; modal.classList.remove('hidden'); },
    closeModalOverlay: () => { state.closed++; modal.classList.add('hidden'); },
    closeGitChipMenu: () => {}, toast: (m, bad) => state.toasts.push([m, !!bad]), gitChipMerge: () => { state.merged++; },
    currentSessionId: 'S1',
    _grToken: 0, _grSid: null, _grData: null, _grErr: null, _grOpen: new Set(), _GR_STATUS: ['added', 'deleted', 'modified', 'mode'],
    fetch: (url) => { state.fetches.push(url); return state.reply ? state.reply(url) : Promise.resolve({ ok: true, json: async () => ({}) }); },
  }, extra);
  for (const n of NAMES) globalThis[n] = loadFn(n);
  return state;
}
const show = (st, data) => { st.modal.classList.remove('hidden'); globalThis._grData = data; globalThis._grErr = null; renderGitReview(); };
const rows = (kinds, texts) => kinds.split('').map((k, i) => ({ k, t: texts[i] }));
const file = (path, o = {}) => ({ path, status: 'modified', add: 1, del: 1, binary: false, hunks: [{ head: '@@ -1,2 +1,2 @@', rows: rows(' -+', ['keep', 'gone', 'new']) }], ...o });
const review = (o = {}) => ({ branch: 'ccs/session-x', base: 'main', files: [file('a.txt'), file('b.txt')], totals: { files: 2, add: 2, del: 2, binary: 0 },
  truncated: { bytes: false, rows: false, files: 0 }, check: { state: 'clean' }, status: { state: 'amber' }, ...o });
const q = (st, cls) => st.body.querySelectorAll(cls);
const settle = () => new Promise(r => setImmediate(r));

test('grStatusKey: a fixed list — a hostile status word never becomes a key', () => {
  load();
  assert.deepStrictEqual(['added', 'deleted', 'modified', 'mode'].map(grStatusKey), ['gr.s.added', 'gr.s.deleted', 'gr.s.modified', 'gr.s.mode']);
  for (const bad of ['', null, undefined, '__proto__', 'constructor', "added'] = 1; //", '<b>']) assert.strictEqual(grStatusKey(bad), 'gr.s.modified');
});

test('grSummary: Label: N, never a sentence; binary files get their own part', () => {
  load();
  assert.strictEqual(grSummary({ files: 4, add: 12, del: 3, binary: 0 }), 'Files: 4 · +12 −3');
  assert.strictEqual(grSummary({ files: 4, add: 12, del: 3, binary: 1 }), 'Files: 4 · +12 −3 · Binary file: 1');
  assert.strictEqual(grSummary(undefined), 'Files: 0 · +0 −0');
});

test('the check badge: clean says so, a conflict names the files and warns, and ANYTHING else is "unavailable"', () => {
  const st = load();
  show(st, review({ check: { state: 'clean' } }));
  assert.ok(q(st, 'gr-check')[0].classList.contains('clean'));
  assert.ok(q(st, 'gr-check')[0].textContent.includes('✓ No conflicts'));
  show(st, review({ check: { state: 'conflict', files: ['a.txt', 'b/c.txt'], more: 3 } }));
  const c = q(st, 'gr-check')[0];
  assert.ok(c.classList.contains('conflict'));
  assert.ok(c.textContent.includes('⚠ Conflicts: 5'), 'the count is the listed files plus the ones left out');
  assert.strictEqual(c._all().filter(e => e.tag === 'li').length, 3, 'two files and the "more" line');
  assert.ok(c.textContent.includes('More lines: 3') && c.textContent.includes('Merging now would be refused'));
  for (const check of [{ state: 'unknown', reason: 'needs git 2.38 or newer' }, { state: 'unknown' }, undefined, null, {}, { state: 'mystery' }, { state: 'CLEAN' }]) {
    show(st, review({ check }));
    const u = q(st, 'gr-check')[0];
    assert.ok(!u.classList.contains('clean') && !u.textContent.includes('No conflicts'), 'read as clean: ' + JSON.stringify(check));
    assert.ok(u.textContent.includes('Conflict check unavailable'));
  }
  show(st, review({ check: { state: 'unknown', reason: 'needs git 2.38 or newer' } }));
  assert.ok(q(st, 'gr-check')[0].textContent.endsWith(': needs git 2.38 or newer'), 'the reason is shown');
});

test('the header says which branch against which, and a dirty tree is flagged in words', () => {
  const st = load();
  show(st, review({ status: { state: 'red' } }));
  assert.ok(q(st, 'gr-top')[0].textContent.includes('ccs/session-x') && q(st, 'gr-top')[0].textContent.includes('against') && q(st, 'gr-top')[0].textContent.includes('main'));
  assert.ok(st.body.textContent.includes('Uncommitted changes are not part of this review'));
  show(st, review({ status: { state: 'amber' } }));
  assert.ok(!st.body.textContent.includes('Uncommitted changes'));
  show(st, review({ status: null }));
  assert.ok(!st.body.textContent.includes('Uncommitted changes'));
});

test('files: a header each, bodies unbuilt until opened, and the summary line', () => {
  const st = load();
  show(st, review());
  assert.strictEqual(q(st, 'gr-file').length, 2);
  assert.strictEqual(q(st, 'gr-sum')[0].textContent, 'Files: 2 · +2 −2');
  assert.strictEqual(q(st, 'df-row').length, 0, 'no row exists before a file is opened');
  const heads = q(st, 'gr-file-head');
  assert.deepStrictEqual(heads.map(h => h.getAttribute('aria-expanded')), ['false', 'false']);
  assert.ok(heads[0].textContent.includes('a.txt') && heads[0].textContent.includes('Modified') && heads[0].textContent.includes('+1 −1'));
  heads[0].onclick();
  assert.strictEqual(q(st, 'df-row').length, 3);
  assert.strictEqual(heads[0].getAttribute('aria-expanded'), 'true');
  assert.strictEqual(q(st, 'gr-hunk')[0].textContent, '@@ -1,2 +1,2 @@');
  heads[0].onclick();
  assert.strictEqual(heads[0].getAttribute('aria-expanded'), 'false');
  heads[0].onclick();
  assert.strictEqual(q(st, 'df-row').length, 3, 'reopening does not build the rows a second time');
});

test('a single file opens by itself; many do not', () => {
  const st = load();
  show(st, review({ files: [file('only.txt')], totals: { files: 1, add: 1, del: 1, binary: 0 } }));
  assert.strictEqual(q(st, 'df-row').length, 3);
  show(st, review());
  assert.strictEqual(q(st, 'df-row').length, 0);
});

test('a binary file, a file with no patch and a cut one each say so, with no empty body', () => {
  const st = load();
  show(st, review({ files: [file('logo.png', { binary: true, hunks: [] }), file('big.txt', { hunks: null, omitted: true }), file('cut.txt', { cut: true })] }));
  const heads = q(st, 'gr-file-head');
  assert.ok(heads[0].textContent.includes('Binary file') && !heads[0].textContent.includes('+1'));
  heads.forEach(h => h.onclick());
  const details = q(st, 'gr-detail');
  assert.strictEqual(details[0].textContent, 'Binary file');
  assert.strictEqual(details[1].textContent, 'Not shown');
  assert.ok(details[2].textContent.includes('The rest of this file was not read'));
});

test('caps are announced: rows cut, files not listed, and a `more` row inside the file', () => {
  const st = load();
  const f = file('big.txt', { hunks: [{ head: '@@ -0,0 +1,500 @@', rows: [{ k: '+', t: 'x' }, { k: 'more', n: 4600 }] }] });
  show(st, review({ files: [f], truncated: { bytes: false, rows: true, files: 25 }, totals: { files: 325, add: 5000, del: 0, binary: 0 } }));
  assert.ok(st.body.textContent.includes('The review shows the start of each file'));
  assert.ok(st.body.textContent.includes('Files not listed: 25'));
  assert.ok(st.body.textContent.includes('More lines: 4600'));
  assert.strictEqual(q(st, 'gr-sum')[0].textContent, 'Files: 325 · +5000 −0', 'the totals count what is not shown');
  show(st, review());
  assert.ok(!st.body.textContent.includes('The review shows the start') && !st.body.textContent.includes('Files not listed'));
});

test('an empty branch says there is nothing to merge, and still shows the conflict check', () => {
  const st = load();
  show(st, review({ files: [], totals: { files: 0, add: 0, del: 0, binary: 0 } }));
  assert.ok(st.body.textContent.includes('Nothing to merge') && q(st, 'gr-check').length === 1);
  assert.strictEqual(q(st, 'gr-file').length, 0);
});

test('loading and failure states: Retry restarts the read without opening the dialog again', async () => {
  const st = load();
  st.reply = () => Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'git blew up' }) });
  gitChipReview();
  assert.strictEqual(st.opened, 1);
  assert.ok(st.body.textContent.includes('Reading the branch…'), 'shown while the answer is on its way');
  assert.strictEqual(st.body.getAttribute('aria-busy'), 'true');
  await settle(); await settle();
  assert.ok(st.body.textContent.includes('Could not read the branch: git blew up'));
  assert.strictEqual(st.body.getAttribute('aria-busy'), 'false');
  const retry = q(st, 'bg')[0] || st.body.children.find(c => c.tag === 'button');
  assert.ok(retry && retry.textContent === 'Try again');
  st.reply = () => Promise.resolve({ ok: true, json: async () => review() });
  retry.onclick();
  await settle(); await settle();
  assert.strictEqual(st.opened, 1, 'Retry must not open a second overlay');
  assert.strictEqual(st.fetches.length, 2);
  assert.ok(q(st, 'gr-file').length === 2);
});

test('a network failure is an error state, not a thrown exception or a stuck "Reading…"', async () => {
  const st = load();
  st.reply = () => Promise.reject(new Error('offline'));
  gitChipReview();
  await settle(); await settle();
  assert.ok(st.body.textContent.includes('Could not read the branch: offline'));
});

test('the request goes to the review endpoint of THIS chat, with the id encoded', async () => {
  const st = load({ currentSessionId: 'a/b c' });
  st.reply = () => Promise.resolve({ ok: true, json: async () => review() });
  gitChipReview();
  await settle();
  assert.deepStrictEqual(st.fetches, ['/api/sessions/a%2Fb%20c/git-review']);
});

test('an answer for an older opening is dropped: close, reopen, then the first reply lands', async () => {
  const st = load();
  const waiting = [];
  st.reply = () => new Promise(r => waiting.push(data => r({ ok: true, json: async () => data })));
  gitChipReview();                                  // opening 1
  closeGitReview();
  gitChipReview();                                  // opening 2
  waiting[1](review({ branch: 'fresh', files: [file('new.txt')] })); await settle(); await settle();
  waiting[0](review({ branch: 'stale', files: [file('old.txt')] })); await settle(); await settle();
  assert.ok(st.body.textContent.includes('fresh') && !st.body.textContent.includes('stale'));
  closeGitReview();
  waiting.length = 0;
  gitChipReview();
  closeGitReview();
  waiting[0](review({ branch: 'late' })); await settle(); await settle();
  assert.ok(!st.body.textContent.includes('late'), 'a reply that lands after the dialog was closed paints nothing');
});

test('a language switch repaints the open dialog without collapsing what the user opened', () => {
  const st = load();
  show(st, review());
  q(st, 'gr-file-head')[1].onclick();
  assert.strictEqual(q(st, 'df-row').length, 3);
  st.labels['gr.s.modified'] = 'Змінено'; st.labels['gr.clean'] = 'Конфліктів немає';
  renderGitReview();
  assert.ok(st.body.textContent.includes('Змінено') && st.body.textContent.includes('Конфліктів немає'));
  assert.deepStrictEqual(q(st, 'gr-file-head').map(h => h.getAttribute('aria-expanded')), ['false', 'true']);
  assert.strictEqual(q(st, 'df-row').length, 3);
  st.modal.classList.add('hidden');
  const before = st.body.textContent;
  st.labels['gr.clean'] = 'X'; renderGitReview();
  assert.strictEqual(st.body.textContent, before, 'a closed dialog is not repainted');
});

test('Merge from the dialog is the chip\'s merge, and only for the chat that was reviewed', () => {
  const st = load();
  gitChipReview();
  gitReviewMerge();
  assert.strictEqual(st.merged, 1);
  assert.strictEqual(st.closed, 1, 'the dialog closes');
  globalThis.currentSessionId = 'S1';
  gitChipReview();
  globalThis.currentSessionId = 'S2';                 // the user moved to another chat while the dialog was open
  gitReviewMerge();
  assert.strictEqual(st.merged, 1, 'must not merge a chat that was not reviewed');
  assert.deepStrictEqual(st.toasts.at(-1), ['⚠️ Git error', true]);
  globalThis._grSid = null; globalThis.currentSessionId = null;
  gitReviewMerge();
  assert.strictEqual(st.merged, 1);
});

test('everything a repository or git can say is text: paths, branch names, lines, conflict names, git\'s error', () => {
  const st = load();
  const evil = ['<img src=x onerror=alert(1)>', '<script>alert(2)</script>', '</div><div class="gr-file">forged</div>', '&lt;b&gt;', '‮ rtl'];
  const files = evil.map(p => file(p, { hunks: [{ head: evil[2], rows: rows('+-', [evil[0], evil[1]]) }] }));
  show(st, review({ branch: evil[1], base: evil[0], files, totals: { files: evil.length, add: 5, del: 5, binary: 0 },
    check: { state: 'conflict', files: evil, more: 0 } }));
  q(st, 'gr-file-head').forEach(h => h.onclick());
  assert.deepStrictEqual(foreignTags(st.body, TAGS), []);
  assert.strictEqual(q(st, 'gr-file').length, evil.length, 'a forged file card must not be created from a name');
  assert.ok(q(st, 'gr-top')[0].textContent.includes(evil[1]));
  assert.deepStrictEqual(q(st, 'gr-path').map(p => p.textContent), evil);
  assert.deepStrictEqual(q(st, 'df-text').slice(0, 2).map(x => x.textContent), [evil[0], evil[1]]);
  show(st, review({ check: { state: 'unknown', reason: evil[0] } }));
  assert.deepStrictEqual(foreignTags(st.body, TAGS), []);
  assert.ok(q(st, 'gr-check')[0].textContent.endsWith(evil[0]));
  globalThis._grData = null; globalThis._grErr = evil[1]; renderGitReview();
  assert.deepStrictEqual(foreignTags(st.body, TAGS), []);
});

test('source pins: the review writes no markup, and the chip offers it exactly when it offers Merge', () => {
  for (const name of NAMES.filter(n => /^(gr|_gr|renderGitReview|loadGitReview|gitChipReview|closeGitReview|gitReviewMerge)/.test(n))) {
    const at = HTML.indexOf('function ' + name + '(');
    assert.ok(at > 0, name);
    const end = HTML.indexOf('\n}', at);
    const src = HTML.slice(at, end);
    assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML|document\.write/.test(src), `${name} writes markup`);
  }
  const m = /mergeOpt\.style\.display = (\([^;]+\)) \? '' : 'none';/.exec(HTML);
  const r = /reviewOpt\.style\.display = (\([^;]+\)) \? '' : 'none';/.exec(HTML);
  assert.ok(m && r && m[1] === r[1], 'the review option must follow the merge option\'s condition');
  assert.ok(/onclick="gitChipReview\(\)"/.test(HTML) && /onclick="gitReviewMerge\(\)"/.test(HTML));
  // Membership, not position: the list is appended to by every feature that repaints on a language switch
  // (the notification control was the second one), and a pin on "is the last entry" fails the next one for no reason.
  assert.ok(/const I18N_RERENDER = \[[^\]]*'renderGitReview'[^\]]*\];/.test(HTML), 'a language switch must repaint the open dialog');
});

test('five languages carry every string the dialog uses', () => {
  const keys = ['gr.review', 'gr.title', 'gr.loading', 'gr.failed', 'gr.retry', 'gr.nochanges', 'gr.clean', 'gr.conflict', 'gr.unknown', 'gr.mergenote',
    'gr.dirty', 'gr.binary', 'gr.omitted', 'gr.cut', 'gr.filesmore', 'gr.rowscut', 'gr.s.added', 'gr.s.deleted', 'gr.s.modified', 'gr.s.mode', 'gr.against'];
  for (const k of keys) {
    const n = (HTML.match(new RegExp(`['"]${k.replace(/\./g, '\\.')}['"]\\s*:`, 'g')) || []).length;
    assert.strictEqual(n, 5, `${k} is in ${n} language blocks, not 5`);
  }
  // every key the page code asks for must exist in the English block
  const used = new Set([...HTML.slice(HTML.indexOf('// ─── Merge review')).matchAll(/\bt\('([a-z.]+)'\)/g)].map(m => m[1]).filter(k => k.startsWith('gr.')));
  for (const k of used) assert.ok(keys.includes(k), `the dialog uses ${k}, which is not in the checked list`);
});
