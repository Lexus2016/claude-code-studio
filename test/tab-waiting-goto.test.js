// Two navigation gaps found by comparing the studio with another IDE-style agent UI, both
// verified on main before they were touched:
//
//   1. A chat blocked on a human looked exactly like one that was merely working. renderTabs()
//      drew a spinner or a "done" dot from `generating` / `done` and never read `_inputNeeded`
//      (an engine prompt) or `_pendingAskUser` (a question queued for a background tab), both of
//      which the banner and the background notification already use.
//   2. "Go to…" (the ⌘K / Ctrl+K dialog) listed pages, tools and projects, never chats, and had
//      no keyboard navigation: no arrows, Enter did nothing.
//
// The pure helpers and the real render/keyboard functions are lifted out of public/index.html and
// RUN in a vm with a small fake DOM, so a stray free variable throws here instead of silently
// killing the dialog.
//
// Run: node test/tab-waiting-goto.test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
const pending = [];
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch { fail++; console.error(`  FAIL ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function lift(name) {
  const at = html.indexOf(`function ${name}(`);
  assert.notStrictEqual(at, -1, `${name} must exist in public/index.html`);
  const end = html.indexOf('\n}', at);
  assert.notStrictEqual(end, -1, `${name} must have a top-level closing brace`);
  return html.slice(at, end + 2);
}
function liftAsync(name) {
  const at = html.indexOf(`async function ${name}(`);
  assert.notStrictEqual(at, -1, `async ${name} must exist in public/index.html`);
  return html.slice(at, html.indexOf('\n}', at) + 2);
}
const consts = ['WORKSPACE_JUMP_CHATS_IDLE', 'WORKSPACE_JUMP_CHATS_MAX'].map(n => {
  const m = html.match(new RegExp(`const ${n} = \\d+;`)); assert.ok(m, `${n} must be declared`); return m[0];
}).join('\n');

// ── 1. what a tab's dot says ────────────────────────────────────────────────
console.log('1. tabDotKind');
const dotCtx = {}; vm.createContext(dotCtx);
vm.runInContext(lift('tabDotKind') + '\nthis.f = tabDotKind;', dotCtx);
const dot = dotCtx.f;
check('nothing going on → no dot', dot({}, {}), '');
check('generating → spinner', dot({ generating: true }, {}), 'spinning');
check('finished → done', dot({ done: true }, {}), 'done');
check('an engine prompt outranks the spinner (the turn is open, but it is waiting for you)',
  dot({ generating: true }, { _inputNeeded: { prompt: 'Proceed?' } }), 'waiting');
check('a question queued for a background tab is waiting too', dot({ done: true }, { _pendingAskUser: [{ requestId: 'r1' }] }), 'waiting');
check('an emptied queue is not waiting', dot({ generating: true }, { _pendingAskUser: [] }), 'spinning');
check('a cleared prompt (null) is not waiting', dot({}, { _inputNeeded: null }), '');
check('no per-tab state and no tab never throw', [dot(undefined, undefined), dot(null, null)], ['', '']);

// ── 2. what "Go to…" lists ──────────────────────────────────────────────────
console.log('\n2. workspaceJumpMatches / workspaceJumpStep');
const pureCtx = {}; vm.createContext(pureCtx);
vm.runInContext(consts + '\n' + lift('workspaceJumpMatches') + '\n' + lift('workspaceJumpStep') + '\nthis.m = workspaceJumpMatches; this.s = workspaceJumpStep;', pureCtx);
const { m: matches, s: step } = pureCtx;
const pages = [{ label: 'Kanban' }, { label: 'Settings' }, { label: 'Projects / Alpha' }];
const chat = (i, title) => ({ label: 'Chats / ' + (title || 'chat ' + i), match: title || 'chat ' + i });
const chats = Array.from({ length: 60 }, (_, i) => chat(i));
const labels = r => r.map(x => x.label);
check('nothing typed: every page, then only the newest few chats',
  [labels(matches(pages, chats, '')).slice(0, 3), matches(pages, chats, '').length], [['Kanban', 'Settings', 'Projects / Alpha'], 3 + 8]);
check('a query searches ALL chats, capped', matches(pages, chats, 'chat').length, 40);
check('matching is case-insensitive and trims', labels(matches(pages, chats, '  KANBAN ')), ['Kanban']);
check('a chat matches on its TITLE, not on the "Chats /" prefix: typing "chats" lists no chat',
  matches([], chats, 'chats').length, 0);
check('…and a title is found by any part of it', labels(matches(pages, [chat(0, 'Fix the flaky test'), chat(1, 'Release notes')], 'flaky')), ['Chats / Fix the flaky test']);
check('Cyrillic titles match whatever the case', labels(matches([], [chat(0, 'Виправити тест')], 'ВИПРАВ')), ['Chats / Виправити тест']);
check('pages keep their place ahead of chats', labels(matches(pages, [chat(0, 'Kanban board chat')], 'kanban')), ['Kanban', 'Chats / Kanban board chat']);
check('no chats yet (still loading) is just the pages', labels(matches(pages, [], '')), ['Kanban', 'Settings', 'Projects / Alpha']);
check('ArrowDown moves down and wraps', [step(0, 'ArrowDown', 3), step(2, 'ArrowDown', 3)], [1, 0]);
check('ArrowUp moves up and wraps', [step(2, 'ArrowUp', 3), step(0, 'ArrowUp', 3)], [1, 2]);
check('no results → no highlight', [step(0, 'ArrowDown', 0), step(5, 'ArrowUp', 0)], [-1, -1]);
check('any other key just keeps the index in range', [step(9, 'x', 3), step(-4, 'x', 3), step(undefined, 'x', 3)], [2, 0, 0]);

// ── 3. the real dialog code, against a fake DOM ─────────────────────────────
console.log('\n3. the dialog: render, keyboard, chats arriving late');
function fakeButton() {
  const b = { id: '', type: '', textContent: '', attrs: {}, cls: new Set(), clicks: 0, scrolled: 0, onclick: null, onmousemove: null,
    setAttribute(k, v) { b.attrs[k] = String(v); }, removeAttribute(k) { delete b.attrs[k]; },
    classList: { toggle: (c, on) => { on ? b.cls.add(c) : b.cls.delete(c); }, contains: c => b.cls.has(c) },
    scrollIntoView() { b.scrolled++; }, click() { b.clicks++; if (b.onclick) b.onclick(); } };
  return b;
}
function loadDialog({ chatsResponse, workdir = '/proj', fetchOk = true, deferred = false } = {}) {
  const list = { children: [],
    replaceChildren() { this.children = []; }, appendChild(c) { this.children.push(c); return c; },
    querySelectorAll() { return this.children.filter(c => c.type === 'button'); } };
  const input = { value: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = String(v); }, removeAttribute(k) { delete this.attrs[k]; } };
  const modal = { hidden: false, classList: { contains(c) { return c === 'hidden' && modal.hidden; } } };
  const jumpBtn = { focus() { jumpBtn.focused = true; } };
  const calls = { opened: [], closedOverlay: 0, fetches: [], resolve: [] };
  const ctx = {
    t: k => k,
    projects: [{ id: 'p1', name: 'Alpha' }],
    curWorkdir: workdir,
    $i: id => ({ workspaceJumpResults: list, workspaceJumpSearch: input, workspaceJumpModal: modal, workspaceJumpBtn: jumpBtn })[id] || null,
    document: { createElement: tag => (tag === 'button' ? fakeButton() : { tag, className: '', textContent: '' }) },
    openTab: (id, title) => calls.opened.push([id, title]),
    // openGlobalHome / openCfgEditor are referenced by VALUE when the item list is built; inEl is what the
    // first row's handler touches when Enter picks it
    openGlobalHome: () => {}, openCfgEditor: () => {}, inEl: { focus() {} },
    openModalOverlay: () => { modal.hidden = false; },
    closeModalOverlay: () => { calls.closedOverlay++; modal.hidden = true; },
    saveUIState: () => {}, location: { href: '' },
    fetch: (url) => {
      calls.fetches.push(url);
      const reply = data => ({ ok: fetchOk, json: async () => data });
      if (deferred) return new Promise(r => calls.resolve.push(data => r(reply(data))));
      return Promise.resolve(reply(typeof chatsResponse === 'function' ? chatsResponse() : chatsResponse));
    },
    encodeURIComponent,
  };
  vm.createContext(ctx);
  vm.runInContext([
    consts,
    'let _wjChats = [], _wjToken = 0, _wjActive = 0;',
    lift('workspaceJumpMatches'), lift('workspaceJumpStep'),
    lift('openWorkspaceJump'), lift('closeWorkspaceJump'), liftAsync('loadWorkspaceJumpChats'),
    lift('paintWorkspaceJumpActive'), lift('workspaceJumpKey'), lift('renderWorkspaceJump'),
    'this.api = { openWorkspaceJump, closeWorkspaceJump, loadWorkspaceJumpChats, workspaceJumpKey, renderWorkspaceJump, state: () => ({ chats: _wjChats, token: _wjToken, active: _wjActive }) };',
  ].join('\n'), ctx);
  return { api: ctx.api, list, input, modal, calls };
}
const key = (k, extra) => Object.assign({ key: k, isComposing: false, prevented: 0, preventDefault() { this.prevented++; } }, extra);
const btns = d => d.list.querySelectorAll();
const settle = () => new Promise(r => setImmediate(r));
const activeIdx = d => btns(d).findIndex(b => b.cls.has('active'));

(async () => {
  // opening: pages render at once, the first row is highlighted, a11y wiring is in place
  const d = loadDialog({ chatsResponse: [{ id: 's1', title: 'Fix the flaky test' }, { id: 's2', title: 'Release notes' }] });
  d.api.openWorkspaceJump();
  check('opening renders the pages immediately, before any chat has loaded', btns(d).length > 5 && !btns(d).some(b => /Chats \//.test(b.textContent)), true);
  check('the first row is highlighted and announced', [activeIdx(d), btns(d)[0].attrs['aria-selected'], d.input.attrs['aria-activedescendant']], [0, 'true', 'wj-opt-0']);
  check('every row is an option with an id', btns(d).every((b, i) => b.attrs.role === 'option' && b.id === 'wj-opt-' + i), true);
  await settle(); await settle();
  check('the chats of THIS project are fetched', d.calls.fetches, ['/api/sessions?workdir=%2Fproj']);
  check('…and listed after the pages, under the "Chats /" prefix', btns(d).filter(b => /^sec\.chats \//.test(b.textContent)).map(b => b.textContent), ['sec.chats / Fix the flaky test', 'sec.chats / Release notes']);

  d.api.renderWorkspaceJump('sec.chats /');
  check('the "Chats /" prefix is display only: a query for it lists no chat (real render code)', btns(d).length, 0);
  d.api.renderWorkspaceJump('');

  // keyboard
  let ev = key('ArrowDown');
  d.api.workspaceJumpKey(ev);
  check('ArrowDown highlights the next row, scrolls it into view and cancels the caret move', [activeIdx(d), btns(d)[1].scrolled, ev.prevented], [1, 1, 1]);
  d.api.workspaceJumpKey(key('ArrowUp')); d.api.workspaceJumpKey(key('ArrowUp'));
  check('ArrowUp from the first row wraps to the last', activeIdx(d), btns(d).length - 1);
  check('exactly one row is highlighted', btns(d).filter(b => b.cls.has('active')).length, 1);

  // Enter opens the highlighted chat
  d.api.workspaceJumpKey(key('ArrowDown'));              // wraps to row 0
  for (let i = 0; i < btns(d).length - 2; i++) d.api.workspaceJumpKey(key('ArrowDown'));   // → the first chat
  ev = key('Enter');
  d.api.workspaceJumpKey(ev);
  check('Enter opens the highlighted chat, closes the dialog and returns focus to the trigger',
    [d.calls.opened, d.calls.closedOverlay, d.modal.hidden, ev.prevented], [[['s1', 'Fix the flaky test']], 1, true, 1]);

  // typing narrows the list and puts the highlight back on the first match
  d.api.openWorkspaceJump(); await settle(); await settle();
  d.api.workspaceJumpKey(key('ArrowDown')); d.api.workspaceJumpKey(key('ArrowDown'));
  d.input.value = 'release'; d.api.renderWorkspaceJump('release');
  check('typing re-highlights the first match, and Enter opens it',
    [btns(d).map(b => b.textContent), activeIdx(d)], [['sec.chats / Release notes'], 0]);
  d.calls.opened.length = 0; d.api.workspaceJumpKey(key('Enter'));
  check('…Enter on a chat match opens that chat', d.calls.opened, [['s2', 'Release notes']]);

  // IME and empty results
  const e = loadDialog({ chatsResponse: [] }); e.api.openWorkspaceJump(); await settle();
  e.api.workspaceJumpKey(key('Enter', { isComposing: true }));
  check('Enter while an IME is composing is not a choice', [e.calls.closedOverlay, e.calls.opened], [0, []]);
  e.input.value = 'zzzz-no-such-thing'; e.api.renderWorkspaceJump('zzzz-no-such-thing');
  const none = key('Enter'); e.api.workspaceJumpKey(none);
  check('no results: no highlight, no aria-activedescendant, and Enter does nothing (and is not swallowed)',
    [btns(e).length, e.input.attrs['aria-activedescendant'], none.prevented, e.calls.closedOverlay], [0, undefined, 0, 0]);

  // mouse
  const mo = loadDialog({ chatsResponse: [] }); mo.api.openWorkspaceJump(); await settle();
  btns(mo)[3].onmousemove();
  check('the pointer moves the highlight, so the mouse and the arrows never light two rows', [activeIdx(mo), btns(mo).filter(b => b.cls.has('active')).length], [3, 1]);

  // chats arriving late must not undo what the user already did
  const late = loadDialog({ chatsResponse: () => [{ id: 's9', title: 'Late chat' }] });
  late.api.openWorkspaceJump();
  late.api.workspaceJumpKey(key('ArrowDown')); late.api.workspaceJumpKey(key('ArrowDown'));
  await settle(); await settle();
  check('the highlight survives the chats arriving (keepActive)', activeIdx(late), 2);

  // stale replies: closed, then answered
  const st = loadDialog({ chatsResponse: [{ id: 'x', title: 'Old dialog chat' }] });
  st.api.openWorkspaceJump(); st.api.closeWorkspaceJump(); await settle(); await settle();
  check('a reply that lands after the dialog was closed is dropped', [...st.api.state().chats], []);
  const dfd = loadDialog({ deferred: true });
  dfd.api.openWorkspaceJump(); dfd.api.closeWorkspaceJump(); dfd.api.openWorkspaceJump();
  dfd.calls.resolve[1]([{ id: 'new', title: 'Fresh chat' }]); await settle(); await settle();
  dfd.calls.resolve[0]([{ id: 'old', title: 'Stale chat' }]); await settle(); await settle();
  check('an older opening\'s reply, landing while a NEWER dialog is on screen, is dropped (not just "modal hidden")',
    [...dfd.api.state().chats].map(c => c.title), ['Fresh chat']);
  const re = loadDialog({ chatsResponse: [{ id: 'y', title: 'Chat' }] });
  re.api.openWorkspaceJump(); const t1 = re.api.state().token; re.api.closeWorkspaceJump(); re.api.openWorkspaceJump();
  check('every opening gets its own token', re.api.state().token > t1, true);
  const bad = loadDialog({ fetchOk: false, chatsResponse: [] }); bad.api.openWorkspaceJump(); await settle(); await settle();
  check('a failed fetch leaves the pages usable', [btns(bad).length > 5, [...bad.api.state().chats]], [true, []]);
  const nowd = loadDialog({ workdir: '' }); nowd.api.openWorkspaceJump(); await settle();
  check('with no project open nothing is fetched', nowd.calls.fetches, []);

  // ── 4. wiring into the page ───────────────────────────────────────────────
  console.log('\n4. wiring');
  const tabs = lift('renderTabs');
  check('renderTabs draws the dot from tabDotKind, reading the per-tab state without creating it',
    [/tabDotKind\(tab, tabState\[tab\.id\]\)/.test(tabs), /getTS\(/.test(tabs)], [true, false]);
  const block = (from, to) => { const a = html.indexOf(from); assert.notStrictEqual(a, -1, from); return html.slice(a, html.indexOf(to, a)); };
  check('every place that sets or clears the waiting state repaints the bar',
    [
      /renderTabs\(\)/.test(block("    case 'input_needed': {", "    case 'engine_prompt_answer_result'")),
      /renderTabs\(\)/.test(block("    case 'input_resolved': {", "    case 'ask_user':")),
      /renderTabs\(\)/.test(block('        ts._pendingAskUser.push(d);', '_bgNotify')),
      /renderTabs\(\)/.test(block('const _ts = getTS(activeTabId); if (_ts._inputNeeded)', ' }\n')),
      /renderTabs\(\)/.test(block('      _askTs._pendingAskUser = [];', '    }\n')),
    ], [true, true, true, true, true]);
  check('the trigger has the keyboard handler and a listbox for the results',
    [/id="workspaceJumpSearch"[^>]*onkeydown="workspaceJumpKey\(event\)"/.test(html), /id="workspaceJumpResults"[^>]*role="listbox"/.test(html)], [true, true]);
  check('tab.waiting exists once per UI language', (html.match(/["']tab\.waiting["']:/g) || []).length, 5);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(err => { console.error(err.stack || err); process.exit(1); });
