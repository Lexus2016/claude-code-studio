// The turn as a timeline (release 9.0.0, T2b): the real page functions, run without a browser.
//   - the PURE half: turnSegments / toolCategory / toolGroupCounts, with properties checked on
//     hundreds of generated turns, not only on the examples someone thought of;
//   - the DOM half, on a tiny fake DOM: the reconcile (a repaint must not recreate a group the user
//     opened, nor repaint a paragraph that stopped growing), the old-chat fallback, the lazy read
//     and — because a tool name comes from a model or an MCP server — adversarial names.
import { test } from 'node:test';
import assert from 'node:assert';
import { loadFn } from './_load.mjs';
import { makeDocument, bubble, foreignTags } from './_fakedom.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const NAMES = ['relabelToolGroups', '_rebaseTimeline', '_mwSearchText', 'turnSegments', 'toolCategory', 'toolGroupCounts', '_grouped', '_markTimelineStale', '_copyToolLog',
  '_bubbleText', '_toolRowEl', '_toolGroupEl', '_toolGroupUpdate', '_toolGroupLoadInputs', 'syncTurnBody', 'paintTurnBody',
  '_toolLabel', '_toolInputBrief', '_shortenPath', '_hasTimeline'];
function load() {
  const calls = { md: 0, st: 0, fetches: [], mdOpts: [] };
  const labels = { 'tg.cmd': 'Commands', 'tg.read': 'Reads', 'tg.edit': 'Edits', 'tg.mcp': 'Integrations', 'tg.other': 'Other' };
  Object.assign(globalThis, {
    document: makeDocument(),
    t: k => labels[k] || k,
    renderMd: (s, o) => { calls.md++; calls.mdOpts.push(o); return `<md>${s}</md>`; },
    renderStreaming: s => { calls.st++; return `<st>${s}</st>`; },
    _toolLabels: {},           // _toolLabel reads a module-level table; an empty one falls through to the raw name
    currentSessionId: 'S1',
    fetch: async (url) => { calls.fetches.push(url); return calls.reply ? calls.reply(url) : { ok: true, json: async () => [] }; },
  });
  for (const n of NAMES) globalThis[n] = loadFn(n);
  return calls;
}

// A deterministic generator, so a failure names a seed instead of "flaky".
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
const BLANKS = ['', ' ', '\n', '\n\n', '  \n '];

// ───────────────────────────── the pure half ─────────────────────────────
test('turnSegments: no calls is the text alone, no text is the calls alone, neither is nothing', () => {
  load();
  assert.deepStrictEqual(turnSegments('hello', []), [{ text: 'hello' }]);
  assert.deepStrictEqual(turnSegments('', [{ name: 'Bash', at: 0 }]), [{ calls: [{ name: 'Bash', at: 0 }] }]);
  assert.deepStrictEqual(turnSegments('', []), []);
  assert.deepStrictEqual(turnSegments(undefined, undefined), []);
});

test('turnSegments: text, call, text, two calls, text — in that order', () => {
  load();
  const text = 'AAA\n\nBBB\n\nCCC';
  const c = [{ name: 'Write', at: 3 }, { name: 'Edit', at: 8 }, { name: 'Bash', at: 8 }];
  assert.deepStrictEqual(turnSegments(text, c), [
    { text: 'AAA' }, { calls: [c[0]] }, { text: '\n\nBBB' }, { calls: [c[1], c[2]] }, { text: '\n\nCCC' },
  ]);
});

test('turnSegments: two runs of calls separated only by whitespace are ONE group', () => {
  load();
  const c = [{ name: 'A', at: 3 }, { name: 'B', at: 5 }];          // "\n\n" between them, nothing else
  // text[3..5) is the "\n\n" between them: whitespace alone does not separate two groups
  assert.deepStrictEqual(turnSegments('xyz\n\nabc', c), [{ text: 'xyz' }, { calls: c }, { text: 'abc' }]);
});

test('turnSegments: a call at 0 comes first, a call at the end comes last', () => {
  load();
  const c = [{ name: 'A', at: 0 }, { name: 'B', at: 5 }];
  assert.deepStrictEqual(turnSegments('hello', c), [{ calls: [c[0]] }, { text: 'hello' }, { calls: [c[1]] }]);
});

test('turnSegments: a call with no usable offset goes LAST; a turn of only those is today\'s layout', () => {
  load();
  const none = [{ name: 'A' }, { name: 'B', at: null }, { name: 'C', at: NaN }, { name: 'D', at: -1 }, { name: 'E', at: '5' }, { name: 'F', at: Infinity }];
  assert.deepStrictEqual(turnSegments('answer', none), [{ text: 'answer' }, { calls: none }]);
  const mixed = [{ name: 'X', at: 2 }, { name: 'Y' }, { name: 'Z', at: 4 }];
  const out = turnSegments('abcdef', mixed);
  assert.deepStrictEqual(out.map(s => s.calls ? s.calls.map(c => c.name).join('') : s.text), ['ab', 'X', 'cd', 'Z', 'ef', 'Y']);
});

