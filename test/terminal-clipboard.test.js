'use strict';
// Issue #131 — terminal selection and clipboard in the live pane.
//
// The helpers are RUN, not regex-matched: the pure block and _createTerminal itself are
// cut out of public/index.html and evaluated in a vm with a fake xterm, a fake element
// and a fake clipboard. What must hold:
//   - Ctrl+Shift+C copies and Ctrl+Shift+V pastes; plain Ctrl+C stays SIGINT (returns
//     true so xterm forwards it), and Ctrl+Shift+V never reaches the TUI as ^V;
//   - macOS uses Cmd+C / Cmd+V and ignores the Ctrl+Shift form;
//   - copy-on-select is OFF by default, persists when turned on, and a right-button
//     mouseup never copies;
//   - the context menu lists Copy / Paste / Select all / Find / Copy on select, with
//     Copy disabled while there is no selection;
//   - the xterm options keep macOptionClickForcesSelection and drop word-select on
//     right-click;
//   - #153: the paste chord does NOT read the clipboard itself (the browser's own paste
//     event delivers the text — reading it too pasted twice) and never cancels that event;
//     "copy the last lines" reads xterm's buffer, joins soft-wrapped rows and works
//     without a selection; the copyText() fallback hands focus back to the pane.
//
// Run: node test/terminal-clipboard.test.js
const assert = require('assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

let failed = 0;
// A check may be async (#153 awaits the clipboard promise): its verdict is printed when it
// settles and the process waits for all of them, so a rejected assertion is a failure and
// not an unhandled rejection after a premature tick.
const pending = [];
function check(name, fn) {
  const ok = () => console.log(`  \u2713 ${name}`);
  const bad = (e) => { failed++; console.log(`  \u2717 ${name}\n    ${e.message}`); };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') pending.push(r.then(ok, bad)); else ok();
  } catch (e) { bad(e); }
}

console.log('Terminal selection & clipboard (#131, #153)');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

// The pure block: chord map, menu model, xterm options, copy-on-select flag.
const pureStart = html.indexOf('// \u2500\u2500 Terminal clipboard (#131)');
const pureEnd = html.indexOf('function _showTermMenu(');
assert.ok(pureStart > 0 && pureEnd > pureStart, 'terminal clipboard block not found in public/index.html');
const PURE = html.slice(pureStart, pureEnd);
assert.ok(!/document\.|addEventListener/.test(PURE), 'the pure block must not touch the DOM');

// #131 slice 2: the addon/find block sits between _pasteFromClipboard and
// _createTerminal, and _createTerminal calls into it, so the same sandbox needs it.
const addonsStart = html.indexOf('// \u2500\u2500 Terminal addons and find (#131)');
const addonsEnd = html.indexOf('// Build (once) the live terminal');
assert.ok(addonsStart > 0 && addonsEnd > addonsStart, 'terminal addons block not found in public/index.html');
const ADDONS = html.slice(addonsStart, addonsEnd);

// _createTerminal, from its own header to its top-level closing brace.
function liftFunction(src, name) {
  let at = src.indexOf(`function ${name}(`);
  assert.notEqual(at, -1, `${name} must exist in public/index.html`);
  const end = src.indexOf('\n}', at);
  assert.notEqual(end, -1, `${name} must have a top-level closing brace`);
  return src.slice(at, end + 2);
}
const CREATE = liftFunction(html, '_createTerminal');
const MENU_ITEM = liftFunction(html, 'termMenuItem');
const COPY_TAIL = liftFunction(html, 'copyTerminalTail');
const COPY_TEXT = liftFunction(html, 'copyText');

function fakeEl(tag) {
  const listeners = {};
  const el = {
    tag, className: '', dataset: {}, style: {}, children: [], removed: false,
    appendChild(c) { el.children.push(c); return c; },
    remove() { el.removed = true; },
    setAttribute() {}, focus() {},
    addEventListener(type, fn, capture) { (listeners[type] = listeners[type] || []).push(fn); (el.captures = el.captures || {})[type] = !!capture; },
    fire(type, ev) {
      const fns = listeners[type] || [];
      let last;
      for (const fn of fns) last = fn(ev);
      return last;
    },
    listenerCount(type) { return (listeners[type] || []).length; },
  };
  return el;
}

