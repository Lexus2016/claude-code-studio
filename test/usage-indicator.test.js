'use strict';

// Issue #157 — the subscription usage chip must be visible at all times, per window.
//
// Before this change `updateRateLimit()` returned early for `status: 'allowed'` below the
// warning threshold and cleared the badge, so the studio showed nothing until the limit
// was close, and the single `_rlInfo` slot forgot one window whenever the other arrived
// (five_hour and seven_day are separate events of the same frame type).
//
// Run: node test/usage-indicator.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const idxSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

let pass = 0, fail = 0;
function check(label, fn) {
  try { fn(); pass++; console.log(`  ok   ${label}`); }
  catch (e) { fail++; console.error(`  FAIL ${label} — ${e.message}`); }
}

function lift(src, name) {
  let at = src.indexOf(`function ${name}(`);
  assert.notEqual(at, -1, `${name} must exist`);
  const end = src.indexOf('\n}', at);
  assert.notEqual(end, -1, `${name} must have a top-level closing brace`);
  return src.slice(at, end + 2);
}

// ── A DOM double small enough to state the contract, large enough to render into ──
function fakeNode(tag) {
  const node = {
    tagName: tag || 'div', children: [], className: '', id: '', title: '', style: {}, _text: '',
    classList: {
      _set: new Set(),
      toggle(c, on) { const want = on === undefined ? !this._set.has(c) : !!on; want ? this._set.add(c) : this._set.delete(c); return want; },
      add(...cs) { cs.forEach(c => this._set.add(c)); },
      remove(...cs) { cs.forEach(c => this._set.delete(c)); },
      contains(c) { return this._set.has(c); },
    },
    append(...kids) { kids.forEach(k => { node.children.push(k); if (k && k.id) nodes[`#${k.id}`] = k; }); },
    appendChild(k) { node.append(k); return k; },
  };
  Object.defineProperty(node, 'textContent', {
    get() { return node._text; },
    set(v) { node._text = String(v); if (v === '') node.children.length = 0; },
  });
  return node;
}
let nodes = {};

const T = {
  'rl.short.five_hour': '5h', 'rl.short.seven_day': '7d',
  'rl.title.warn': 'Limit approaching', 'rl.title.crit': 'Limit critical!',
  'rl.title.usage': 'Subscription usage',
  'rl.key.used': 'Used', 'rl.key.left': 'Left', 'rl.key.reset': 'Resets', 'rl.key.updated': 'Updated',
  'rl.age.now': 'just now', 'rl.age.minutes': '{n} min ago',
  'rl.age.hours': '{n} h ago', 'rl.age.days': '{n} d ago',
  'rl.type.five_hour': '5-hour', 'rl.type.seven_day': '7-day',
  'rl.toast.80': '⚠️ {type} limit: 80% used',
  'rl.toast.90': '🔶 {type} limit: only 10% left!',
  'rl.toast.95': '🚫 {type} limit almost exhausted!',
};

function harness(seed) {
  nodes = {};
  const store = Object.assign({}, seed || {});
  const ctx = {
    localStorage: {
      getItem: k => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: k => { delete store[k]; },
    },
    document: { hidden: false, createElement: tag => fakeNode(tag) },
    t: key => (Object.prototype.hasOwnProperty.call(T, key) ? T[key] : key),
    uiLocale: () => 'en-GB',
    $i: id => nodes['#' + id] || (nodes['#' + id] = fakeNode('div')),
    setInterval: () => 1,
    clearInterval: () => {},
    closeRlModal: () => {},
    toast: (msg) => { ctx.toasts.push(msg); },
    toasts: [],
    _rlShowModal: () => {},
    _rlBrowserNotify: () => {},
    _rlInfo: null, _rlCountdownTimer: null, _rlLastAlertedPct: 0,
    _rlModalShown: false, _rlLastNotifyTs: 0,
    RL_THRESHOLDS: [80, 90, 95],
    RL_NOTIFY_COOLDOWN: 300000,
    RL_USAGE_KEY: 'rl_usage',
    RL_STORAGE_KEY: 'rl_info',
  };
  vm.createContext(ctx);
  const names = [
    '_rlTypeLabel', '_rlSave', '_rlUsageLoad', '_rlUsageSave', '_rlUsageNote', '_rlUsageFresh', '_rlPct', '_rlAgeLabel',
    '_rlTypeShort', '_rlRenderUsage', '_rlTick', '_rlClear', '_rlCheckThresholds', 'updateRateLimit',
  ];
  vm.runInContext(names.map(n => lift(idxSrc, n)).join('\n'), ctx);
  return { ctx, store, nodes };
}

const HOUR = 3600 * 1000;
const FUTURE = Math.floor((Date.now() + 4 * HOUR) / 1000);
const WEEK = Math.floor((Date.now() + 5 * 24 * HOUR) / 1000);
const PAST = Math.floor((Date.now() - HOUR) / 1000);

