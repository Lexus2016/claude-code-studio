// What a file-editing call changed (release 9.0.0, T4): the real page functions, run without a browser.
//   - the PURE half — toolDiff / toolDiffSummary — with the properties checked on hundreds of generated edits
//     against a brute-force oracle, and every edge a stored row can be in: a trimmed field, a CRLF, an old
//     500-character cut that does not parse, a Write (which is not a diff), a 1000-line file;
//   - the DOM half on a tiny fake DOM: the card, the group's one-line summary, the lazy fill, a language switch,
//     and — because a line of a file is whatever a model or a repository contains — adversarial input
//     (xss.test.mjs does not cover this render path).
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { loadFn } from './_load.mjs';
import { makeDocument, bubble, foreignTags } from './_fakedom.mjs';

const require = createRequire(import.meta.url);
const toolInput = require('../../tool-input.js');

const NAMES = ['_diffField', '_diffHunk', 'toolDiff', 'toolDiffSummary', '_diffRowEl', '_diffRowsEl', '_diffCardEl', '_toolDetailFill', '_toolGroupDiffSum',
  '_toolRowEl', '_toolRowMark', 'toolGroupErrors', '_toolGroupEl', '_toolGroupUpdate', '_toolGroupLoadInputs', 'toolGroupCounts', 'toolCategory', 'relabelToolGroups',
  'syncTurnBody', 'paintTurnBody', 'turnSegments', '_grouped', '_hasTimeline', '_bubbleText', '_mwSearchText', '_toolLabel', '_toolInputBrief', '_shortenPath'];
function load(extra) {
  const state = { fetches: [], reply: null, labels: { 'tg.cmd': 'Commands', 'tg.read': 'Reads', 'tg.edit': 'Edits', 'tg.mcp': 'Integrations', 'tg.other': 'Other', 'tg.err': 'Errors', 'tg.failed': 'failed',
    'df.files': 'Files', 'df.written': 'Written', 'df.lines': 'Lines', 'df.more': 'More lines', 'df.trimmed': 'Not stored', 'df.all': 'All occurrences', 'df.notapplied': 'Not applied' } };
  Object.assign(globalThis, {
    document: makeDocument(),
    t: k => state.labels[k] || k,
    renderMd: s => `<md>${s}</md>`, renderStreaming: s => `<st>${s}</st>`,
    _toolLabels: {}, currentSessionId: 'S1',
    fetch: async (url) => { state.fetches.push(url); return state.reply ? state.reply(url) : { ok: true, json: async () => [] }; },
  }, extra || {});
  for (const n of NAMES) globalThis[n] = loadFn(n);
  return state;
}

const edit = (file, o, n, extra) => JSON.stringify({ file_path: file, old_string: o, new_string: n, ...extra });
const kinds = d => d.hunks.map(h => h.rows.map(r => r.k).join(''));
const texts = (d, k) => d.hunks.flatMap(h => h.rows.filter(r => r.k === k).map(r => r.t));
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
const MARK = n => `\n…[+${n} chars not stored]`;

// ───────────────────────────── the pure half ─────────────────────────────
test('toolDiff: an Edit is - then +, with the shared lines at both ends as context', () => {
  load();
  const d = toolDiff('Edit', edit('/a.js', 'one\ntwo\nthree', 'one\nTWO\nthree'));
  assert.deepStrictEqual([d.kind, d.file, d.add, d.del, d.written, d.trimmed], ['edit', '/a.js', 1, 1, 0, false]);
  assert.deepStrictEqual(d.hunks[0].rows, [{ k: ' ', t: 'one' }, { k: '-', t: 'two' }, { k: '+', t: 'TWO' }, { k: ' ', t: 'three' }]);
});

test('toolDiff: at most two lines of context on each side, however long the shared run', () => {
  load();
  const L = n => Array.from({ length: n }, (_, i) => 'l' + i);
  const o = [...L(10), 'OLD', ...L(10).map(x => 'z' + x)].join('\n'), n = [...L(10), 'NEW', ...L(10).map(x => 'z' + x)].join('\n');
  const d = toolDiff('Edit', edit('/a', o, n));
  assert.strictEqual(kinds(d)[0], '  -+  ');
  assert.deepStrictEqual(d.hunks[0].rows.map(r => r.t), ['l8', 'l9', 'OLD', 'NEW', 'zl0', 'zl1']);
});