function load(opts = {}) {
  const store = new Map(Object.entries(opts.storage || {}));
  const clipboard = { copied: [], written: null, readText: opts.readText };
  const calls = { paste: 0, menu: [], revived: [], pasted: [] };
  const terms = new Map();
  const termHost = fakeEl('div');

  const localStorage = {
    getItem(k) { if (opts.storageThrows) throw new Error('denied'); return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { if (opts.storageThrows) throw new Error('denied'); store.set(k, String(v)); },
  };

  class FakeTerminal {
    constructor(options) { this.options = options; this._sel = ''; this.keyHandler = null; this.dataHandler = null; FakeTerminal.last = this; }
    loadAddon() {}
    open() {}
    attachCustomKeyEventHandler(fn) { this.keyHandler = fn; }
    onData(fn) { this.dataHandler = fn; }
    hasSelection() { return !!this._sel; }
    getSelection() { return this._sel; }
    selectAll() { this._sel = 'ALL'; }
    focus() { this.focused = true; }
  }
  const toasts = [];
  const copyCalls = [];

  const ctx = {
    navigator: { platform: opts.platform || 'Linux x86_64', clipboard: opts.noClipboardApi ? undefined : { readText: opts.readText } },
    localStorage,
    document: {
      documentElement: {},
      createElement: (tag) => fakeEl(tag),
    },
    window: { innerWidth: 1200, innerHeight: 800 },
    getComputedStyle: () => ({ getPropertyValue: () => '15px' }),
    $i: (id) => (id === 'termHost' ? termHost : null),
    isEnginePaneId: () => false,
    Terminal: FakeTerminal,
    FitAddon: { FitAddon: class { fit() {} } },
    copyText: (text) => { clipboard.copied.push(text); return opts.copyRejects ? Promise.reject(new Error('no')) : Promise.resolve(); },
    applyTermCtrl: (d) => d,
    _reviveTerminal: (sid, frame) => { calls.revived.push([sid, frame]); return true; },
    _connectTerminalWs: (sid) => { calls.ws = sid; },
    _pasteFromClipboard: () => { calls.paste++; },
    pasteToTerminal: (text, o) => { calls.pasted.push([text, o]); },
    _showTermMenu: (sid, x, y) => { calls.menu.push([sid, x, y]); },
    _terms: terms,
    _termSessionId: opts.termSessionId || null,
    termFindOpen: () => { calls.find = (calls.find || 0) + 1; },
    toast: (m, bad) => { toasts.push([m, !!bad]); },
    t: (k) => k,
  };
  vm.createContext(ctx);
  vm.runInContext(
    PURE + '\n' + ADDONS + '\n' + CREATE + '\n' + MENU_ITEM + '\n' + COPY_TAIL +
    '\nthis.api = { termChordAction, termOptions, termMenuItems, termCopyOnSelect, setTermCopyOnSelect, isMacPlatform, _createTerminal, termBufferTail, termMenuItem, copyTerminalTail, TERM_COPY_TAIL_LINES };',
    ctx,
  );
  return { api: ctx.api, ctx, store, clipboard, calls, terms, termHost, FakeTerminal, toasts };
}

const ev = (o) => Object.assign({ type: 'keydown', key: '', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false }, o);

// ── 1. chord map ────────────────────────────────────────────────────────────
check('Ctrl+Shift+C copies and Ctrl+Shift+V pastes on Linux/Windows', () => {
  const { api } = load();
  assert.strictEqual(api.termChordAction(ev({ key: 'c', ctrlKey: true, shiftKey: true }), { mac: false }), 'copy');
  assert.strictEqual(api.termChordAction(ev({ key: 'v', ctrlKey: true, shiftKey: true }), { mac: false }), 'paste');
});

check('plain Ctrl+C is left alone, so SIGINT still reaches the agent', () => {
  const { api } = load();
  assert.strictEqual(api.termChordAction(ev({ key: 'c', ctrlKey: true }), { mac: false }), null);
  assert.strictEqual(api.termChordAction(ev({ key: 'v', ctrlKey: true }), { mac: false }), null);
  assert.strictEqual(api.termChordAction(ev({ key: 'c', ctrlKey: true, shiftKey: true, altKey: true }), { mac: false }), null);
  assert.strictEqual(api.termChordAction(ev({ key: 'c', ctrlKey: true, shiftKey: true, metaKey: true }), { mac: false }), null);
  assert.strictEqual(api.termChordAction(ev({ key: 'x', ctrlKey: true, shiftKey: true }), { mac: false }), null);
  assert.strictEqual(api.termChordAction(ev({ key: '', ctrlKey: true, shiftKey: true }), { mac: false }), null);
});

check('macOS uses Cmd+C / Cmd+V and ignores the Ctrl+Shift form', () => {
  const { api } = load();
  assert.strictEqual(api.termChordAction(ev({ key: 'c', metaKey: true }), { mac: true }), 'copy');
  assert.strictEqual(api.termChordAction(ev({ key: 'v', metaKey: true }), { mac: true }), 'paste');
  assert.strictEqual(api.termChordAction(ev({ key: 'C', metaKey: true }), { mac: true }), 'copy', 'shift/caps do not matter');
  assert.strictEqual(api.termChordAction(ev({ key: 'c', ctrlKey: true, shiftKey: true }), { mac: true }), null);
  assert.strictEqual(api.termChordAction(ev({ key: 'c', metaKey: true, ctrlKey: true }), { mac: true }), null);
  assert.strictEqual(api.termChordAction(ev({ key: 'c' }), { mac: true }), null);
});

// ── 2. xterm options ────────────────────────────────────────────────────────
check('xterm options: Alt-drag selects on macOS, right-click is not word-select', () => {
  const { api } = load();
  const o = api.termOptions(14);
  assert.strictEqual(o.macOptionClickForcesSelection, true);
  assert.strictEqual(o.rightClickSelectsWord, false);
  assert.strictEqual(o.allowProposedApi, true, 'unicode11 needs it');
  assert.strictEqual(o.fontSize, 14);
  assert.strictEqual(o.scrollback, 10000);
});

// ── 3. copy-on-select setting ───────────────────────────────────────────────
check('copy-on-select is off by default and remembers being turned on', () => {
  const a = load();
  assert.strictEqual(a.api.termCopyOnSelect(), false, 'no stored value must mean off');
  a.api.setTermCopyOnSelect(true);
  assert.strictEqual(a.api.termCopyOnSelect(), true);
  assert.strictEqual(a.store.get('ccs:termCopyOnSelect'), '1');
  a.api.setTermCopyOnSelect(false);
  assert.strictEqual(a.api.termCopyOnSelect(), false, 'turning it back off must stick');
  const b = load({ storage: { 'ccs:termCopyOnSelect': '1' } });
  assert.strictEqual(b.api.termCopyOnSelect(), true);
});

check('a browser that refuses storage keeps copy-on-select off instead of throwing', () => {
  const { api } = load({ storageThrows: true });
  assert.strictEqual(api.termCopyOnSelect(), false);
  api.setTermCopyOnSelect(true); // must not throw
  assert.strictEqual(api.termCopyOnSelect(), false);
});

// ── 4. menu model ──────────────────────────────────────────────────────────
check('menu model: Copy is disabled without a selection, copy-on-select mirrors the setting', () => {
  const { api } = load();
  const none = api.termMenuItems({ hasSelection: false, copyOnSelect: false });
  assert.deepStrictEqual([...none.map(i => i.id)], ['copy', 'copyTail', 'paste', 'selectAll', 'find', 'copyOnSelect']);
  assert.deepStrictEqual([...none.map(i => i.labelKey)],
    ['term.menu.copy', 'term.menu.copyTail', 'term.menu.paste', 'term.menu.selectAll', 'term.menu.find', 'term.menu.copyOnSelect']);
  assert.strictEqual(none[0].enabled, false, 'Copy must be disabled with nothing selected');
  assert.strictEqual(none[1].enabled, true, '"Copy last lines" exists precisely for the no-selection case (#153)');
  assert.strictEqual(none[2].enabled, true);
  assert.strictEqual(none[3].enabled, true);
  assert.strictEqual(none[4].enabled, true, 'Find never depends on a selection');
  assert.strictEqual(none[5].checked, false);

  const some = api.termMenuItems({ hasSelection: true, copyOnSelect: true });
  assert.strictEqual(some[0].enabled, true);
  assert.strictEqual(some[5].checked, true);
});

// ── 5. wiring through _createTerminal ──────────────────────────────────────
check('_createTerminal builds xterm from termOptions()', () => {
  const { api, FakeTerminal } = load();
  api._createTerminal('ccsterm-1');
  assert.ok(FakeTerminal.last, 'no terminal was constructed');
  assert.strictEqual(FakeTerminal.last.options.macOptionClickForcesSelection, true);
  assert.strictEqual(FakeTerminal.last.options.rightClickSelectsWord, false);
  assert.ok(FakeTerminal.last.keyHandler, 'attachCustomKeyEventHandler was not called');
});

check('keydown wiring: copy returns false, paste returns false, Ctrl+C returns true', () => {
  const { api, FakeTerminal, clipboard, calls } = load();
  api._createTerminal('ccsterm-1');
  const h = FakeTerminal.last.keyHandler;

  FakeTerminal.last._sel = 'the selected text';
  assert.strictEqual(h(ev({ key: 'c', ctrlKey: true, shiftKey: true })), false, 'the chord must be swallowed');
  assert.deepStrictEqual(clipboard.copied, ['the selected text']);

  assert.strictEqual(h(ev({ key: 'v', ctrlKey: true, shiftKey: true })), false);
  assert.strictEqual(calls.paste, 0, 'the chord must not read the clipboard itself (#153): the paste event does the work');

  assert.strictEqual(h(ev({ key: 'c', ctrlKey: true })), true, 'Ctrl+C must reach the TUI as SIGINT');
  assert.strictEqual(h(ev({ key: 'a' })), true);

  assert.strictEqual(h({ type: 'keyup', key: 'c', ctrlKey: true, shiftKey: true }), true, 'keyup is not our business');
});

check('copy with no selection copies nothing but still swallows the chord', () => {
  const { api, FakeTerminal, clipboard } = load();
  api._createTerminal('ccsterm-1');
  FakeTerminal.last._sel = '';
  assert.strictEqual(FakeTerminal.last.keyHandler(ev({ key: 'c', ctrlKey: true, shiftKey: true })), false);
  assert.deepStrictEqual(clipboard.copied, []);
});

check('mouseup: no copy while copy-on-select is off, a copy once it is on', () => {
  const { api, clipboard, store } = load();
  const entry = api._createTerminal('ccsterm-1');
  entry.term._sel = 'dragged text';
  entry.host.fire('mouseup', { button: 0 });
  assert.deepStrictEqual(clipboard.copied, [], 'copy-on-select is supposed to be off by default');
  api.setTermCopyOnSelect(true);
  assert.strictEqual(store.get('ccs:termCopyOnSelect'), '1');
  entry.host.fire('mouseup', { button: 0 });
  assert.deepStrictEqual(clipboard.copied, ['dragged text']);
});

check('mouseup: a right-button release never copies, even with copy-on-select on', () => {
  const { api, clipboard } = load();
  const entry = api._createTerminal('ccsterm-1');
  api.setTermCopyOnSelect(true);
  entry.term._sel = 'still selected';
  entry.host.fire('mouseup', { button: 2 });
  assert.deepStrictEqual(clipboard.copied, [], 'the selection belongs to the context menu');
});

check('contextmenu opens the pane menu at the pointer and cancels the native one', () => {
  const { api, calls } = load();
  const entry = api._createTerminal('ccsterm-1');
  let prevented = 0, stopped = 0;
  const handled = entry.host.fire('contextmenu', {
    clientX: 40, clientY: 60,
    preventDefault: () => { prevented++; }, stopPropagation: () => { stopped++; },
  });
  assert.strictEqual(prevented, 1, 'the native menu must not open');
  assert.strictEqual(stopped, 1);
  assert.deepStrictEqual(calls.menu, [['ccsterm-1', 40, 60]]);
  assert.strictEqual(handled, undefined);
});

// ── 6. #153: the paste chord leaves the browser's paste event alone ───────────
check('paste chord: swallowed for xterm, never cancelled, never reads the clipboard', () => {
  for (const [platform, e] of [
    ['Linux x86_64', ev({ key: 'v', ctrlKey: true, shiftKey: true })],
    ['MacIntel', ev({ key: 'v', metaKey: true })],
  ]) {
    let readTextCalls = 0;
    const { api, FakeTerminal, calls } = load({ platform, readText: () => { readTextCalls++; return Promise.resolve('x'); } });
    api._createTerminal('ccsterm-1');
    let prevented = 0;
    const event = Object.assign({}, e, { preventDefault() { prevented++; }, stopPropagation() { prevented++; } });
    assert.strictEqual(FakeTerminal.last.keyHandler(event), false, platform + ': xterm must not also send ^V to the TUI');
    assert.strictEqual(prevented, 0, platform + ': cancelling the keydown cancels the paste event that carries the text');
    assert.strictEqual(calls.paste, 0, platform + ': _pasteFromClipboard would paste a second time');
    assert.strictEqual(readTextCalls, 0, platform + ': readText would paste a second time');
  }
});

// ── 6b. A keyboard paste goes to the SERVER, which asks tmux to bracket it ──────
// xterm brackets a paste (ESC[200~ … ESC[201~) only if IT saw the pane turn bracketed paste on. A
// viewer that attached after the program started never did — measured against xterm 5.3.0 it
// pastes `line one\rline two`, each newline an Enter. So the native `paste` event is taken in the
// capture phase and sent as a `paste` frame; tmux `paste-buffer -p` brackets exactly when the pane
// wants it. Not taken: a paste with no text.
check('the paste event is taken on the host in the CAPTURE phase (so xterm\'s own listener never runs)', () => {
  const { api, terms } = load();
  api._createTerminal('ccsterm-1');
  const host = terms.get('ccsterm-1').host;
  assert.strictEqual(host.listenerCount('paste'), 1);
  assert.strictEqual(host.captures.paste, true, 'a bubble-phase listener runs AFTER xterm and pastes twice');
});

check('the text goes out as ONE server-side paste for THIS pane, and the native event is cancelled', () => {
  const { api, terms, calls } = load();
  api._createTerminal('ccsterm-1');
  let prevented = 0, stopped = 0;
  terms.get('ccsterm-1').host.fire('paste', {
    clipboardData: { getData: (t) => (t === 'text/plain' ? 'line one\nline two' : '') },
    preventDefault() { prevented++; }, stopPropagation() { stopped++; },
  });
  assert.strictEqual(JSON.stringify(calls.pasted), JSON.stringify([['line one\nline two', { silent: true, sessionId: 'ccsterm-1' }]]));
  assert.deepStrictEqual([prevented, stopped], [1, 1], 'without both, xterm pastes it again');
  assert.strictEqual(calls.paste, 0, 'the clipboard is not read a second time');
});

check('Windows line endings are normalised before they reach the pane', () => {
  const { api, terms, calls } = load();
  api._createTerminal('ccsterm-1');
  terms.get('ccsterm-1').host.fire('paste', { clipboardData: { getData: () => 'a\r\nb\rc\nd' }, preventDefault() {}, stopPropagation() {} });
  assert.strictEqual(calls.pasted[0][0], 'a\nb\nc\nd');
});

check('a paste with no text (an image, files) is not ours: not cancelled, nothing sent', () => {
  const { api, terms, calls } = load();
  api._createTerminal('ccsterm-1');
  for (const cd of [{ getData: () => '' }, null, undefined, {}]) {
    let prevented = 0;
    terms.get('ccsterm-1').host.fire('paste', { clipboardData: cd, preventDefault() { prevented++; }, stopPropagation() {} });
    assert.strictEqual(prevented, 0);
  }
  assert.deepStrictEqual(calls.pasted, []);
});

check('pasteToTerminal accepts the pane the event landed in (the buttons ask for the active one)', () => {
  const at = html.indexOf('function pasteToTerminal(text, opts) {');
  assert.ok(at >= 0);
  const body = html.slice(at, html.indexOf('\n}\n', at));
  assert.ok(/opts\.sessionId && _terms\.has\(opts\.sessionId\)\) \? opts\.sessionId : _terminalPasteTarget\(\)/.test(body), 'sessionId must win, and only when that pane exists');
});

