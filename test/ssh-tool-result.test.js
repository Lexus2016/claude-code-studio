// Release 9.0.0, track T3a — the SSH transport has its OWN stream-json parser (claude-ssh.js), separate
// from claude-cli.js, so it needs its own proof that a tool's answer reaches the caller: the tool_use id
// as onTool's third argument, and onToolResult({ id, isError, brief }) for each tool_result in a `user`
// record. Driven through a fake ssh2 Client injected into require.cache (no network, no remote host),
// the same way ssh-termination.test.js does it.
//
// Run: node test/ssh-tool-result.test.js
'use strict';
const assert = require('assert');
const { EventEmitter } = require('events');

let pass = 0, fail = 0;
function check(label, actual, expected) {
  try { assert.deepStrictEqual(actual, expected); pass++; console.log(`  ok   ${label}`); }
  catch { fail++; console.error(`  FAIL ${label} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); }
}

class FakeStream extends EventEmitter {
  constructor() { super(); this.stdout = new EventEmitter(); this.stderr = new EventEmitter(); this.stdin = { end() {} }; this.closed = false; }
  close() { this.closed = true; }
}
let lastClient = null;
class FakeClient extends EventEmitter {
  constructor() { super(); this.ended = false; this.stream = null; lastClient = this; }
  connect() {}
  end() { if (this.ended) return; this.ended = true; setImmediate(() => this.emit('close')); }
  exec(cmd, opts, cb) { this.stream = new FakeStream(); setImmediate(() => cb(null, this.stream)); }
}
const ssh2Path = require.resolve('ssh2');
require.cache[ssh2Path] = { id: ssh2Path, filename: ssh2Path, loaded: true, exports: { Client: FakeClient } };
const ClaudeSSH = require('../claude-ssh');

const SECRET = 'SECRET-TOKEN-ssh-do-not-keep';
const line = o => JSON.stringify(o) + '\n';

function run(feed) {
  return new Promise((resolve, reject) => {
    const ssh = new ClaudeSSH({ host: 'user@example.invalid', workdir: '/srv/app', password: 'x' });
    const seen = { tools: [], results: [], all: [] };
    const timer = setTimeout(() => reject(new Error('onDone never fired')), 4000);
    ssh.send({ prompt: 'hi', sessionId: null, model: 'sonnet', maxTurns: 5, abortController: new AbortController() })
      .onTool((name, input, id) => { seen.tools.push([name, id]); seen.all.push([name, input, id]); })
      .onToolResult(r => { seen.results.push(r); seen.all.push(r); })
      .onDone(() => { clearTimeout(timer); setTimeout(() => resolve(seen), 50); });
    setImmediate(() => {
      lastClient.emit('ready');
      setTimeout(() => { feed(lastClient.stream); lastClient.stream.emit('close', 0); }, 30);
    });
  });
}

(async () => {
  console.log('\n— the answer reaches the caller over SSH —');
  const failed = line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_S1', is_error: true, content: 'Exit code 1\nboom: no such file' }] } });
  const r = await run(s => {
    s.stdout.emit('data', Buffer.from(
      line({ type: 'system', subtype: 'init', session_id: 'abc-123' }) +
      line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_S1', name: 'Bash', input: { command: 'cat x' } }] } }) +
      line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_S2', name: 'Bash', input: { command: 'env' } }] } })));
    // a line split across two chunks: the parser buffers until the newline
    s.stdout.emit('data', Buffer.from(failed.slice(0, 40)));
    s.stdout.emit('data', Buffer.from(failed.slice(40)));
    s.stdout.emit('data', Buffer.from(
      line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_S2', is_error: false, content: 'TOKEN=' + SECRET }] } }) +
      // a user record that is a prompt, not a tool answer: nothing to report
      line({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } })));
  });
  check('onTool gets the remote call\'s id as its third argument', r.tools, [['Bash', 'toolu_S1'], ['Bash', 'toolu_S2']]);
  check('onToolResult fires once per answer, in order: the failure with its line, the success with none',
    r.results, [{ id: 'toolu_S1', isError: true, brief: 'Exit code 1 — boom: no such file' }, { id: 'toolu_S2', isError: false, brief: '' }]);
  check('what the successful command printed reaches no callback at all', JSON.stringify(r.all).includes(SECRET), false);

  console.log('\n— nothing breaks for a caller that does not ask —');
  {
    // server.js's multi-agent and bot paths never register onToolResult; the parser must not need it
    const noHandler = await new Promise((resolve, reject) => {
      const ssh = new ClaudeSSH({ host: 'user@example.invalid', workdir: '/srv/app', password: 'x' });
      const timer = setTimeout(() => reject(new Error('onDone never fired')), 4000);
      let tools = 0;
      ssh.send({ prompt: 'hi', sessionId: null, model: 'sonnet', maxTurns: 5, abortController: new AbortController() })
        .onTool(() => { tools++; })
        .onDone(() => { clearTimeout(timer); setTimeout(() => resolve(tools), 50); });
      setImmediate(() => {
        lastClient.emit('ready');
        setTimeout(() => { lastClient.stream.stdout.emit('data', Buffer.from(
          line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } }) +
          line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', is_error: true, content: 'x' }] } })));
          lastClient.stream.emit('close', 0); }, 30);
      });
    });
    check('an unregistered onToolResult is simply not called', noHandler, 1);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('test crashed: ' + (e && e.stack || e)); process.exit(1); });