test('toolDiff: CRLF is normalised, and a trailing newline is not a line', () => {
  load();
  const d = toolDiff('Edit', edit('/a', 'a\r\nb\r\n', 'a\r\nc\r\n'));
  assert.deepStrictEqual(d.hunks[0].rows, [{ k: ' ', t: 'a' }, { k: '-', t: 'b' }, { k: '+', t: 'c' }]);
  const e = toolDiff('Edit', edit('/a', 'x\n', 'y\n'));
  assert.deepStrictEqual([e.add, e.del, kinds(e)[0]], [1, 1, '-+']);
});

test('toolDiff: nothing changed is null, so the caller shows the raw input instead of an empty card', () => {
  load();
  assert.strictEqual(toolDiff('Edit', edit('/a', 'same\ntext', 'same\ntext')), null);
  assert.strictEqual(toolDiff('Edit', edit('/a', 'a\r\nb', 'a\nb')), null, 'a CRLF difference alone is not a change');
  assert.strictEqual(toolDiff('MultiEdit', JSON.stringify({ file_path: '/a', edits: [{ old_string: 'x', new_string: 'x' }, { old_string: 'y', new_string: 'y' }] })), null);
});

test('toolDiff: an empty old side (a created file) is all additions; an empty new side all removals', () => {
  load();
  const c = toolDiff('Edit', edit('/new', '', 'a\nb'));
  assert.deepStrictEqual([c.add, c.del, kinds(c)[0]], [2, 0, '++']);
  const r = toolDiff('Edit', edit('/old', 'a\nb', ''));
  assert.deepStrictEqual([r.add, r.del, kinds(r)[0]], [0, 2, '--']);
});

test('toolDiff: replace_all is carried, and ONLY a literal true counts', () => {
  load();
  assert.strictEqual(toolDiff('Edit', edit('/a', 'x', 'y', { replace_all: true })).hunks[0].all, true);
  for (const v of [false, 'true', 1, null, undefined]) assert.strictEqual(toolDiff('Edit', edit('/a', 'x', 'y', { replace_all: v })).hunks[0].all, false, String(v));
});

test('toolDiff: MultiEdit is one hunk per edit; an unchanged edit and junk entries are skipped', () => {
  load();
  const d = toolDiff('MultiEdit', JSON.stringify({ file_path: '/m.js', edits: [
    { old_string: 'a', new_string: 'A' }, { old_string: 'same', new_string: 'same' }, null, 'junk', { old_string: 'b\nc', new_string: 'b\nC', replace_all: true }] }));
  assert.strictEqual(d.hunks.length, 2);
  assert.deepStrictEqual([d.add, d.del, d.hunks[0].all, d.hunks[1].all], [2, 2, false, true]);
  assert.strictEqual(toolDiff('MultiEdit', JSON.stringify({ file_path: '/m', edits: 'nope' })), null);
  assert.strictEqual(toolDiff('MultiEdit', JSON.stringify({ file_path: '/m' })), null);
});

test('toolDiff: a Write is NOT a diff — N lines written, no minus side, nothing added to the +/- totals', () => {
  load();
  const content = Array.from({ length: 1000 }, (_, i) => 'line ' + i).join('\n');
  const d = toolDiff('Write', JSON.stringify({ file_path: '/big.txt', content }));
  assert.deepStrictEqual([d.kind, d.written, d.add, d.del], ['write', 1000, 0, 0], 'an overwrite of a 1000-line file must not read as +1001 −0');
  assert.strictEqual(d.hunks[0].rows.length, 401, '400 rows and a "more" row');
  assert.deepStrictEqual(d.hunks[0].rows[400], { k: 'more', n: 600 });
  assert.ok(d.hunks[0].rows.slice(0, 400).every(r => r.k === '+'));
  assert.strictEqual(toolDiff('Write', JSON.stringify({ file_path: '/x', content: '' })).written, 0);
  assert.strictEqual(toolDiff('Write', JSON.stringify({ file_path: '/x' })), null, 'no content: nothing to draw');
  assert.strictEqual(toolDiff('Write', JSON.stringify({ file_path: '/x', content: 5 })), null);
});