test('turnSegments: an offset past the text, or going backwards, degrades to "later", never to a lost call', () => {
  load();
  const out = turnSegments('abc', [{ name: 'A', at: 99 }, { name: 'B', at: 1 }, { name: 'C', at: 2.9 }]);
  assert.deepStrictEqual(out.map(s => s.calls ? s.calls.map(c => c.name).join('') : s.text), ['abc', 'ABC']);
  const names = out.flatMap(s => s.calls || []).map(c => c.name);
  assert.deepStrictEqual(names, ['A', 'B', 'C']);
});

test('turnSegments (property, 800 generated turns): every call exactly once, order kept, no empty/adjacent/blank pieces, text intact', () => {
  load();
  for (let seed = 1; seed <= 800; seed++) {
    const r = rng(seed);
    const pieces = Array.from({ length: Math.floor(r() * 7) }, () => (r() < .25 ? BLANKS[Math.floor(r() * BLANKS.length)] : 'w' + Math.floor(r() * 1e6).toString(36)));
    const text = pieces.join(r() < .5 ? '\n\n' : '');
    const n = Math.floor(r() * 9);
    const calls = Array.from({ length: n }, (_, i) => {
      const k = r();
      const at = k < .15 ? null : k < .2 ? -5 : k < .25 ? text.length + 50 : Math.floor(r() * (text.length + 1));
      return { name: 'T' + i, at };
    });
    const out = turnSegments(text, calls);
    const flat = out.flatMap(s => s.calls || []);
    const ctx = `seed ${seed}`;
    assert.strictEqual(flat.length, calls.length, `${ctx}: every call exactly once`);
    assert.deepStrictEqual([...flat].sort((a, b) => +a.name.slice(1) - +b.name.slice(1)).map(c => c.name), calls.map(c => c.name), `${ctx}: none lost or duplicated`);
    const usable = calls.filter(c => typeof c.at === 'number' && c.at >= 0);
    assert.deepStrictEqual(flat.filter(c => usable.includes(c)).map(c => c.name), usable.map(c => c.name), `${ctx}: offset calls keep their order`);
    const lastUsable = flat.map(c => usable.includes(c)).lastIndexOf(true);
    const firstNone = flat.findIndex(c => !usable.includes(c));
    assert.ok(firstNone === -1 || firstNone > lastUsable, `${ctx}: calls with no offset come after every offset call`);
    assert.ok(out.every(s => s.calls ? s.calls.length > 0 : /\S/.test(s.text)), `${ctx}: no empty group, no blank text piece`);
    assert.ok(out.every((s, i) => !(s.calls && out[i - 1] && out[i - 1].calls)), `${ctx}: two groups are never adjacent`);
    const joined = out.filter(s => s.text !== undefined).map(s => s.text).join('');
    assert.strictEqual(joined.replace(/\s+/g, ''), text.replace(/\s+/g, ''), `${ctx}: the text survives, apart from whitespace`);
  }
});

test('toolCategory / toolGroupCounts: the five lines, in a fixed order, and a hostile name is just "other"', () => {
  load();
  const cat = { Bash: 'cmd', BashOutput: 'cmd', KillShell: 'cmd', Read: 'read', Grep: 'read', Glob: 'read', LS: 'read', Edit: 'edit', MultiEdit: 'edit', Write: 'edit', NotebookEdit: 'edit',
    mcp__playwright__browser_click: 'mcp', mcp_x: 'mcp', Task: 'other', TodoWrite: 'other', WebFetch: 'other' };
  for (const [n, c] of Object.entries(cat)) assert.strictEqual(toolCategory(n), c, n);
  // Names a model or an MCP server could send. A lookup OBJECT answers these with a function.
  for (const n of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf', '', null, undefined, 123, {}, [], 'mcp', 'MCP__x']) {
    assert.strictEqual(toolCategory(n), 'other', String(n));
  }
  assert.deepStrictEqual(toolGroupCounts([{ tool: 'Bash' }, { name: 'Read' }, { tool: 'Bash' }, { tool: 'mcp__a__b' }, { tool: 'constructor' }, null]),
    [['cmd', 2], ['read', 1], ['mcp', 1], ['other', 2]]);
  assert.deepStrictEqual(toolGroupCounts([]), []);
  assert.deepStrictEqual(toolGroupCounts(undefined), []);
});

