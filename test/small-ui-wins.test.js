// Release 9.0.0, track U — three small interface fixes, each verified against `main` before it
// was touched:
//
//   U1  Autoscroll detached only when a scroll EVENT ended more than 150 px from the bottom, so a
//       short scroll up (one wheel notch is ~100 px) read as "still following" and the next
//       streamed chunk pulled the page back down under the reader's hands.
//   U2  A question card (AskUserQuestion) could only be answered with the mouse; and a card with
//       options put the focus in the free-text "Other" row, where a digit is typed, not chosen.
//   U3  The header of a code block (language label + copy button) was selectable, so a drag over
//       a snippet copied "javascript Copy" with it.
//
// The real functions and listeners are lifted out of public/index.html and RUN in a vm with a
// small fake DOM, so a stray free variable throws here instead of silently killing the page.
//
// Run: node test/small-ui-wins.test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch { fail++; console.error(`  FAIL ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

// A slice of the page between two literal markers. A marker that moves must fail loudly: a slice
// that silently comes back empty would let every check below pass on nothing.
function between(from, to) {
  const a = html.indexOf(from), b = html.indexOf(to, a + from.length);
  assert.ok(a !== -1, `marker not found: ${from}`);
  assert.ok(b !== -1, `marker not found: ${to}`);
  return html.slice(a, b);
}

// ── U1. autoscroll ──────────────────────────────────────────────────────────────────────────
console.log('U1. autoscroll follows the gesture, not the distance');
const AUTOSCROLL = between('// ─── Autoscroll: follow the stream', '/* ═══════════════════════════════════════════════════════════\n   MINIMAP RAIL CONTROLLER');

function makePage({ scrollTop = 1000, scrollHeight = 2000, clientHeight = 600 } = {}) {
  const listeners = { msgs: {}, doc: {} };
  const msgsEl = {
    scrollTop, scrollHeight, clientHeight,
    addEventListener: (t, f) => { (listeners.msgs[t] = listeners.msgs[t] || []).push(f); },
  };
  let now = 1000;
  const btn = { classList: { _on: false, add() { this._on = true; }, remove() { this._on = false; } } };
  const ctx = {
    msgsEl, performance: { now: () => now }, userScrolled: false,
    document: { getElementById: () => btn, addEventListener: (t, f) => { (listeners.doc[t] = listeners.doc[t] || []).push(f); } },
    console,
  };
  vm.createContext(ctx);
  // `let userScrolled` lives in the page's top-level script; the lifted block assigns to it.
  vm.runInContext('var userScrolled = false;\n' + AUTOSCROLL + '\nthis._get = () => userScrolled; this._set = v => { userScrolled = v; }; this.next = autoscrollNext; this.canLeave = autoscrollCanLeave;', ctx);
  const fire = (area, type, ev = {}) => (listeners[area][type] || []).forEach(f => f(ev));
  return {
    ctx, msgsEl, btn,
    get away() { return ctx._get(); },
    tick(ms) { now += ms; },
    wheel(deltaY) { fire('msgs', 'wheel', { deltaY }); },
    scrollTo(top) { msgsEl.scrollTop = top; fire('msgs', 'scroll'); },
    key(key, target = { tagName: 'DIV' }) { fire('doc', 'keydown', { key, target }); },
    touch(...ys) { ys.forEach((y, i) => fire('msgs', i === 0 ? 'touchstart' : 'touchmove', { touches: [{ clientY: y }] })); },
    pointerdown(target) { fire('msgs', 'pointerdown', { target }); },
  };
}
const bottom = 2000 - 600;                 // scrollTop that puts the reader at the bottom

check('the decision table: at the bottom → follow; a gesture or far away → detach; the band keeps the last decision',
  [
    [0, false, false], [24, true, true], [25, false, false], [25, true, true], [100, false, false], [100, false, true],
    [100, true, false], [150, false, false], [151, false, false], [900, false, false],
  ].map(([fb, was, g]) => makePage().ctx.next(fb, was, g)),
  [false, false, false, true, false, true, true, false, true, true]);

