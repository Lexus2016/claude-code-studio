// Release 9.0.0, track N — "a chat needs you", said three ways: a counter in the page title, an OS
// notification while the page is not being looked at, and a mark on the Activity row.
//
// Runs the REAL functions of public/index.html on a small fake DOM and a fake Notification. The
// things that are easy to get wrong, and that this test pins:
//  - the title counts chats that WAIT, not chats that are `done` (that flag stays set until the next
//    turn, so counting it would never return to zero) and has ONE writer;
//  - a permission is asked for from a CLICK only (the one `Notification.requestPermission(` call), never
//    from an event — current browsers ignore it there;
//  - an OS notification never carries a word the model wrote, and never appears for a page the user is in;
//  - an unknown kind (`constructor`, `__proto__`) is not a title lookup.
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadFn, loadConst } from './_load.mjs';

const PAGE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../public/index.html'), 'utf8');
const noComments = src => src.split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
const CODE = noComments(PAGE);

// ── fakes ────────────────────────────────────────────────────────────────────────────────────────
class FakeNotification {
  static permission = 'default';
  static answer = null;                      // what the browser answers when a click asks
  static asked = 0;
  static made = [];
  static async requestPermission() { FakeNotification.asked++; if (FakeNotification.answer) FakeNotification.permission = FakeNotification.answer; return FakeNotification.permission; }
  constructor(title, opts) { this.title = title; this.opts = opts; this.closed = false; FakeNotification.made.push(this); }
  close() { this.closed = true; }
}
const store = {};
function fresh({ permission = 'default', secure = true, hidden = false, focused = true, pref } = {}) {
  FakeNotification.permission = permission; FakeNotification.answer = null; FakeNotification.asked = 0; FakeNotification.made = [];
  for (const k of Object.keys(store)) delete store[k];
  if (pref !== undefined) store.cc_notify = pref;
  globalThis.Notification = FakeNotification;
  globalThis.window = { isSecureContext: secure, focusCalls: 0, focus() { this.focusCalls++; }, addEventListener() {} };
  globalThis.localStorage = { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
  const els = {};
  const mk = id => (els[id] = els[id] || { id, style: {}, attrs: {}, textContent: '', setAttribute(k, v) { this.attrs[k] = v; } });
  globalThis.$i = id => mk(id);
  let title = 'initial'; let titleWrites = 0;
  globalThis.document = { hidden, hasFocus: () => focused, get title() { return title; }, set title(v) { title = v; titleWrites++; }, get titleWrites() { return titleWrites; } };
  globalThis.t = k => k;
  globalThis.toasts = []; globalThis.toast = (m, err) => globalThis.toasts.push([m, !!err]);
  globalThis.opened = []; globalThis.activityOpen = (s, p) => globalThis.opened.push([s, p]);
  globalThis.openTabs = []; globalThis.tabState = {}; globalThis.projects = []; globalThis.curProjectId = null;
  return { els, doc: globalThis.document };
}

globalThis.tabDotKind = loadFn('tabDotKind');
const attentionCount = loadFn('attentionCount'); globalThis.attentionCount = attentionCount;
const updateDocTitle = loadFn('updateDocTitle');
const sysNotifyState = loadFn('sysNotifyState');
const _plainText = loadFn('_plainText'); globalThis._plainText = _plainText;
const sysNotify = loadFn('sysNotify');
const _pageUnseen = loadFn('_pageUnseen'); globalThis._pageUnseen = _pageUnseen;
globalThis._notifyIcon = loadFn('_notifyIcon');
globalThis.sysNotify = sysNotify; globalThis.sysNotifyState = sysNotifyState;
globalThis._ATTENTION_TITLE = loadConst('_ATTENTION_TITLE');
globalThis.NOTIFY_PREF_KEY = 'cc_notify';
const attentionNotify = loadFn('attentionNotify');
const paintNotifyBtn = loadFn('paintNotifyBtn'); globalThis.paintNotifyBtn = paintNotifyBtn;
const toggleSysNotify = loadFn('toggleSysNotify');
globalThis.escH = loadFn('escH');
globalThis._actElapsed = loadFn('_actElapsed');
const _actItemHtml = loadFn('_actItemHtml');

// ── the title ────────────────────────────────────────────────────────────────────────────────────
test('the counter counts chats that WAIT — not generating, not done', () => {
  fresh();
  openTabs.push({ id: 'a', generating: true }, { id: 'b', done: true }, { id: 'c', generating: true }, { id: 'd' }, { id: 'e', done: true });
  tabState.c = { _inputNeeded: { prompt: 'Allow?' } };                        // an engine prompt (also generating: a turn is open)
  tabState.d = { _pendingAskUser: [{ requestId: 'r1' }] };                    // a question queued for a background tab
  tabState.e = { _pendingAskUser: [] };                                        // answered: an empty queue is not waiting
  assert.strictEqual(attentionCount(), 2);
  tabState.c._inputNeeded = null;
  assert.strictEqual(attentionCount(), 1, 'it falls back as soon as the answer is given');
});

test('document.title is "(N) base", the base is the project or the product, and it is written only on a change', () => {
  const { doc } = fresh();
  updateDocTitle();
  assert.strictEqual(doc.title, 'Claude Code Studio');
  projects.push({ id: 'p1', name: 'My <b>App</b>' }); curProjectId = 'p1';
  globalThis.curProjectId = 'p1';
  updateDocTitle();
  assert.strictEqual(doc.title, 'My <b>App</b>', 'the title is text: nothing escapes or renders it');
  const writes = doc.titleWrites;
  updateDocTitle(); updateDocTitle();
  assert.strictEqual(doc.titleWrites, writes, 'an unchanged title is not written again');
  openTabs.push({ id: 'x', generating: true }, { id: 'y', generating: true });
  tabState.x = { _inputNeeded: {} }; tabState.y = { _pendingAskUser: [{}] };
  updateDocTitle();
  assert.strictEqual(doc.title, '(2) My <b>App</b>');
});

test('updateDocTitle never throws: state that does not exist yet (boot) is not an error', () => {
  fresh();
  globalThis.openTabs = undefined;
  assert.doesNotThrow(() => updateDocTitle());
});

test('there is ONE writer of document.title in the page, and renderProjects / renderTabs both call it', () => {
  assert.strictEqual((CODE.match(/document\.title\s*=/g) || []).length, 1, 'a second writer is the regression');
  const rp = loadFn('renderProjects').toString(); const rt = loadFn('renderTabs').toString();
  assert.ok(rp.includes('updateDocTitle()') && rt.includes('updateDocTitle()'));
});

// ── the permission ───────────────────────────────────────────────────────────────────────────────
test('sysNotifyState: unsupported / denied / ask / on / off — and an unset switch counts as on', () => {
  fresh({ secure: false, permission: 'granted' }); assert.strictEqual(sysNotifyState(), 'unsupported', 'LAN http: no permission exists');
  fresh(); delete globalThis.Notification; assert.strictEqual(sysNotifyState(), 'unsupported');
  fresh({ permission: 'denied' }); assert.strictEqual(sysNotifyState(), 'denied');
  fresh({ permission: 'default' }); assert.strictEqual(sysNotifyState(), 'ask');
  fresh({ permission: 'granted' }); assert.strictEqual(sysNotifyState(), 'on', 'a permission granted before the switch existed keeps working');
  fresh({ permission: 'granted', pref: '0' }); assert.strictEqual(sysNotifyState(), 'off');
  fresh({ permission: 'granted', pref: '1' }); assert.strictEqual(sysNotifyState(), 'on');
  fresh({ permission: 'granted' }); globalThis.localStorage = { getItem() { throw new Error('blocked'); } };
  assert.strictEqual(sysNotifyState(), 'on', 'a browser that blocks storage must not turn notifications off');
});

test('the permission is asked for in ONE place, and only the click handler is that place', async () => {
  assert.strictEqual((CODE.match(/Notification\.requestPermission\(/g) || []).length, 1);
  assert.strictEqual((CODE.match(/new Notification\(/g) || []).length, 1, 'every notification goes through sysNotify');
  fresh({ permission: 'default' });
  // a finished turn on a page nobody is looking at: it must NOT ask
  fresh({ permission: 'default', hidden: true });
  attentionNotify('done', 't1', { tab: { title: 'Chat' } }, '');
  assert.strictEqual(FakeNotification.asked, 0, 'an event never asks');
  assert.strictEqual(FakeNotification.made.length, 0);
});

test('toggleSysNotify: ask → granted turns it on; ask → denied says how to undo it; on/off flip; denied only explains', async () => {
  const a = fresh({ permission: 'default' });
  FakeNotification.answer = 'granted';                           // what the browser answers when asked
  await toggleSysNotify();
  assert.strictEqual(FakeNotification.asked, 1);
  assert.strictEqual(store.cc_notify, '1');
  assert.deepStrictEqual(toasts.at(-1), ['notify.enabled', false]);
  assert.strictEqual(a.els.notifyBtn.attrs['aria-pressed'], 'true', 'the button repaints');

  await toggleSysNotify();                                       // on → off
  assert.strictEqual(store.cc_notify, '0'); assert.deepStrictEqual(toasts.at(-1), ['notify.disabled', false]);
  assert.strictEqual(a.els.notifyBtn.attrs['aria-pressed'], 'false');
  await toggleSysNotify();                                       // off → on
  assert.strictEqual(store.cc_notify, '1');
  assert.strictEqual(FakeNotification.asked, 1, 'flipping an already-granted switch never asks again');

  fresh({ permission: 'default' }); FakeNotification.answer = 'denied';
  await toggleSysNotify();
  assert.deepStrictEqual(toasts.at(-1), ['notify.denied.tip', true]);
  assert.strictEqual(store.cc_notify, undefined, 'a refusal stores no preference');

  fresh({ permission: 'denied' });
  await toggleSysNotify();
  assert.strictEqual(FakeNotification.asked, 0, 'a blocked site cannot be asked again; the user is told where to change it');
  assert.deepStrictEqual(toasts.at(-1), ['notify.denied.tip', true]);

  fresh({ permission: 'default' });                              // the prompt is dismissed: still 'default'
  await toggleSysNotify();
  assert.strictEqual(toasts.length, 0, 'a dismissed prompt is not an error and not a success');
});

test('paintNotifyBtn: hidden where unsupported; the state is WORDS, aria-pressed only when on', () => {
  let a = fresh({ secure: false }); paintNotifyBtn();
  assert.strictEqual(a.els.notifyBtn.style.display, 'none');
  for (const [perm, pref, key, pressed] of [['default', undefined, 'notify.btn.ask', 'false'], ['granted', undefined, 'notify.btn.on', 'true'],
    ['granted', '0', 'notify.btn.off', 'false'], ['denied', undefined, 'notify.btn.denied', 'false']]) {
    a = fresh({ permission: perm, pref }); paintNotifyBtn();
    assert.strictEqual(a.els.notifyBtn.style.display, '');
    assert.strictEqual(a.els.notifyBtnLabel.textContent, key);
    assert.strictEqual(a.els.notifyBtn.attrs['aria-label'], key);
    assert.strictEqual(a.els.notifyBtn.attrs['aria-pressed'], pressed);
    assert.strictEqual(a.els.notifyBtn.attrs['data-tip'], perm === 'denied' ? 'notify.denied.tip' : key);
  }
});

// ── the notification ─────────────────────────────────────────────────────────────────────────────
test('sysNotify: nothing unless the state is on; plain text, capped, control characters gone; a click opens the chat', () => {
  fresh({ permission: 'default' });
  assert.strictEqual(sysNotify({ title: 'x' }), false); assert.strictEqual(FakeNotification.made.length, 0);
  fresh({ permission: 'granted', pref: '0' });
  assert.strictEqual(sysNotify({ title: 'x' }), false);

  fresh({ permission: 'granted' });
  const ok = sysNotify({ title: 'T'.repeat(300) + '\u0007\u0000', body: 'line1\nline2\u001b[31m<img src=x onerror=alert(1)>' + 'B'.repeat(400), tag: 'k1', sessionId: 's9', projectId: 'p9' });
  assert.strictEqual(ok, true);
  const n = FakeNotification.made[0];
  assert.strictEqual(n.title.length, 120);
  assert.ok(!/[\u0000-\u001f]/.test(n.title) && !/[\u0000-\u001f]/.test(n.opts.body), 'no control characters reach the OS');
  assert.strictEqual(n.opts.body.length, 200);
  assert.ok(n.opts.body.startsWith('line1 line2'), 'markup is just characters in a notification');
  assert.strictEqual(n.opts.tag, 'k1');
  n.onclick();
  assert.deepStrictEqual(opened, [['s9', 'p9']]);
  assert.strictEqual(window.focusCalls, 1); assert.strictEqual(n.closed, true);

  fresh({ permission: 'granted' });
  sysNotify({ title: 'no chat' });
  assert.strictEqual(FakeNotification.made[0].onclick, undefined, 'a notification with no chat is not clickable');
  fresh({ permission: 'granted' });
  const thrower = globalThis.Notification; globalThis.Notification = class { constructor() { throw new Error('os refused'); } static get permission() { return 'granted'; } };
  assert.strictEqual(sysNotify({ title: 'x' }), false, 'an OS that refuses is not an error in the page');
  globalThis.Notification = thrower;
});

test('the notification carries the page\'s own icon — there is no /favicon.ico to ask for', () => {
  fresh({ permission: 'granted' });
  sysNotify({ title: 'x' });
  assert.strictEqual(FakeNotification.made[0].opts.icon, undefined, 'no <link> in the page: no icon rather than a 404');
  fresh({ permission: 'granted' });
  globalThis.document.querySelector = (sel) => (sel === 'link[rel~="icon"]' ? { href: 'data:image/svg+xml,<svg/>' } : null);
  sysNotify({ title: 'x' });
  assert.strictEqual(FakeNotification.made[0].opts.icon, 'data:image/svg+xml,<svg/>');
  assert.ok(!/['"]\/favicon\.ico['"]/.test(CODE), 'a path that does not exist is a console error on every notification');
});

test('the control is painted at boot, not only on a language switch or a focus', () => {
  const at = PAGE.indexOf('_i18nDynReady = true;');
  assert.ok(at > 0 && PAGE.slice(at, at + 400).includes('paintNotifyBtn();'),
    'setLang() at boot runs while _i18nDynReady is false, so nothing repaints the control: it stayed hidden');
});

test('attentionNotify: only a page nobody is looking at; one notification per chat and kind; fixed titles', () => {
  const chat = { tab: { title: 'Fix the build' }, projId: 'p1' };
  const setup = (o) => { fresh({ permission: 'granted', ...o }); projects.push({ id: 'p1', name: 'Shop' }); };

  setup({ hidden: false, focused: true });
  assert.strictEqual(attentionNotify('done', 't1', chat, ''), false, 'the page is in front: the in-page rail is enough');
  assert.strictEqual(FakeNotification.made.length, 0);

  setup({ hidden: true });
  assert.strictEqual(attentionNotify('done', 't1', chat, ''), true);
  setup({ hidden: false, focused: false });
  assert.strictEqual(attentionNotify('input', 't1', chat, ''), true, 'another window has the focus: the page is not seen');
  const n = FakeNotification.made[0];
  assert.strictEqual(n.title, 'notify.title.input');
  assert.strictEqual(n.opts.body, 'Shop › Fix the build', 'project and chat NAME — nothing the model wrote');
  assert.strictEqual(n.opts.tag, 'ccs-input-t1', 'the same chat and kind replaces its notification instead of stacking');

  setup({ hidden: true });
  for (const [k, key] of [['done', 'notify.title.done'], ['error', 'notify.title.error'], ['ask', 'notify.title.ask']]) {
    attentionNotify(k, 'tt', chat, ''); assert.strictEqual(FakeNotification.made.at(-1).title, key);
  }
  const before = FakeNotification.made.length;
  for (const bad of ['constructor', '__proto__', 'hasOwnProperty', 'toString', '', undefined, null, 'DONE']) {
    assert.strictEqual(attentionNotify(bad, 'tt', chat, ''), false, `kind ${String(bad)} is not a title lookup`);
  }
  assert.strictEqual(FakeNotification.made.length, before);

  setup({ hidden: true }); const noProj = attentionNotify('done', 'z', { tab: { title: 'Only chat' } }, '');
  assert.strictEqual(noProj, true); assert.strictEqual(FakeNotification.made[0].opts.body, 'Only chat');
});

test('wiring: five call sites, each passes NO text (the OS keeps what it shows); the rate-limit alert uses the same gate', () => {
  const calls = [...CODE.matchAll(/attentionNotify\('(done|error|input|ask)', tabId, found, ([^)]*)\)/g)];
  assert.deepStrictEqual(calls.map(c => c[1]).sort(), ['ask', 'ask', 'done', 'error', 'input']);
  assert.ok(calls.every(c => c[2] === "''"), 'a call site that passes d.prompt / d.error / a question leaks model text into the notification center');
  const rl = noComments(loadFn('_rlBrowserNotify').toString());
  assert.ok(rl.includes('sysNotify(') && !rl.includes('requestPermission') && !rl.includes('new Notification'));
  // the done call precedes the line that marks the tab done, and is skipped for a Kanban subtask frame
  assert.ok(CODE.includes("if (!d.taskId) attentionNotify('done'"));
});

// ── the Activity row ─────────────────────────────────────────────────────────────────────────────
test('a live Activity row says "waiting for you" on a second line — and every other row is byte-identical to main', () => {
  const base = { session_id: 's1', title: 'Chat <1>', source: 'web', started_at: 0, status: 'running', project_name: 'P' };
  // The literals below were rendered by the page as it is on `main` (before this change), not written by hand:
  // a row that is not waiting must not move by one character.
  const MAIN = {
    plain: `<div class="act-item" onclick="activityOpen('s1','')"><span class="act-dot run"></span><span class="act-name" title="Chat &lt;1&gt;">Chat &lt;1&gt;</span><span class="act-src">web</span><span class="act-proj">P</span></div>`,
    timed: `<div class="act-item" onclick="activityOpen('s1','')"><span class="act-dot run"></span><span class="act-name" title="Chat &lt;1&gt;">Chat &lt;1&gt;</span><span class="act-src">web</span><span class="act-proj">P</span><span class="act-meta act-timer" data-start="1700000000000">2m</span></div>`,
    recovering: `<div class="act-item" onclick="activityOpen('s1','')"><span class="act-dot recovering"></span><span class="act-name" title="Chat &lt;1&gt;">Chat &lt;1&gt;</span><span class="act-src">web</span><span class="act-proj">P</span><span class="act-meta">↻ act.recovering</span></div>`,
    noSession: `<div class="act-item act-static" ><span class="act-dot run"></span><span class="act-name" title="Chat &lt;1&gt;">Chat &lt;1&gt;</span><span class="act-src">web</span><span class="act-proj">P</span></div>`,
    bots: `<div class="act-item" onclick="activityOpen('s1','')"><span class="act-dot run"></span><span class="act-name" title="Chat &lt;1&gt;">Chat &lt;1&gt;</span><span class="act-bots"><span class="act-bot" title="@@dev">Ddev</span><span class="act-bot gone" title="@@gone — bot.deleted">🤖gone</span></span><span class="act-src">web</span><span class="act-proj">P</span></div>`,
  };
  const realElapsed = globalThis._actElapsed;
  globalThis._actElapsed = () => '2m';
  try {
    const cases = {
      plain: base,
      timed: { ...base, started_at: 1700000000000 },
      recovering: { ...base, status: 'recovering' },
      noSession: { ...base, session_id: undefined },
      bots: { ...base, bots: [{ id: 'dev', avatar: 'D' }, { id: 'gone', deleted: true }] },
    };
    for (const [k, v] of Object.entries(cases)) {
      assert.strictEqual(_actItemHtml(v, 'live'), MAIN[k], k + ': a row that is not waiting changed');
      assert.strictEqual(_actItemHtml({ ...v, waiting: undefined }, 'live'), MAIN[k], k + ': waiting:undefined must be the same row');
    }
  } finally { globalThis._actElapsed = realElapsed; }

  const waiting = _actItemHtml({ ...base, waiting: 'question' }, 'live');
  assert.ok(waiting.includes('act-dot wait') && waiting.includes('act-meta act-wait'));
  assert.ok(waiting.includes('>act.waiting<'), 'the state is a word, not only the amber dot');
  // The geometry rule. On one line the label, source, project and timer (all flex-shrink:0) starved the name:
  // measured in a browser at the sidebar's 223 px it got 39 px, and 0 px with a longer project name. So the name is
  // the second child of the row and everything else lives in its own block AFTER it, which the CSS puts on line two.
  assert.ok(waiting.includes('act-item act-item-wait'));
  const iName = waiting.indexOf('class="act-name"'), iSecond = waiting.indexOf('class="act-second"');
  assert.ok(iName > 0 && iSecond > iName, 'the name comes first');
  const second = waiting.slice(iSecond);
  assert.ok(second.includes('act-wait') && second.includes('act-src') && second.includes('act-proj'), 'label, source and project are on the second line');
  assert.ok(!waiting.slice(0, iSecond).includes('act-wait') && !waiting.slice(0, iSecond).includes('act-src'), 'nothing but the dot and the name on line one');
  assert.ok(waiting.endsWith('>act.waiting</span></span></div>'), 'the label is the last thing INSIDE the second-line block, not a sibling after it (a third flex item)');
  assert.ok(PAGE.includes('.act-item.act-item-wait { flex-wrap: wrap;') && PAGE.includes('.act-item.act-item-wait .act-second { flex: 1 1 100%;'), 'the two CSS rules that make it two lines');
  const hostile = _actItemHtml({ ...base, waiting: '<img src=x onerror=alert(1)>' }, 'live');
  assert.ok(!hostile.includes('<img'), 'the value only decides IF; the text is ours');
  assert.ok(_actItemHtml({ ...base, status: 'recovering', waiting: 'prompt' }, 'live').includes('act-dot recovering'), 'a recovering run is not relabelled');
  assert.ok(CODE.includes("chatRow(it, it.waiting ? t('act.waiting') : t('act.live'))"), 'the Global workspace row says it too');
});

test('the control is in the More menu, hidden until the browser can offer notifications, and relabelled on a language switch', () => {
  assert.ok(/<button class="hb" id="notifyBtn" onclick="toggleSysNotify\(\)" style="display:none" aria-pressed="false">/.test(PAGE));
  const list = (PAGE.match(/const I18N_RERENDER = \[([\s\S]*?)\];/) || [])[1] || '';
  assert.ok(/'paintNotifyBtn'/.test(list), 'I18N_RERENDER must repaint it');   // membership, not its neighbours
});
