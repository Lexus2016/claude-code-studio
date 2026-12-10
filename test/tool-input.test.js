// Release 9.0.0, track T1 — how much of a tool call is kept (tool-input.js), and that there is ONE
// place that decides it.
//
// Run: node test/tool-input.test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { toolRowContent, toolFrameInput, textOffset, FULL_CAP, LEGACY_ROW_CAP, LEGACY_FRAME_CAP, FULL_TOOLS } = require('../tool-input');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch { fail++; console.error(`  FAIL ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}
function test(label, fn) {
  try { fn(); pass++; console.log(`  ok   ${label}`); }
  catch (e) { fail++; console.error(`  FAIL ${label}\n       ${String(e.message).split('\n').slice(0, 3).join('\n       ')}`); }
}

const J = JSON.stringify;
const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

console.log('constants');
check('the large cap is 32 KB and only Edit / MultiEdit / Write get it',
  [FULL_CAP, LEGACY_ROW_CAP, LEGACY_FRAME_CAP, [...FULL_TOOLS].sort()], [32768, 500, 600, ['Edit', 'MultiEdit', 'Write']]);

console.log('every other tool keeps EXACTLY the old cut');
test('a Bash command: row 500, frame 600, byte for byte what substring() gave', () => {
  const cmd = J({ command: 'x'.repeat(2000), description: 'd' });
  assert.strictEqual(toolRowContent('Bash', cmd), cmd.substring(0, 500));
  assert.strictEqual(toolFrameInput('Bash', cmd), cmd.substring(0, 600));
});
test('the same for names no one has heard of, and for the "tool" fallback', () => {
  const s = 'q'.repeat(5000);
  for (const n of ['Grep', 'Read', 'mcp__x__y', 'tool', '', undefined, null]) {
    assert.strictEqual(toolRowContent(n, s), s.substring(0, 500), String(n));
    assert.strictEqual(toolFrameInput(n, s), s.substring(0, 600), String(n));
  }
});
test('a short input is returned unchanged, and an old truncated row is not "repaired"', () => {
  const old = '{"file_path":"/a/b.js","old_string":"' + 'z'.repeat(400);          // a 500-char row from before 9.0
  assert.strictEqual(old.length <= 500, true);
  assert.strictEqual(toolRowContent('Edit', old), old, 'an input under the cap is stored as it came');
  assert.strictEqual(toolRowContent('Bash', 'ls'), 'ls');
});