// ── 7. #153: copy the last lines of the buffer ────────────────────────────────
// A fake xterm buffer: rows of { text, wrapped }. translateToString(trimRight) trims only
// when asked, like the real one, so a wrongly-trimmed wrapped row would show.
function fakeBuffer(rows) {
  return {
    buffer: { active: {
      length: rows.length,
      getLine: (i) => rows[i] ? {
        isWrapped: !!rows[i].wrapped,
        translateToString: (trim) => (trim ? rows[i].text.replace(/\s+$/, '') : rows[i].text),
      } : undefined,
    } },
  };
}

check('termBufferTail: last N rows, blank rows under the prompt dropped, middle blanks kept', () => {
  const { api } = load();
  const rows = [{ text: 'old' }, { text: 'one' }, { text: '' }, { text: 'two   ' }, { text: '' }, { text: '   ' }];
  assert.strictEqual(api.termBufferTail(fakeBuffer(rows), 100), 'old\none\n\ntwo');
  assert.strictEqual(api.termBufferTail(fakeBuffer(rows), 2), '\ntwo', 'only the last 2 rows survive the cap');
  assert.strictEqual(api.termBufferTail(fakeBuffer([{ text: '' }, { text: '  ' }]), 10), '', 'an empty screen copies nothing');
});

check('termBufferTail: a soft-wrapped row is one logical line, and its seam keeps its spaces', () => {
  const { api } = load();
  // "npm run build  --flag" wrapped after a trailing space: the space is content.
  const rows = [{ text: 'cd /srv && npm run build ' }, { text: '--flag', wrapped: true }, { text: 'done' }];
  assert.strictEqual(api.termBufferTail(fakeBuffer(rows), 50), 'cd /srv && npm run build --flag\ndone');
  // The cap counts logical lines, not rows.
  assert.strictEqual(api.termBufferTail(fakeBuffer(rows), 1), 'done');
});

