// Integration test — needs a real tmux. Skips cleanly when tmux is unavailable.
// Run standalone: node test/terminal-bridge.integration.test.js
//
// Synchronisation rule for this file: NEVER sleep a fixed amount to "let tmux
// catch up". Every wait below polls the real tmux/bridge state it depends on
// (waitFor) with a generous ceiling, so a busy machine costs extra polls rather
// than a failed assertion. GitHub #39 / FIXES.md FIX-05: with fixed sleeps this
// file was green on an idle box and lost 5-8 assertions whenever subagents were
// running — a green CI that lies.
const assert = require('assert');
const bridge = require('../terminal-bridge');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch { fail++; console.error(`  FAIL ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Poll until the predicate is truthy, or the ceiling expires. The ceiling is a
// failure budget, not a delay: a satisfied condition returns immediately. On
// timeout it returns falsy and the caller's check() reports the real state, so a
// genuine regression still fails loudly instead of being papered over.
async function waitFor(predicate, { timeoutMs = 20000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let v = false;
    try { v = await predicate(); } catch { v = false; }
    if (v) return v;
    if (Date.now() >= deadline) return v;
    await sleep(intervalMs);
  }
}

// For "exactly once" assertions only: the event we count has already been proven
// to have happened AND its second possible source is already gone, so this just
// gives a duplicate that is queued behind them a window to land in. Every call
// site pairs it with a waitFor that establishes those two facts first.
async function quietFor(ms, intervalMs = 50) {
  const until = Date.now() + ms;
  while (Date.now() < until) await sleep(intervalMs);
}

const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const winSize = name => require('child_process')
  .spawnSync('tmux', ['-L', bridge.TMUX_SOCKET, 'display-message', '-p', '-t', name, '#{window_width}x#{window_height}'], { encoding: 'utf8' })
  .stdout.trim();
const screenHas = (name, s) => String(bridge.captureScreen(name) || '').includes(s);
// What THIS tmux can tell us about a pane. A format variable it does not have expands to the empty
// string, so a non-empty answer is the proof. Read from tmux's source: `bracket_paste_flag` exists
// from 3.7, `focus_flag` never did, and `pane_private_modes` (the only carrier of ?1004) from 3.8.
// CI runs the distribution's tmux (3.4 on ubuntu-latest, 3.3a in the Debian image), a developer's
// laptop runs a newer one, and the assertions below must be true of BOTH — so they ask the tmux
// they are running against instead of assuming the newest.
const tmuxFormat = (name, fmt) => String(require('child_process')
  .spawnSync('tmux', ['-L', bridge.TMUX_SOCKET, 'display-message', '-p', '-t', name, fmt], { encoding: 'utf8' }).stdout || '').trim();

(async () => {
  // decodeOutputPayload is pure — check it even when tmux is missing.
  console.log('control-mode payload decoding:');
  check('plain text passes through', bridge.decodeOutputPayload('tick').toString('utf8'), 'tick');
  check('octal escapes become bytes', [...bridge.decodeOutputPayload('a\\015\\012')], [0x61, 0x0d, 0x0a]);
  check('escaped backslash is one byte', [...bridge.decodeOutputPayload('a\\\\b')], [0x61, 0x5c, 0x62]);
  check('ANSI escape survives', [...bridge.decodeOutputPayload('\\033[2J')], [0x1b, 0x5b, 0x32, 0x4a]);
  check('multi-byte UTF-8 round-trips',
    bridge.decodeOutputPayload([...Buffer.from('привіт', 'utf8')].map(b => '\\' + b.toString(8).padStart(3, '0')).join('')).toString('utf8'),
    'привіт');
  check('NUL byte decodes', [...bridge.decodeOutputPayload('\\000')], [0]);

  console.log('session-name safety:');
  for (const bad of ['ccsterm-a\nkill-server', 'ccsterm a', 'ccsterm-a;ls', '', null]) {
    let threw = false;
    try { bridge.attach({ name: bad, cols: 80, rows: 24, onData: () => {}, onExit: () => {} }); } catch { threw = true; }
    check(`attach rejects ${JSON.stringify(bad)}`, threw, true);
  }
  {
    let threw = false;
    try { bridge.ensureSession({ name: 'ccsterm-a\nkill-server', workdir: '/tmp', launchCommand: 'true' }); } catch { threw = true; }
    check('ensureSession rejects a newline in the name', threw, true);
  }

  if (!bridge.tmuxAvailable()) {
    console.log('SKIP tmux-dependent checks — tmux not available on this host');
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
  const name = 'ccsterm-itest';
  bridge.killSession(name);

  check('cold start reports cold', bridge.ensureSession({ name, workdir: '/tmp', launchCommand: `sh -c 'while true; do echo tick; sleep 1; done'` }), 'cold');

  // Socket isolation. Studio terminals must live on their own tmux server, so that a
  // `tmux kill-server` typed in any shell (or run by an agent before a test suite —
  // the failure this check exists for) cannot destroy a user's live session mid-work.
  // Asserted by absence from the DEFAULT socket; actually running kill-server here
  // would destroy the developer's own tmux sessions.
  {
    // $TMUX has to be stripped from the child env. When the runner itself lives inside a
    // studio pane, a bare `tmux` inherits THAT socket, so this check would inspect ccstudio
    // and trip over the very session it just created — a false failure that says the
    // isolation broke when it held.
    const _cleanEnv = { ...process.env }; delete _cleanEnv.TMUX;
    const def = require('child_process').spawnSync('tmux', ['list-sessions', '-F', '#{session_name}'], { encoding: 'utf8', env: _cleanEnv });
    const onDefaultSocket = String(def.stdout || '').split('\n').map(s => s.trim()).includes(name);
    check('session is NOT on the default tmux socket', onDefaultSocket, false);
    check('but the bridge sees it on its own socket', bridge.sessionInfo(name).exists, true);
  }

  // A tmux failure must surface, not be reported as a successful cold start —
  // otherwise the caller attaches to a session that was never created, or to one
  // running in the wrong directory.
  {
    let threw = false;
    try { bridge.ensureSession({ name: 'ccsterm-nodir', workdir: '/no/such/dir/anywhere', launchCommand: 'true' }); } catch { threw = true; }
    check('missing workdir throws (tmux would silently use $HOME)', threw, true);
    bridge.killSession('ccsterm-nodir');
  }
  {
    let threw = false;
    try { bridge.ensureSession({ name: 'ccsterm-nobin', workdir: '/tmp', launchCommand: '/nonexistent/binary' }); } catch { threw = true; }
    check('agent that dies instantly throws (tmux still exits 0)', threw, true);
    bridge.killSession('ccsterm-nobin');
  }

  // Wait for what the four checks below actually need: a live session whose pane is
  // running and has already printed. `tick` in the pane is the earliest proof the
  // launch command is really executing, not merely spawned.
  await waitFor(() => {
    const i = bridge.sessionInfo(name);
    return i.exists && !i.paneDead && screenHas(name, 'tick');
  });
  let info = bridge.sessionInfo(name);
  check('session exists after cold start', info.exists, true);
  check('nobody attached yet', info.attached, 0);
  check('pane alive', info.paneDead, false);
  check('listed under the terminal prefix', bridge.listTerminalSessions().includes(name), true);

  // Attaching must deliver the program's output as bytes.
  let got = Buffer.alloc(0);
  const h = bridge.attach({ name, cols: 80, rows: 24, onData: d => { got = Buffer.concat([got, d]); }, onExit: () => {} });
  await waitFor(() => got.toString('utf8').includes('tick') && bridge.sessionInfo(name).attached === 1);
  check('attach streams output', got.toString('utf8').includes('tick'), true);
  check('attach registers a client', bridge.sessionInfo(name).attached, 1);

  // Input must reach the program, including control bytes.
  h.write('# marker-in\r');
  await waitFor(() => screenHas(name, 'marker-in'));
  check('input reaches the pane', bridge.captureScreen(name).toString('utf8').includes('marker-in'), true);

  // Multi-byte UTF-8 keystrokes/paste must reach the pane intact. send-keys -H only
  // accepts single-byte ASCII per key (per `man tmux`), so hex-encoding every byte of
  // a Cyrillic character and sending it as -H mangles it regardless of locale.
  h.write('# привіт-юнікод\r');
  await waitFor(() => screenHas(name, 'привіт-юнікод'));
  check('UTF-8 input reaches the pane intact', bridge.captureScreen(name).toString('utf8').includes('привіт-юнікод'), true);

  // Resize must actually change the window, without SIGWINCH.
  h.resize(100, 30);
  await waitFor(() => winSize(name) === '100x30');
  check('resize applies', winSize(name), '100x30');

  // Closing the browser tab must not kill the agent.
  h.close();
  await waitFor(() => !pidAlive(h.pid) && bridge.sessionInfo(name).attached === 0);
  info = bridge.sessionInfo(name);
  check('closing the client leaves the session alive', info.exists, true);
  check('client count drops to zero', info.attached, 0);

  // The busy signal the reaper relies on.
  const a = bridge.paneHash(name);
  let b = a;
  await waitFor(() => { b = bridge.paneHash(name); return b !== a; });
  check('producing output changes the pane hash', a !== b, true);

  // Scrollback capture is what makes reaping non-destructive for the user.
  const sbFile = '/tmp/ccsterm-itest-scrollback.txt';
  check('scrollback is captured', bridge.saveScrollback(name, sbFile), true);
  check('captured scrollback has content', require('fs').readFileSync(sbFile, 'utf8').includes('tick'), true);
  try { require('fs').unlinkSync(sbFile); } catch {}

  bridge.killSession(name);
  check('killSession removes it', bridge.sessionInfo(name).exists, false);

  // Killing a session while a client is attached reports twice — once as a tmux
  // notification and once as the client process exiting. onExit must be idempotent:
  // the WebSocket handler closes a socket in it.
  bridge.ensureSession({ name, workdir: '/tmp', launchCommand: `sh -c 'while true; do echo x; sleep 1; done'` });
  await waitFor(() => {
    const i = bridge.sessionInfo(name);
    return i.exists && !i.paneDead && screenHas(name, 'x');
  });
  let exitCalls = 0;
  const h2 = bridge.attach({ name, cols: 80, rows: 24, onData: () => {}, onExit: () => { exitCalls++; } });
  // The client must be registered with tmux before the kill, or only one of the two
  // exit reports is produced and the idempotence guard is never exercised.
  await waitFor(() => bridge.sessionInfo(name).attached === 1);
  bridge.killSession(name);
  // Both report paths must have had their chance: the %exit notification (counted)
  // and the control-client process exiting (its pid is gone). Only then is a count
  // of 1 evidence of idempotence rather than of one path still being in flight.
  await waitFor(() => exitCalls >= 1);
  await waitFor(() => !pidAlive(h2.pid));
  await quietFor(500);
  check('onExit fires exactly once on kill-while-attached', exitCalls, 1);
  h2.close();

  // The agent process exiting under remain-on-exit sends NO tmux notification —
  // the pane just becomes dead. Without the pane_dead subscription the browser
  // would sit on a frozen frame forever, which is the exact case remain-on-exit
  // was introduced for.
  bridge.killSession(name);
  bridge.ensureSession({ name, workdir: '/tmp', launchCommand: `sh -c 'echo alive; sleep 2'` });
  await waitFor(() => {
    const i = bridge.sessionInfo(name);
    return i.exists && !i.paneDead && screenHas(name, 'alive');
  });
  let deadExit = 0;
  const h3 = bridge.attach({ name, cols: 80, rows: 24, onData: () => {}, onExit: () => { deadExit++; } });
  await waitFor(() => deadExit >= 1 && bridge.sessionInfo(name).paneDead);
  // The control client is still alive here (the session was not killed), so the
  // only other way to reach onExit is a second subscription report — give it a
  // window before asserting "exactly once".
  await quietFor(500);
  check('agent death under remain-on-exit reaches onExit', deadExit, 1);
  check('the session itself is still alive (scrollback kept)', bridge.sessionInfo(name).exists, true);
  check('and its pane is marked dead', bridge.sessionInfo(name).paneDead, true);
  h3.close();

  // A session whose command exits must leave a DEAD pane, not vanish — that is the
  // 'respawn' restore path, and it is what preserves the scrollback of a crashed agent.
  bridge.ensureSession({ name, workdir: '/tmp', launchCommand: `sh -c 'echo bye; sleep 1'` });
  // Two stages on purpose: the pane was ALREADY dead a moment ago, so polling
  // straight for paneDead could match the state the respawn was meant to clear.
  await waitFor(() => !bridge.sessionInfo(name).paneDead);
  await waitFor(() => bridge.sessionInfo(name).paneDead);
  info = bridge.sessionInfo(name);
  check('exited agent leaves the session alive', info.exists, true);
  check('exited agent leaves a dead pane', info.paneDead, true);
  check('respawn revives it', bridge.ensureSession({ name, workdir: '/tmp', launchCommand: `sh -c 'echo REVIVED; sleep 5'` }), 'respawn');
  await waitFor(() => !bridge.sessionInfo(name).paneDead && screenHas(name, 'REVIVED'));
  check('revived pane is alive again', bridge.sessionInfo(name).paneDead, false);

  bridge.killSession(name);

  // ── a viewer mirrors ONE pane, pinned, not every pane in the window ────────
  // A control client receives %output for EVERY pane in its session. The bridge used
  // to strip the pane id and emit them all into the single browser terminal, so once
  // Claude Code's agent-teams split the window (one pane per teammate) four TUIs wrote
  // into one screen buffer, each addressing its own pane's coordinates. That is the
  // "collapsed strip" users saw: the active pane redrawing itself in 35 columns inside
  // a 117-column terminal, with the other panes' output cutting across it.
  console.log('\na split window: the viewer composites EVERY pane:');
  {
    const sname = 'ccsterm-split' + Math.random().toString(36).slice(2, 8);
    bridge.ensureSession({ name: sname, workdir: '/tmp',
      launchCommand: `sh -c 'while :; do echo ACTIVE-PANE; sleep 0.3; done'` });
    let seen = Buffer.alloc(0);
    const geo = [];
    const h = bridge.attach({ name: sname, cols: 120, rows: 40,
      onData: b => { seen = Buffer.concat([seen, b]); },
      onGeometry: g => { geo.push(g); },
      onExit: () => {} });
    await waitFor(() => seen.toString('utf8').includes('ACTIVE-PANE'));
    check('the pane reaches the viewer', seen.toString('utf8').includes('ACTIVE-PANE'), true);

    // Split the window the way agent-teams does, with a LOUD neighbour.
    require('child_process').spawnSync('tmux',
      ['-L', bridge.TMUX_SOCKET, 'split-window', '-h', '-t', sname,
       `sh -c 'while :; do echo TEAMMATE-NOISE; sleep 0.2; done'`], { encoding: 'utf8' });
    await waitFor(() => geo.length > 0 && geo[geo.length - 1].panes > 1);
    check('a layout change is reported to the caller', geo[geo.length - 1].panes >= 2, true);
    // The WINDOW, not the pane. The browser sizes its xterm to this number and the
    // composed frame is addressed in window coordinates; reporting the mirrored pane's
    // width instead is what rendered a five-pane window as a 46-column strip.
    check('...carrying the WINDOW geometry, not the pane', geo[geo.length - 1].cols, 120);
    check('...and saying the frame is composited', geo[geo.length - 1].composited, true);

    // Both panes must keep arriving. The whole point of compositing is that the user
    // sees the teammates agent-teams spawned, not just the one pane tmux calls active.
    const mark = seen.length;
    await waitFor(() => {
      const s = seen.subarray(mark).toString('utf8');
      return s.includes('TEAMMATE-NOISE') && s.includes('ACTIVE-PANE');
    });
    const after = seen.subarray(mark).toString('utf8');
    check('the teammate pane now reaches this viewer', after.includes('TEAMMATE-NOISE'), true);
    check('...and so does the original pane', after.includes('ACTIVE-PANE'), true);
    // Composited frames are absolutely addressed — a pane's rows are re-homed into
    // window coordinates. Raw pane bytes carry no CUP at all, so this is what tells the
    // two modes apart.
    check('...as an absolutely addressed frame', /\x1b\[\d+;\d+H/.test(after), true);

    // A split window must not be resized — tmux redistributes panes on the way down AND
    // up and never restores the layout, so one shrink-and-grow cycle is permanent damage.
    const before = bridge.paneSize(sname);
    h.resize(200, 60);
    const unchanged = bridge.paneSize(sname);
    check('resize is still refused while the window is split',
      [unchanged.cols, unchanged.rows], [before.cols, before.rows]);

    h.close();
    bridge.killSession(sname);
  }

  // ── #152: a FIRST attach may carry the pane's tmux history ──────────
  // A reload rebuilds the xterm, so a visible-only bootstrap left the reader with no
  // way back to output that had just scrolled off. captureScreen(name, N) is what the
  // server replays then; captureScreen(name) must stay visible-only, because the
  // compositor's repaint and every screenHas() assertion depend on that exact shape.
  {
    const hname = 'ccsterm-itest-hist';
    bridge.killSession(hname);
    bridge.ensureSession({
      name: hname, workdir: '/tmp',
      launchCommand: `sh -c 'i=1; while [ $i -le 120 ]; do echo hist-line-$i; i=$((i+1)); done; sleep 30'`,
    });
    await waitFor(() => screenHas(hname, 'hist-line-120'));
    const visible = String(bridge.captureScreen(hname) || '');
    const withHist = String(bridge.captureScreen(hname, bridge.BOOTSTRAP_HISTORY_LINES) || '');
    // Whole-line match: 'hist-line-1' is a prefix of hist-line-10 and hist-line-100.
    const hasLine = (txt, n) => new RegExp(`(^|\\r\\n)hist-line-${n}(\\r\\n|$)`).test(txt);
    check('the visible screen alone no longer holds the first line', hasLine(visible, 1), false);
    check('a bootstrap with history does hold it', hasLine(withHist, 1), true);
    check('...and still ends where the visible screen ends', hasLine(withHist, 120), true);
    bridge.killSession(hname);
  }

  // ── Terminal MODES survive a re-attach (9.0.0 plan, pack A item 13) ────────────────────────
  // capture-pane carries text and colours, never modes. Claude Code turns bracketed paste (?2004)
  // and focus events (?1004) on once, at startup, so a viewer that attaches later never saw it and
  // pasted a multi-line block as bare lines — each newline an Enter, the TUI submitting the first
  // line. tmux knows every mode; the bridge now reads them and re-sends them.
  {
    const mname = 'ccsterm-itest-modes';
    bridge.killSession(mname);
    bridge.ensureSession({
      name: mname, workdir: '/tmp',
      // Set BEFORE any viewer exists: exactly the order a real agent runs in.
      launchCommand: `sh -c "printf '\\033[?2004h\\033[?1004h\\033[?1000h\\033[?1006h\\033[?1h'; echo MODES-ARE-SET; sleep 60"`,
    });
    await waitFor(() => screenHas(mname, 'MODES-ARE-SET'));
    const canPaste = tmuxFormat(mname, '#{bracket_paste_flag}') !== '';
    const canFocus = tmuxFormat(mname, '#{pane_private_modes}') !== '';
    console.log(`  (${require('child_process').spawnSync('tmux', ['-V'], { encoding: 'utf8' }).stdout.trim()}: bracketed paste ${canPaste ? 'reportable' : 'NOT reportable'}, focus events ${canFocus ? 'reportable' : 'NOT reportable'})`);
    const modes = bridge.paneModes(mname);
    // A mode this tmux cannot report is null — "unknown" — never a guessed false.
    check('tmux reports the modes the program set before anyone attached; a mode it cannot report is unknown, not off',
      modes && [modes.bracketedPaste, modes.focus, modes.mouseX10, modes.mouseSgr, modes.appCursor],
      [canPaste ? true : null, canFocus ? true : null, true, true, true]);

    let rep = Buffer.alloc(0);
    const hm = bridge.attach({ name: mname, cols: 80, rows: 24, onData: d => { rep = Buffer.concat([rep, d]); }, onExit: () => {} });
    await waitFor(() => rep.toString('latin1').includes('MODES-ARE-SET'));
    // ?1000h is in every tmux's answer, so it marks "the modes have arrived" on all of them.
    await waitFor(() => rep.toString('latin1').includes('\x1b[?1000h'));
    const text = rep.toString('latin1');
    check('a viewer that attaches LATER is told bracketed paste is on — when this tmux can say so, and never told otherwise',
      [text.includes('\x1b[?2004h'), text.includes('\x1b[?2004l')], [canPaste, false]);
    check('…and focus events likewise; mouse tracking with its SGR encoding and application cursor keys on every tmux',
      [text.includes('\x1b[?1004h'), text.includes('\x1b[?1004l'), ...['\x1b[?1000h', '\x1b[?1006h', '\x1b[?1h'].map(x => text.includes(x))],
      [canFocus, false, true, true, true]);
    check('mouse tracking is reset before the one level tmux reports is set (levels are exclusive)',
      text.indexOf('\x1b[?1003l') >= 0 && text.indexOf('\x1b[?1000l') < text.indexOf('\x1b[?1000h'), true);
    check('the modes that need no repaint-ordering follow the screen text',
      text.indexOf('MODES-ARE-SET') < text.indexOf('\x1b[?1000h'), true);

    // resync(): a viewer that had output dropped is repainted from tmux's copy, modes included.
    rep = Buffer.alloc(0);
    check('resync() issues a repaint', hm.resync(), true);
    await waitFor(() => rep.toString('latin1').includes('\x1b[?1000h') && rep.toString('latin1').includes('MODES-ARE-SET'));
    const again = rep.toString('latin1');
    check('…a full one: cleared screen, the text again, the modes again',
      [again.includes('\x1b[2J'), again.includes('MODES-ARE-SET'), again.includes('\x1b[?1000h'), again.includes('\x1b[?2004h')],
      [true, true, true, canPaste]);
    hm.close();
    bridge.killSession(mname);

    // The alternate screen has to be entered BEFORE the repaint: entering it clears it.
    const aname = 'ccsterm-itest-alt';
    bridge.killSession(aname);
    bridge.ensureSession({ name: aname, workdir: '/tmp', launchCommand: `sh -c "printf '\\033[?1049h'; echo ALT-SCREEN-TEXT; sleep 60"` });
    await waitFor(() => screenHas(aname, 'ALT-SCREEN-TEXT'));
    let altBuf = Buffer.alloc(0);
    const ha = bridge.attach({ name: aname, cols: 80, rows: 24, onData: d => { altBuf = Buffer.concat([altBuf, d]); }, onExit: () => {} });
    await waitFor(() => altBuf.toString('latin1').includes('ALT-SCREEN-TEXT'));
    const at = altBuf.toString('latin1');
    check('a pane on the alternate screen: the viewer is switched to it BEFORE the text is painted',
      [at.includes('\x1b[?1049h'), at.indexOf('\x1b[?1049h') < at.indexOf('ALT-SCREEN-TEXT')], [true, true]);
    ha.close();
    bridge.killSession(aname);

    // And an ordinary pane gets the OFF state spelled out, so a reused xterm cannot keep a stale one.
    const pname = 'ccsterm-itest-plain';
    bridge.killSession(pname);
    bridge.ensureSession({ name: pname, workdir: '/tmp', launchCommand: `sh -c "echo PLAIN-PANE; sleep 60"` });
    await waitFor(() => screenHas(pname, 'PLAIN-PANE'));
    let plain = Buffer.alloc(0);
    const hp = bridge.attach({ name: pname, cols: 80, rows: 24, onData: d => { plain = Buffer.concat([plain, d]); }, onExit: () => {} });
    await waitFor(() => plain.toString('latin1').includes('PLAIN-PANE'));
    await waitFor(() => plain.toString('latin1').includes('\x1b[?1000l'));
    const pt = plain.toString('latin1');
    check('a pane with no modes set is told so: paste/mouse off wherever tmux can say, nothing ever switched on',
      [pt.includes('\x1b[?1000l'), pt.includes('\x1b[?2004l'), pt.includes('\x1b[?2004h'), pt.includes('\x1b[?1000h'), pt.includes('\x1b[?1049h')],
      [true, canPaste, false, false, false]);
    hp.close();
    bridge.killSession(pname);
  }

  // ── A multi-line paste is bracketed by what the PANE wants, on every tmux ───────────────────────
  // The mode replay above is best-effort: a tmux older than 3.7 cannot say whether the pane turned
  // bracketed paste on, so a late viewer's xterm does not know and would paste bare lines. The
  // `paste` frame does not need it to know — `paste-buffer -p` brackets exactly when the PANE asked,
  // which tmux tracks itself on every version. `cat -v` makes the markers visible.
  {
    const bname = 'ccsterm-itest-bracket';
    const readerCmd = on => `sh -c "stty -icanon -echo; ${on ? "printf '\\033[?2004h'; " : ''}echo PASTE-READY; cat -v"`;
    for (const on of [true, false]) {
      bridge.killSession(bname);
      bridge.ensureSession({ name: bname, workdir: '/tmp', launchCommand: readerCmd(on) });
      await waitFor(() => screenHas(bname, 'PASTE-READY'));
      // Attached AFTER the program started, as after any reload or reconnect.
      const hb = bridge.attach({ name: bname, cols: 80, rows: 24, onData: () => {}, onExit: () => {} });
      hb.paste('line one\nline two');
      await waitFor(() => screenHas(bname, 'line two'));
      const shown = String(bridge.captureScreen(bname) || '');
      check(on
        ? 'paste frame: a pane that asked for bracketed paste receives the block wrapped, so the newline is not an Enter'
        : 'paste frame: a pane that did not ask for it receives the bare text, never stray markers',
        [shown.includes('^[[200~line one'), shown.includes('line two^[[201~')], [on, on]);
      hb.close();
    }
    bridge.killSession(bname);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