{ // the bug: a short scroll up while following
  const p = makePage({ scrollTop: bottom });
  p.scrollTo(bottom);
  check('pinned at the bottom: following', p.away, false);
  p.wheel(-100);                                   // one wheel notch toward the past…
  check('a wheel notch up detaches at once, before any scroll event', p.away, true);
  p.scrollTo(bottom - 100);                        // …and the browser then scrolls 100 px
  check('…and the scroll event 100 px up (inside the old 150 px dead zone) keeps it detached', p.away, true);
  p.tick(5000);
  p.scrollTo(bottom - 90);                         // a late event, long after the gesture: still the last decision
  check('a later event in the band does not silently re-attach', p.away, true);
}
{ // re-attaching
  const p = makePage({ scrollTop: bottom });
  p.wheel(-100); p.scrollTo(bottom - 100);
  p.tick(1000);
  p.scrollTo(bottom - 40);
  check('still 40 px up: not back yet', p.away, true);
  p.scrollTo(bottom - 10);
  check('back within 24 px of the bottom: follows again', p.away, false);
  p.scrollTo(bottom);
  check('and at the bottom, of course', p.away, false);
}
{ // a wheel notch that ends at the bottom must not leave a stale detach behind
  const p = makePage({ scrollTop: bottom });
  p.wheel(-1); p.scrollTo(bottom - 3);
  check('a 3 px nudge up detaches momentarily but the event puts it right back (it ended at the bottom)', p.away, false);
}
{ // wheel DOWN is not a retreat
  const p = makePage({ scrollTop: bottom });
  p.wheel(+120);
  check('a wheel notch DOWN never detaches', p.away, false);
}
{ // a chat that does not scroll
  const p = makePage({ scrollTop: 0, scrollHeight: 500, clientHeight: 600 });
  p.wheel(-100);
  check('wheel-up on a chat with nothing above it does NOT detach (no scroll event would ever re-attach it)', p.away, false);
  const q = makePage({ scrollTop: 0, scrollHeight: 2000, clientHeight: 600 });
  q.wheel(-100);
  check('…nor at scrollTop 0 of a long chat (there is nothing further up to read)', q.away, false);
}
{ // touch
  const p = makePage({ scrollTop: bottom });
  p.touch(300, 300, 280);
  check('a finger moving UP the screen (reading further down) does not detach', p.away, false);
  p.touch(300, 330);
  check('a finger dragging DOWN (reading up) detaches', p.away, true);
}
{ // keys
  const p = makePage({ scrollTop: bottom });
  p.key('ArrowDown'); p.key('End');
  check('keys toward the bottom do not detach', p.away, false);
  p.key('PageUp', { tagName: 'TEXTAREA' });
  check('PageUp inside the composer is the composer\'s, not a retreat', p.away, false);
  p.key('PageUp', { tagName: 'DIV' });
  check('PageUp over the chat detaches', p.away, true);
  const q = makePage({ scrollTop: bottom });
  q.key('Home'); check('Home detaches', q.away, true);
  const r = makePage({ scrollTop: bottom });
  r.key('ArrowUp', { tagName: 'INPUT' }); check('ArrowUp in an input does not', r.away, false);
  const e = makePage({ scrollTop: bottom });
  e.key('ArrowUp', { tagName: 'DIV', isContentEditable: true }); check('ArrowUp in a contenteditable does not', e.away, false);
}
{ // the scrollbar
  const p = makePage({ scrollTop: bottom });
  p.pointerdown({ tagName: 'P' });
  check('a press on a message is not a scrollbar grab', p.away, false);
  p.pointerdown(p.msgsEl);
  check('a press on the scroller itself (its scrollbar) detaches', p.away, true);
}
{ // the pre-existing far-jump rule survives
  const p = makePage({ scrollTop: bottom });
  p.scrollTo(100);
  check('a jump far up with no gesture (find, minimap, Home via script) still detaches', p.away, true);
}
{ // the button
  const p = makePage({ scrollTop: bottom });
  p.scrollTo(bottom - 400);
  check('the scroll-to-bottom button still appears beyond 300 px', p.btn.classList._on, true);
  p.scrollTo(bottom - 10);
  check('…and goes away near the bottom', p.btn.classList._on, false);
}

// ── U2. answering a question from the keyboard ──────────────────────────────────────────────
console.log('\nU2. question cards take digits and Enter');
const ASKKEYS = between('// ─── Answering a question from the keyboard', '// Collect answer from a single .ask-page element');