check('termBufferTail: a term with no buffer, or a nonsense cap, does not throw', () => {
  const { api } = load();
  assert.strictEqual(api.termBufferTail(null, 5), '');
  assert.strictEqual(api.termBufferTail({}, 5), '');
  assert.strictEqual(api.termBufferTail(fakeBuffer([{ text: 'a' }]), NaN), 'a', 'NaN falls back to the default cap');
  assert.strictEqual(api.termBufferTail(fakeBuffer([{ text: 'a' }]), -3), 'a');
  assert.ok(api.TERM_COPY_TAIL_LINES >= 100, 'the default cap must cover a few screens');
});

check('copyTerminalTail copies the buffer, with no selection, and says so', async () => {
  const { api, terms, clipboard, toasts } = load({ termSessionId: 'ccsterm-1' });
  const term = Object.assign(fakeBuffer([{ text: 'error: boom' }, { text: '$' }]), { hasSelection: () => false });
  terms.set('ccsterm-1', { term });
  assert.strictEqual(await api.copyTerminalTail(), true, 'no id means the pane on screen');
  assert.deepStrictEqual(clipboard.copied, ['error: boom\n$']);
  assert.deepStrictEqual(toasts.at(-1), ['term.copyTail.done', false]);
});

check('copyTerminalTail: an explicit id wins; empty, unknown and refused copies each get a toast', async () => {
  const a = load({ termSessionId: 'ccsterm-1' });
  a.terms.set('ccsterm-1', { term: fakeBuffer([{ text: 'on screen' }]) });
  a.terms.set('ccsterm-2', { term: fakeBuffer([{ text: 'other pane' }]) });
  await a.api.copyTerminalTail('ccsterm-2');
  assert.deepStrictEqual(a.clipboard.copied, ['other pane']);

  const empty = load({ termSessionId: 'ccsterm-1' });
  empty.terms.set('ccsterm-1', { term: fakeBuffer([{ text: '' }]) });
  assert.strictEqual(await empty.api.copyTerminalTail(), false);
  assert.deepStrictEqual(empty.toasts.at(-1), ['term.copyTail.empty', true]);
  assert.deepStrictEqual(empty.clipboard.copied, []);

  const none = load();
  assert.strictEqual(await none.api.copyTerminalTail(), false);
  assert.deepStrictEqual(none.toasts.at(-1), ['term.paste.notarget', true]);

  const refused = load({ termSessionId: 'ccsterm-1', copyRejects: true });
  refused.terms.set('ccsterm-1', { term: fakeBuffer([{ text: 'x' }]) });
  assert.strictEqual(await refused.api.copyTerminalTail(), false);
  assert.deepStrictEqual(refused.toasts.at(-1), ['term.copyTail.failed', true]);
});

