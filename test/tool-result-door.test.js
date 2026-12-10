// Release 9.0.0, track T3 — the two functions every tool ANSWER goes through, run on the REAL SQL.
//
// tool-result-api.test.js drives a whole server; this is the part a whole server cannot isolate:
//   - a successful call's output is kept nowhere, even when a caller hands the door a preview for it
//     (the engine happens to send '' today, so nothing observable breaks if the guard goes — which is
//     exactly why it needs its own pin);
//   - the UPDATE that attaches an answer to its row is scoped to the SESSION and to type='tool': an id
//     that belongs to another chat, or to a text row, must change nothing.
//
// The functions and the two statements are taken from server.js as SOURCE TEXT (the same technique as
// ask-user-question.test.js), so this runs the code the server runs; a function that moved or a
// statement that was rewritten makes the test throw, not quietly pass.
//
// Run: node test/tool-result-door.test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const toolInput = require('../tool-input');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch { fail++; console.error(`  FAIL ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}

const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
function fn(name) {
  const at = server.indexOf(`function ${name}(`);
  assert.notStrictEqual(at, -1, `function ${name} is gone from server.js — update this test`);
  const end = server.indexOf('\n}\n', at);
  assert.notStrictEqual(end, -1, `end of ${name} not found`);
  return server.slice(at, end + 2);
}
function sql(name) {
  const m = new RegExp(name + ': db\\.prepare\\(`([^`]+)`\\)').exec(server);
  assert.ok(m, `statement ${name} is gone from server.js — update this test`);
  return m[1];
}

const db = new Database(':memory:');
db.exec(`CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'text',
  content TEXT NOT NULL, tool_name TEXT, agent_id TEXT, text_at INTEGER, tool_error INTEGER, tool_brief TEXT)`);
const stmts = { addToolMsg: db.prepare(sql('addToolMsg')), setToolResult: db.prepare(sql('setToolResult')) };
const door = new Function('stmts', 'toolInput',
  `${fn('addToolRow')}\n${fn('noteToolCall')}\n${fn('saveToolResult')}\nreturn { addToolRow, noteToolCall, saveToolResult };`)(stmts, toolInput);

const row = id => db.prepare('SELECT type, tool_error, tool_brief FROM messages WHERE id=?').get(id);
const addText = (sid) => Number(db.prepare(`INSERT INTO messages (session_id, role, type, content) VALUES (?, 'assistant', 'text', 'hello')`).run(sid).lastInsertRowid);

console.log('1. an answer handed in at insert time (the subscription engine)');
{
  const ok = door.addToolRow('s1', 'Bash', JSON.stringify({ command: 'env' }), null, 0, { isError: false, brief: 'TOKEN=SECRET-do-not-keep' });
  check('a call that answered fine is stored as 0 with NO preview, even when a preview was handed in',
    row(ok), { type: 'tool', tool_error: 0, tool_brief: null });
  const bad = door.addToolRow('s1', 'Bash', JSON.stringify({ command: 'make' }), null, 0, { isError: true, brief: 'Exit code 3 — make: *** [all] Error 1' });
  check('a failed call keeps its one line', row(bad), { type: 'tool', tool_error: 1, tool_brief: 'Exit code 3 — make: *** [all] Error 1' });
  const empty = door.addToolRow('s1', 'Bash', '{}', null, 0, { isError: true, brief: '' });
  check('a failed call with nothing to say stores NULL, not an empty string', row(empty), { type: 'tool', tool_error: 1, tool_brief: null });
  const unknown = door.addToolRow('s1', 'Bash', '{}', null, 0, null);
  check('no answer known means NULL, never "ok"', row(unknown), { type: 'tool', tool_error: null, tool_brief: null });
  const weird = door.addToolRow('s1', 'Bash', '{}', null, 0, { isError: 'yes', brief: 'x' });
  check('a verdict that is not a boolean is not a verdict', row(weird), { type: 'tool', tool_error: null, tool_brief: null });
}

console.log('\n2. an answer attached later (the streamed paths)');
{
  const calls = new Map();
  const mine = door.addToolRow('s1', 'Bash', '{"command":"a"}', null, 0);
  door.noteToolCall(calls, 'toolu_mine', mine, true);
  const theirs = door.addToolRow('s2', 'Bash', '{"command":"b"}', null, 0);          // another chat's call
  const text = addText('s1');                                                       // a text row of THIS chat
  door.noteToolCall(calls, 'toolu_theirs', theirs, true);
  door.noteToolCall(calls, 'toolu_text', text, true);

  const frame = door.saveToolResult('s1', calls, { id: 'toolu_mine', isError: true, brief: 'boom' }, { tabId: 'T' });
  check('the answer lands on the call it answered and is returned as the frame to send',
    [row(mine), frame && frame.type, frame && frame.id, frame && frame.isError, frame && frame.tabId],
    [{ type: 'tool', tool_error: 1, tool_brief: 'boom' }, 'tool_result', 'toolu_mine', true, 'T']);
  check('…and a success attached later clears nothing it should not: 0 and no preview even if one is handed in',
    (door.saveToolResult('s1', calls, { id: 'toolu_mine', isError: false, brief: 'SECRET-late' }), row(mine)),
    { type: 'tool', tool_error: 0, tool_brief: null });

  door.saveToolResult('s1', calls, { id: 'toolu_theirs', isError: true, brief: 'must not land' });
  check("an id that belongs to ANOTHER chat's row is not written (the UPDATE is scoped to the session)",
    row(theirs), { type: 'tool', tool_error: null, tool_brief: null });
  door.saveToolResult('s1', calls, { id: 'toolu_text', isError: true, brief: 'must not land' });
  check('an id that points at a text row is not written (the UPDATE is scoped to type=tool)',
    row(text), { type: 'text', tool_error: null, tool_brief: null });

  check('an id this run never announced is ignored and sends nothing', door.saveToolResult('s1', calls, { id: 'toolu_nobody', isError: true, brief: 'x' }), null);
  const hiddenCalls = new Map();
  const hid = door.addToolRow('s1', 'ask_user', '{}', null, 0);
  door.noteToolCall(hiddenCalls, 'toolu_hid', hid, false);
  check('a hidden tool\'s answer is stored but never sent',
    [door.saveToolResult('s1', hiddenCalls, { id: 'toolu_hid', isError: true, brief: 'q' }), row(hid)],
    [null, { type: 'tool', tool_error: 1, tool_brief: 'q' }]);
  check('a call that was never stored (insert failed) is not remembered', (() => { const m = new Map(); door.noteToolCall(m, 'toolu_x', null, true); return m.size; })(), 0);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