// A minimal fake DOM: enough of a card for the lifted functions.
function makeInput(type) { return { type, checked: false, value: '', focused: false, focus() { this.focused = true; } }; }
function makeOpt(type) {
  const input = makeInput(type);
  const cls = new Set();
  return { input, cls, querySelector: sel => (sel === 'input' ? input : null), classList: { toggle: (c, on) => { on ? cls.add(c) : cls.delete(c); return on; }, add: c => cls.add(c), remove: c => cls.delete(c), contains: c => cls.has(c) } };
}
function makeCard({ type = 'radio', n = 3, withOther = true, tool = false, rid = 'ask-1-abc' } = {}) {
  const opts = Array.from({ length: n }, () => makeOpt(type));
  const other = withOther ? { radio: makeInput(type), text: { value: 'stale text' }, cls: new Set() } : null;
  const otherRow = other && {
    cls: other.cls,
    classList: { toggle: (c, on) => { on ? other.cls.add(c) : other.cls.delete(c); }, add: c => other.cls.add(c), remove: c => other.cls.delete(c), contains: c => other.cls.has(c) },
    querySelector: sel => (sel === '.ask-other-radio' ? other.radio : null),
  };
  const page = {
    querySelectorAll: sel => (sel === '.ask-opt' ? opts : sel === '.ask-other-row' ? (otherRow ? [otherRow] : []) : []),
    querySelector: sel => (sel === '.ask-other-radio' ? (other && other.radio) : sel === '.ask-other-input' ? (other && other.text) : sel === '.ask-other-row' ? otherRow : null),
  };
  const submitted = [];
  const card = {
    dataset: { rid }, _page: page, _opts: opts, _other: other, _submitted: submitted,
    classList: { contains: c => (c === 'ask-tool-card' ? tool : false) },
    querySelector(sel) {
      if (sel === '.ask-page.active') return page;
      if (sel.includes('.ask-opt input:checked')) return opts.find(o => o.input.checked) ? opts.find(o => o.input.checked).input : (other && other.radio.checked ? other.radio : null);
      return page.querySelector(sel);
    },
    querySelectorAll(sel) { return page.querySelectorAll(sel); },
    contains: el => !!el && !!el._inCard,
  };
  opts.forEach(o => { o.input._inCard = true; });
  return card;
}
function makeAskPage(card, { modal = null } = {}) {
  const listeners = [];
  const submits = [];
  const ctx = {
    document: {
      querySelectorAll: sel => (sel === '.ask-user-card:not(.ask-answered)' ? (card ? [card] : []) : []),
      addEventListener: (t, f) => { if (t === 'keydown') listeners.push(f); },
    },
    modalStack: modal ? [modal] : [],
    askUserSubmit: rid => submits.push(['user', rid]),
    submitAskTool: rid => submits.push(['tool', rid]),
    escH: s => s, console,
  };
  vm.createContext(ctx);
  vm.runInContext(ASKKEYS + '\nthis.digit = askDigitIndex; this.textTarget = _askIsTextTarget; this.choose = askChooseOption; this.hint = _askKeyHint;', ctx);
  const press = (key, extra = {}) => {
    const ev = Object.assign({ key, target: { tagName: 'BODY' }, prevented: false, preventDefault() { this.prevented = true; } }, extra);
    listeners.forEach(f => f(ev));
    return ev;
  };
  return { ctx, press, submits };
}