test('toolDiff: the row cap is applied before any DOM, across hunks, and says how many were left out', () => {
  load();
  const many = n => Array.from({ length: n }, (_, i) => 'r' + i).join('\n');
  const d = toolDiff('Edit', edit('/a', many(1000), many(1000).replace(/r/g, 'q')));
  assert.strictEqual(d.add, 1000); assert.strictEqual(d.del, 1000);                 // the COUNTS stay true
  assert.strictEqual(d.hunks[0].rows.length, 401);
  assert.deepStrictEqual(d.hunks[0].rows[400], { k: 'more', n: 1600 });
  const m = toolDiff('MultiEdit', JSON.stringify({ file_path: '/m', edits: [{ old_string: many(300), new_string: many(300).replace(/r/g, 's') }, { old_string: 'x', new_string: 'y' }] }));
  assert.deepStrictEqual(m.hunks.map(h => h.rows.length), [401, 1], 'the second hunk gets only the "more" row once the budget is spent');
  assert.strictEqual(m.hunks[1].rows[0].k, 'more');
});

test('toolDiff: the trim marker is a note about the data — never a row, never diffed, and it stops the suffix match', () => {
  load();
  const d = toolDiff('Edit', edit('/a', 'a\nb\nzzz', 'a\nB\nzzz\nmore' + MARK(1234)));
  assert.strictEqual(d.trimmed, true);
  assert.ok(!JSON.stringify(d).includes('not stored'), 'the marker is not drawn as a line');
  // the new side is cut somewhere unseen, so "zzz" is NOT assumed to be the shared END of both sides
  assert.deepStrictEqual(kinds(d)[0], ' --+++', 'no trailing context when a side was trimmed');
  assert.deepStrictEqual(texts(d, '+'), ['B', 'zzz', 'more']);
  const w = toolDiff('Write', JSON.stringify({ file_path: '/w', content: 'a\nb' + MARK(99) }));
  assert.deepStrictEqual([w.written, w.trimmed, w.hunks[0].rows.map(r => r.t)], [2, true, ['a', 'b']]);
  // the marker only counts at the END of the field
  const mid = toolDiff('Edit', edit('/a', 'x', 'p' + MARK(5) + 'q'));
  assert.strictEqual(mid.trimmed, false);
  assert.ok(texts(mid, '+').join('\n').includes('not stored'), 'text that merely looks like the marker in the middle is data');
});

test('toolDiff: a row stored before 9.0 (a 500-character cut that does not parse) and every non-edit shape is null', () => {
  load();
  assert.strictEqual(toolDiff('Edit', '{"file_path":"/a.js","old_string":"abc\\nde'), null);
  assert.strictEqual(toolDiff('Edit', ''), null);
  assert.strictEqual(toolDiff('Edit', 'not json at all'), null);
  for (const bad of ['[]', '5', 'null', '"s"', 'true']) assert.strictEqual(toolDiff('Edit', bad), null, bad);
  for (const name of ['Bash', 'Read', 'Grep', '', undefined, null, 'edit', 'mcp__x__Edit']) assert.strictEqual(toolDiff(name, edit('/a', 'x', 'y')), null, String(name));
  assert.strictEqual(toolDiff('Edit', undefined), null);
  const d = toolDiff('Edit', JSON.stringify({ old_string: 'x', new_string: 'y' }));
  assert.strictEqual(d.file, '', 'no file path: still a diff, with an empty name');
  assert.deepStrictEqual(toolDiff('Edit', JSON.stringify({ file_path: 5, old_string: 'x', new_string: 'y' })).file, '', 'a file path that is not a string is dropped');
});

test('toolDiff: for 800 generated edits the counts and the rows match a brute-force oracle', () => {
  load();
  const r = rng(0xD1FF);
  const pick = () => ['a', 'b', 'c'][Math.floor(r() * 3)];
  for (let i = 0; i < 800; i++) {
    const o = Array.from({ length: Math.floor(r() * 9) }, pick), n = Array.from({ length: Math.floor(r() * 9) }, pick);
    const trimmedSide = r() < 0.25;
    const oldS = o.join('\n'), newS = n.join('\n') + (trimmedSide ? MARK(7) : '');
    const d = toolDiff('Edit', edit('/p', oldS, newS));
    const same = !trimmedSide && o.length === n.length && o.every((x, k) => x === n[k]);
    if (same) { assert.strictEqual(d, null, `seed iteration ${i}: identical sides`); continue; }
    const max = Math.min(o.length, n.length);
    let p = 0; while (p < max && o[p] === n[p]) p++;
    let q = 0; if (!trimmedSide) while (q < max - p && o[o.length - 1 - q] === n[n.length - 1 - q]) q++;
    const h = d.hunks[0];
    assert.strictEqual(h.del, o.length - p - q, `iteration ${i}: del`);
    assert.strictEqual(h.add, n.length - p - q, `iteration ${i}: add`);
    assert.deepStrictEqual(h.rows.filter(x => x.k === '-').map(x => x.t), o.slice(p, o.length - q), `iteration ${i}: minus rows`);
    assert.deepStrictEqual(h.rows.filter(x => x.k === '+').map(x => x.t), n.slice(p, n.length - q), `iteration ${i}: plus rows`);
    assert.ok(h.rows.filter(x => x.k === ' ').length <= 4, `iteration ${i}: context is bounded`);
    assert.strictEqual(h.trimmed, trimmedSide);
  }
});