console.log('Edit / MultiEdit / Write keep a real payload');
test('an input under 32 KB is stored verbatim (the p99 Edit is 5 KB)', () => {
  const edit = J({ file_path: '/a/b.js', old_string: 'o'.repeat(9000), new_string: 'n'.repeat(9000) });
  assert.strictEqual(toolRowContent('Edit', edit), edit);
  assert.strictEqual(toolFrameInput('Edit', edit), edit);
});
test('a 60 KB Write is cut to <= 32 KB, stays valid JSON, keeps file_path and the START of the content', () => {
  const body = Array.from({ length: 1500 }, (_, i) => `line ${i} ${'x'.repeat(30)}`).join('\n');
  const input = J({ file_path: '/srv/app/big.js', content: body });
  assert.ok(input.length > 60000);
  for (const out of [toolRowContent('Write', input), toolFrameInput('Write', input)]) {
    assert.ok(out.length <= FULL_CAP, 'length ' + out.length);
    const p = JSON.parse(out);
    assert.strictEqual(p.file_path, '/srv/app/big.js');
    const m = /\n…\[\+(\d+) chars not stored\]$/.exec(p.content);
    assert.ok(m, 'the cut field must say so');
    const kept = p.content.slice(0, m.index);
    assert.ok(body.startsWith(kept), 'what is kept is the beginning of the original');
    assert.strictEqual(kept.length + Number(m[1]), body.length, 'the marker counts exactly what was dropped');
  }
});
test('an Edit with two huge fields shrinks both, not just one', () => {
  const input = J({ file_path: '/f', old_string: 'a'.repeat(30000), new_string: 'b'.repeat(30000) });
  const p = JSON.parse(toolRowContent('Edit', input));
  assert.ok(J(p).length <= FULL_CAP);
  assert.ok(p.old_string.length > 1000 && p.new_string.length > 1000, 'neither field may be sacrificed whole');
  assert.ok(p.old_string.includes('chars not stored') && p.new_string.includes('chars not stored'));
});
test('MultiEdit: the nested edits array keeps its length and its shape', () => {
  const edits = Array.from({ length: 12 }, (_, i) => ({ old_string: ('o' + i).repeat(2500), new_string: ('n' + i).repeat(2500) }));
  const p = JSON.parse(toolRowContent('MultiEdit', J({ file_path: '/m.js', edits })));
  assert.strictEqual(p.edits.length, 12);
  assert.ok(p.edits.every(e => typeof e.old_string === 'string' && typeof e.new_string === 'string'));
  assert.ok(J(p).length <= FULL_CAP);
});
test('a field that is mostly escapes (newlines, quotes, backslashes, unicode) still ends up inside the cap', () => {
  const nasty = ('"\\\n\t é😀').repeat(9000);
  const out = toolRowContent('Write', J({ file_path: '/n', content: nasty }));
  assert.ok(out.length <= FULL_CAP, 'length ' + out.length);
  JSON.parse(out);
});
test('an object is accepted as well as a string (the engine hands over a parsed block)', () => {
  const obj = { file_path: '/o', content: 'c'.repeat(50000) };
  assert.strictEqual(toolRowContent('Write', obj), toolRowContent('Write', J(obj)));
});
test('no lone surrogate is created when the cut falls inside an emoji', () => {
  for (let pad = 0; pad < 6; pad++) {
    const out = toolRowContent('Write', J({ file_path: '/e'.repeat(1) + 'x'.repeat(pad), content: '😀'.repeat(30000) }));
    assert.ok(!lone.test(JSON.parse(out).content), 'pad ' + pad);
  }
});
test('thousands of tiny fields: still bounded, still JSON, and it says it was cut', () => {
  const o = { file_path: '/many' };
  for (let i = 0; i < 5000; i++) o['k' + i] = 'v'.repeat(30);
  const out = toolRowContent('Edit', J(o));
  assert.ok(out.length <= FULL_CAP);
  const p = JSON.parse(out);
  assert.strictEqual(p._truncated, true);
  assert.strictEqual(p.file_path, '/many');
});
test('a capped tool whose input is NOT json is bounded by a plain cut, not an exception', () => {
  const out = toolRowContent('Write', 'not json '.repeat(10000));
  assert.strictEqual(out.length <= FULL_CAP, true);
  assert.ok(out.startsWith('not json not json'));
});

console.log('idempotent — the engine caps it and the server caps it again');
test('f(f(x)) === f(x) for every shape above, row and frame', () => {
  const body = 'row of text\n'.repeat(8000);
  const samples = [
    ['Write', J({ file_path: '/a', content: body })],
    ['Edit', J({ file_path: '/a', old_string: body, new_string: body })],
    ['MultiEdit', J({ file_path: '/a', edits: [{ old_string: body, new_string: body }, { old_string: 'x', new_string: 'y' }] })],
    ['Write', J({ file_path: '/e', content: ('"\\\n😀').repeat(20000) })],
    ['Write', 'plain '.repeat(20000)],
    ['Edit', J({ file_path: '/s', old_string: 'short', new_string: 'also short' })],
    ['Bash', J({ command: 'c'.repeat(3000) })],
  ];
  for (const [name, input] of samples) {
    const row = toolRowContent(name, input), frame = toolFrameInput(name, input);
    assert.strictEqual(toolRowContent(name, row), row, name + ' row');
    assert.strictEqual(toolFrameInput(name, frame), frame, name + ' frame');
  }
});

console.log('never throws');
test('undefined, null, numbers, booleans, arrays, circular objects, BigInt, throwing getters, Symbols', () => {
  const circ = {}; circ.self = circ;
  const bad = { get boom() { throw new Error('getter'); } };
  const inputs = [undefined, null, 0, 42, NaN, true, [], [1, 2], {}, circ, bad, 10n, Symbol('s'), () => 1, new Date(0)];
  for (const name of ['Edit', 'Write', 'MultiEdit', 'Bash', undefined, null, 7]) {
    for (const input of inputs) {
      const a = toolRowContent(name, input), b = toolFrameInput(name, input);
      assert.strictEqual(typeof a, 'string'); assert.strictEqual(typeof b, 'string');
    }
  }
});
test('empty input is an empty string, as `(inp || "")` was', () => {
  for (const n of ['Edit', 'Bash']) { assert.strictEqual(toolRowContent(n, ''), ''); assert.strictEqual(toolRowContent(n, undefined), ''); assert.strictEqual(toolFrameInput(n, null), ''); }
});