test('_grouped / _hasTimeline: a turn is a timeline only when EVERY call was recorded for it', () => {
  load();
  assert.strictEqual(_grouped([]), false);
  assert.strictEqual(_grouped(undefined), false);
  assert.strictEqual(_grouped([{ g: 1 }, { g: 1 }]), true);
  assert.strictEqual(_grouped([{ g: 1 }, { tool: 'X' }]), false);          // an agent-tagged call: the old panel
  assert.strictEqual(_hasTimeline({ _calls: [{ at: 0 }, { at: 7 }] }), true);
  assert.strictEqual(_hasTimeline({ _calls: [{ at: 3 }, { at: null }] }), false);   // mixed: the counters bar, as before
  assert.strictEqual(_hasTimeline({ _calls: [{ at: null }] }), false);              // a chat from before 9.0
  assert.strictEqual(_hasTimeline({ _calls: [] }), false);
  assert.strictEqual(_hasTimeline({}), false);
});

test('_markTimelineStale: every call drops to the trailing layout, once; a copy keeps the flag, a fresh array does not', () => {
  load();
  const log = [{ g: 1, at: 5 }, { g: 1, at: 9 }, { tool: 'agent-call' }];
  _markTimelineStale(log);
  assert.deepStrictEqual(log.map(e => e.at), [null, null, undefined]);
  assert.strictEqual(log.stale, true);
  assert.strictEqual(_copyToolLog(log).stale, true, '.slice() would have dropped it');
  assert.strictEqual(_copyToolLog([{ g: 1 }]).stale, undefined);
  _markTimelineStale([]);                                                   // an empty log is left alone
  const empty = []; _markTimelineStale(empty); assert.strictEqual(empty.stale, undefined);
});

// ───────────────────────────── the DOM half ─────────────────────────────
const call = (name, at, extra) => ({ tool: name, at, g: 1, brief: '', input: '', ...extra });

test('syncTurnBody: no calls is the flat body exactly as before 9.0 — one write, the right renderer', () => {
  const c = load();
  const mw = bubble();
  syncTurnBody(mw, 'plain answer', [], { live: false });
  assert.strictEqual(mw.querySelector('.msg').innerHTML, '<md>plain answer</md>');
  syncTurnBody(mw, 'still going', [], { live: true });
  assert.strictEqual(mw.querySelector('.msg').innerHTML, '<st>still going</st>');
  assert.strictEqual(mw.querySelector('.msg').children.length, 0, 'no wrapper element was added');
  assert.deepStrictEqual([c.md, c.st], [1, 1]);
});

test('syncTurnBody: with calls the body is paragraphs and groups; only the LAST paragraph streams', () => {
  load();
  const mw = bubble();
  const log = [call('Write', 3), call('Edit', 8), call('Bash', 8)];
  syncTurnBody(mw, 'AAA\n\nBBB\n\nCCC', log, { live: true });
  const body = mw.querySelector('.msg');
  assert.deepStrictEqual(body.children.map(n => n.className.split(' ')[0]), ['tl-text', 'tool-group', 'tl-text', 'tool-group', 'tl-text']);
  assert.deepStrictEqual(body.children.filter(n => n.classList.contains('tl-text')).map(n => n.innerHTML), ['<md>AAA</md>', '<md>BBB</md>', '<st>CCC</st>']);
  // the lines come in a FIXED order (commands, reads, edits, integrations, other), not first-seen
  assert.strictEqual(body.children[3].querySelector('.tg-summary').textContent, 'Commands: 1 · Edits: 1');
  assert.strictEqual(body.children[1].querySelector('.tg-summary').textContent, 'Edits: 1');
  syncTurnBody(mw, 'AAA\n\nBBB\n\nCCC', log, { live: false });
  assert.deepStrictEqual(body.children.filter(n => n.classList.contains('tl-text')).map(n => n.innerHTML), ['<md>AAA</md>', '<md>BBB</md>', '<md>CCC</md>'], 'finalised: all rendered final');
});