test('toolDiffSummary: distinct files edited, lines added and removed, files written; a Write stays out of the totals', () => {
  load();
  const e = (f, o, n) => toolDiff('Edit', edit(f, o, n)), w = (f, c) => toolDiff('Write', JSON.stringify({ file_path: f, content: c }));
  const s = toolDiffSummary([e('/a', 'x', 'y'), e('/a', 'p\nq', 'p'), e('/b', '', '1\n2\n3'), w('/c', '1\n2'), w('/c', '9'), null, undefined]);
  assert.deepStrictEqual(s, { files: 2, add: 4, del: 2, written: 1, trimmed: false });
  assert.deepStrictEqual(toolDiffSummary([toolDiff('Edit', edit('/a', 'x', 'y' + MARK(3)))]).trimmed, true);
  assert.deepStrictEqual(toolDiffSummary(undefined), { files: 0, add: 0, del: 0, written: 0, trimmed: false });
  assert.deepStrictEqual(toolDiffSummary([null]), { files: 0, add: 0, del: 0, written: 0, trimmed: false });
});

test('PARITY: the frame and the stored row come from two functions in tool-input.js — they must draw the same diff', () => {
  load();
  const big = (c, n) => Array.from({ length: n }, (_, i) => `${c} ${i} ` + 'x'.repeat(40)).join('\n');
  const inputs = {
    Edit: JSON.stringify({ file_path: '/src/app.js', old_string: big('old', 900), new_string: big('new', 900), replace_all: true }),   // two ~40 KB fields, trimmed
    Write: JSON.stringify({ file_path: '/src/big.txt', content: big('w', 1500) }),
    MultiEdit: JSON.stringify({ file_path: '/src/m.js', edits: [{ old_string: 'a\nb', new_string: 'a\nB' }, { old_string: big('p', 700), new_string: big('q', 700) }] }),
    Small: edit('/s.js', 'one\ntwo', 'one\nTWO'),
  };
  for (const [name, raw] of Object.entries(inputs)) {
    const tool = name === 'Small' ? 'Edit' : name;
    const frame = toolInput.toolFrameInput(tool, raw), row = toolInput.toolRowContent(tool, raw);
    const a = toolDiff(tool, frame), b = toolDiff(tool, row);
    assert.ok(a, `${name}: the frame reads`);
    assert.deepStrictEqual(a, b, `${name}: the live frame and the reloaded row must draw the same diff`);
  }
  assert.strictEqual(toolDiff('Edit', toolInput.toolFrameInput('Edit', inputs.Edit)).trimmed, true, 'the two 40 KB fields really were trimmed');
});

// ───────────────────────────── the DOM half ─────────────────────────────
test('_diffRowEl: a sign you can read, the line as text, and a "more" row that says how many', () => {
  load();
  const row = r => { const e = _diffRowEl(r); return [e.className, e.children.length ? e.children[0].textContent : null, e.children.length ? e.children[1].textContent : e.textContent]; };
  assert.deepStrictEqual(row({ k: '+', t: 'added' }), ['df-row df-add', '+', 'added']);
  assert.deepStrictEqual(row({ k: '-', t: 'removed' }), ['df-row df-del', '−', 'removed']);
  assert.deepStrictEqual(row({ k: ' ', t: 'kept' }), ['df-row df-ctx', '', 'kept']);
  assert.deepStrictEqual(row({ k: 'more', n: 42 }), ['df-row df-more', null, '⋯ More lines: 42']);
  assert.strictEqual(_diffRowEl({ k: '+', t: null }).children[1].textContent, '', 'a missing line is an empty line, not "null"');
});

