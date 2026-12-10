// Release 9.0.0, track T1 — how much of a tool call is kept (tool-input.js), and that there is ONE
// place that decides it.
//
// Run: node test/tool-input.test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { isHiddenTool, HIDDEN_TOOLS, toolRowContent, toolFrameInput, textOffset, toolResultBrief, toolResultText, toolResultSummary, toolResultsOf, toolResultFrame, cleanToolUseId, TOOL_BRIEF_CAP, FULL_CAP, LEGACY_ROW_CAP, LEGACY_FRAME_CAP, FULL_TOOLS } = require('../tool-input');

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

// ─── what a call ANSWERED (T3) ───────────────────────────────────────────────────────────────────
console.log('toolResultBrief: the one line that says why a call failed');
check('the cap is 160', TOOL_BRIEF_CAP, 160);
test('a bare "Exit code N" (53% of real failures) is joined to the line after it', () => {
  assert.strictEqual(toolResultBrief('Exit code 2\nls: /srv/x: No such file or directory\nmore'), 'Exit code 2 — ls: /srv/x: No such file or directory');
  assert.strictEqual(toolResultBrief('Exit code 127'), 'Exit code 127', 'with nothing after it, it stands alone');
  assert.strictEqual(toolResultBrief('Exit code 1: not a bare line'), 'Exit code 1: not a bare line', 'only a BARE exit-code line is joined');
});
test('the <tool_use_error> wrapper (7% of real failures) is stripped, in either case, split over lines', () => {
  assert.strictEqual(toolResultBrief('<tool_use_error>File does not exist.</tool_use_error>'), 'File does not exist.');
  assert.strictEqual(toolResultBrief('<TOOL_USE_ERROR>\nBoom\n</TOOL_USE_ERROR>'), 'Boom');
});
test('ANSI colour, control characters and blank lines are not part of the line; spaces collapse', () => {
  assert.strictEqual(toolResultBrief('\n\n  \x1b[31;1mError:\x1b[0m   boom\x07\x00 happened  \nnext'), 'Error: boom happened');
  assert.strictEqual(toolResultBrief('a\tb\r\nc'), 'a b');
});
test('a block array uses its text blocks only; an image, a document or a tool reference has no text', () => {
  assert.strictEqual(toolResultBrief([{ type: 'image' }, { type: 'text', text: '  \n first   line ' }, { type: 'text', text: 'second' }]), 'first line');
  assert.strictEqual(toolResultBrief([{ type: 'image' }, { type: 'document' }, { type: 'tool_reference' }]), '');
});
test('the cap is 160 code points, an ellipsis marks the cut, and a surrogate pair is never split', () => {
  const long = toolResultBrief('x'.repeat(500));
  assert.strictEqual(long.length, 160);
  assert.ok(long.endsWith('…'));
  const edge = toolResultBrief('a'.repeat(158) + '😀😀');
  assert.ok(!lone.test(edge), 'a lone surrogate would make the frame invalid JSON text');
  assert.ok(edge.length <= 160);
  assert.strictEqual(toolResultBrief('y'.repeat(160)), 'y'.repeat(160), 'exactly the cap is not cut');
});
test('it never throws, whatever the content is', () => {
  const circular = {}; circular.self = circular;
  const hostile = { get type() { throw new Error('getter'); } };
  for (const c of [undefined, null, 0, 42, true, {}, [], circular, [null, undefined, 5, 'x', hostile], Symbol.iterator, () => 1, [{ type: 'text', text: 5 }], [{ type: 'text' }]]) {
    assert.strictEqual(typeof toolResultBrief(c), 'string', String(c));
  }
});
test('it is bounded: a 20 MB result is read for its first lines only', () => {
  const huge = 'Exit code 1\n' + 'boom '.repeat(4 * 1024 * 1024);
  const t0 = process.hrtime.bigint();
  const out = toolResultBrief(huge);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(out.startsWith('Exit code 1 — boom'), out.slice(0, 40));
  assert.ok(ms < 250, `took ${ms} ms`);
  assert.ok(toolResultText(huge).length <= 4000);
});

