// Issues #156 and #154 — when does a subscription-engine turn end, and what does the chat
// hear while it is quiet?
//
// #156: the chat said "done" while the live pane was still waiting on a Bash command. The
// quiet-poll safety net closed a turn after ~18 s without new transcript bytes, and a silent
// foreground command writes none. The transcript DOES say the command is still running: its
// `tool_use` has no `tool_result` yet (results live in `user` records, paired by id).
// #154: the chat is fed from the transcript, which grows per COMPLETED message, so a long
// message or tool run looked like a frozen chat.
//
//   1. PURE    — trackToolCalls / quietNetVerdict / the two notices.
//   2. SOURCE  — the order inside the poll loop: results are read before the assistant-only
//                filter, the net is gated before it can break, and the idle watchdog is still
//                keyed to transcript bytes alone (a pane that looks busy must not bump it —
//                that is the #130 bug again).
//   3. ENGINE  — runInteractiveSingle against a fake `claude` in a real tmux pane that writes
//                transcript records on a script. CLAUDE_QUIET_POLLS=4 (a test hook) shrinks
//                the net from ~18 s to ~6 s, so a 14 s silent command is well past it.
//
// Run: node test/engine-turn-end.test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch { fail++; console.error(`  FAIL ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-turnend-'));
const HOME = path.join(TMP, 'home');
fs.mkdirSync(path.join(HOME, '.local', 'bin'), { recursive: true });
// Before the require: the engine reads these at module load.
process.env.HOME = HOME;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.CLAUDE_QUIET_POLLS = '4';
process.env.CLAUDE_STARTUP_PROMPT_WAIT_MS = '3000';

const CI = require('../claude-interactive');
const { TMUX_SOCKET } = require('../terminal-bridge');

const sessions = [];
function cleanup() {
  for (const id of sessions) spawnSync('tmux', ['-L', TMUX_SOCKET, 'kill-session', '-t', CI.tmuxName(id)], { stdio: 'ignore' });
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}
process.on('exit', cleanup);

// ── a transcript record as the CLI writes it ────────────────────────────────
const asst = (content, stop_reason) => ({ type: 'assistant', message: { role: 'assistant', content, stop_reason: stop_reason || null } });
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input: input || {} });
const toolResult = (id, text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text || 'ok' }] } });