test('syncTurnBody: a repaint RECONCILES — the group the user opened, its rows and the finished paragraphs are the same nodes', () => {
  const c = load();
  const mw = bubble();
  const log = [call('Write', 3), call('Bash', 3)];
  syncTurnBody(mw, 'AAA', log, { live: true });
  const body = mw.querySelector('.msg');
  const [p0, g0] = body.children;
  g0.querySelector('.tg-head').onclick();                       // the user opens the group
  assert.strictEqual(g0.classList.contains('collapsed'), false);
  const row0 = g0.querySelector('.tg-body').children[0];
  const mdBefore = c.md;
  // the turn goes on: one more call into the same group, then new text
  log.push(call('Read', 3));
  syncTurnBody(mw, 'AAA', log, { live: true });
  log.push(call('Edit', 20));
  syncTurnBody(mw, 'AAA\n\nBBB then the rest', log, { live: true });
  assert.strictEqual(body.children[0], p0, 'the finished paragraph is the same node');
  assert.strictEqual(body.children[1], g0, 'the group is the same node');
  assert.strictEqual(g0.classList.contains('collapsed'), false, 'and is still open');
  assert.strictEqual(g0.querySelector('.tg-body').children[0], row0, 'its first row was not rebuilt');
  assert.strictEqual(g0.querySelector('.tg-body').children.length, 3, 'the new call was appended');
  assert.strictEqual(g0.querySelector('.tg-summary').textContent, 'Commands: 1 · Reads: 1 · Edits: 1');
  // two renders and no more: the new middle paragraph, and ONCE the old first one — it stopped being the
  // last text segment and so lost the right to a status pill (see the pill tests below)
  assert.ok(c.md - mdBefore <= 2, 'a finished paragraph was re-rendered by a repaint that did not touch it');
  // the SAME input again changes nothing at all
  const snap = body.children.map(n => n.innerHTML);
  const stBefore = c.st, mdAfter = c.md;
  syncTurnBody(mw, 'AAA\n\nBBB then the rest', log, { live: true });
  assert.deepStrictEqual(body.children.map(n => n.innerHTML), snap);
  assert.deepStrictEqual([c.md, c.st], [mdAfter, stBefore], 'an identical repaint writes nothing');
});

test('syncTurnBody: the last group is "running" only while the turn is live and nothing follows it', () => {
  load();
  const mw = bubble();
  const log = [call('Bash', 3)];
  syncTurnBody(mw, 'AAA', log, { live: true });
  const g = () => mw.querySelector('.tool-group');
  assert.strictEqual(g().classList.contains('running'), true);
  assert.strictEqual(g().querySelector('.tg-state').textContent, '');
  syncTurnBody(mw, 'AAA\n\nthe answer', log, { live: true });          // text arrived after the call: it is done
  assert.strictEqual(g().classList.contains('running'), false);
  assert.strictEqual(g().querySelector('.tg-state').textContent, '✓');
  const mw2 = bubble();
  syncTurnBody(mw2, 'AAA', [call('Bash', 3)], { live: false });       // a finished turn: nothing is running
  assert.strictEqual(mw2.querySelector('.tool-group').classList.contains('running'), false);
});

test('syncTurnBody: flat -> timeline -> flat leaves no stale nodes, and the body is never half-built', () => {
  load();
  const mw = bubble();
  syncTurnBody(mw, 'just text', [], { live: true });
  syncTurnBody(mw, 'just text', [call('Bash', 9)], { live: true });
  assert.strictEqual(mw.querySelector('.msg').children.length, 2);
  syncTurnBody(mw, 'just text', [], { live: false });                  // e.g. the calls were dropped
  assert.strictEqual(mw.querySelector('.msg').children.length, 0);
  assert.strictEqual(mw.querySelector('.msg').innerHTML, '<md>just text</md>');
  const shrink = bubble();
  syncTurnBody(shrink, 'a\n\nb\n\nc', [call('X', 1), call('Y', 4), call('Z', 7)], { live: false });
  assert.strictEqual(shrink.querySelector('.msg').children.length, 6);
  syncTurnBody(shrink, 'a', [call('X', 1)], { live: false });
  assert.strictEqual(shrink.querySelector('.msg').children.length, 2, 'extra nodes beyond the segments are removed');
});

test('paintTurnBody: an agent-tagged turn (a call without `g`) keeps the flat body — the old panel owns the calls', () => {
  load();
  const mw = bubble();
  paintTurnBody(mw, 'bot says hi', [{ tool: 'Bash', brief: '', input: '' }], false);
  assert.strictEqual(mw.querySelector('.msg').innerHTML, '<md>bot says hi</md>');
  assert.strictEqual(mw.querySelector('.tool-group'), null);
  paintTurnBody(mw, 'bot says hi', [{ tool: 'Bash', g: 1, at: 3 }, { tool: 'X' }], false);    // mixed
  assert.strictEqual(mw.querySelector('.tool-group'), null);
});