function seedState(over) {
  return { rl_usage: JSON.stringify(Object.assign({
    five_hour: { utilization: 0.43, resetsAt: FUTURE, status: 'allowed', ts: Date.now() - 2 * 60000 },
    seven_day: { utilization: 0.12, resetsAt: WEEK, status: 'allowed', ts: Date.now() - 2 * 60000 },
  }, over)) };
}

console.log('Per-window state (#157):');

check('a five_hour event does not erase the seven_day figure', () => {
  const { ctx } = harness();
  ctx._rlUsageNote({ rateLimitType: 'five_hour', utilization: 0.43, resetsAt: FUTURE, status: 'allowed' });
  ctx._rlUsageNote({ rateLimitType: 'seven_day', utilization: 0.12, resetsAt: WEEK, status: 'allowed' });
  const state = ctx._rlUsageLoad();
  assert.deepEqual(Object.keys(state).sort(), ['five_hour', 'seven_day']);
  assert.equal(state.five_hour.utilization, 0.43);
  assert.equal(state.seven_day.utilization, 0.12);
});

check('a window whose reset time passed is dropped, the other one is kept', () => {
  const { ctx } = harness(seedState({ five_hour: { utilization: 0.9, resetsAt: PAST, status: 'allowed', ts: Date.now() } }));
  const fresh = ctx._rlUsageFresh(ctx._rlUsageLoad());
  assert.deepEqual(Object.keys(fresh), ['seven_day']);
});

check('utilization is clamped to 0..1 and a missing value reads as 0', () => {
  const { ctx } = harness();
  ctx._rlUsageNote({ rateLimitType: 'five_hour', utilization: 1.4, resetsAt: FUTURE });
  ctx._rlUsageNote({ rateLimitType: 'seven_day', resetsAt: WEEK });
  const state = ctx._rlUsageLoad();
  assert.equal(state.five_hour.utilization, 1);
  assert.equal(state.seven_day.utilization, 0);
});

check('an event without a limit type changes nothing', () => {
  const { ctx } = harness();
  ctx._rlUsageNote({ utilization: 0.5 });
  assert.equal(Object.keys(ctx._rlUsageLoad()).length, 0);
});

console.log('\nChip rendering:');

check('the chip names every fresh window with its percentage', () => {
  const { ctx, nodes } = harness(seedState());
  ctx._rlRenderUsage();
  assert.equal(nodes['#rlBadgeLabel'].textContent, '5h 43% · 7d 12%');
  assert.equal(nodes['#rlBadge'].style.display, 'flex');
});

check('below the warning threshold it stays neutral, not an alert', () => {
  const { ctx, nodes } = harness(seedState());
  ctx._rlRenderUsage();
  assert.equal(nodes['#rlBadge'].classList.contains('rl-ok'), true);
  assert.equal(nodes['#rlBadge'].classList.contains('rl-crit'), false);
  assert.equal(nodes['#rl-tt-title-text'].textContent, 'Subscription usage');
});

check('the worst window colours the chip: 82% warns, 96% is critical', () => {
  const warn = harness(seedState({ seven_day: { utilization: 0.82, resetsAt: WEEK, status: 'allowed', ts: Date.now() } }));
  warn.ctx._rlRenderUsage();
  assert.equal(warn.nodes['#rlBadge'].classList.contains('rl-ok'), false);
  assert.equal(warn.nodes['#rlBadge'].classList.contains('rl-crit'), false);
  assert.equal(warn.nodes['#rl-tt-title-text'].textContent, 'Limit approaching');

  const crit = harness(seedState({ seven_day: { utilization: 0.96, resetsAt: WEEK, status: 'allowed', ts: Date.now() } }));
  crit.ctx._rlRenderUsage();
  assert.equal(crit.nodes['#rlBadge'].classList.contains('rl-crit'), true);
  assert.equal(crit.nodes['#rlBadgeLabel'].textContent, '5h 43% · 7d 96%');
  assert.equal(crit.nodes['#rl-tt-title-text'].textContent, 'Limit critical!');
});

check('the tooltip carries one block per window plus the age of the data', () => {
  const { ctx, nodes } = harness(seedState());
  ctx._rlRenderUsage();
  const body = nodes['#rl-tt-body'];
  // per window: heading, bar, used/reset row — then the updated row
  assert.equal(body.children.length, 7);
  assert.equal(body.children[0].textContent, '5-hour');
  assert.equal(body.children[3].textContent, '7-day');
  const usedRow = body.children[2];
  assert.match(usedRow.children[0].textContent, /Used · Resets/);
  assert.match(usedRow.children[1].textContent, /^43% · /);
  assert.equal(body.children[6].children[0].textContent, 'Updated');
  assert.equal(body.children[6].children[1].textContent, '2 min ago');
});

check('nothing fresh hides the chip instead of showing a made-up zero', () => {
  const stale = harness(seedState({
    five_hour: { utilization: 0.9, resetsAt: PAST, status: 'allowed', ts: Date.now() },
    seven_day: { utilization: 0.9, resetsAt: PAST, status: 'allowed', ts: Date.now() },
  }));
  stale.ctx._rlRenderUsage();
  assert.equal(stale.nodes['#rlBadge'].style.display, 'none');
});