console.log('toolResultSummary / toolResultsOf / toolResultFrame: the answer, and nothing else');
test('a failed call carries its preview; a successful one carries NONE, whatever it printed', () => {
  assert.deepStrictEqual(toolResultSummary({ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'Exit code 1\nboom' }), { id: 'toolu_1', isError: true, brief: 'Exit code 1 — boom' });
  assert.deepStrictEqual(toolResultSummary({ type: 'tool_result', tool_use_id: 'toolu_1', is_error: false, content: 'TOKEN=secret' }), { id: 'toolu_1', isError: false, brief: '' });
  assert.deepStrictEqual(toolResultSummary({ type: 'tool_result', tool_use_id: 'toolu_1', content: 'no flag at all' }), { id: 'toolu_1', isError: false, brief: '' });
  assert.strictEqual(toolResultSummary({ type: 'tool_result', tool_use_id: 'toolu_1', is_error: 'true', content: 'x' }).isError, false, 'only a real true is an error');
});
test('a block that is not a tool_result, or has no usable id, is nothing', () => {
  for (const b of [null, undefined, 5, {}, { type: 'text', text: 'x' }, { type: 'tool_result' }, { type: 'tool_result', tool_use_id: '' }, { type: 'tool_result', tool_use_id: 7 }]) {
    assert.strictEqual(toolResultSummary(b), null, JSON.stringify(b));
  }
});
test('the id is bounded text: control characters out, 80 characters at most', () => {
  assert.strictEqual(cleanToolUseId('toolu_\x00\x1b01ABC'), 'toolu_01ABC');
  assert.strictEqual(cleanToolUseId('t'.repeat(500)).length, 80);
  assert.strictEqual(cleanToolUseId(''), null);
  assert.strictEqual(cleanToolUseId(undefined), null);
  assert.strictEqual(cleanToolUseId({}), null);
});
test('toolResultsOf reads a user record (a stream-json event and a transcript line are the same shape) and nothing else', () => {
  const rec = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'tool_result', tool_use_id: 'a', is_error: true, content: 'e1' }, { type: 'tool_result', tool_use_id: 'b', content: 'ok' }] } };
  assert.deepStrictEqual(toolResultsOf(rec), [{ id: 'a', isError: true, brief: 'e1' }, { id: 'b', isError: false, brief: '' }]);
  for (const r of [null, undefined, {}, { type: 'assistant', message: { content: [{ type: 'tool_result', tool_use_id: 'a' }] } }, { type: 'user' }, { type: 'user', message: { content: 'a string' } }]) {
    assert.deepStrictEqual(toolResultsOf(r), [], JSON.stringify(r));
  }
});
test('the frame: additive, a failure carries its line, a success CANNOT carry one even if handed one', () => {
  assert.deepStrictEqual(toolResultFrame({ id: 'a', isError: true, brief: 'why' }, { tabId: 't1' }), { type: 'tool_result', id: 'a', isError: true, brief: 'why', tabId: 't1' });
  assert.deepStrictEqual(toolResultFrame({ id: 'a', isError: false, brief: 'LEAK' }), { type: 'tool_result', id: 'a', isError: false, brief: '' });
});

