// The subscription engine's view of TIME and of PLACE (9.0.0 plan, pack A items 1 and 3).
//
// A1 — a laptop that sleeps mid-turn. The idle watchdog compares wall-clock times, so the first
//      poll tick after waking read "no activity for N min" over a turn whose transcript was
//      growing — and the engine ended a healthy turn as a timeout. The tmux pane carries on (or
//      sits paused) on its own; it is THIS process's clock that jumped. suspendedMs() spots a
//      tick that came far later than it was due and the loop shifts that time out of every clock
//      it keeps. A real silence must still time out: the control scenario proves the watchdog is
//      not simply disabled.
// A3 — CLAUDE_CONFIG_DIR. The engine looked for its transcript in a hardcoded ~/.claude/projects.
//      Under a custom config dir the CLI writes the transcript elsewhere, so the engine waited
//      for a reply that was already on disk and ended as "went idle". Every reader now goes
//      through claudeProjectsDir().
//
//   1. PURE    — suspendedMs, claudeConfigDir, claudeProjectsDir.
//   2. SOURCE  — the shift runs BEFORE the idle check and before the transcript is read; the hard
//                cap subtracts the suspended time; no reader hardcodes ~/.claude/projects.
//   3. ENGINE  — runInteractiveSingle against a fake `claude` in a real tmux pane. The test
//                steps Date.now() forward by an hour in the middle of a silent command (what a
//                resume from sleep looks like to this process).
//
// Run: node test/engine-sleep-gap.test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const net = require('net');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch { fail++; console.error(`  FAIL ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs-sleepgap-'));
const HOME = path.join(TMP, 'home');
const CFG = path.join(TMP, 'custom-config');
fs.mkdirSync(path.join(HOME, '.local', 'bin'), { recursive: true });
// Before the require: the engine reads these at module load.
process.env.HOME = HOME;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.CLAUDE_IDLE_TIMEOUT_MS = '15000';   // short, so a REAL idle times out within the suite
process.env.CLAUDE_STARTUP_PROMPT_WAIT_MS = '3000';

const CI = require('../claude-interactive');
const FR = require('../claude-firstrun');
const { TMUX_SOCKET } = require('../terminal-bridge');

const sessions = [];
function cleanup() {
  for (const id of sessions) spawnSync('tmux', ['-L', TMUX_SOCKET, 'kill-session', '-t', CI.tmuxName(id)], { stdio: 'ignore' });
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}
process.on('exit', cleanup);