check('the context-menu entry runs the same action; the visible button and the strings exist', async () => {
  const { api, terms, clipboard } = load();
  terms.set('ccsterm-1', { term: fakeBuffer([{ text: 'from the menu' }]) });
  api.termMenuItem('ccsterm-1', 'copyTail');
  await new Promise(r => setImmediate(r));
  assert.deepStrictEqual(clipboard.copied, ['from the menu']);
  // iOS Safari does not reliably fire `contextmenu` on a long press, so the menu entry alone
  // would leave a phone with no way in: the control must be in the markup.
  assert.ok(/id="termCopyBtn"[^>]*onclick="copyTerminalTail\(\)"/.test(html), 'the visible copy button is missing');
  for (const lang of ["'term.menu.copyTail'", '"term.menu.copyTail"']) assert.ok(html.includes(lang), 'missing ' + lang);
});

// ── 8. #153: the copyText() fallback gives the focus back ─────────────────────
function loadCopyText({ execResult = true, activeIsBody = false } = {}) {
  const log = [];
  const prev = { focus(opts) { log.push(['prev.focus', opts && opts.preventScroll]); } };
  const body = { children: [], appendChild(c) { c.parentNode = body; body.children.push(c); }, removeChild(c) { c.parentNode = null; body.children = body.children.filter(x => x !== c); } };
  const ctx = {
    navigator: {},               // no clipboard API: the plain-http path
    window: { isSecureContext: false },
    document: {
      body,
      activeElement: activeIsBody ? body : prev,
      createElement: () => ({
        style: {}, value: '', attrs: {},
        setAttribute(k, v) { this.attrs[k] = v; },
        focus() { log.push(['ta.focus']); }, select() { log.push(['ta.select']); },
        setSelectionRange(a, b) { log.push(['ta.range', a, b]); },
      }),
      execCommand: (c) => { log.push(['exec', c, body.children.length]); return execResult; },
    },
  };
  vm.createContext(ctx);
  vm.runInContext(COPY_TEXT + '\nthis.copyText = copyText;', ctx);
  return { copyText: ctx.copyText, log, body, prev };
}