(async () => {
  console.log('1. the pure helpers');
  const open = new Map();
  CI.trackToolCalls(open, asst([{ type: 'thinking', thinking: 'hm' }, toolUse('a', 'Bash'), toolUse('b', 'Read')], 'tool_use'));
  check('a tool_use opens a call, thinking/text do not', [...open.entries()], [['a', 'Bash'], ['b', 'Read']]);
  CI.trackToolCalls(open, toolResult('a'));
  check('its tool_result (a `user` record) closes exactly that call', [...open.entries()], [['b', 'Read']]);
  CI.trackToolCalls(open, toolResult('zzz'));
  check('a result for a call we never saw is harmless', open.size, 1);
  CI.trackToolCalls(open, { type: 'user', message: { role: 'user', content: 'typed text' } });
  CI.trackToolCalls(open, { type: 'system', subtype: 'stop_hook_summary' });
  CI.trackToolCalls(open, null);
  check('typed text, system records and junk leave the set alone', open.size, 1);
  CI.trackToolCalls(open, asst([toolUse('c', 'Bash'), toolUse('d', 'Bash')], 'tool_use'));
  check('names are de-duplicated for the message', CI.openToolNames(open).sort(), ['Bash', 'Read']);
  check('openToolNames of nothing is empty', CI.openToolNames(null), []);

  check('the net waits while the turn is not quiet enough', CI.quietNetVerdict({ sawOutput: true, quietPolls: 3, netPolls: 4 }), 'wait');
  check('the net waits when nothing was produced yet', CI.quietNetVerdict({ sawOutput: false, quietPolls: 99, netPolls: 4 }), 'wait');
  check('the net finishes a quiet turn with no open tool call', CI.quietNetVerdict({ sawOutput: true, quietPolls: 4, netPolls: 4 }), 'finish');
  check('…and HOLDS while a tool call is unanswered', CI.quietNetVerdict({ sawOutput: true, quietPolls: 400, netPolls: 4, openTools: 1 }), 'hold');
  check('a pending prompt widens the net by its grace', CI.quietNetVerdict({ sawOutput: true, quietPolls: 10, netPolls: 4, graceP: 8 }), 'wait');
  check('the default net is the documented ~18 s', CI.QUIET_NET_POLLS, 4); // CLAUDE_QUIET_POLLS above
  // Two complete messages joined bare read as one sentence ("…the file.Found it"), and the reply to a
  // clarification typed mid-turn disappeared into the end of the answer before it.
  check('the first message of a turn adds no separator', CI.turnTextPiece('', 'Hello.'), 'Hello.');
  check('each later message starts on a new paragraph', CI.turnTextPiece('Hello.', 'Next.'), '\n\nNext.');

  check('no background debt, no notice', CI.describeBackgroundForPane(0), null);
  const bg = CI.describeBackgroundForPane(2);
  check('the background notice is a fenced status line that names the way back',
    [bg.startsWith('\n\n---\n'), /2 background tasks/.test(bg), /Catch up/.test(bg)], [true, true, true]);
  check('only the quiet-net ending gets the quiet notice', [CI.describeQuietNetExit('end_turn', 20000), CI.describeQuietNetExit(null, 1)], [null, null]);
  const q = CI.describeQuietNetExit('quiet', 6400);
  check('the quiet notice says how long and what to do', [q.startsWith('\n\n---\n'), /6 s/.test(q), /Catch up/.test(q)], [true, true, true]);

  console.log('\n2. the order inside the poll loop');
  const src = fs.readFileSync(path.join(__dirname, '..', 'claude-interactive.js'), 'utf8');
  const at = s => { const i = src.indexOf(s); assert.notStrictEqual(i, -1, `missing in claude-interactive.js: ${s}`); return i; };
  check('tool results are folded in BEFORE the assistant-only filter',
    at('trackToolCalls(openTools, rec);') < at("if (rec.type !== 'assistant') continue;"), true);
  check('the safety net is gated before it can break',
    at('quietNetVerdict({ sawOutput, quietPolls, graceP') < at("exitReason = 'quiet'"), true);
  check('the loop leaves through end_turn unless the net says otherwise',
    [/let exitReason = 'end_turn';/.test(src), (src.match(/exitReason = 'quiet'/g) || []).length], [true, 1]);
  check('a held net is released when the tmux session is gone',
    /verdict === 'hold' && !tmuxHasSession\(name\)/.test(src), true);
  const bump = [...src.matchAll(/lastActivityAt = Date\.now\(\)/g)].length;
  check('the idle watchdog is bumped by transcript progress or a delivered clarification only', bump, 2);
  check('…and no busy signal feeds it', /busy[^\n]*lastActivityAt\s*=/.test(src) || /lastActivityAt\s*=[^\n]*busy/.test(src), false);

  console.log('\n3. the engine against a fake `claude` in a real tmux pane');
  if (!CI.tmuxAvailable()) { console.log('  SKIP — tmux not available on this host'); console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); }

  // The scenario is named in the PROMPT the engine pastes, so four turns can run at once
  // without sharing a file. The fake draws a static, ordinary screen: no spinner, no widget —
  // the pane reads IDLE the whole time, which is exactly the state in which the net used to fire.
  const fake = `#!${process.execPath}
const fs = require('fs'), path = require('path');
const argv = process.argv.slice(2);
let cid = null;
for (let i = 0; i < argv.length; i++) if (argv[i] === '--session-id' || argv[i] === '--resume') cid = argv[i + 1];
const dir = path.join(process.env.HOME, '.claude', 'projects', 'fake');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, cid + '.jsonl');
fs.writeFileSync(file, '');
const w = o => fs.appendFileSync(file, JSON.stringify(o) + '\\n');
const A = (content, sr) => w({ type: 'assistant', message: { role: 'assistant', content, stop_reason: sr || null } });
const R = (id, err, content) => w({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: content === undefined ? 'ok' : content, ...(err ? { is_error: true } : {}) }] } });
const wait = ms => new Promise(r => setTimeout(r, ms));
console.log('fake claude ready');
let buf = '', started = false;
process.stdin.setRawMode && process.stdin.setRawMode(true);
process.stdin.on('data', async d => {
  buf += d.toString();
  const m = /SCENARIO:([\\w-]+)/.exec(buf);
  if (started || !m || !/[\\r\\n]/.test(buf.slice(buf.indexOf('SCENARIO:')))) return;
  started = true;
  const s = m[1];
  if (s === 'silent-tool') {
    A([{ type: 'tool_use', id: 'toolu_A', name: 'Bash', input: { command: 'make' } }], 'tool_use');
    await wait(14000);                       // a command that prints nothing: no transcript bytes
    R('toolu_A');
    A([{ type: 'text', text: 'build finished' }], 'end_turn');
  } else if (s === 'background') {
    A([{ type: 'tool_use', id: 'toolu_B', name: 'Bash', input: { command: 'sleep 600', run_in_background: true } }], 'tool_use');
    R('toolu_B');
    A([{ type: 'text', text: 'started it' }], 'end_turn');
  } else if (s === 'interleaved') {
    // text, a call, text, TWO calls, text — the order a reload has to reproduce (9.0.0, T2).
    A([{ type: 'text', text: 'Before the call.' }], null);
    A([{ type: 'tool_use', id: 'toolu_W', name: 'Write', input: { file_path: '/x', content: 'c' } }], 'tool_use');
    R('toolu_W');
    A([{ type: 'text', text: 'Middle.' }], null);
    A([{ type: 'tool_use', id: 'toolu_E', name: 'Edit', input: { file_path: '/x', old_string: 'a', new_string: 'b' } }, { type: 'tool_use', id: 'toolu_Z', name: 'Bash', input: { command: 'ls' } }], 'tool_use');
    R('toolu_E'); R('toolu_Z');
    A([{ type: 'text', text: 'After.' }], 'end_turn');
  } else if (s === 'answers') {
    // what the calls ANSWERED (9.0.0, T3): one fails with the exit-code-over-stderr shape, one succeeds and
    // prints a secret that must reach neither the wire nor the event the server will store
    A([{ type: 'tool_use', id: 'toolu_X1', name: 'Bash', input: { command: 'make' } }], 'tool_use');
    R('toolu_X1', true, 'Exit code 3\\nmake: *** [all] Error 1');
    A([{ type: 'tool_use', id: 'toolu_X2', name: 'Bash', input: { command: 'env' } }], 'tool_use');
    R('toolu_X2', false, 'TOKEN=SECRET-TOKEN-engine-do-not-keep');
    A([{ type: 'text', text: 'done with answers' }], 'end_turn');
  } else if (s === 'hidden') {
    // the studio's own plumbing tool, under the name the CLI REALLY gives an MCP tool (mcp__<server>__<tool>; ours live on _ccs_ servers)
    A([{ type: 'tool_use', id: 'toolu_H1', name: 'mcp___ccs_set_ui_state__set_ui_state', input: { state: 'working' } }], 'tool_use');
    R('toolu_H1', false, 'ok');
    A([{ type: 'tool_use', id: 'toolu_H2', name: 'Bash', input: { command: 'true' } }], 'tool_use');
    R('toolu_H2', false, 'ok');
    A([{ type: 'text', text: 'done hidden' }], 'end_turn');
  } else if (s === 'no-end-turn') {
    A([{ type: 'text', text: 'partial answer' }], null);     // the transcript never says the turn is over
  } else {
    A([{ type: 'tool_use', id: 'toolu_C', name: 'Read', input: {} }], 'tool_use');
    R('toolu_C');
    A([{ type: 'text', text: 'all good' }], 'end_turn');
  }
});
setInterval(() => {}, 1e6);
`;
  fs.writeFileSync(path.join(HOME, '.local', 'bin', 'claude'), fake, { mode: 0o755 });

  async function runScenario(name) {
    const id = `turnend${process.pid}${name.replace(/\W/g, '')}`;
    sessions.push(id);
    const proj = fs.mkdtempSync(path.join(TMP, 'proj-'));
    const frames = [];
    const ac = new AbortController();
    const guard = setTimeout(() => ac.abort(), 60000);
    const t0 = Date.now();
    const r = await CI.runInteractiveSingle({ prompt: `SCENARIO:${name}`, model: 'sonnet', mode: 'auto',
      ws: { send: s => frames.push(JSON.parse(s)) }, sessionId: id, workdir: proj, abortController: ac });
    clearTimeout(guard);
    return { r, frames, secs: (Date.now() - t0) / 1000 };
  }

  const [silent, background, noEnd, plain, inter, answers, hidden] = await Promise.all(['silent-tool', 'background', 'no-end-turn', 'plain', 'interleaved', 'answers', 'hidden'].map(runScenario));
  const texts = x => x.frames.filter(f => f.type === 'text').map(f => f.text).join('');
  const alive = x => x.frames.filter(f => f.type === 'engine_alive');

  // #156 — the defect itself.
  check('a silent foreground command does NOT end the turn: the reply that follows it arrives', /build finished/.test(silent.r.fullText), true);
  check('…the chat got that text too', /build finished/.test(texts(silent)), true);
  check('…and it ended through the end-of-turn record', [silent.r.completed, silent.r.resultMeta.exitReason], [true, 'end_turn']);
  check('…after the old 4-poll net would have fired (~6 s), not before', silent.secs > 12, true);
  check('no warning was added to a turn that ended properly', /Turn closed|Background work/.test(silent.r.fullText), false);

  // #154 — the chat hears that the turn is alive while it is silent.
  const sa = alive(silent);
  check('a silent turn sent "still working" frames naming the open tool', sa.some(f => f.alive === true && f.tools.includes('Bash') && f.silentMs >= 9000), true);
  check('…and cleared the line when the transcript grew again', sa.at(-1) && sa.at(-1).alive, false);
  check('a turn that never went quiet sent none', [alive(plain).length, alive(background).length], [0, 0]);

  // #156 — the exit reason and the two honest endings.
  check('a plain turn reports end_turn and no notice', [plain.r.resultMeta.exitReason, /---/.test(plain.r.fullText)], ['end_turn', false]);
  check('a background launch ends the turn, and the chat is told the pane will carry on',
    [background.r.completed, background.r.resultMeta.exitReason, /Background work may still be running/.test(texts(background)), /Background work may still be running/.test(background.r.fullText)],
    [true, 'end_turn', true, true]);
  check('a turn the transcript never closed is ended by the net and says so',
    [noEnd.r.completed, noEnd.r.resultMeta.exitReason, /Turn closed without an end-of-turn record/.test(texts(noEnd)), /Turn closed without an end-of-turn record/.test(noEnd.r.fullText)],
    [true, 'quiet', true, true]);

  // 9.0.0 T2: each call carries how much of the turn's text existed when it was made, so a
  // reload can put it back where it happened. Relative to the run's own fullText.
  console.log('\n4. where in the text each call happened (T2)');
  const ev = inter.r.toolEvents || [];
  check('the turn text is the three messages as they came, a blank line between them (as the API engine joins them)',
    inter.r.fullText.startsWith('Before the call.\n\nMiddle.\n\nAfter.'), true);
  check('the chat heard exactly the text that is stored', texts(inter), inter.r.fullText);
  check('three calls, in order', ev.map(e => e.name), ['Write', 'Edit', 'Bash']);
  check('each call knows how much text preceded it',
    ev.map(e => inter.r.fullText.slice(0, e.textAt)), ['Before the call.', 'Before the call.\n\nMiddle.', 'Before the call.\n\nMiddle.']);
  check('a turn with one call before any text starts at 0, with text only after it',
    (plain.r.toolEvents || []).map(e => e.textAt), [0]);

  // 9.0.0 T3: what each call ANSWERED, read from the same `user` record that closes it. The events are what the
  // server stores (addToolRow takes them at insert time); the frames are what the page hears.
  console.log('\n5. what each call answered (T3)');
  const aev = answers.r.toolEvents || [];
  check('each event carries the id of its call', aev.map(e => e.id), ['toolu_X1', 'toolu_X2']);
  check('the failed call says so, with the exit-code line joined to the stderr line; the successful one says so with no preview',
    aev.map(e => [e.isError, e.brief]), [[true, 'Exit code 3 — make: *** [all] Error 1'], [false, '']]);
  check('the tool frames carry the call id', answers.frames.filter(f => f.type === 'tool').map(f => f.id), ['toolu_X1', 'toolu_X2']);
  check('a tool_result frame per answer, in order, additive',
    answers.frames.filter(f => f.type === 'tool_result').map(f => [f.id, f.isError, f.brief]),
    [['toolu_X1', true, 'Exit code 3 — make: *** [all] Error 1'], ['toolu_X2', false, '']]);
  check('what the successful command printed is on no frame and on no event',
    [JSON.stringify(answers.frames).includes('SECRET-TOKEN-engine'), JSON.stringify(answers.r.toolEvents).includes('SECRET-TOKEN-engine')], [false, false]);
  check('a call whose answer never came has no verdict (NULL downstream, not "ok")',
    (inter.r.toolEvents || []).map(e => e.isError === undefined || typeof e.isError === 'boolean'), [true, true, true]);

  // The studio's own helper tools are stored with the turn but never shown: no `tool` frame, no `tool_result` frame.
  console.log('\n6. the studio\'s own helper tools (hidden by the name the CLI really sends)');
  check('both calls are events the server will store (a reload hides the helper by name)',
    (hidden.r.toolEvents || []).map(e => e.name), ['mcp___ccs_set_ui_state__set_ui_state', 'Bash']);
  check('only the call the user asked for is on the wire, and only its answer',
    [hidden.frames.filter(f => f.type === 'tool').map(f => f.tool), hidden.frames.filter(f => f.type === 'tool_result').map(f => f.id)], [['Bash'], ['toolu_H2']]);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e.stack || e); process.exit(1); });