check('the age label degrades from minutes to hours to days', () => {
  const { ctx } = harness();
  assert.equal(ctx._rlAgeLabel(Date.now()), 'just now');
  assert.equal(ctx._rlAgeLabel(Date.now() - 5 * 60000), '5 min ago');
  assert.equal(ctx._rlAgeLabel(Date.now() - 3 * HOUR), '3 h ago');
  assert.equal(ctx._rlAgeLabel(Date.now() - 2 * 24 * HOUR), '2 d ago');
});

console.log('\nupdateRateLimit — the behaviour the issue reported:');

check('an allowed event below the threshold now shows the chip instead of clearing it', () => {
  const { ctx, nodes } = harness();
  ctx.updateRateLimit({ status: 'allowed', utilization: 0.2, rateLimitType: 'five_hour', resetsAt: FUTURE });
  assert.equal(nodes['#rlBadge'].style.display, 'flex');
  assert.equal(nodes['#rlBadgeLabel'].textContent, '5h 20%');
  assert.equal(nodes['#rlBadge'].classList.contains('rl-ok'), true);
});

check('a rejected event still opens the modal and keeps the chip critical', () => {
  const { ctx, nodes } = harness();
  let modal = 0;
  ctx._rlShowModal = () => { modal++; };
  ctx.updateRateLimit({ status: 'rejected', utilization: 1, rateLimitType: 'five_hour', resetsAt: FUTURE });
  assert.equal(modal, 1);
  assert.equal(nodes['#rlBadge'].classList.contains('rl-crit'), true);
});

check('threshold toasts fire once per threshold and re-arm after a drop', () => {
  const { ctx, store } = harness();
  ctx._rlCheckThresholds({ rateLimitType: 'seven_day' }, 82);
  ctx._rlCheckThresholds({ rateLimitType: 'seven_day' }, 85);
  ctx._rlCheckThresholds({ rateLimitType: 'seven_day' }, 96);
  assert.equal(ctx.toasts.length, 3); // 80, then 90 and 95 as they are crossed — never twice
  ctx._rlCheckThresholds({ rateLimitType: 'seven_day' }, 40); // limit reset re-arms them
  ctx._rlCheckThresholds({ rateLimitType: 'seven_day' }, 90);
  assert.equal(ctx.toasts.length, 5); // a jump from reset straight to 90% crosses both 80 and 90
  assert.equal(Object.keys(JSON.parse(store.rl_usage || '{}')).length, 0); // alerts alone write no usage state
});

check('clearing forgets both stored keys and every state class', () => {
  const { ctx, store, nodes } = harness(seedState());
  ctx._rlRenderUsage();
  ctx._rlClear();
  assert.equal(store.rl_usage, undefined);
  assert.equal(store.rl_info, undefined);
  assert.equal(nodes['#rlBadge'].style.display, 'none');
  assert.equal(nodes['#rlBadge'].classList.contains('rl-ok'), false);
});

console.log('\nSource guards:');

check('the early return for an allowed event is gone', () => {
  const body = lift(idxSrc, 'updateRateLimit');
  assert.ok(!/status === 'allowed' && !info\.surpassedThreshold/.test(body), 'allowed+below-threshold must not return early');
  assert.match(body, /_rlRenderUsage\(\);/, 'the chip must be rendered on every event');
});

check('one renderer replaced the warn-only badge', () => {
  assert.equal(idxSrc.includes('function _rlRenderBadge('), false);
  assert.equal(idxSrc.includes('function _rlUpdateCountdown('), false);
  assert.equal(idxSrc.includes('function _rlRenderUsage('), true);
});

check('the tooltip body is a container the renderer fills per window', () => {
  assert.match(idxSrc, /<div id="rl-tt-body"><\/div>/);
  assert.equal(idxSrc.includes('id="rl-tt-type"'), false);
});

check('below the threshold the chip hides its pulse and its dismiss button', () => {
  assert.match(idxSrc, /#rlBadge\.rl-ok \.rl-dismiss \{ display:none; \}/);
  assert.match(idxSrc, /#rlBadge\.rl-ok \.rl-dot \{ animation:none/);
});

check('every new string exists in all five languages', () => {
  const langs = ['uk', 'en', 'ru', 'fr', 'he'];
  const keys = ['rl.short.five_hour', 'rl.short.seven_day', 'rl.title.usage', 'rl.key.updated',
    'rl.age.now', 'rl.age.minutes', 'rl.age.hours', 'rl.age.days'];
  for (const lang of langs) {
    const start = idxSrc.indexOf(`\n  ${lang}: {\n`);
    assert.notEqual(start, -1, `${lang} block must exist`);
    const block = idxSrc.slice(start, idxSrc.indexOf('\n  },', start));
    for (const key of keys) {
      assert.ok(block.includes(`'${key}'`) || block.includes(`"${key}"`), `${lang} misses ${key}`);
    }
  }
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