check('copyText fallback: readonly textarea, explicit range, then focus returns to the pane', async () => {
  const { copyText, log, body } = loadCopyText();
  await copyText('hello');
  assert.deepStrictEqual(log.map(l => l[0]), ['ta.focus', 'ta.select', 'ta.range', 'exec', 'prev.focus']);
  assert.deepStrictEqual(log.find(l => l[0] === 'ta.range'), ['ta.range', 0, 5]);
  assert.deepStrictEqual(log.find(l => l[0] === 'exec'), ['exec', 'copy', 1], 'the textarea is in the DOM while the command runs');
  assert.strictEqual(body.children.length, 0, 'the helper textarea must be removed');
  assert.strictEqual(log.at(-1)[1], true, 'preventScroll, so a long page does not jump');
});

check('copyText fallback: a refused copy still removes the textarea and restores focus', async () => {
  const { copyText, log, body } = loadCopyText({ execResult: false });
  await assert.rejects(() => copyText('hello'), /copy failed/);
  assert.strictEqual(body.children.length, 0);
  assert.strictEqual(log.at(-1)[0], 'prev.focus');
});

check('copyText fallback: nothing focused (the body) means nothing to restore', async () => {
  const { copyText, log } = loadCopyText({ activeIsBody: true });
  await copyText('hello');
  assert.ok(!log.some(l => l[0] === 'prev.focus'));
});

Promise.all(pending).then(() => {
  if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nall checks passed');
});