{
  const { ctx } = makeAskPage(null);
  const k = (key, extra = {}) => ctx.digit(Object.assign({ key }, extra));
  check('digits 1–9 map to 0–8; 0 and letters are not ours', ['1', '5', '9', '0', 'a', 'Enter'].map(x => k(x)), [0, 4, 8, null, null, null]);
  check('a modifier, a key repeat and an IME composition are never an answer',
    [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { repeat: true }, { isComposing: true }].map(x => k('2', x)),
    Array(6).fill(null));
  check('garbage never throws', [ctx.digit(null), ctx.digit(undefined), ctx.digit({}), ctx.digit({ key: 7 })], [null, null, null, null]);
  check('the hint exists for options 1–9 and not for the tenth', [ctx.hint(0), ctx.hint(8), ctx.hint(9)],
    ['<span class="ask-key" aria-hidden="true">1</span>', '<span class="ask-key" aria-hidden="true">9</span>', '']);
  const tt = el => ctx.textTarget(el);
  check('a text field, a textarea, a select and contenteditable are places to TYPE; a radio, a checkbox and a button are not',
    [{ tagName: 'INPUT', type: 'text' }, { tagName: 'INPUT' }, { tagName: 'TEXTAREA' }, { tagName: 'SELECT' }, { tagName: 'DIV', isContentEditable: true },
     { tagName: 'INPUT', type: 'radio' }, { tagName: 'INPUT', type: 'checkbox' }, { tagName: 'BUTTON' }, { tagName: 'DIV' }, null].map(tt),
    [true, true, true, true, true, false, false, false, false, false]);
}
{ // single select
  const card = makeCard({ n: 3 });
  const { press } = makeAskPage(card);
  const ev = press('2');
  check('"2" chooses the second option, unchecks the rest, highlights it and takes the focus',
    [card._opts.map(o => o.input.checked), card._opts.map(o => o.cls.has('selected')), card._opts[1].input.focused, ev.prevented],
    [[false, true, false], [false, true, false], true, true]);
  press('3');
  check('"3" moves the choice, it does not add to it', card._opts.map(o => o.input.checked), [false, false, true]);
  card._other.text.value = 'typed earlier';
  press('1');
  check('choosing an option clears a stale free-text answer, and the Other row loses its highlight',
    [card._other.text.value, card._other.radio.checked, card._other.cls.has('selected')], ['', false, false]);
}
{ // multi select
  const card = makeCard({ type: 'checkbox', n: 3, withOther: false });
  const { press } = makeAskPage(card);
  press('1'); press('3');
  check('multi-select: digits TOGGLE, so two can be on', card._opts.map(o => o.input.checked), [true, false, true]);
  press('1');
  check('…and a second press turns one off', card._opts.map(o => o.input.checked), [false, false, true]);
}
{ // a digit beyond the options, and typing
  const card = makeCard({ n: 2 });
  const { press } = makeAskPage(card);
  const ev = press('7');
  check('a digit past the last option does nothing and is left to the browser', [card._opts.map(o => o.input.checked), ev.prevented], [[false, false], false]);
  const typing = press('1', { target: { tagName: 'INPUT', type: 'text' } });
  check('a digit typed in the free-text row is TYPED (it must not choose an option)', [card._opts.map(o => o.input.checked), typing.prevented], [[false, false], false]);
  const ta = press('1', { target: { tagName: 'TEXTAREA' } });
  check('…the same in the composer', [card._opts.map(o => o.input.checked), ta.prevented], [[false, false], false]);
  const ime = press('1', { isComposing: true });
  check('…and during an IME composition', card._opts.map(o => o.input.checked), [false, false]);
}
{ // no card / modal / answered card
  const none = makeAskPage(null);
  const ev = none.press('1');
  check('with no question on screen a digit is not intercepted', ev.prevented, false);
  const card = makeCard({ n: 2 });
  const withModal = makeAskPage(card, { modal: { overlay: { classList: { contains: () => false } } } });
  withModal.press('1');
  check('a dialog open on top owns the keyboard', card._opts.map(o => o.input.checked), [false, false]);
  const hiddenModal = makeAskPage(card, { modal: { overlay: { classList: { contains: c => c === 'hidden' } } } });
  hiddenModal.press('1');
  check('…but a closed (hidden) one does not', card._opts.map(o => o.input.checked), [true, false]);
}
{ // Enter
  const card = makeCard({ n: 3 });
  const { press, submits } = makeAskPage(card);
  const radio = card._opts[1].input;
  let ev = press('Enter', { target: radio });
  check('Enter on an option with NOTHING chosen is not a submit', [submits.length, ev.prevented], [0, false]);
  press('2');
  ev = press('Enter', { target: radio });
  check('Enter from a chosen option submits the user card', [submits, ev.prevented], [[['user', 'ask-1-abc']], true]);
  const tool = makeCard({ n: 2, tool: true, rid: 'ask-9-zz' });
  const t2 = makeAskPage(tool);
  t2.press('1');
  t2.press('Enter', { target: tool._opts[0].input });
  check('…and the tool card through its own submit function', t2.submits, [['tool', 'ask-9-zz']]);
  const t3 = makeAskPage(makeCard({ n: 2 }));
  t3.press('1');
  t3.press('Enter', { target: { tagName: 'INPUT', type: 'text', _inCard: true } });
  check('Enter in a text row is the row\'s own handler\'s, not ours (no double submit)', t3.submits.length, 0);
  t3.press('Enter', { target: { tagName: 'BUTTON', _inCard: true } });
  check('Enter on a button is the button\'s', t3.submits.length, 0);
  t3.press('Enter', { target: { tagName: 'BODY' } });
  check('Enter outside the card is not ours', t3.submits.length, 0);
  t3.press('Enter', { target: radio, isComposing: true });
  t3.press('Enter', { target: radio, repeat: true });
  t3.press('Enter', { target: radio, shiftKey: true });
  check('Enter during composition, held down, or with a modifier is not a submit', t3.submits.length, 0);
}

// ── the markup ──────────────────────────────────────────────────────────────────────────────
console.log('\nmarkup and style');
check('both card builders print the number hint before each option label',
  (html.match(/\$\{_askKeyHint\(oi\)\}/g) || []).length, 2);
check('the tool card puts the focus on its first option when it has options, not on the free-text row',
  /else \{ const first = card\.querySelector\('\.ask-opt input'\); if \(first\) first\.focus\(\{ preventScroll: true \}\); else if \(otherInput\) otherInput\.focus\(\); \}/.test(html), true);
check('the cards keep the highlight in step with the native radio (arrow keys)', /card\.addEventListener\('change', \(\) => _askSyncSelectedClass\(card\)\);/.test(html), true);

// ── U3. the header of a code block is chrome ────────────────────────────────────────────────
console.log('\nU3. the code-block header is not selectable');
{
  const rule = /\.msg pre \.pre-header \{([^}]*)\}/.exec(html);
  check('the rule exists', !!rule, true);
  check('it carries user-select: none (and the -webkit- spelling Safari still needs)',
    [/user-select:\s*none/.test(rule[1]), /-webkit-user-select:\s*none/.test(rule[1])], [true, true]);
  check('and its other declarations are untouched (still a flex row)', /display:\s*flex/.test(rule[1]), true);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