test('_diffCardEl: file and counts in the head; a Write says how many lines; separators, "all" and "not stored" notes', () => {
  load();
  const c = _diffCardEl(toolDiff('MultiEdit', JSON.stringify({ file_path: '/src/a.js', edits: [{ old_string: 'a', new_string: 'b', replace_all: true }, { old_string: 'c' + '', new_string: 'd' + MARK(9) }] })));
  assert.deepStrictEqual([c.querySelector('.df-file').textContent, c.querySelector('.df-file').title, c.querySelector('.df-stat').textContent], ['/src/a.js', '/src/a.js', '≥ +2 −2']);
  assert.deepStrictEqual(c.querySelectorAll('.df-note').map(n => n.textContent), ['All occurrences', 'Not stored']);
  assert.strictEqual(c.querySelectorAll('.df-sep').length, 1);
  const w = _diffCardEl(toolDiff('Write', JSON.stringify({ file_path: '/w', content: 'a\nb\nc' })));
  assert.strictEqual(w.querySelector('.df-stat').textContent, 'Written · Lines: 3');
  assert.deepStrictEqual(w.querySelectorAll('.df-add').length, 3);
  assert.strictEqual(w.querySelectorAll('.df-del').length, 0);
});

test('XSS: a file path and a line of a file are text, never markup; none of our own classes can be forged', () => {
  load();
  const evil = ['<img src=x onerror=alert(1)>', '<script>alert(2)</script>', '</div><div class="df-card"><div class="df-add">', '&lt;b&gt;', '"><svg onload=alert(3)>', '\u0000‮'];
  const d = toolDiff('Edit', JSON.stringify({ file_path: evil[0], old_string: evil.join('\n'), new_string: evil.slice().reverse().join('\n') }));
  const card = _diffCardEl(d);
  assert.deepStrictEqual(foreignTags(card), [], 'no element the page did not create');
  assert.strictEqual(card.querySelectorAll('.df-card').length, 0, 'a line that looks like our markup did not forge a second card');
  assert.strictEqual(card.querySelector('.df-file').textContent, evil[0]);
  assert.deepStrictEqual(card.querySelectorAll('.df-del').map(r => r.children[1].textContent), evil, 'every removed line comes back byte for byte');
  assert.ok(!card.innerHTML.includes('<img'), 'no markup was parsed');
  const w = _diffCardEl(toolDiff('Write', JSON.stringify({ file_path: '/x', content: evil.join('\n') })));
  assert.deepStrictEqual(foreignTags(w), []);
  for (const name of ['_diffRowEl', '_diffRowsEl', '_diffCardEl', '_toolDetailFill', '_toolGroupDiffSum'])
    assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML\s*=/.test(String(loadFn(name))), `${name} must not write markup`);
});

const entry = (tool, input, extra) => ({ tool, at: 0, g: 1, brief: '', input, ...extra });

test('_toolRowEl: opening an Edit row draws its diff card, once; an old cut row and a non-edit tool keep the raw text', () => {
  load();
  const e = entry('Edit', edit('/a.js', 'x', 'y'));
  const item = _toolRowEl(e);
  const detail = e._row.detail;
  assert.strictEqual(detail.children.length, 0, 'nothing is built until the row is opened');
  item.children[0].onclick();
  assert.deepStrictEqual([detail.classList.contains('has-diff'), detail.querySelector('.df-card') !== null, item.classList.contains('expanded')], [true, true, true]);
  const card = detail.children[0];
  item.children[0].onclick();                                      // close
  item.children[0].onclick();                                      // reopen
  assert.deepStrictEqual([detail.children[0] === card, item.classList.contains('expanded')], [true, true], 'a reopen does not rebuild the card');

  const cut = entry('Edit', '{"file_path":"/a.js","old_string":"abc\\nde');
  const ci = _toolRowEl(cut); ci.children[0].onclick();
  assert.deepStrictEqual([cut._row.detail.classList.contains('has-diff'), cut._row.detail.textContent], [false, cut.input], 'an old cut row falls back to its raw start');

  const bash = entry('Bash', JSON.stringify({ command: 'ls -la' }));
  const bi = _toolRowEl(bash); bi.children[0].onclick();
  assert.deepStrictEqual([bash._row.detail.classList.contains('has-diff'), bash._row.detail.textContent], [false, JSON.stringify({ command: 'ls -la' }, null, 2)]);
});

