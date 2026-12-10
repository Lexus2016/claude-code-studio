// The status pill (`---` + "<emoji> Label — …" at the END of a message) on the real renderMd.
// 9.0.0, T2b: a timeline bubble renders each paragraph of a turn on its own, so a paragraph in the
// MIDDLE of the turn that ends in a status-shaped line must stay plain text, exactly as the same
// words are in a flat bubble where that line is not at the end of the text. renderMd takes
// `{ status: false }` for that, and syncTurnBody passes it for every text segment but the last.
import { test } from 'node:test';
import assert from 'node:assert';
import { loadFn } from './_load.mjs';

globalThis.LIST_CONTINUATION_TOKEN = '\x06LB\x07';
globalThis.t = (k) => k;
globalThis.copyCode = () => {};
for (const fn of ['extractFences', 'escH', '_lineIndent', 'isSafeHref', 'reformatInlineNumberedItems',
  'normalizeListContinuations', 'parseListBlock', 'replaceMarkdownLinks',
  'promoteStatusLine', 'parseKeyValueFacts', 'parseAdmonitions', 'autolinkBareUrls',
  'linkifyStandaloneButtons', 'statusLineKind']) {
  globalThis[fn] = loadFn(fn);
}
const renderMd = loadFn('renderMd');
// whitespace BETWEEN tags is layout the renderer puts between blocks; two paragraphs painted into two
// separate divs do not have it, and nothing visible depends on it
const flat = h => h.replace(/\s+/g, ' ').replace(/> </g, '><').trim();

const MID = 'Part A\n\n---\n✅ Done — step one';
const FULL = MID + '\n\nPart B, the rest of the answer.';

test('renderMd(text): the default is unchanged — a status line at the end is a pill', () => {
  assert.match(renderMd(MID), /<div class="status-pill done">/);
  assert.match(renderMd('---\n⚠️ Heads up — a shell was left running'), /status-pill warn/);
});

test('renderMd(text, { status: false }): the same text stays a rule and a paragraph', () => {
  const out = renderMd(MID, { status: false });
  assert.ok(!/status-pill/.test(out), out);
  assert.match(out, /<hr>/);
  assert.match(out, /✅ Done — step one/);
});

test('a status line in the MIDDLE of a flat message is plain — and the timeline paints it the same way', () => {
  const flatHtml = renderMd(FULL);                                   // the status line is not at the end
  assert.ok(!/status-pill/.test(flatHtml), 'sanity: a flat message does not pill a mid-text line');
  // what a timeline bubble draws: paragraph 1 without the pill, paragraph 2 on its own
  const pieces = renderMd(MID, { status: false }) + renderMd('Part B, the rest of the answer.');
  assert.strictEqual(flat(pieces), flat(flatHtml), 'a timeline must not draw something a flat bubble does not');
});

test('the END of the turn still gets its pill, whether the paragraph arrives whole or as the tail alone', () => {
  const flatEnd = renderMd(MID);
  const pill = flatEnd.match(/<div class="status-pill[^>]*>[\s\S]*?<\/div>/)[0];
  // the tail segment of a timeline holds the fenced line alone (its leading newlines are stripped)
  const tailAlone = renderMd('---\n✅ Done — step one');
  assert.ok(tailAlone.includes(pill), 'the pill the tail paints is the pill the flat message paints');
});

test('the page decides "is this turn done / pending" from the WHOLE text, never from a segment', () => {
  // statusLineKind reads the stored/streamed turn text; segmenting cannot change its answer
  assert.strictEqual(statusLineKind(MID), 'done');
  assert.strictEqual(statusLineKind(FULL), '', 'a mid-text status line is not the turn\'s status');
  assert.strictEqual(statusLineKind(FULL + '\n\n---\n⏳ In progress — running tests'), 'run');
});