console.log('the answer has ONE writer and ONE frame builder');
test('only tool-input.js spells the tool_result frame type', () => {
  const claudeCli = fs.readFileSync(path.join(__dirname, '..', 'claude-cli.js'), 'utf8');
  const claudeSsh = fs.readFileSync(path.join(__dirname, '..', 'claude-ssh.js'), 'utf8');
  for (const [name, src] of [['server.js', server], ['claude-interactive.js', engine], ['claude-cli.js', claudeCli], ['claude-ssh.js', claudeSsh]]) {
    assert.strictEqual(count(src.split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n'), /type:\s*['"]tool_result['"]/g), 0, `${name} builds a tool_result frame by hand`);
  }
});
test('server.js writes an answer in exactly one place (saveToolResult) and one statement', () => {
  assert.strictEqual(count(server, /setToolResult\.run\(/g), 1);
  assert.strictEqual(count(server, /UPDATE messages SET tool_error/g), 1);
  assert.strictEqual(count(server, /toolInput\.toolResultFrame\(/g), 1, 'the frame is built in saveToolResult only');
});
test('every single-agent streamed path (runCliSingle, runSshSingle, the Kanban API loop) handles the answer; the engine consumers pass it on the event', () => {
  assert.strictEqual(count(server, /\.onToolResult\(/g), 3);
  assert.strictEqual(count(server, /addToolRow\((?:[^()]|\([^()]*\))*, ev\)/g), 3, 'the two chat/Telegram engine consumers and startTask\'s engine loop');
  assert.ok(/toolResultsOf\(rec\)/.test(engine) && /wsSend\(toolResultFrame\(r\)\)/.test(engine));
});
test('both parsers read the answer from a `user` record and pass the call id on', () => {
  for (const f of ['claude-cli.js', 'claude-ssh.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.strictEqual(count(src, /toolResultsOf\(data\)/g), 1, f);
    assert.ok(/h\.onTool\(b\.name, [^;]*, b\.id\)/.test(src), `${f} must pass b.id as onTool's third argument`);
  }
});
test('multi-agent and bot paths store NO answer: their rows belong to one agent, not the turn', () => {
  const botLine = server.split('\n').find(l => /addToolRow\(sessionId, n, i, bot\.id\)/.test(l));
  assert.ok(botLine && !/, ev\)|toolCalls/.test(botLine), 'the bot path must stay as it was');
});

console.log('the studio\'s own helper tools are hidden by the names the CLI really sends');
test('isHiddenTool: the prefixed MCP names are hidden, the bare ones too, a third party\'s tool of the same word is not', () => {
  for (const n of ['mcp___ccs_ask_user__ask_user', 'mcp___ccs_notify__notify_user', 'mcp___ccs_set_ui_state__set_ui_state', 'mcp___ccs_user_interrupt__check_user_messages',
    'ask_user', 'notify_user', 'set_ui_state', 'check_user_messages']) assert.strictEqual(isHiddenTool(n), true, n);
  // ours are `_ccs_*` servers; a tool that merely ends in the same word, or sits on another server, is the user's
  for (const n of ['mcp__foo__notify_user', 'mcp___ccs_task_manager__create_task', 'mcp___ccs_bots__message_bot', 'Bash', 'AskUserQuestion', '', 'constructor', '__proto__']) assert.strictEqual(isHiddenTool(n), false, n);
  for (const n of [undefined, null, 7, {}, [], () => {}]) assert.strictEqual(isHiddenTool(n), false, String(n));
});
test('the hidden list is exactly the four tools of the four `_ccs_*` servers, in both spellings', () => {
  const servers = { ask_user: '_ccs_ask_user', notify_user: '_ccs_notify', set_ui_state: '_ccs_set_ui_state', check_user_messages: '_ccs_user_interrupt' };
  const want = [];
  for (const [tool, server] of Object.entries(servers)) want.push(tool, 'mcp__' + server + '__' + tool);
  assert.deepStrictEqual([...HIDDEN_TOOLS].sort(), want.sort());
});
test('the prefixed names are the ones server.js itself hands the CLI as the studio\'s tools (its allow-list), and each server really registers that tool', () => {
  // The names in server.js's `mcpTools` arrays were written by hand against the CLI; every hidden-tool check in the first 9.0.0
  // compared against the BARE names and never matched. Tie the two lists together so neither can drift on its own.
  const allow = new Set(server.match(/mcp___ccs_[a-z_]+__[a-z_]+/g) || []);
  for (const n of HIDDEN_TOOLS) if (n.startsWith('mcp__')) assert.ok(allow.has(n), n + ' is not in server.js\'s allow-list of the studio\'s own tools');
  for (const [file, srv, tool] of [['mcp-ask-user.js', '_ccs_ask_user', 'ask_user'], ['mcp-notify.js', '_ccs_notify', 'notify_user'],
    ['mcp-set-ui-state.js', '_ccs_set_ui_state', 'set_ui_state'], ['mcp-user-interrupt.js', '_ccs_user_interrupt', 'check_user_messages']]) {
    const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.ok(src.includes(`name: '${srv}'`) && src.includes(`name: '${tool}'`), `${file} no longer registers ${tool} on ${srv}`);
  }
});
test('no path compares a tool name against a bare hidden-tool literal any more — every one goes through isHiddenTool', () => {
  const bare = /(?:name|n)\s*[!=]==\s*'(?:ask_user|notify_user|set_ui_state|check_user_messages)'/g;
  assert.deepStrictEqual(server.match(bare) || [], [], 'a hand-written comparison is back in server.js');
  const engine = fs.readFileSync(path.join(__dirname, '..', 'claude-interactive.js'), 'utf8');
  assert.deepStrictEqual(engine.match(bare) || [], [], 'a hand-written comparison is back in claude-interactive.js');
  assert.strictEqual((server.match(/toolInput\.isHiddenTool\(/g) || []).length, 5, 'the five streamed paths (Kanban API loop, runCliSingle, runSshSingle, bots, multi-agent)');
  assert.ok(/isHiddenTool\(ev\.name\)/.test(engine) && /isHiddenTool\(block\.name\)/.test(engine), 'the engine neither shows the call nor answers it for a hidden tool');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