(async () => {
  console.log('1. the pure helpers');
  check('a tick on time is not a suspension', CI.suspendedMs(1000, 1000 + 1500), 0);
  check('a slow tick (busy loop, slow tmux) stays under the bound', CI.suspendedMs(1000, 1000 + 1500 + 20000), 0);
  check('exactly at the bound is still not a suspension', CI.suspendedMs(0, 1500 + CI.SUSPEND_GAP_MS), 0);
  check('one ms over the bound is, and the whole overrun is returned', CI.suspendedMs(0, 1500 + CI.SUSPEND_GAP_MS + 1), CI.SUSPEND_GAP_MS + 1);
  check('a laptop asleep for an hour', CI.suspendedMs(0, 3600000), 3600000 - 1500);
  check('a clock stepped BACKWARDS shifts nothing', CI.suspendedMs(5000, 1000), 0);
  check('garbage in, nothing shifted', [CI.suspendedMs(undefined, 5), CI.suspendedMs(NaN, NaN), CI.suspendedMs(0, Infinity)], [0, 0, Infinity]);
  check('the poll period and the bound are parameters', CI.suspendedMs(0, 600, 100, 400), 500);

  check('CLAUDE_CONFIG_DIR is the config dir, resolved to an absolute path',
    [FR.claudeConfigDir({ CLAUDE_CONFIG_DIR: '/c', HOME: '/h' }), path.isAbsolute(FR.claudeConfigDir({ CLAUDE_CONFIG_DIR: 'rel', HOME: '/h' }))], [path.resolve('/c'), true]);
  check('…otherwise ~/.claude', FR.claudeConfigDir({ HOME: '/h' }), path.join('/h', '.claude'));
  check('an EMPTY CLAUDE_CONFIG_DIR is unset', FR.claudeConfigDir({ CLAUDE_CONFIG_DIR: '', HOME: '/h' }), path.join('/h', '.claude'));
  check('transcripts live under <config dir>/projects',
    [FR.claudeProjectsDir({ CLAUDE_CONFIG_DIR: '/c', HOME: '/h' }), FR.claudeProjectsDir({ HOME: '/h' })], [path.join(path.resolve('/c'), 'projects'), path.join('/h', '.claude', 'projects')]);

  console.log('\n2. the source');
  const src = fs.readFileSync(path.join(__dirname, '..', 'claude-interactive.js'), 'utf8');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  // A needle that has gone missing is a FAILED check, never a crash: a crash here would skip the
  // engine scenarios below, which are the real proof.
  const before = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b); return i >= 0 && j >= 0 && i < j; };
  check('the suspension is taken out of the clocks BEFORE the idle watchdog reads them',
    before('suspendedMs(lastTickAt, tickNow)', 'if (Date.now() - lastActivityAt > IDLE_TIMEOUT_MS)'), true);
  check('…and before the transcript is read, so a reply written meanwhile is still seen',
    before('suspendedMs(lastTickAt, tickNow)', '// Locate transcript lazily'), true);
  check('the idle cursor and the chat\'s silence clock both shift', /lastActivityAt \+= lost;[\s\S]{0,80}lastBytesAt \+= lost;/.test(src), true);
  check('the hard cap subtracts the suspended time', /Date\.now\(\) - start - suspendedTotalMs > HARD_CAP_MS/.test(src), true);
  check('the engine looks for its transcript under the pane\'s config dir', /function findTranscript[\s\S]{0,300}claudeProjectsDir\(\)/.test(src), true);
  check('no reader hardcodes ~/.claude/projects (the remote ones are a different machine\'s home)',
    [/path\.join\(os\.homedir\(\), '\.claude', 'projects'\)/.test(src), /path\.join\(homeDir, '\.claude', 'projects'/.test(server)], [false, false]);
  check('the four server readers use the helper', (server.match(/claudeProjectsDir\(\)/g) || []).length, 4);

  console.log('\n3. the server\'s own readers, against a real server');
  // A real server with CLAUDE_CONFIG_DIR set, and one CLI session sitting under THAT dir. The
  // import list used to look in ~/.claude/projects and report nothing.
  const work = path.join(TMP, 'app', 'work');
  fs.mkdirSync(work, { recursive: true });
  const SID = '0a1b2c3d-1111-4222-8333-444455556666';
  const slug = work.replace(/[/_]/g, '-');
  fs.mkdirSync(path.join(CFG, 'projects', slug), { recursive: true });
  fs.writeFileSync(path.join(CFG, 'projects', slug, SID + '.jsonl'),
    JSON.stringify({ type: 'user', timestamp: '2026-12-10T10:00:00Z', message: { role: 'user', content: 'hello from the custom config dir' } }) + '\n' +
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }) + '\n');
  const port = await new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1', APP_DIR: path.join(TMP, 'app'), WORKDIR: work, CLAUDE_CONFIG_DIR: CFG, LOG_LEVEL: 'error' };
  delete env.CCS_DESKTOP; delete env.CLAUDECODE;
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: 'ignore' });
  try {
    const base = `http://127.0.0.1:${port}`;
    let up = false;
    for (let i = 0; i < 60 && !up; i++) { try { up = (await fetch(base + '/api/health')).ok; } catch {} if (!up) await sleep(250); }
    check('the server booted', up, true);
    const setup = await fetch(base + '/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'probe-pass-12345', displayName: 'Probe' }) });
    const token = ((setup.headers.get('set-cookie') || '').match(/token=([0-9a-f]+)/) || [])[1];
    check('a throwaway account was created', !!token, true);
    const list = await (await fetch(`${base}/api/sessions/cli-list?workdir=${encodeURIComponent(work)}`, { headers: { 'x-auth-token': token } })).json();
    check('the CLI-session list reads the transcript under CLAUDE_CONFIG_DIR',
      [list.projectPath, (list.sessions || []).map(x => [x.sessionId, x.title, x.messageCount])], [path.join(CFG, 'projects', slug), [[SID, 'hello from the custom config dir', 2]]]);
  } finally { srv.kill('SIGKILL'); }

  console.log('\n4. the engine against a fake `claude` in a real tmux pane');
  if (!CI.tmuxAvailable()) { console.log('  SKIP — tmux not available on this host'); console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); }

  // The fake writes its transcript under $CLAUDE_CONFIG_DIR when the pane is pinned to one
  // (the engine pins it on the spawn command), else under $HOME/.claude — like the real CLI.
  const fake = `#!${process.execPath}
const fs = require('fs'), path = require('path');
const argv = process.argv.slice(2);
let cid = null;
for (let i = 0; i < argv.length; i++) if (argv[i] === '--session-id' || argv[i] === '--resume') cid = argv[i + 1];
const base = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, '.claude');
const dir = path.join(base, 'projects', 'fake');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, cid + '.jsonl');
fs.writeFileSync(file, '');
const w = o => fs.appendFileSync(file, JSON.stringify(o) + '\\n');
const A = (content, sr) => w({ type: 'assistant', message: { role: 'assistant', content, stop_reason: sr || null } });
const R = id => w({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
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
  if (s === 'nap') {
    A([{ type: 'tool_use', id: 'toolu_N', name: 'Bash', input: { command: 'make' } }], 'tool_use');
    await wait(6000);                         // a silent command: no transcript bytes for 6 s
    R('toolu_N');
    A([{ type: 'text', text: 'done after the nap' }], 'end_turn');
  } else if (s === 'hang') {
    A([{ type: 'tool_use', id: 'toolu_H', name: 'Bash', input: { command: 'sleep 99999' } }], 'tool_use');
  } else {
    A([{ type: 'text', text: 'plain reply' }], 'end_turn');
  }
});
setInterval(() => {}, 1e6);
`;
  fs.writeFileSync(path.join(HOME, '.local', 'bin', 'claude'), fake, { mode: 0o755 });

  let n = 0;
  async function runScenario(name, { jumpMs = 0, configDir = null } = {}) {
    const id = `sleepgap${process.pid}${name}${++n}`;
    sessions.push(id);
    const proj = fs.mkdtempSync(path.join(TMP, 'proj-'));
    const frames = [];
    const ac = new AbortController();
    const guard = setTimeout(() => ac.abort(), 70000);
    const realNow = Date.now;
    let offset = 0;
    let watcher = null;
    if (jumpMs) {
      Date.now = () => realNow() + offset;
      // The engine reads a record on its next tick (<= 1.5 s), so a record that has been on disk
      // for 3 s means the loop is running and has seen it: only then does the "laptop sleep" hit.
      const base = configDir || path.join(HOME, '.claude');
      let seenAt = 0;
      watcher = setInterval(() => {
        try {
          const f = path.join(base, 'projects', 'fake');
          const hit = fs.readdirSync(f).some(x => fs.readFileSync(path.join(f, x), 'utf8').includes('toolu_N'));
          if (hit && !seenAt) seenAt = realNow();
          if (seenAt && realNow() - seenAt >= 3000 && !offset) offset = jumpMs;
        } catch {}
      }, 200);
    }
    if (configDir) process.env.CLAUDE_CONFIG_DIR = configDir;
    const t0 = realNow();
    let r;
    try {
      r = await CI.runInteractiveSingle({ prompt: `SCENARIO:${name}`, model: 'sonnet', mode: 'auto',
        ws: { send: s => frames.push(JSON.parse(s)) }, sessionId: id, workdir: proj, abortController: ac });
    } finally {
      clearTimeout(guard); if (watcher) clearInterval(watcher);
      Date.now = realNow; delete process.env.CLAUDE_CONFIG_DIR;
    }
    return { r, frames, secs: (realNow() - t0) / 1000, jumped: offset };
  }
  const errors = x => x.frames.filter(f => f.type === 'error').map(f => f.error);

  // The control first: a silence that is REAL still times out, so the watchdog is not disabled.
  const hang = await runScenario('hang');
  check('control: a command that is really silent past the idle limit still times out',
    [hang.r.completed, hang.r.resultMeta.exitReason, errors(hang).some(e => /no activity for/.test(e))], [false, 'idle_timeout', true]);
  check('…and says which call it was still waiting on', errors(hang).some(e => /without a result \(Bash\)/.test(e)), true);

  // A1: the same silent command, with an hour added to the clock part-way through.
  const nap = await runScenario('nap', { jumpMs: 3600000 });
  check('the clock really did step forward during the turn', nap.jumped, 3600000);
  check('a laptop-sleep sized clock jump does NOT end the turn: the reply that follows arrives',
    [nap.r.completed, nap.r.resultMeta.exitReason, /done after the nap/.test(nap.r.fullText)], [true, 'end_turn', true]);
  check('…and no timeout was reported', errors(nap).length, 0);

  // A3: a custom config dir. The fake writes there; the engine must look there.
  const cfg = await runScenario('plain', { configDir: CFG });
  check('under CLAUDE_CONFIG_DIR the engine finds the transcript the CLI wrote there',
    [cfg.r.completed, cfg.r.resultMeta.exitReason, /plain reply/.test(cfg.r.fullText), errors(cfg).length], [true, 'end_turn', true, 0]);
  const cfgFiles = fs.readdirSync(path.join(CFG, 'projects', 'fake'));
  const homeFiles = fs.readdirSync(path.join(HOME, '.claude', 'projects', 'fake'));
  check('…and that transcript really is under the custom dir, not under ~/.claude',
    [cfgFiles.length, cfgFiles.some(f => homeFiles.includes(f))], [1, false]);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e.stack || e); process.exit(1); });
