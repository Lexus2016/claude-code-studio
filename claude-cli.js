const { spawn, execSync, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const { agentsMdPreamble } = require('./agents-md');
const { attachmentFileName } = require('./attachment-files');
const { toolResultsOf } = require('./tool-input');

// Kill a child process and its tree. On Windows `proc.kill()` only kills the
// direct child (cmd.exe), leaving grandchildren (node.exe) orphaned.
// `taskkill /T /F` kills the entire process tree. Unix children are spawned in
// their own process group below so a Bash tool cannot survive Stop while holding
// stdout open (which also prevents the child's 'close' and the turn's onDone).
function killProc(proc, signal = 'SIGTERM') {
  if (process.platform === 'win32' && proc.pid && Number.isInteger(proc.pid)) {
    // spawnSync, not execSync: no shell means the pid can never be a command, whatever
    // it holds. The Number.isInteger guard above already made this unreachable, but a
    // string-built shell command on a pid is a primitive worth not having at all.
    // (From PR #52 — the other two hunks in that PR were rejected: `hash` is already
    // hex by construction and stripping it invites collisions, and replacing path.join
    // with manual concatenation loses normalisation on an already-sanitised filename.)
    try { spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  } else {
    if (Number.isInteger(proc.pid) && proc.pid > 0) {
      try { process.kill(-proc.pid, signal); return; } catch {}
    }
    try { proc.kill(signal); } catch {}
  }
}

// Resolve claude binary — cross-platform (macOS, Linux, Windows)
function findClaudeBin() {
  const isWin = process.platform === 'win32';

  // Unix-only candidate paths (macOS / Linux)
  if (!isWin) {
    const unixCandidates = [
      path.join(os.homedir(), '.local', 'bin', 'claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
      '/usr/bin/claude',
    ];
    for (const c of unixCandidates) {
      if (fs.existsSync(c)) return c;
    }
  }

  // Windows: look for claude.cmd or claude.exe in common locations
  if (isWin) {
    const appData  = process.env.APPDATA  || '';
    const localApp = process.env.LOCALAPPDATA || '';
    const winCandidates = [
      path.join(appData,  'npm', 'claude.cmd'),
      path.join(localApp, 'npm', 'claude.cmd'),
      path.join(appData,  'npm', 'claude.exe'),
      path.join(localApp, 'Programs', 'claude', 'claude.exe'),
    ];
    for (const c of winCandidates) {
      if (fs.existsSync(c)) return c;
    }
    try {
      const resolved = execSync('where.exe claude', { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .split(/\r?\n/)
        .map(s => s.trim())
        .find(Boolean);
      if (resolved) return resolved;
    } catch {}
    return 'claude'; // fallback via PATH / запасний варіант через PATH
  }

  return 'claude'; // fallback to PATH (Unix)
}

const CLAUDE_BIN = findClaudeBin();

// Local CLI preflight — same lazy capability-check idea as terminal-bridge.js's
// tmuxAvailable(), but NOT cached: tmux is checked from several server request
// paths (worth memoizing), while this is wired into a single boot-time endpoint
// (/api/version, fetched once by the client) — caching bought only staleness
// (e.g. surviving a `claude login` done after server start) for zero benefit.
// Without this, a broken/missing local `claude` install is only discovered when
// a chat's spawn() fails mid-turn; this lets the UI surface it up front instead.
// `authenticated` mirrors the actual credential precedence run() below applies —
// the credentials file, ANTHROPIC_AUTH_TOKEN (passed through unconditionally),
// or ANTHROPIC_API_KEY paired with ANTHROPIC_BASE_URL (the only case where the
// child process keeps that key — see the stripping logic in run()). It is still
// a heuristic, not a real auth call.
function claudeCliStatus() {
  let available = false;
  try {
    // Same needsShell rule as the real chat-turn spawn() below: a .cmd/.bat
    // CLAUDE_BIN (the common case on Windows — findClaudeBin() prefers
    // claude.cmd) fails to launch under shell:false, which would otherwise
    // make this preflight report a working install as unavailable.
    const needsShell = process.platform === 'win32' &&
      /\.(cmd|bat)$/i.test(CLAUDE_BIN);
    const r = spawnSync(CLAUDE_BIN, ['--version'], { stdio: 'ignore', shell: needsShell, timeout: 5000 });
    available = !r.error && r.status === 0;
  } catch { available = false; }
  let authenticated = false;
  if (available) {
    const credsPath = path.join(os.homedir(), '.claude', '.credentials.json');
    authenticated = fs.existsSync(credsPath)
      || !!process.env.ANTHROPIC_AUTH_TOKEN
      || (!!process.env.ANTHROPIC_API_KEY && !!process.env.ANTHROPIC_BASE_URL);
  }
  return { available, authenticated };
}

// Idle (inactivity) watchdog — the subprocess is killed ONLY after it produces no
// output (stdout or stderr) for this long. A fixed total timeout would kill a process
// that is still actively streaming output (e.g. a long content-generation run); the
// timer is reset on every output chunk instead. Default 10 minutes.
// Configurable via CLAUDE_IDLE_TIMEOUT_MS (legacy alias: CLAUDE_TIMEOUT_MS).
const IDLE_TIMEOUT_MS = parseInt(process.env.CLAUDE_IDLE_TIMEOUT_MS || process.env.CLAUDE_TIMEOUT_MS || '600000', 10) || 600000;
// Optional absolute ceiling — final backstop against a process that keeps emitting
// output but never finishes. 0 = disabled (default), so active work is never killed.
const HARD_CAP_MS = parseInt(process.env.CLAUDE_HARD_CAP_MS || '0', 10) || 0;

// Maximum size of a single unflushed stdout line — guards against heap exhaustion
// when the CLI emits a line without \n (should never happen in stream-json mode,
// but defensive cap prevents OOM if something goes wrong).
const MAX_LINE_BUFFER = 10 * 1024 * 1024; // 10 MB

// CLI uses short aliases — claude binary resolves them internally
// Server-process secrets that have no business inside a `claude` subprocess: the
// child gets Bash and a prompt that attacker-controlled file content can influence,
// so anything here would be one `echo $VAR` away from exfiltration.
const SERVER_ONLY_ENV = [
  'SESSION_SECRET',
  'TELEGRAM_BOT_TOKEN',
  'ASK_USER_SECRET',
  'CCS_INTERNAL_SECRET',
  'CCS_SSH_PASSWORD',
];

const MODEL_MAP = {
  // 'opus':   'claude-opus-4-6',
  // 'sonnet': 'claude-sonnet-4-6',
  // 'haiku':  'claude-haiku-4-5',
  'opus':   'opus',
  'sonnet': 'sonnet',
  'haiku':  'haiku',
  'fable':  'fable',
};

// ─── MCP config file cache ──────────────────────────────────────────────────
// Reuses temp files by content hash instead of creating/deleting per request.
// Key: SHA-256 hash of JSON content → { path, refCount }
// Files are cleaned up when no references remain (process exit or explicit clear).
const _mcpConfigCache = new Map();

function getMcpConfigPath(mcpServers) {
  const json = JSON.stringify({ mcpServers });
  const hash = crypto.createHash('sha256').update(json).digest('hex').slice(0, 16);
  const cached = _mcpConfigCache.get(hash);
  if (cached) {
    cached.refCount++;
    return { path: cached.path, hash, isNew: false };
  }
  const filePath = path.join(os.tmpdir(), `mcp-${hash}.json`);
  // 0600: this config embeds internal MCP bearer secrets (ASK_USER_SECRET etc.)
  // and any user MCP API keys — must not be world-readable in shared /tmp
  // (mirrors claude-interactive.js:137). chmod AFTER write: the `mode` write
  // option only applies when the file is created, so a pre-existing 0644 file
  // (deterministic hash name) would otherwise keep its loose permissions.
  fs.writeFileSync(filePath, json, { mode: 0o600 });
  try { fs.chmodSync(filePath, 0o600); } catch {}
  _mcpConfigCache.set(hash, { path: filePath, refCount: 1 });
  return { path: filePath, hash, isNew: true };
}

function releaseMcpConfig(hash) {
  if (!hash) return;
  const cached = _mcpConfigCache.get(hash);
  if (!cached) return;
  cached.refCount--;
  if (cached.refCount <= 0) {
    try { fs.unlinkSync(cached.path); } catch {}
    _mcpConfigCache.delete(hash);
  }
}

// Cleanup all cached MCP files on process exit
process.on('exit', () => {
  for (const [, entry] of _mcpConfigCache) {
    try { fs.unlinkSync(entry.path); } catch {}
  }
});

class ClaudeCLI {
  constructor(options = {}) {
    // A POSIX-absolute cwd on Windows is almost always a REMOTE path that leaked into a
    // local spawn: Node resolves it against the current drive, so `/home/user/project`
    // silently becomes `C:\home\user\project` and the child starts in a directory that
    // has nothing to do with the user's project — the shape reported in issue #53. The
    // router is what decides local vs SSH; this is the backstop for when it gets it
    // wrong, because failing loudly here beats running an agent in the wrong tree.
    if (process.platform === 'win32' && typeof options.cwd === 'string' && /^\//.test(options.cwd)) {
      throw new Error(`refusing to spawn locally in a POSIX path on Windows: ${options.cwd} `
        + `— this looks like a remote project workdir that was not routed over SSH`);
    }
    this.cwd = options.cwd || process.cwd();
    this.claudeBin = options.claudeBin || CLAUDE_BIN;
  }

  send({ prompt, contentBlocks, sessionId, model, maxTurns, mcpServers, systemPrompt, allowedTools, tools, abortController, settingSources, forkSession, addDirs, extraEnv, extraSettings, name, effort, jsonSchema }) {
    const args = ['--print'];

    // --setting-sources: control which setting sources to load (user, project, local)
    // Use settingSources='' to skip all, or 'user' to skip project CLAUDE.md for service calls
    if (settingSources != null) args.push('--setting-sources', settingSources);

    // --name: display name visible in /resume picker, prompt box, and terminal title.
    // Pass the human-readable session title so power users mixing the Studio UI
    // with `claude --resume` in a terminal see meaningful labels instead of UUIDs.
    const cleanName = cleanSessionName(name);
    if (cleanName) args.push('--name', cleanName);

    // --fork-session: branch from an existing session (requires --resume)
    if (forkSession && sessionId) args.push('--fork-session');

    // Session resumption: --resume <sessionId> (not --session-id + --resume separately)
    // Guard: only pass string UUIDs — reject objects or corrupted JSON values
    if (sessionId && typeof sessionId === 'string' && /^[a-f0-9-]+$/i.test(sessionId)) {
      args.push('--resume', sessionId);
    } else if (sessionId) {
      console.warn('[claude-cli] rejected non-UUID sessionId for --resume:', typeof sessionId, String(sessionId).substring(0, 60));
    }

    if (model) args.push('--model', MODEL_MAP[model] || model);
    if (maxTurns) args.push('--max-turns', String(maxTurns));

    // --effort: thinking-effort dial for the current session.
    // Allowed: low | medium | high | xhigh | max. Reject unknown values silently
    // so callers can pass user-supplied input without crashing the subprocess.
    if (typeof effort === 'string') {
      const e = effort.trim().toLowerCase();
      if (['low', 'medium', 'high', 'xhigh', 'max'].includes(e)) {
        args.push('--effort', e);
      }
    }

    // --json-schema: structured-output validation. Pass either a JSON string
    // or an object (will be JSON.stringify'd). Used by orchestrator to guarantee
    // the plan response parses without regex extraction.
    if (jsonSchema) {
      const schemaStr = typeof jsonSchema === 'string' ? jsonSchema : JSON.stringify(jsonSchema);
      args.push('--json-schema', schemaStr);
    }
    // Don't pass --system-prompt when resuming a session — the system prompt is
    // already baked into the session history. Changing it invalidates cryptographic
    // signatures on thinking blocks, causing API 400 "Invalid signature in thinking block".
    if (systemPrompt && !sessionId) args.push('--system-prompt', systemPrompt);

    // AGENTS.md (issue #54). The CLI loads CLAUDE.md but not AGENTS.md, so a project
    // that standardises on AGENTS.md ran with no conventions at all. Append it here.
    //   --append-system-prompt, NOT --system-prompt: the latter REPLACES the CLI's
    //   default prompt, and several callers (the task runner without a bot) pass no
    //   systemPrompt at all — switching it on for them would silently drop every
    //   default instruction to smuggle in a conventions file.
    //   Same !sessionId guard as above, for the same reason: changing the system
    //   prompt on --resume invalidates thinking-block signatures (API 400).
    if (!sessionId) {
      const agentsMd = agentsMdPreamble(this.cwd);
      if (agentsMd) args.push('--append-system-prompt', agentsMd);
    }

    // --tools: control which built-in tools are available.
    // "" disables all tools, "default" enables all, or specify names (e.g. "Bash,Edit,Read").
    if (typeof tools === 'string') args.push('--tools', tools);

    // allowedTools: pass each tool as separate arg (variadic)
    if (allowedTools?.length) args.push('--allowedTools', ...allowedTools);

    // MCP config file (cached by content hash — avoids write/delete per request)
    // Pass mcpServers={} to explicitly disable MCP (overrides global config).
    // Pass mcpServers={...} to use specific servers.
    // Omit mcpServers to use global defaults.
    let mcpConfigHash = null;
    let mcpConfigPath = null;
    if (mcpServers && typeof mcpServers === 'object') {
      const mcp = getMcpConfigPath(mcpServers);
      mcpConfigPath = mcp.path;
      mcpConfigHash = mcp.hash;
      args.push('--mcp-config', mcpConfigPath);
    }

    // --add-dir: give Claude access to additional directories
    if (addDirs?.length) {
      for (const d of addDirs) args.push('--add-dir', d);
    }

    // --settings: additional settings (e.g. hooks for mid-task interrupt delivery)
    if (extraSettings && typeof extraSettings === 'object') {
      args.push('--settings', JSON.stringify(extraSettings));
    }

    // CRITICAL: bypass permission prompts in non-interactive mode
    args.push('--dangerously-skip-permissions');

    // Stream JSON for structured output parsing
    // --verbose is required alongside --output-format stream-json since CLI ≥ 1.0.x
    args.push('--output-format', 'stream-json', '--verbose');

    // Include partial message chunks for real-time streaming
    args.push('--include-partial-messages');

    // Handle image/file attachments: save to temp dir, append file paths to prompt
    // so Claude CLI can read them via its Read tool (CLI has no native content block API).
    // Text blocks (SSH info, file content) are prepended directly to the prompt string.
    const _tempFiles = [];
    let _tempDir = null;
    let finalPrompt = prompt;
    if (contentBlocks && contentBlocks.length) {
      const filePaths = [];
      const textParts = [];
      for (const block of contentBlocks) {
        if ((block.type === 'image' || block.type === 'file') && block.source?.data) {
          if (!_tempDir) {
            // Millisecond timestamps collide across simultaneous chats. A turn
            // must own its directory, including the cleanup when its child exits.
            _tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-att-'));
          }
          const fname = attachmentFileName({ name: block.source.name, mediaType: block.source.media_type, type: block.type }, _tempFiles.length);
          const fpath = path.join(_tempDir, fname);
          fs.writeFileSync(fpath, Buffer.from(block.source.data, 'base64'));
          _tempFiles.push(fpath);
          filePaths.push(fpath);
        } else if (block.type === 'text' && block.text && block.text !== prompt) {
          // Collect SSH context, file contents, and other text blocks that are NOT
          // the user message itself (buildUserContent appends the message as last block)
          textParts.push(block.text);
        }
      }
      const prefixParts = [];
      if (textParts.length) prefixParts.push(textParts.join('\n\n'));
      if (filePaths.length) prefixParts.push(`[Attached files — read these files to see the content the user shared:\n${filePaths.map(f => `- ${f}`).join('\n')}\n]`);
      if (prefixParts.length) finalPrompt = prefixParts.join('\n\n') + '\n\n' + prompt;
    }
    args.push('-p', finalPrompt);

    // Unset CLAUDECODE to allow nested invocation from dev environment.
    const env = { ...process.env, ...(extraEnv || {}) };
    delete env.CLAUDECODE;
    // The child runs with Bash on a prompt an untrusted document can steer, so it must
    // not inherit this server's own credentials — none of them are its to use. Deleted
    // AFTER the extraEnv spread so a caller cannot re-introduce one by accident.
    for (const k of SERVER_ONLY_ENV) delete env[k];
    // When ANTHROPIC_BASE_URL is set the user is routing through a proxy (e.g. LiteLLM)
    // and needs ANTHROPIC_API_KEY for auth.  Only strip the key when talking directly to
    // Anthropic so the CLI subprocess falls back to Max subscription (otherwise the CLI
    // prompts for API-key configuration on closed stdin and hangs).
    if (!env.ANTHROPIC_BASE_URL) {
      delete env.ANTHROPIC_API_KEY;
    }

    // On Windows .cmd/.bat files require cmd.exe (shell:true) to execute.
    // On Unix, binaries execute directly (shell:false is safer).
    const needsShell = process.platform === 'win32' &&
      /\.(cmd|bat)$/i.test(this.claudeBin);
    const proc = spawn(this.claudeBin, args, {
      cwd: this.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: needsShell,
      detached: process.platform !== 'win32',
    });

    // Close stdin immediately (non-interactive)
    proc.stdin.end();

    const h = { onText: null, onTool: null, onToolResult: null, onDone: null, onError: null, onSessionId: null, onThinking: null, onRateLimit: null, onResult: null, _deltaBlocks: new Set(), _detectedSid: sessionId || null };
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let buffer = '', stderrBuf = '', detectedSid = sessionId || null;
    // SIGKILL fallback timer — cleared on normal close to avoid zombie timers
    let sigkillTimer = null;
    // Idle watchdog — reset on every output chunk; fires only after full silence
    let idleTimer = null;
    // Optional absolute-ceiling timer (armed only when HARD_CAP_MS > 0)
    let hardCapTimer = null;
    // Track MCP config hash for ref-counted cleanup
    let mcpHash = mcpConfigHash;
    let _finished = false;
    let _abortListener = null;
    // Track temp attachment files + parent dir for cleanup
    let attFiles = _tempFiles.slice();
    let attDir = _tempDir;

    // ─── Watchdog timers ─────────────────────────────────────────────────────
    // Escalate to SIGKILL 3 s after SIGTERM if the process ignores it (Unix only —
    // on Windows killProc already force-kills the whole tree). The group can still
    // contain a tool after the CLI parent exits; only 'close' proves its inherited
    // pipes closed, and that handler clears this timer.
    const escalateSigkill = () => {
      if (process.platform === 'win32') return;
      if (sigkillTimer) { clearTimeout(sigkillTimer); sigkillTimer = null; }
      sigkillTimer = setTimeout(() => {
        sigkillTimer = null;
        if (_finished) return;
        killProc(proc, 'SIGKILL');
      }, 3000);
    };

    // (Re)arm the idle watchdog. Called on every output chunk so the subprocess is
    // killed ONLY after IDLE_TIMEOUT_MS of complete silence — never while it is
    // actively streaming output (the failure the old fixed total-timeout caused).
    const armIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (proc.exitCode !== null || proc.signalCode !== null) return;
        const mins = Math.round(IDLE_TIMEOUT_MS / 60000);
        try { if (h.onError) h.onError(`Claude subprocess timed out — no output for ${mins} min (idle). Raise CLAUDE_IDLE_TIMEOUT_MS to allow longer silences.`); } catch {}
        killProc(proc);
        escalateSigkill();
      }, IDLE_TIMEOUT_MS);
    };
    armIdleTimer(); // start the clock; every output chunk below resets it

    // Optional absolute ceiling — final backstop against a process that keeps emitting
    // output but never finishes. Armed only when CLAUDE_HARD_CAP_MS > 0.
    if (HARD_CAP_MS > 0) {
      hardCapTimer = setTimeout(() => {
        hardCapTimer = null;
        if (proc.exitCode !== null || proc.signalCode !== null) return;
        const mins = Math.round(HARD_CAP_MS / 60000);
        try { if (h.onError) h.onError(`Claude subprocess timed out — exceeded hard cap of ${mins} min (CLAUDE_HARD_CAP_MS).`); } catch {}
        killProc(proc);
        escalateSigkill();
      }, HARD_CAP_MS);
    }

    proc.stdout.on('data', (chunk) => {
      armIdleTimer(); // output means the subprocess is alive and working — reset idle clock
      buffer += stdoutDecoder.write(chunk);
      // Guard against a runaway line (no \n) consuming all heap
      if (buffer.length > MAX_LINE_BUFFER) {
        // Process any complete lines before discarding the oversized partial line
        const lastNl = buffer.lastIndexOf('\n');
        if (lastNl > 0) {
          const completeLines = buffer.slice(0, lastNl).split(/\r?\n/);
          for (const cl of completeLines) { if (cl.trim()) { try { this._handle(JSON.parse(cl), h); } catch {} } }
        }
        console.warn(`[claude-cli] Buffer overflow (${(buffer.length / 1024 / 1024).toFixed(1)} MB), dropping incomplete line`);
        buffer = '';
        return;
      }
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const d = JSON.parse(line);
          this._handle(d, h);
          continue;
        } catch {}
        // Fallback: session ID detection in plain text
        const sm = line.match(/session[_\s]*id[:\s]*([a-f0-9-]+)/i);
        if (sm && !detectedSid) {
          detectedSid = sm[1];
          h._detectedSid = detectedSid;
          if (h.onSessionId) h.onSessionId(detectedSid);
        }
      }
    });

    proc.stderr.on('data', (chunk) => {
      armIdleTimer(); // stderr activity (MCP startup, progress) also counts as alive
      const str = stderrDecoder.write(chunk);
      // Cap stderr buffer at 8 KB to prevent unbounded memory growth
      if (stderrBuf.length < 8192) stderrBuf += str.slice(0, 8192 - stderrBuf.length);
      // Extract session ID from stderr
      const sm = str.match(/Session:\s*([a-f0-9-]+)/i)
        || str.match(/session[_\s]*id[:\s]*([a-f0-9-]+)/i)
        || str.match(/Resuming session\s+([a-f0-9-]+)/i);
      if (sm && !detectedSid) {
        detectedSid = sm[1];
        h._detectedSid = detectedSid;
        if (h.onSessionId) h.onSessionId(detectedSid);
      }
    });

    proc.on('close', (code) => {
      if (_finished) return; _finished = true;
      // Remove abort listener to prevent GC leak (listener holds proc reference)
      if (abortController && _abortListener) {
        abortController.signal.removeEventListener('abort', _abortListener);
        _abortListener = null;
      }
      // Clear all timers — process already exited
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      if (hardCapTimer) { clearTimeout(hardCapTimer); hardCapTimer = null; }
      if (sigkillTimer) { clearTimeout(sigkillTimer); sigkillTimer = null; }
      // Flush remaining buffer (including any incomplete multi-byte sequence held by the decoder)
      buffer += stdoutDecoder.end();
      if (buffer.trim()) {
        try {
          this._handle(JSON.parse(buffer), h);
        } catch {
          const tail = buffer.trim();
          const looksLikeStructuredTail = /^[{\[]/.test(tail) || /"type"\s*:/.test(tail);
          if (looksLikeStructuredTail) {
            console.warn('[claude-cli] Dropping unparseable trailing stream-json chunk');
          } else {
            try { if (h.onText) h.onText(buffer); } catch {}
          }
        }
      }
      releaseMcpConfig(mcpHash); mcpHash = null;
      for (const f of attFiles) { try { fs.unlinkSync(f); } catch {} }
      if (attDir) { try { fs.rmSync(attDir, { recursive: true, force: true }); } catch {} attDir = null; }
      attFiles = [];
      if (code !== 0 && stderrBuf.trim() && h.onError) {
        // Filter out known non-error noise (MCP loading messages) line-by-line,
        // then report any remaining real error lines to the caller.
        const realErrors = stderrBuf.trim().split('\n')
          .filter(l => l.trim() && !l.includes('Loaded MCP') && !l.includes('Starting MCP'))
          .join('\n').trim();
        if (realErrors) {
          // Wrapped in try-catch: if the callback throws (e.g. ws.send on closed socket),
          // onDone must still fire so the caller's Promise always settles.
          try { h.onError(realErrors.substring(0, 1000)); } catch {}
        }
      }
      if (h.onDone) h.onDone(detectedSid || h._detectedSid);
    });

    proc.on('error', (err) => {
      if (_finished) return; _finished = true;
      // Remove abort listener to prevent GC leak
      if (abortController && _abortListener) {
        abortController.signal.removeEventListener('abort', _abortListener);
        _abortListener = null;
      }
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      if (hardCapTimer) { clearTimeout(hardCapTimer); hardCapTimer = null; }
      if (sigkillTimer) { clearTimeout(sigkillTimer); sigkillTimer = null; }
      // Clean up MCP config and temp attachments even when the process fails to start
      releaseMcpConfig(mcpHash); mcpHash = null;
      for (const f of attFiles) { try { fs.unlinkSync(f); } catch {} }
      if (attDir) { try { fs.rmSync(attDir, { recursive: true, force: true }); } catch {} attDir = null; }
      attFiles = [];
      // Wrapped in try-catch for the same reason as in 'close': onDone must always fire.
      try { if (h.onError) h.onError(`Failed to start claude: ${err.message}. Binary: ${this.claudeBin}`); } catch {}
      if (h.onDone) h.onDone(detectedSid || h._detectedSid);
    });

    if (abortController) {
      _abortListener = () => {
        if (_finished) return;
        killProc(proc);
        escalateSigkill(); // force-kill 3 s later if SIGTERM is ignored (Unix only)
      };
      // Stop can arrive while the caller is preparing a retry. An already-aborted
      // signal never emits another event, so listening alone lets that run continue.
      // Defer so callers can attach their chained completion handlers first.
      if (abortController.signal.aborted) setImmediate(_abortListener);
      else abortController.signal.addEventListener('abort', _abortListener, { once: true });
    }

    return {
      onText(fn) { h.onText = fn; return this; },
      onTool(fn) { h.onTool = fn; return this; },
      // 9.0.0, T3: fn({ id, isError, brief }) once per tool_result in a `user` record; the call it answers
      // is the one onTool announced with the same id (its third argument).
      onToolResult(fn) { h.onToolResult = fn; return this; },
      onDone(fn) { h.onDone = fn; return this; },
      onError(fn) { h.onError = fn; return this; },
      onSessionId(fn) { h.onSessionId = fn; return this; },
      onThinking(fn) { h.onThinking = fn; return this; },
      onRateLimit(fn) { h.onRateLimit = fn; return this; },
      onResult(fn) { h.onResult = fn; return this; },
      onUsage(fn) { h.onUsage = fn; return this; },
      process: proc,
    };
  }

  _handle(data, h) {
    // Reset per-block delta tracking at the start of each assistant turn
    if (data.type === 'message_start') {
      h._deltaBlocks = new Set();
      h._hasEmittedText = false;
    }

    // Inject paragraph separator between text blocks so post-tool text doesn't
    // run together with pre-tool text. Covers both:
    // - Same-turn: text(index:0) → tool(index:1) → text(index:2) — index > 0
    // - Cross-turn: turn1 text → tool → turn2 text(index:0) — index resets to 0
    // Using _hasEmittedText flag to detect cross-turn boundaries.
    if (data.type === 'content_block_start' && data.content_block?.type === 'text' && h.onText) {
      if (h._hasEmittedText) {
        h.onText('\n\n');
      }
    }

    // Handle streaming delta events (Anthropic API streaming format used by newer CLI versions)
    if (data.type === 'content_block_delta' && data.delta) {
      const idx = data.index ?? 0;
      if (data.delta.type === 'text_delta' && data.delta.text && h.onText) {
        h._deltaBlocks.add(idx);
        h._hasEmittedText = true;
        h.onText(data.delta.text);
      } else if (data.delta.type === 'thinking_delta' && data.delta.thinking && h.onThinking) {
        h._deltaBlocks.add(idx);
        h.onThinking(data.delta.thinking);
      }
    }
    // Handle assistant messages with content blocks (legacy format / tool_use)
    // Skip text/thinking for blocks already streamed via content_block_delta (per-block check)
    if (data.type === 'assistant' || data.role === 'assistant') {
      // Per-turn usage: each assistant message carries the usage of the API call
      // that produced it. input_tokens + cache_read + cache_creation = how full
      // the context window was on THAT call. The last assistant message of the
      // session therefore reflects real (final) window occupancy — unlike the
      // cumulative `result.usage`, which sums every turn's cache re-reads.
      const _usage = data.message?.usage || data.usage;
      if (_usage && h.onUsage && (_usage.input_tokens != null || _usage.cache_read_input_tokens != null)) {
        h.onUsage(_usage);
      }
      const content = data.content || data.message?.content || [];
      const blocks = Array.isArray(content) ? content : [{ type: 'text', text: String(content) }];
      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        const streamed = h._deltaBlocks.has(i);
        if (b.type === 'text' && b.text && h.onText && !streamed) {
          // Separate consecutive text blocks (cross-turn, or multiple text blocks in
          // one assistant message) so they don't glue into "…end.Start…". Mirrors the
          // streamed-path separator injected at content_block_start above. Server folds
          // this into fullText, so it also fixes the run-together wall on session reload.
          if (h._hasEmittedText) h.onText('\n\n');
          h._hasEmittedText = true;
          h.onText(b.text);
        }
        else if (b.type === 'thinking' && b.thinking && h.onThinking && !streamed) h.onThinking(b.thinking);
        else if (b.type === 'tool_use' && h.onTool) {
          h.onTool(b.name, typeof b.input === 'string' ? b.input : JSON.stringify(b.input), b.id);
        }
      }
    }
    // A tool's answer arrives as a `user` record (never an `assistant` one): top-level type, tool_result
    // blocks in message.content — probed on CLI 2.1.337 with the flags this file passes.
    if (data.type === 'user' && h.onToolResult) {
      for (const r of toolResultsOf(data)) h.onToolResult(r);
    }
    // Rate limit event
    if (data.type === 'rate_limit_event' && data.rate_limit_info && h.onRateLimit) {
      h.onRateLimit(data.rate_limit_info);
    }
    // Result message — emitted at end of stream with session_id, subtype, num_turns etc.
    // subtype: "success" | "error_max_turns" | "error_during_execution" | "error_max_budget_usd" | ...
    if (data.type === 'result' && h.onResult) {
      h.onResult(data);
    }
    // Session ID in result messages — ensure it's a clean string (not object/nested JSON)
    if (data.session_id && !h._detectedSid && h.onSessionId) {
      const sid = typeof data.session_id === 'string' ? data.session_id
        : (typeof data.session_id === 'object' && data.session_id.session_id) ? data.session_id.session_id
        : null;
      if (sid && typeof sid === 'string') { h._detectedSid = sid; h.onSessionId(sid); }
    }
  }
}

// The value handed to `--name`. Shared with the subscription engine
// (claude-interactive.js), which both launches with it and recognises it as the label
// the TUI draws into the input box's top rule — two copies would drift apart, and a
// drifted copy silently stops recognising the box.
function cleanSessionName(name) {
  return typeof name === 'string' ? name.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 100) : '';
}

module.exports = ClaudeCLI;
module.exports.cleanSessionName = cleanSessionName;
module.exports.findClaudeBin = findClaudeBin;
module.exports.claudeCliStatus = claudeCliStatus;
