'use strict';
// #164: on a phone in portrait the on-screen keyboard covered the composer, because
// `100dvh` follows the browser toolbars and NOT the keyboard. Chrome/Android is fixed by
// `interactive-widget=resizes-content` in the viewport meta, but iOS Safari ignores that
// hint and only reports the keyboard through visualViewport. These tests run the REAL
// block from index.html in a vm against a stub visualViewport, so the decision table is
// pinned rather than the text of the file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

const START = '// \u2500\u2500\u2500 Keyboard-aware viewport (#164)';
const END = '// Call after DOM is ready';
const start = html.indexOf(START);
assert.ok(start >= 0, 'index.html lost the keyboard-aware viewport block');
const end = html.indexOf(END, start);
assert.ok(end > start, 'index.html lost the marker after the keyboard-aware viewport block');
const block = html.slice(start, end);

function harness({ innerHeight = 800, height = 800, scale = 1, tagName = 'TEXTAREA', isContentEditable = false, visualViewport = true } = {}) {
  const handlers = {};
  const body = { style: { height: '' } };
  const vv = visualViewport
    ? { height, scale, addEventListener(type, fn) { handlers[type] = fn; } }
    : undefined;
  const context = vm.createContext({
    window: { innerHeight, visualViewport: vv },
    document: { body, activeElement: { tagName, isContentEditable } },
  });
  vm.runInContext(block, context);
  return {
    handlers,
    body,
    context,
    set(next) {
      if (!vv) return;
      if ('height' in next) vv.height = next.height;
      if ('scale' in next) vv.scale = next.scale;
      if ('tagName' in next) context.document.activeElement = { tagName: next.tagName, isContentEditable: !!next.isContentEditable };
    },
    fire(type, next) {
      if (next) this.set(next);
      assert.equal(typeof handlers[type], 'function', `no ${type} listener was registered`);
      handlers[type]();
    },
  };
}

test('the viewport meta lets Chrome/Android resize the layout for the keyboard', () => {
  const meta = /<meta name="viewport" content="([^"]+)">/.exec(html);
  assert.ok(meta, 'no viewport meta in index.html');
  assert.match(meta[1], /(?:^|, )interactive-widget=resizes-content(?:,|$)/,
    'interactive-widget=resizes-content is what shrinks the layout viewport when the keyboard opens');
  assert.match(meta[1], /viewport-fit=cover/, 'viewport-fit=cover must survive the change');
});

test('registers on visualViewport, not only on window.resize', () => {
  const h = harness();
  assert.equal(typeof h.handlers.resize, 'function', 'visualViewport resize listener missing');
  assert.equal(typeof h.handlers.scroll, 'function', 'visualViewport scroll listener missing');
});

test('pins the app above the keyboard while a textarea has focus', () => {
  const h = harness({ innerHeight: 800, height: 430, tagName: 'TEXTAREA' });
  assert.equal(h.body.style.height, '', 'nothing should be set before the first event');
  h.fire('resize', { height: 430, tagName: 'TEXTAREA' });
  assert.equal(h.body.style.height, '430px', 'the app must be exactly as tall as the visible band');
});

test('restores the stylesheet height when the keyboard closes', () => {
  const h = harness({ innerHeight: 800, height: 430, tagName: 'TEXTAREA' });
  h.fire('resize', { height: 430 });
  assert.equal(h.body.style.height, '430px');
  h.fire('resize', { height: 800 });
  assert.equal(h.body.style.height, '', 'the inline height must be dropped, not left at the old value');
});

test('a pinch-zoom is not a keyboard', () => {
  const h = harness({ innerHeight: 800, height: 430, scale: 1.6, tagName: 'TEXTAREA' });
  h.fire('resize', { height: 430, scale: 1.6, tagName: 'TEXTAREA' });
  assert.equal(h.body.style.height, '', 'zoom shrinks the visual viewport too; the app must not shrink with it');
});

test('a toolbar-sized change without a focused field is ignored', () => {
  const h = harness({ innerHeight: 800, height: 690, tagName: 'BODY' });
  h.fire('resize', { height: 690, tagName: 'BODY' });
  assert.equal(h.body.style.height, '', '110px can be a browser toolbar shift; only a typing target makes it a keyboard');
});

test('input and contenteditable fields count as typing targets', () => {
  const h = harness({ innerHeight: 800, height: 430, tagName: 'BODY' });
  h.fire('resize', { height: 430, tagName: 'INPUT' });
  assert.equal(h.body.style.height, '430px', 'a single-line input opens the same keyboard');
  h.fire('resize', { height: 400, tagName: 'DIV', isContentEditable: true });
  assert.equal(h.body.style.height, '400px', 'contenteditable opens the same keyboard');
  h.fire('resize', { height: 400, tagName: 'DIV' });
  assert.equal(h.body.style.height, '', 'a plain div must not hold the app at a fake height');
});

test('the scroll event carries the settled height too', () => {
  const h = harness({ innerHeight: 800, height: 430, tagName: 'TEXTAREA' });
  h.fire('scroll', { height: 380 });
  assert.equal(h.body.style.height, '380px', 'iOS sometimes reports the final height only on scroll');
});

test('no visualViewport (old browser) leaves the page alone and does not throw', () => {
  const h = harness({ visualViewport: false });
  assert.deepEqual(h.handlers, {}, 'nothing to register without visualViewport');
});