console.log('textOffset — where in the turn\'s text a call happened');
check('base + at when both are sound', [textOffset(0, 0), textOffset(10, 5), textOffset(120, 0)], [0, 15, 120]);
check('anything that is not a non-negative safe integer is "unknown" (null), never a guess',
  [undefined, null, '3', -1, 1.5, NaN, Infinity, 2 ** 60, {}, []].map(v => [textOffset(10, v), textOffset(v, 10)]),
  Array(10).fill([null, null]));
check('a sum that leaves the safe range is unknown, not a wrong number', textOffset(Number.MAX_SAFE_INTEGER, 1), null);

// ── There is ONE door ──────────────────────────────────────────────────────────────────────
// Sixteen copies of the cut is how a rule like this drifts: one site raised, fifteen forgotten.
// These read the source, like the door count in worktree-manager.test.js. Comments are stripped
// first so an explanation of the old cut cannot satisfy or break a pin.
console.log('one door');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const code = f => read(f).split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
const count = (s, re) => (s.match(re) || []).length;
const server = code('server.js');
const engine = code('claude-interactive.js');

test('server.js writes a tool row to the messages table in exactly one place (addToolRow)', () => {
  assert.strictEqual(count(server, /addMsg\.run\([^)]*['"]tool['"]/g), 0, 'a tool row written through the generic statement');
  assert.strictEqual(count(server, /addToolMsg\.run\(/g), 1, 'a tool row written outside addToolRow');
  assert.ok(/function addToolRow\(/.test(server), 'addToolRow is missing');
});
test('the JSON import caps a tool row like a live one (it used to store `content` as it came)', () => {
  assert.ok(/m\.type === 'tool' \? toolInput\.toolRowContent\(/.test(server), 'the import must cap tool rows');
});
test('server.js builds a {type:"tool", tool:…} frame in exactly one place (toolFrame)', () => {
  assert.strictEqual(count(server, /type:\s*['"]tool['"]\s*,\s*tool:/g), 1, 'a tool frame built outside toolFrame');
  assert.ok(/function toolFrame\(/.test(server), 'toolFrame is missing');
});
test('every event row of type "tool" (the CLI import) takes its content from toolRowContent', () => {
  const all = count(server, /type:\s*['"]tool['"]\s*,\s*content:/g);
  const viaDoor = count(server, /type:\s*['"]tool['"]\s*,\s*content:\s*toolInput\.toolRowContent\(/g);
  assert.ok(all >= 1, 'the import row is gone — the pin would be vacuous');
  assert.strictEqual(viaDoor, all, 'an event row stores a tool input without the cap');
});
test('no tool input is cut by hand in server.js any more', () => {
  assert.strictEqual(count(server, /\(\s*(?:inp|i|ev\.input)\s*\|\|\s*['"]{2}\s*\)\s*\.sub(?:string|str)\(/g), 0);
});
test('addToolRow and toolFrame go through tool-input.js', () => {
  assert.ok(/require\(['"]\.\/tool-input['"]\)/.test(server));
  const door = server.slice(server.indexOf('function addToolRow('), server.indexOf('function addToolRow(') + 600);
  assert.ok(/toolRowContent\(/.test(door), 'addToolRow must call toolRowContent');
  const frame = server.slice(server.indexOf('function toolFrame('), server.indexOf('function toolFrame(') + 400);
  assert.ok(/toolFrameInput\(/.test(frame), 'toolFrame must call toolFrameInput');
});
test('the subscription engine no longer cuts a tool input by hand, and uses the same module', () => {
  assert.ok(/require\(['"]\.\/tool-input['"]\)/.test(engine));
  assert.strictEqual(count(engine, /JSON\.stringify\(block\.input[^)]*\)\s*\)?\s*\.substring\(/g), 0, 'a hand cut is back');
  assert.ok(/toolRowContent\(block\.name/.test(engine), 'the stored event must use toolRowContent');
  assert.ok(/toolFrameInput\(block\.name/.test(engine), 'the live frame must use toolFrameInput');
  assert.strictEqual(count(engine, /type:\s*['"]tool['"]\s*,\s*content:\s*toolRowContent\(/g), 1);
});
test('the catch-up path stores what the engine built, with no second cut of its own', () => {
  const at = server.indexOf('const insertAt = db.prepare');
  assert.ok(at > 0);
  const block = server.slice(at, at + 1400);
  assert.ok(!/substring|\.slice\(/.test(block.split('insertAt.run')[1].split('\n')[0]), 'catch-up must insert e.content as it is');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