test('status pill: only the text segment that holds the END of the turn may become one', () => {
  const c = load();
  const mw = bubble();
  // "---\n✅ Done — …" at the end of paragraph 1 (a mid-turn status line), a call, paragraph 2
  const text = 'Part A\n\n---\n✅ Done — step one\n\nPart B';
  const at = text.indexOf('\n\nPart B');
  syncTurnBody(mw, text, [call('Bash', at)], { live: false });
  const flags = c.mdOpts.map(o => o && o.status);
  assert.deepStrictEqual(flags, [false, true], 'paragraph 1 is mid-turn (no pill), paragraph 2 is the end');
  // a call made at the very END of the text: the last TEXT segment is still the one before the group
  const c2 = load(); const mw2 = bubble();
  const t2 = 'Part A\n\n---\n✅ Done — all';
  syncTurnBody(mw2, t2, [call('Bash', t2.length)], { live: false });
  assert.deepStrictEqual(c2.mdOpts.map(o => o && o.status), [true], 'a group after the last text does not take the pill away');
  // a flat bubble is untouched: no options at all, the renderer's default
  const c3 = load(); const mw3 = bubble();
  syncTurnBody(mw3, t2, [], { live: false });
  assert.deepStrictEqual(c3.mdOpts, [undefined]);
});

test('status pill: a paragraph that stops being last is repainted once, then left alone', () => {
  const c = load();
  const mw = bubble();
  const log = [call('Bash', 6)];
  syncTurnBody(mw, 'Part A', log, { live: true });
  const before = c.mdOpts.length;
  assert.strictEqual(c.mdOpts[before - 1].status, true, 'while it is the last text it may take a pill');
  log.push(call('Read', 20));
  syncTurnBody(mw, 'Part A\n\nPart B go on', log, { live: true });
  const painted = c.mdOpts.slice(before).map(o => o && o.status);
  assert.ok(painted.includes(false), 'the old paragraph was repainted without its pill');
  const n = c.mdOpts.length;
  syncTurnBody(mw, 'Part A\n\nPart B go on', log, { live: true });
  assert.strictEqual(c.mdOpts.length, n, 'and the next identical repaint writes nothing');
});

test('XSS: a tool name or brief from a model is text, never markup', () => {
  load();
  const evil = ['<img src=x onerror=alert(1)>', '<script>alert(2)</script>', '"><svg onload=alert(3)>', '</div><div class="tool-group">', 'a&lt;b'];
  // all at offset 0 -> one group in front of the text, so a second group could only be a forgery
  const log = evil.map(n => call(n, 0, { brief: n }));
  const mw = bubble();
  syncTurnBody(mw, 'x', log, { live: false });
  const body = mw.querySelector('.msg');
  assert.deepStrictEqual(foreignTags(body), [], 'no element the page did not create');
  const rows = body.querySelectorAll('.tl-name');
  assert.deepStrictEqual(rows.map(r => r.textContent), evil, 'each name shows literally');
  assert.deepStrictEqual(body.querySelectorAll('.tl-brief').map(r => r.textContent), evil, 'and so does each brief');
  assert.strictEqual(body.querySelectorAll('.tool-group').length, 1, 'a name that looks like our markup did not forge a second group');
  // the summary line is built from labels and counts only — no tool text reaches it
  assert.ok(!/[<>]/.test(body.querySelector('.tg-summary').textContent));
});

test('_bubbleText: the copy/reply text has the answer in it and the groups\' "Commands: 14" is not', () => {
  load();
  const mw = bubble();
  syncTurnBody(mw, 'First part.\n\nSecond part.', [call('Bash', 11)], { live: false });
  const body = mw.querySelector('.msg');
  assert.ok(body.textContent.includes('Commands: 1'), 'the group is in the DOM text');
  assert.strictEqual(_bubbleText(body).replace(/\s+/g, ' ').trim(), 'First part. Second part.');
  assert.strictEqual(_bubbleText(null), '');
  const flat = bubble(); syncTurnBody(flat, 'flat', [], { live: false });
  assert.strictEqual(_bubbleText(flat.querySelector('.msg')), 'flat');
});

test('opening a stored group fetches ITS rows, 50 at a time, and fills in the brief — an old cut row included', async () => {
  const c = load();
  const rows = [];
  c.reply = (url) => {
    const ids = new URL('http://x' + url).searchParams.get('ids').split(',').map(Number);
    return { ok: true, json: async () => ids.map(id => ({ id, tool_name: 'Bash',
      // a row written before 9.0 was cut at 500 characters, mid-string: it does not parse
      content: id === 1 ? '{"command":"cd /srv/app && npm run build -- --flag-one --flag-two --flag-three --flag-four --flag-five --flag-six --flag-seven --flag-eight --flag-nine --f' : JSON.stringify({ command: 'echo ' + id }) })) };
  };
  const log = Array.from({ length: 120 }, (_, i) => ({ id: i + 1, tool: 'Bash', at: null, g: 1 }));
  const mw = bubble();
  syncTurnBody(mw, 'done', log, { live: false });
  const g = mw.querySelector('.tool-group');
  g.querySelector('.tg-head').onclick();                               // open
  await new Promise(r => setTimeout(r, 30));
  assert.strictEqual(c.fetches.length, 3, '120 rows = 50 + 50 + 20');
  assert.ok(c.fetches.every(u => u.startsWith('/api/sessions/S1/tool-inputs?ids=') && u.split('ids=')[1].split(',').length <= 50));
  const briefs = g.querySelectorAll('.tl-brief').map(b => b.textContent);
  assert.strictEqual(briefs[1], 'echo 2', 'a normal row shows its command');
  assert.ok(briefs[0].startsWith('{"command":"cd /srv/app'), 'an old cut row falls back to its raw start, no throw');
  assert.ok(briefs[0].length <= 101);
  g.querySelector('.tg-head').onclick(); g.querySelector('.tg-head').onclick();   // close, reopen
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(c.fetches.length, 3, 'rows already loaded are not fetched again');
});