test('a row rebuilt for the same entry starts clean — the "built" state belongs to the row, not the entry', () => {
  load();
  const e = entry('Edit', edit('/a.js', 'x', 'y'));
  _toolRowEl(e).children[0].onclick();
  const again = _toolRowEl(e);                                      // e.g. the group cleared and redrew its rows
  assert.strictEqual(e._row.built, false);
  again.children[0].onclick();
  assert.strictEqual(e._row.detail.children.length, 1, 'the fresh row got its card');
});

test('an opened group says "Files: N · +x −y · Written: N"; a failed call and an unread input are left out; a collapsed one costs nothing', async () => {
  load();
  let parses = 0; const real = globalThis.toolDiff;
  globalThis.toolDiff = (...a) => { parses++; return real(...a); };
  const calls = [
    entry('Edit', edit('/a', 'x', 'y')), entry('Edit', edit('/a', 'p\nq', 'p')), entry('Edit', edit('/b', 'k', 'l'), { err: true }),
    entry('Write', JSON.stringify({ file_path: '/c', content: '1\n2' })), entry('Bash', JSON.stringify({ command: 'ls' })),
    entry('Edit', ''), entry('Edit', '{"file_path":"/z","old_string":"cut'),
  ];
  const g = _toolGroupEl();
  _toolGroupUpdate(g, calls, false);
  assert.strictEqual(g.querySelector('.tg-diffsum').textContent, '', 'a collapsed group is not parsed');
  assert.strictEqual(parses, 0);
  g.querySelector('.tg-head').onclick();                           // open
  assert.strictEqual(g.querySelector('.tg-diffsum').textContent, 'Files: 1 · +1 −2 · Written: 1');
  const after = parses;
  _toolGroupUpdate(g, calls, false); _toolGroupUpdate(g, calls, false);
  assert.strictEqual(parses, after, 'each input is parsed once, not on every repaint of an open group');
  calls[5].input = edit('/d', 'm', 'n');                           // the input of an unread call arrives
  _toolGroupUpdate(g, calls, false);
  assert.strictEqual(g.querySelector('.tg-diffsum').textContent, 'Files: 2 · +2 −3 · Written: 1');
  calls[3].err = true;                                              // an answer says the Write failed
  _toolGroupUpdate(g, calls, false);
  assert.strictEqual(g.querySelector('.tg-diffsum').textContent, 'Files: 2 · +2 −3', 'no Written part when nothing was written');
  globalThis.toolDiff = real;
});

test('a reloaded group: opening it fetches the inputs and THEN the summary and the card appear', async () => {
  const st = load();
  st.reply = () => ({ ok: true, json: async () => [
    { id: 11, tool_name: 'Edit', content: edit('/a', 'x', 'y'), tool_error: null }, { id: 12, tool_name: 'Write', content: JSON.stringify({ file_path: '/w', content: 'q' }), tool_error: null }] });
  const calls = [{ id: 11, tool: 'Edit', at: 0, g: 1, err: null }, { id: 12, tool: 'Write', at: 0, g: 1, err: null }];   // no input: the session load blanks it
  const g = _toolGroupEl();
  _toolGroupUpdate(g, calls, false);
  g.querySelector('.tg-head').onclick();
  assert.strictEqual(g.querySelector('.tg-diffsum').textContent, '', 'nothing is known yet');
  await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
  assert.strictEqual(g.querySelector('.tg-diffsum').textContent, 'Files: 1 · +1 −1 · Written: 1');
  calls[0]._row.item.children[0].onclick();
  assert.ok(calls[0]._row.detail.querySelector('.df-card'));
});

test('a row opened BEFORE its input arrived is filled the moment it does', async () => {
  const st = load();
  st.reply = () => ({ ok: true, json: async () => [{ id: 21, tool_name: 'Edit', content: edit('/a', 'x', 'y'), tool_error: null }] });
  const calls = [{ id: 21, tool: 'Edit', at: 0, g: 1, err: null }];
  const g = _toolGroupEl();
  _toolGroupUpdate(g, calls, false);
  calls[0]._row.item.children[0].onclick();                         // opened with no input: an empty detail
  assert.strictEqual(calls[0]._row.detail.children.length, 0);
  await _toolGroupLoadInputs(g);
  assert.ok(calls[0]._row.detail.querySelector('.df-card'), 'the late input fills the already-open row');
});