test('a failed fetch leaves the names, and a reopen tries again', async () => {
  const c = load();
  let fail = true;
  c.reply = () => (fail ? { ok: false, json: async () => [] } : { ok: true, json: async () => [{ id: 7, tool_name: 'Read', content: JSON.stringify({ file_path: '/a/b.js' }) }] });
  const mw = bubble();
  syncTurnBody(mw, 't', [{ id: 7, tool: 'Read', at: null, g: 1 }], { live: false });
  const head = mw.querySelector('.tg-head');
  head.onclick(); await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(mw.querySelector('.tl-name').textContent, 'Read');
  assert.strictEqual(mw.querySelector('.tl-brief').textContent, '');
  fail = false;
  head.onclick(); head.onclick(); await new Promise(r => setTimeout(r, 20));   // close then open
  assert.strictEqual(mw.querySelector('.tl-brief').textContent, '/a/b.js');
});

// ───────────────────────────── one writer ─────────────────────────────
// Every path that finishes, interrupts or restores a streaming bubble — done, error, Stop, a tab
// switch, a reconnect — used to write `.msg.innerHTML` itself. With groups inside the body, each one
// that is missed wipes them. So the body of an assistant bubble has ONE writer, and this is the pin.
test('the streaming bubble has one writer: renderStreaming is called only by syncTurnBody, and nobody writes the live element\'s innerHTML', () => {
  const html = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../public/index.html'), 'utf8');
  const lines = html.split('\n');
  const at = html.indexOf('function syncTurnBody(');
  const end = html.indexOf('\n}', at);
  const bodyStart = html.slice(0, at).split('\n').length;       // 1-based line where syncTurnBody starts
  const bodyEnd = html.slice(0, end).split('\n').length;
  const calls = lines.map((l, i) => [i + 1, l]).filter(([, l]) => /renderStreaming\(/.test(l) && !/^\s*(\/\/|\*)/.test(l) && !/^function renderStreaming/.test(l));
  assert.ok(calls.length >= 1, 'renderStreaming must be called somewhere');
  for (const [n, l] of calls) assert.ok(n >= bodyStart && n <= bodyEnd, `line ${n} calls renderStreaming outside syncTurnBody: ${l.trim().slice(0, 100)}`);
  const direct = lines.map((l, i) => [i + 1, l]).filter(([, l]) => /(streaming\.el|ts\.curEl|\.curEl)[^;]*\.innerHTML\s*=/.test(l) || /renderMd\((streaming\.txt|ts\.curTxt|_bgTxt)\)/.test(l));
  assert.deepStrictEqual(direct.map(([n, l]) => `${n}: ${l.trim().slice(0, 90)}`), [], 'a writer of the live bubble outside syncTurnBody');
  // and the nodes a timeline is made of are created in exactly one place each
  const count = re => (html.match(re) || []).length;
  assert.strictEqual(count(/className = 'tl-text'/g), 1);
  assert.strictEqual(count(/className = 'tool-group/g), 1);
});

test('in-chat search looks at the answer, not at the groups\' own labels or opened rows', () => {
  load();
  const mw = bubble();
  syncTurnBody(mw, 'We fixed the parser.\n\nAll green now.', [call('Edit', 20, { brief: 'src/parser.js' }), call('Bash', 20, { brief: 'npm test' })], { live: false });
  const group = mw.querySelector('.tool-group');
  group.querySelector('.tg-head').onclick();                        // opened: names and briefs are in the DOM
  assert.ok(mw.textContent.includes('Edits') && mw.textContent.includes('npm test'), 'the DOM does hold them');
  const text = _mwSearchText(mw).toLowerCase();
  for (const q of ['edits', 'commands', 'npm test', 'parser.js', 'bash']) assert.ok(!text.includes(q), `"${q}" must not match a group`);
  for (const q of ['parser', 'all green']) assert.ok(text.includes(q), `"${q}" is the answer and must match`);
  const flat = bubble(); syncTurnBody(flat, 'plain answer', [], { live: false });
  assert.strictEqual(_mwSearchText(flat), 'plain answer', 'a bubble with no groups is searched exactly as before');
  assert.strictEqual(_mwSearchText(null), '');
  // and the search really goes through it
  const page = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../public/index.html'), 'utf8');
  const fm = page.slice(page.indexOf('function filterMessages('), page.indexOf('\nfunction searchNavStep('));
  assert.ok(fm.includes('_mwSearchText(m)') && !/const text = m\.textContent/.test(fm), 'filterMessages must read the message through _mwSearchText');
});

// ───────────────────────────── a catch-up replaces the text ─────────────────────────────
const nonBlank = (text, upTo) => text.slice(0, upTo).replace(/\s/g, '').length;
const rebased = (a, b, ats) => { const log = ats.map((at, i) => ({ tool: 'T' + i, g: 1, at })); _rebaseTimeline(log, a, b); return log; };

test('_rebaseTimeline: the server\'s spacing differs from ours, the words do not — every offset follows its words', () => {
  load();
  // this page put "\n\n" after the tool call; the server's text has none, and adds a paragraph since
  const mine = 'First part.\n\nSecond part.';
  const theirs = 'First part.Second part. And more.';
  const log = rebased(mine, theirs, [11, mine.length]);                // after "First part.", and at the very end
  assert.deepStrictEqual(log.map(e => e.at), [11, 23], 'the call after "First part." stays after it; the one at the end stays after "Second part."');
  assert.strictEqual(log.stale, undefined, 'not stale: the layout survives');
  assert.deepStrictEqual(turnSegments(theirs, log).map(s => s.calls ? 'G' : s.text), ['First part.', 'G', 'Second part.', 'G', ' And more.']);
});

test('_rebaseTimeline (property, 600 generated turns): the words before every call are exactly the words that were before it', () => {
  load();
  for (let seed = 1; seed <= 600; seed++) {
    const r = rng(seed * 7919);
    const words = Array.from({ length: 1 + Math.floor(r() * 12) }, () => 'w' + Math.floor(r() * 1e5).toString(36));
    const gap = () => ['', ' ', '\n', '\n\n', '  \n\n '][Math.floor(r() * 5)];
    const mine = words.map(w => w + gap()).join('');                       // our text …
    const theirs = words.map(w => w + gap()).join('') + (r() < .5 ? 'extra' + gap() + 'tail' : '');   // … the server's: same words, other gaps, maybe more
    const ats = Array.from({ length: Math.floor(r() * 6) }, () => Math.floor(r() * (mine.length + 1)));
    const sorted = [...ats].sort((x, y) => x - y);
    const log = rebased(mine, theirs, sorted);
    const ctx = `seed ${seed}`;
    assert.strictEqual(log.stale, undefined, `${ctx}: an extension is never stale`);
    sorted.forEach((old, i) => {
      assert.strictEqual(nonBlank(theirs, log[i].at), nonBlank(mine, old), `${ctx}: call ${i} kept its words`);
      assert.ok(log[i].at >= 0 && log[i].at <= theirs.length, `${ctx}: inside the new text`);
    });
    assert.deepStrictEqual(log.map(e => e.at), [...log.map(e => e.at)].sort((x, y) => x - y), `${ctx}: order kept`);
  }
});

test('_rebaseTimeline: a text that is NOT an extension of ours, or a log already stale, falls back to the trailing layout', () => {
  load();
  const diverged = rebased('We fixed it.', 'We broke it.', [12]);
  assert.strictEqual(diverged.stale, true);
  assert.deepStrictEqual(diverged.map(e => e.at), [null]);
  const shorter = rebased('First part. Second part.', 'First part.', [24]);        // the server has LESS than we do
  assert.strictEqual(shorter.stale, true);
  const already = [{ g: 1, at: null }]; already.stale = true;
  _rebaseTimeline(already, 'a', 'zzz');
  assert.deepStrictEqual(already.map(e => e.at), [null], 'once stale, always stale for this turn');
});

test('_rebaseTimeline: no text yet, no calls, an agent-tagged call, and a bad offset are all left alone', () => {
  load();
  assert.deepStrictEqual(rebased('', 'hello', [0]).map(e => e.at), [0]);
  const none = []; _rebaseTimeline(none, 'a', 'b'); assert.deepStrictEqual(none, []);
  _rebaseTimeline(undefined, 'a', 'b');
  const mixed = [{ tool: 'Agent', at: 99 }, { tool: 'T', g: 1, at: null }, { tool: 'U', g: 1, at: NaN }, { tool: 'V', g: 1, at: -4 }];
  _rebaseTimeline(mixed, 'abc', 'abc def');
  assert.deepStrictEqual(mixed.map(e => e.at), [99, null, NaN, -4]);
  assert.deepStrictEqual(rebased('abc', 'abc', [500]).map(e => e.at), [3], 'an offset past the old text counts as its end');
});

test('_rebaseTimeline: a long turn is linear — 4x the turn costs about 4x, not 16x', () => {
  load();
  const mk = (words, calls) => {
    const text = Array.from({ length: words }, (_, i) => `word${i}`).join(' ');
    return { text, ats: Array.from({ length: calls }, (_, i) => Math.floor((i / calls) * text.length)) };
  };
  const run = ({ text, ats }) => { const t0 = process.hrtime.bigint(); const log = rebased(text, text.replace(/ /g, '  ') + ' more', ats); return { ms: Number(process.hrtime.bigint() - t0) / 1e6, log }; };
  run(mk(2000, 50));                                   // warm the JIT: the first run pays for compilation
  // the best of three: a slow neighbour on a shared runner inflates one sample, never all of them
  const best = (spec) => Math.min(...[1, 2, 3].map(() => run(spec).ms));
  const small = best(mk(7500, 196)), big = best(mk(30000, 785));
  const last = run(mk(30000, 785));
  console.log(`  (rebase: ${small.toFixed(2)} ms for 7 500 words / 196 calls, ${big.toFixed(2)} ms for 30 000 words / 785 calls)`);
  // a quadratic walk would take ~16x; the floor keeps a sub-millisecond baseline from making the ratio noise
  assert.ok(big < Math.max(small, 1) * 8, `4x the input took ${(big / Math.max(small, 1)).toFixed(1)}x as long`);
  assert.strictEqual(last.log.stale, undefined);
});

test('both catch-up sites of the text frame rebase the offsets; nobody drops them to the trailing layout by hand', () => {
  const page = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../public/index.html'), 'utf8');
  const at = page.indexOf('function handleWsMsg(');
  const end = page.indexOf('\n}', at);
  const handler = page.slice(at, end);
  const count = (src, re) => (src.match(re) || []).length;
  assert.strictEqual(count(handler, /_rebaseTimeline\(/g), 2, 'the background and the visible branch each rebase');
  assert.strictEqual(count(handler, /_markTimelineStale\(/g), 0, 'handleWsMsg must not mark a timeline stale itself; the rebase does that when it has to');
  // the order matters: the OLD text is read before it is replaced
  assert.ok(/_rebaseTimeline\(streaming\.toolLog, streaming\.txt, d\.text\); streaming\.txt = d\.text;/.test(handler), 'visible: rebase, THEN replace');
  assert.ok(/_rebaseTimeline\(ts\._toolLog, ts\.curTxt, d\.text\);\s*ts\.curTxt = d\.catchUp/.test(handler), 'background: rebase, THEN replace');
});

test('a language switch relabels the groups already on screen, and leaves their rows and open state alone', () => {
  load();
  const mw = bubble();
  syncTurnBody(mw, 'done', [call('Bash', 0, { brief: 'npm test' }), call('Edit', 0, { brief: 'a.js' })], { live: false });
  const g = mw.querySelector('.tool-group');
  g.querySelector('.tg-head').onclick();                               // opened
  const rowsBefore = g.querySelector('.tg-body').children.slice();
  assert.strictEqual(g.querySelector('.tg-summary').textContent, 'Commands: 1 · Edits: 1');
  // the page's t() now answers in another language
  globalThis.t = k => ({ 'tg.cmd': 'Команди', 'tg.edit': 'Зміни' }[k] || k);
  document.querySelectorAll = () => mw.querySelectorAll('.tool-group');
  relabelToolGroups();
  assert.strictEqual(g.querySelector('.tg-summary').textContent, 'Команди: 1 · Зміни: 1');
  assert.deepStrictEqual(g.querySelector('.tg-body').children, rowsBefore, 'the rows are the same nodes');
  assert.strictEqual(g.classList.contains('collapsed'), false, 'and the group is still open');
  // a group that was never drawn by syncTurnBody (no calls remembered) is skipped, not crashed on
  document.querySelectorAll = () => [{ classList: { contains: () => false }, _calls: undefined }];
  relabelToolGroups();
});

test('the relabel is wired to the language switch (I18N_RERENDER) and is a top-level function', () => {
  const page = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../public/index.html'), 'utf8');
  const list = page.slice(page.indexOf('const I18N_RERENDER = ['), page.indexOf('];', page.indexOf('const I18N_RERENDER = [')));
  assert.ok(list.includes("'relabelToolGroups'"), 'I18N_RERENDER must list relabelToolGroups');
  assert.ok(/\nfunction relabelToolGroups\(/.test(page), 'it is called through window[name], so it must be a global function declaration');
});