test('a language switch rebuilds an open card and the summary in the new language', () => {
  const st = load();
  const calls = [entry('Edit', edit('/a', 'x', 'y' + MARK(4)), { err: null }), entry('Write', JSON.stringify({ file_path: '/w', content: 'q' }))];
  const g = _toolGroupEl();
  _toolGroupUpdate(g, calls, false);
  g.querySelector('.tg-head').onclick();
  calls[1]._row.item.children[0].onclick();
  assert.strictEqual(calls[1]._row.detail.querySelector('.df-stat').textContent, 'Written · Lines: 1');
  st.labels = { ...st.labels, 'df.written': 'Записано', 'df.lines': 'Рядки', 'df.files': 'Файли', 'df.trimmed': 'Не збережено' };
  document.querySelectorAll = () => [g];
  relabelToolGroups();
  assert.strictEqual(calls[1]._row.detail.querySelector('.df-stat').textContent, 'Записано · Рядки: 1');
  assert.strictEqual(g.querySelector('.tg-diffsum').textContent, 'Файли: 1 · ≥ +1 −1 · Записано: 1');
});

test('the diff is not part of the answer: copy, reply and in-chat search never see it', () => {
  load();
  const mw = bubble();
  const calls = [entry('Edit', edit('/secret/path.js', 'NEEDLE_OLD', 'NEEDLE_NEW'), { at: 5 })];
  syncTurnBody(mw, 'Hello\n\nWorld', calls, { live: false });
  const g = mw.querySelector('.tool-group');
  g.querySelector('.tg-head').onclick();                           // open the group …
  calls[0]._row.item.children[0].onclick();                        // … and the row, so the card exists
  assert.ok(mw.querySelector('.df-card'), 'the card is in the bubble');
  const body = mw.querySelector('.msg');
  assert.ok(!_bubbleText(body).includes('NEEDLE') && !_bubbleText(body).includes('/secret'), 'copy / reply text carries no diff');
  assert.ok(!_mwSearchText(mw).includes('NEEDLE') && !_mwSearchText(mw).includes('/secret'), 'the in-chat search does not match diff text');
  assert.strictEqual(_bubbleText(body), 'Hello\n\nWorld');
});

test('a call that FAILED draws its card as "Not applied" — and an answer that arrives after the card was drawn updates it', () => {
  load();
  const failed = entry('Edit', edit('/a.js', 'x', 'y'), { err: true });
  const fi = _toolRowEl(failed); fi.children[0].onclick();
  const card = failed._row.detail.children[0];
  assert.deepStrictEqual([card.className, card.querySelector('.df-note').textContent], ['df-card df-failed', 'Not applied']);
  const fine = entry('Edit', edit('/a.js', 'x', 'y'), { err: false });
  _toolRowEl(fine).children[0].onclick();
  assert.deepStrictEqual([fine._row.detail.children[0].className, fine._row.detail.querySelectorAll('.df-note').length], ['df-card', 0], 'a call that worked carries no such note');
  // the answer arrives AFTER the user opened the row (the usual order on a live turn)
  const late = entry('Edit', edit('/a.js', 'x', 'y'), { err: null });
  _toolRowEl(late).children[0].onclick();
  assert.strictEqual(late._row.detail.children[0].className, 'df-card');
  late.err = true; _toolRowMark(late);                              // what the tool_result handler does
  assert.strictEqual(late._row.detail.children[0].className, 'df-card df-failed', 'the open card follows the answer');
  assert.strictEqual(late._row.detail.children.length, 1, 'rebuilt, not appended to');
  // a raw (non-diff) detail is NOT rebuilt by a mark
  const bash = entry('Bash', JSON.stringify({ command: 'ls' }), { err: null });
  _toolRowEl(bash).children[0].onclick();
  const before = bash._row.detail.textContent;
  let fills = 0; const realFill = globalThis._toolDetailFill;
  globalThis._toolDetailFill = (...a) => { fills++; return realFill(...a); };
  bash.err = true; _toolRowMark(bash);
  assert.deepStrictEqual([bash._row.detail.textContent, fills], [before, 0], 'a raw detail is not redrawn by an answer (same text, so only a counter can tell)');
  late.err = false; _toolRowMark(late);
  assert.strictEqual(fills, 1, 'a drawn card is redrawn exactly once per mark');
  globalThis._toolDetailFill = realFill;
});
