const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const path = require('path');
const fs = require('fs');
const os = require('os');
const url = require('url');
const { execSync, spawnSync, spawn: spawnProc } = require('child_process');
const crypto = require('crypto');

// Snapshot of the REAL process environment, taken before the .env loader below
// mutates it. Without this there is no way to tell afterwards whether PORT came
// from the shell/Docker or from .env — and that distinction is the whole point
// of the source column in the Settings UI (see config-resolve.js).
const _ENV_AT_BOOT = { ...process.env };

// ─── One-time migration onto CCS_ENV_PATH / CCS_CONFIG_PATH ───────────────
// Both variables exist for Docker, where /app is an image layer and a file the
// config UI writes there is gone the next time the container is recreated. An
// install that predates them has its .env and config.json at the OLD location,
// and pointing the app at the new one would silently start it on defaults —
// every MCP server, skill and terminal setting apparently wiped.
//
// So: if the target does not exist yet and the legacy file does, copy it across
// once. Runs before the .env loader below, because the loader reads the target.
//
// What it cannot rescue is a legacy file that is not reachable any more: the
// compose file mounts no volume over /app/config.json, so a container recreated
// onto the new image has only the empty placeholder the Dockerfile touches, and
// the edited copy went with the old writable layer. That case is a release note
// (docker cp it out first), not a code path. What IS rescued here without the
// user doing anything: a bind-mounted legacy file, a non-Docker install that
// starts pointing the variables somewhere else, and any container whose
// /app/config.json is still live at the moment of the upgrade.
{
  const legacyDir = process.env.APP_DIR || __dirname;
  for (const [envVar, name] of [['CCS_ENV_PATH', '.env'], ['CCS_CONFIG_PATH', 'config.json']]) {
    const target = process.env[envVar];
    if (!target) continue;
    const legacy = path.join(legacyDir, name);
    try {
      if (fs.existsSync(target) || !fs.existsSync(legacy)) continue;
      if (path.resolve(target) === path.resolve(legacy)) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      // copyFile, not rename: the legacy file may sit on a read-only mount, and
      // leaving it in place means a rollback to the previous version still works.
      // COPYFILE_EXCL so a file created by a concurrent boot is never clobbered.
      fs.copyFileSync(legacy, target, fs.constants.COPYFILE_EXCL);
      try { fs.chmodSync(target, name === '.env' ? 0o600 : 0o644); } catch {}
      console.log(`[migrate] ${legacy} -> ${target} (${envVar})`);
    } catch (e) {
      if (e.code !== 'EEXIST') console.error(`[migrate] ${legacy} -> ${target} failed:`, e.message);
    }
  }
}

// ─── Load .env file (no external dependency needed) ───────────────────────
// MUST stay above every local require() below: claude-cli.js, claude-ssh.js and
// claude-interactive.js capture CLAUDE_IDLE_TIMEOUT_MS / CLAUDE_HARD_CAP_MS into
// module-scope consts at require time. Loading .env after them silently pinned the
// hardcoded 10-min idle default no matter what .env said. Do not move this down.
{
  // CCS_ENV_PATH exists for Docker: /app is an image layer, so a .env written by
  // the config editor is gone the next time the container is recreated. Point it at
  // a volume and the file survives. Everywhere else the default is what you want.
  const envPath = process.env.CCS_ENV_PATH || path.join(process.env.APP_DIR || __dirname, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf-8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const eq = t.indexOf('=');
      if (eq < 0) continue;
      const k = t.slice(0, eq).trim();
      const v = t.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
      if (k && !(k in process.env)) process.env[k] = v;
    }
    console.log('✅ .env loaded');
  }
}

const multer = require('multer');
// The one task-text limit, shared with the MCP schema and the two pages. A local
// require, so it sits below the .env loader like every other one (test/env-load-order).
const { MAX_TASK_TEXT } = require('./task-text-limit.js');
const cfgResolve = require('./config-resolve');
// Wave scheduling for multi-agent mode. Extracted so it can be tested without
// spawning `claude` — see agent-dag.js and test/agent-dag.test.js.
const { pickRunnable, buildDepContext, computeWaves, sanitizePlan } = require('./agent-dag');
const openDatabase = require('./db-adapter');
const installRevisionTracking = require('./db-revisions');
const messageSearch = require('./message-search');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const auth = require('./auth');
const apiToken = require('./api-token');
const ClaudeCLI = require('./claude-cli');
// CLAUDE.md / AGENTS.md discovery + the AGENTS.md system-prompt block (issue #54).
const agentsMd = require('./agents-md');
const gitClone = require('./git-clone');
// Read-only remote file browsing (issue #57). Its path guard is POSIX-only on
// purpose — see the header of the module.
const remoteFiles = require('./remote-files');
const chatDefaults = require('./chat-defaults');
// Post-run decisions of the single-agent loops: harvest a background task the agent
// walked away from, and name an `error_max_turns` that did not come from our budget.
const runContinuation = require('./run-continuation');
const toolInput = require('./tool-input');
const streamEvents = require('./stream-events');
// "Open in VS Code" (#63). Pure link/argv builder; the spawn half lives next to
// the endpoint below, because only that half needs the filesystem.
const editorLinks = require('./editor-links');

// Turn budget for the UNATTENDED execution channels — a Telegram message and a
// scheduled task. Deliberately NOT wired to `chatDefaults.turns` (#58): that chain
// governs the toolbar a NEW INTERACTIVE CHAT opens on, where a human watches the run
// and can stop it. A scheduled job that silently inherited someone's turns=200 would
// burn a budget nobody was watching, and every existing install would have jumped
// from 30 to 50 on upgrade without asking. If per-channel budgets are ever wanted,
// they belong in their own setting, not in the chat dials.
const UNATTENDED_MAX_TURNS = 30;

const { isTransientOverload, shouldRetryOverload, detectUsageLimit, detectChatUsageStop, taskStatusForStop } = require('./rate-limit-utils');
const chatResume = require('./chat-resume');
const { detectAuthError, authErrorNotice } = require('./auth-errors');
const { buildTerminalCommand: buildDelegateCommand, winTerminalArgs, hasCommand, isHeadless, getLinuxTerminalCandidates } = require('./delegate-terminal');
const { sanitizeAgentCatalog } = require('./agent-catalog');
const { isAgentSuccess, shouldAutoContinue, agentStopReason } = require('./multi-agent-result');
const {
  resolveAgentCommands, supportsTerminal, mergeAgentDefaults, parseNewIdOutput,
  tmuxNameFor, buildLaunchCommand, isReapCandidate, shouldReap, pickOverflow, TMUX_PREFIX,
} = require('./terminal-session');
const termBridge = require('./terminal-bridge');
const botsLogic = require('./bots');
// A message that is nothing but a mention ("@@analyst") strips to an empty string —
// that used to become the literal `-p ''` prompt, starting the bot's CLI with no
// instruction at all. One line stands in for "you were addressed with nothing else
// to go on".
const BARE_MENTION_PROMPT = "You were addressed directly with no other text — greet them and ask what they need, or continue naturally if there is relevant prior context in this conversation.";
const { claudeProjectsDir } = require('./claude-firstrun');
const { createBackpressureSink } = require('./ws-backpressure');
const { runInteractiveSingle, killInteractiveTmux, tmuxAvailable, catchUpFromTranscript, transcriptSize, listEngineSessions, engineSessionId, tmuxName: interactiveTmuxName, listOrphanedDefaultSocketSessions, startEngineIdleReaper, answerPrompt: answerEnginePrompt } = require('./claude-interactive');
// The prompt a subscription turn is blocked on, kept so a RELOADED page can be told (#130).
const enginePrompts = require('./engine-prompts').createEnginePromptStore();
// Sessions with an answer (#131) on its way into the pane: one at a time per pane, so a
// double tap cannot send two digits before the first one has been seen to land.
const _promptAnswering = new Set();
const WM = require('./worktree-manager');
// Bulk purge of finished tasks (#160): what may go in one pass vs what must be
// looked at first. Kept in its own module so the rule is tested on its own.
const { planPurge } = require('./task-purge');
const ClaudeSSH = require('./claude-ssh');
const { testSshConnection } = require('./claude-ssh');
const TelegramBot = require('./telegram-bot');
const TunnelManager = require('./tunnel-manager');

// ─── Structured Logger ────────────────────────────────────────────────────────
// Reads LOG_LEVEL + NODE_ENV from process.env (already populated from .env above).
// Production: emits newline-delimited JSON for log aggregators (Loki, Datadog, etc.)
// Development: human-readable output with icons.
const LOG_LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const _logLevel  = LOG_LEVELS[(process.env.LOG_LEVEL || 'info').toLowerCase()] ?? LOG_LEVELS.info;
const _isProd    = process.env.NODE_ENV === 'production';
const log = (() => {
  function write(level, msg, meta = {}) {
    if (LOG_LEVELS[level] > _logLevel) return;
    const time = new Date().toISOString();
    if (_isProd) {
      process.stdout.write(JSON.stringify({ level, time, msg, ...meta }) + '\n');
    } else {
      const icons = { error: '❌', warn: '⚠️ ', info: 'ℹ️ ', debug: '🔍' };
      const metaStr = Object.keys(meta).length ? ' ' + JSON.stringify(meta) : '';
      process.stdout.write(`${icons[level] || ''} [${time}] ${msg}${metaStr}\n`);
    }
  }
  return {
    error: (msg, meta = {}) => write('error', msg, meta),
    warn:  (msg, meta = {}) => write('warn',  msg, meta),
    info:  (msg, meta = {}) => write('info',  msg, meta),
    debug: (msg, meta = {}) => write('debug', msg, meta),
  };
})();


const app = express();
const server = http.createServer(app);
// maxPayload: `ws` defaults to 100 MB per frame. Nothing this protocol carries comes
// close — the biggest legitimate frame is a chat message with inline base64 images,
// and express.json() caps the HTTP equivalent at 5 MB.
const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
// Terminal sessions get their own endpoint: a different protocol (raw PTY bytes),
// a different lifecycle, and a hard capability/security gate the chat socket has no
// reason to carry.
const wssTerm = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });

// An upgrade is not a lifetime authentication grant. Keep both socket protocols
// behind the same token lifecycle as HTTP after logout, eviction and expiry.
function wsHasValidAuth(ws) {
  if (auth.validateWsToken(ws._authToken)) return true;
  try { ws.close(1008, 'authentication expired'); } catch {}
  return false;
}

function closeRevokedWebSockets() {
  for (const server of [wss, wssTerm]) {
    for (const ws of server.clients) wsHasValidAuth(ws);
  }
}

// Heartbeat: without an active ping/pong, a connection whose TCP path died silently
// (proxy idle timeout, laptop sleep/wake, NAT drop) sits "open" on both ends forever —
// no 'close' event ever fires, so a terminal (or chat) socket just freezes with
// nothing telling the client to reconnect. Ping every client periodically and
// terminate() one that never answers; that forces a real close, which the client's
// existing reconnect logic (chat: connect(); terminal: _connectTerminalWs onclose)
// already handles. 30s interval, one missed pong tolerated — the standard `ws`
// heartbeat.js pattern.
function attachHeartbeat(server) {
  server.on('connection', (ws, req) => {
    ws._authToken = req.authToken;
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
  });
  setInterval(() => {
    for (const ws of server.clients) {
      if (!wsHasValidAuth(ws)) continue;
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
  }, 30000);
}
attachHeartbeat(wss);
attachHeartbeat(wssTerm);

const PORT = process.env.PORT || 3000;
// Bind address. Loopback by default: this UI drives `claude
// --dangerously-skip-permissions` with Bash rooted at $HOME, so putting it on a
// network interface is an explicit decision, not something you get by omission.
// Containers must opt in — docker-compose.yml sets HOST=0.0.0.0.
const HOST = process.env.CCS_DESKTOP === '1' ? '127.0.0.1' : (process.env.HOST || '127.0.0.1');
const HOST_IS_LOOPBACK = auth.isLoopbackAddress(HOST);
// When launched via npx/global install, cli.js sets APP_DIR to cwd so user
// data persists in the user's directory, not inside the npm cache.
const APP_DIR = process.env.APP_DIR || __dirname;
const WORKDIR = process.env.WORKDIR || path.join(APP_DIR, 'workspace');
// Same reason as CCS_ENV_PATH above: in Docker /app is not persisted, and every
// MCP server, skill and terminal setting the UI writes lives in this file.
const CONFIG_PATH = process.env.CCS_CONFIG_PATH || path.join(APP_DIR, 'config.json');
const DOTENV_PATH = process.env.CCS_ENV_PATH   || path.join(APP_DIR, '.env');

// Dual-mode child interpreter: web=node; desktop(Electron)=Electron-as-Node via CCS_NODE_CMD (set by electron/main.js). A packaged app has no standalone node.
const NODE_CMD = process.env.CCS_NODE_CMD || 'node';

// Path of a script this process hands to a SEPARATE `node` (an MCP helper, a hook) —
// never for our own require(), which Electron resolves inside the archive just fine.
//
// In the packaged desktop app `__dirname` is `…/Resources/app.asar/`. server.js itself
// runs under `utilityProcess.fork`, i.e. Electron, whose patched `fs` reads that archive
// transparently. NODE_CMD does not: it is the plain system `node`, which has no asar
// support at all, so `node …/app.asar/mcp-bots.js` dies with MODULE_NOT_FOUND before it
// prints anything. The `claude` CLI reports a failed MCP server only as a missing tool —
// so every `_ccs_*` tool silently vanished from every desktop turn (v7.10.0).
//
// electron-builder already writes these files out to `app.asar.unpacked/` (see
// electron-builder.yml → asarUnpack); this points the child at the copy it can actually
// read. Anything a helper `require`s must be unpacked too, or it fails one level deeper.
// No-op in web/Docker mode — no path there contains `app.asar`.
const ASAR_SEG = `${path.sep}app.asar${path.sep}`;
function helperPath(...parts) {
  const p = path.join(__dirname, ...parts);
  return p.includes(ASAR_SEG) ? p.replace(ASAR_SEG, `${path.sep}app.asar.unpacked${path.sep}`) : p;
}

// ─── Security config ──────────────────────────────────────────────────────────
// Trust X-Forwarded-For when behind nginx/Caddy (needed for rate limiting).
// A tunnel (cloudflared/ngrok) is exactly that kind of proxy, but it is started
// from the UI long after this env var was read — so the setting has to be able
// to change at runtime, otherwise every tunnel visitor arrives as 127.0.0.1 and
// they all share one authLimiter bucket (10 attempts / 15 min locks the owner out).
const TRUST_PROXY_ENV = process.env.TRUST_PROXY === 'true';
let _tunnelIsProxying = false;
function applyProxyTrust() {
  app.set('trust proxy', (TRUST_PROXY_ENV || _tunnelIsProxying) ? 1 : false);
}
applyProxyTrust();

// Brute-force protection on auth mutation endpoints (login / setup)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  // Count only what a brute-forcer generates. Without this a user signing in on a
  // phone, a laptop and a tablet spends 3 of the 10 and can lock themselves out of
  // their own box for 15 minutes.
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts, please try again later' },
});
// Set secure flag on cookies only when served over HTTPS (behind a proxy).
// Deliberately NOT tied to the tunnel: flipping it at runtime would invalidate
// the cookie of anyone signed in over plain http on the LAN or localhost.
const SECURE_COOKIES = TRUST_PROXY_ENV;
// Directories that authenticated users may browse/create projects in
const ALLOWED_BROWSE_ROOTS = [
  path.resolve(os.homedir()),
  path.resolve(WORKDIR),
  path.resolve(APP_DIR),
  path.resolve(__dirname),
];

// Guard for every endpoint that accepts a filesystem path from the client. It lives
// next to the list it enforces because that list sat here unused: declaring the roots
// without a single caller made the control look present while nothing checked it.
// A workdir that names a REGISTERED REMOTE project is legitimate even though it does not
// exist on this machine. isPathAllowed() is a LOCAL filesystem control and stays strictly
// local — it is deliberately NOT weakened here, because the /api/files family relies on it.
// Instead the two endpoints that merely RECORD a workdir for a run consult this.
// Without it, a Windows host resolved the Linux path '/home/user/project' to
// 'C:\\home\\user\\project', found it outside every allowed root, and refused every
// remote session with "workdir is outside the allowed roots" (issue #53).
// THE single lookup for "is this workdir a registered remote project". It was written
// out three times with exact string equality — the guard here, the chat router and the
// Telegram router — and the three had to agree exactly or a run accepted by the guard
// could be routed as LOCAL. That is not theoretical: a remote workdir used as a local
// cwd is `/home/user/project`, and Node resolves a POSIX-absolute cwd against the
// current drive, so on Windows the child process starts in `C:\home\user\project`.
// A trailing slash is normalised away because it is the one difference a UI can
// introduce without the user ever seeing it.
function findRemoteProject(target) {
  if (!target || typeof target !== 'string') return null;
  const norm = (v) => String(v || '').replace(/[\\/]+$/, '');
  const want = norm(target);
  if (!want) return null;
  try { return loadProjects().find(p => p.isRemote && norm(p.workdir) === want) || null; } catch { return null; }
}
function isRegisteredRemoteWorkdir(target) { return !!findRemoteProject(target); }
// The guard for "may a run be configured with this workdir": local paths must sit inside
// an allowed root, remote paths must name a registered remote project.
function isWorkdirAllowed(target) {
  return isPathAllowed(target) || isRegisteredRemoteWorkdir(target);
}

function isPathAllowed(target) {
  if (!target || typeof target !== 'string') return false;
  let resolved;
  try { resolved = path.resolve(target); } catch { return false; }
  // Registered LOCAL project workdirs count as allowed even when they sit outside the
  // default roots — the user already chose them, and refusing them would break every
  // project that predates this check. Remote workdirs are paths on another machine.
  let roots = ALLOWED_BROWSE_ROOTS;
  try {
    roots = roots.concat(loadProjects().filter(p => !p.isRemote && p.workdir).map(p => p.workdir));
  } catch { /* projects.json unreadable — fall back to the static roots */ }
  const t = _realish(resolved);
  return roots.some(root => {
    let r;
    try { r = _realish(path.resolve(root)); } catch { return false; }
    const rel = path.relative(r, t);
    // '' = the root itself; anything climbing out of it starts with '..'.
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
  });
}

// Resolve symlinks before comparing. Lexical containment alone is not enough: a
// symlink sitting inside an allowed root (say ~/link -> /etc) is lexically inside
// it while every read and write lands on the target. Paths that do not exist yet
// are normal here — /api/project/init creates them — so resolve the deepest
// existing ancestor and re-attach the rest, which is where a symlink could hide.
// realpath also canonicalises case on case-insensitive volumes, so no separate
// case-folding heuristic is needed (and none that would misfire on a
// case-sensitive APFS or ZFS volume).
function _realish(target) {
  let cur = path.resolve(target);
  const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...tail.reverse()); } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(target);   // reached the volume root
    tail.push(path.basename(cur));
    cur = parent;
  }
}

const SKILLS_DIR = path.join(APP_DIR, 'skills');
const DB_PATH = path.join(APP_DIR, 'data', 'chats.db');
const PROJECTS_FILE = path.join(APP_DIR, 'data', 'projects.json');
const REMOTE_HOSTS_FILE = path.join(APP_DIR, 'data', 'remote-hosts.json');
const HOSTS_KEY_FILE    = path.join(APP_DIR, 'data', 'hosts.key');
const UPLOADS_DIR   = path.join(APP_DIR, 'data', 'uploads');

// Category map for bundled skills — used when skill is auto-discovered (not in config)
const BUNDLED_SKILL_META = {
  'auto-mode':         { label:'🎯 Auto-Skill Mode',           category:'system'      },
  'backend':           { label:'⚙️ Backend Engineer',           category:'engineering' },
  'api-designer':      { label:'🔌 API Designer',              category:'engineering' },
  'frontend':          { label:'🎨 Frontend Engineer',          category:'engineering' },
  'fullstack':         { label:'🔗 Fullstack Engineer',         category:'engineering' },
  'devops':            { label:'🐳 DevOps Engineer',            category:'engineering' },
  'docker':            { label:'🐋 Docker & Containers',       category:'engineering' },
  'sysadmin':          { label:'🖥️ Linux Sysadmin',           category:'engineering' },
  'kubernetes':        { label:'☸️ Kubernetes',                category:'engineering' },
  'postgres-wizard':   { label:'🗄️ PostgreSQL Wizard',          category:'engineering' },
  'data-engineer':     { label:'📊 Data Engineer',              category:'engineering' },
  'llm-architect':     { label:'🧠 LLM Architect',              category:'ai'          },
  'prompt-engineer':   { label:'✍️ Prompt Engineer',            category:'ai'          },
  'rag-engineer':      { label:'🔍 RAG Engineer',               category:'ai'          },
  'code-quality':      { label:'💎 Code Quality',               category:'quality'     },
  'debugging-master':  { label:'🐛 Debugging Master',           category:'quality'     },
  'code-review':       { label:'👁️ Code Reviewer',              category:'quality'     },
  'system-designer':   { label:'🏗️ System Designer',            category:'quality'     },
  'qa-verification':   { label:'✅ QA Verification',            category:'quality'     },
  'security':          { label:'🔒 Security Expert',            category:'security'    },
  'auth-specialist':   { label:'🛡️ Auth Specialist',            category:'security'    },
  'ui-design':         { label:'🎭 UI Designer',                category:'design'      },
  'ux-design':         { label:'🧩 UX Designer',                category:'design'      },
  'product-management':{ label:'📋 Product Manager',            category:'product'     },
  'docs-engineer':     { label:'📚 Docs Engineer',              category:'product'     },
  'technical-writer':  { label:'✒️ Technical Writer',           category:'product'     },
  'investment-banking':{ label:'💼 Investment Banking Analyst', category:'finance'     },
  'researcher':        { label:'🔬 Deep Researcher',            category:'research'    },
  'interview':         { label:'🎤 Interview First',            category:'workflow'    },
  'plan-execute':      { label:'📐 Plan & Execute',             category:'workflow'    },
};

// ─── Server-side i18n for user-facing defaults ──────────────────────────────
const SERVER_I18N = {
  uk: { newSession: 'Нова сесія', newTask: 'Нове завдання' },
  en: { newSession: 'New session', newTask: 'New task' },
  ru: { newSession: 'Новая сессия', newTask: 'Новая задача' },
  fr: { newSession: 'Nouvelle session', newTask: 'Nouvelle tâche' },
  he: { newSession: 'סשן חדש', newTask: 'משימה חדשה' },
};
// All possible default session titles across languages (used to detect "untitled" sessions)
const DEFAULT_SESSION_TITLES = new Set(Object.values(SERVER_I18N).map(v => v.newSession));
const DEFAULT_TASK_TITLES    = new Set(Object.values(SERVER_I18N).map(v => v.newTask));

/** Get user's preferred language from config (cached via loadMergedConfig). */
function getUserLang() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')).lang || 'en'; } catch { return 'en'; }
}
function i18nSession() { return SERVER_I18N[getUserLang()]?.newSession || SERVER_I18N.en.newSession; }
function i18nTask()    { return SERVER_I18N[getUserLang()]?.newTask    || SERVER_I18N.en.newTask; }

// ─── Global Claude Code directory (priority: global → local) ─────────────────
const GLOBAL_CLAUDE_DIR  = path.join(os.homedir(), '.claude');
const GLOBAL_SKILLS_DIR  = path.join(GLOBAL_CLAUDE_DIR, 'skills');
const GLOBAL_PLUGINS_DIR = path.join(GLOBAL_CLAUDE_DIR, 'plugins');
const GLOBAL_PLUGIN_CACHE_DIR = path.join(GLOBAL_PLUGINS_DIR, 'cache');
const GLOBAL_PLUGIN_MARKETPLACES_DIR = path.join(GLOBAL_PLUGINS_DIR, 'marketplaces');
const GLOBAL_CONFIG_PATH = path.join(GLOBAL_CLAUDE_DIR, 'config.json');

const claudeCli = new ClaudeCLI({ cwd: WORKDIR });

// Expand leading ~ to os.homedir() — works on macOS, Linux and Windows
function expandTilde(v) {
  if (typeof v !== 'string') return v;
  if (v === '~') return os.homedir();
  if (v.startsWith('~/') || v.startsWith('~\\')) return path.join(os.homedir(), v.slice(2));
  return v;
}
// Recursively expand ~ in all string values of an object (used for MCP env maps)
function expandTildeInObj(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) out[k] = expandTilde(v);
  return out;
}

// Kill a process by PID. On Windows uses `taskkill /T /F` to kill the entire
// process tree (cmd.exe → node.exe chains). On Unix sends SIGTERM.
function killByPid(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return;
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /PID ${n} /T /F`, { stdio: 'ignore' });
    } else {
      process.kill(n, 'SIGTERM');
    }
  } catch {} // Process may already be dead (ESRCH)
}

// Test whether a process with the given PID is currently running.
function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // Process exists but owned by different user
  }
}

[WORKDIR, SKILLS_DIR].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});
// data/ holds chats.db, auth.json, hosts.key — all written 0600. The DIRECTORY was
// still 0755, and multer creates upload files with the plain process umask inside it,
// so a user's attachments were world-readable on a shared host.
[path.dirname(DB_PATH), UPLOADS_DIR].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(d, 0o700); } catch {}
});

// ─── One-time permission hardening for secret-bearing files ──────────────────
// Writers now create these 0600 (atomicWriteJSON here, atomicWrite in auth.js,
// hosts.key via writeFileSync { mode }). That is not retroactive: a file created by
// an earlier version keeps its 0644 forever, and a world-readable sessions-auth.json
// hands any local reader a live bearer token — an authentication bypass, not a
// hygiene nit. So fix what is already on disk, once, at boot.
//
// Deliberately runs BEFORE openDatabase(DB_PATH): SQLite copies the main database
// file's mode onto -wal / -shm when it creates them, so tightening chats.db first
// makes every future sidecar 0600 too, without touching the directory mode.
// (Verified: sidecars deleted, chats.db chmod 0600, reopened → wal=600 shm=600.)
function hardenSecretFilePermissions() {
  const dataDir = path.dirname(DB_PATH);
  const targets = [
    CONFIG_PATH,                                // MCP server definitions: Authorization: Bearer <api key>
    path.join(dataDir, 'auth.json'),            // bcrypt hash of the login password
    path.join(dataDir, 'sessions-auth.json'),   // live 32-byte session tokens
    path.join(dataDir, 'hosts.key'),            // AES-256 key that encrypts stored SSH passwords
    path.join(dataDir, 'remote-hosts.json'),    // SSH hosts + encrypted passwords
    path.join(dataDir, 'ssh-known-hosts.json'), // pinned SSH host-key fingerprints — public data,
                                                // but an attacker who can rewrite it defeats the pin
    path.join(dataDir, 'projects.json'),        // project workdirs + encrypted per-project SSH passwords
    DOTENV_PATH,                                // SESSION_SECRET, ANTHROPIC_API_KEY, TELEGRAM_BOT_TOKEN —
                                                // and the config editor writes it, so it is ours to protect
    DB_PATH,                                    // full chat history
    DB_PATH + '-wal',                           // same content, left behind by an unclean shutdown
    DB_PATH + '-shm',
  ];
  // A brand-new install has no chats.db yet, so there is nothing to chmod here — and
  // openDatabase() would create it 0644 (umask 022), which -wal/-shm would then inherit
  // and keep until the *next* boot. Pre-create it as an empty 0600 file instead: SQLite
  // initialises a zero-length file as an empty database, so this sets nothing but the mode.
  try {
    if (!fs.existsSync(DB_PATH)) fs.writeFileSync(DB_PATH, '', { mode: 0o600 });
  } catch (e) { log.warn('could not pre-create the database file', { err: e.code || e.message }); }

  const fixed = [];
  for (const file of targets) {
    try {
      const before = fs.statSync(file).mode & 0o777;
      if (!(before & 0o077)) continue;                    // owner-only already — idempotent no-op
      fs.chmodSync(file, 0o600);
      if (fs.statSync(file).mode & 0o077) continue;       // chmod is a no-op here (Windows, CIFS/Docker mount) — nothing to report
      fixed.push(`${path.basename(file)} ${before.toString(8)}→600`);
    } catch (e) {
      // ENOENT is the normal case: the file has not been created yet.
      if (e.code !== 'ENOENT') log.warn('permission hardening skipped', { file: path.basename(file), err: e.code || e.message });
    }
  }
  if (fixed.length) log.info('tightened file permissions to 0600', { files: fixed });
}
hardenSecretFilePermissions();

// ============================================
// MODELS
// ============================================
// CLI uses its own MODEL_MAP with short aliases (haiku/sonnet/opus)

// ============================================
// CLAUDE MAX LIMITS
// ============================================
const CLAUDE_MAX_LIMITS = {
  daily:  45,   // ~45 messages per day on Claude Max
  weekly: 225,  // ~225 messages per week on Claude Max
};

// ============================================
// DATABASE MAINTENANCE SETTINGS
// ============================================
const SESSION_TTL_DAYS      = parseInt(process.env.SESSION_TTL_DAYS || '30', 10);      // delete sessions older than N days
const CLEANUP_INTERVAL_HOURS = parseInt(process.env.CLEANUP_INTERVAL_HOURS || '24', 10); // run cleanup every N hours

// ============================================
// DATABASE MAINTENANCE FUNCTIONS
// ============================================

/**
 * Delete sessions older than SESSION_TTL_DAYS, through the same teardownSessions()
 * the delete buttons use — so an expired session's worktree, terminal pane and
 * queued messages go with it instead of outliving the row that owned them.
 *
 * Expiry is unattended, so it skips what a user would have been asked about: a
 * session that is running right now, one with a live terminal pane, and one whose
 * worktree holds unmerged or uncommitted work. Those keep their row — and with it an
 * owner for the tree — and are counted in the log rather than discarded. Its Kanban
 * tasks are kept as well (deleteTasks: false); the FK unlinks them.
 */
function cleanOldSessions() {
  try {
    const expired = db.prepare(`SELECT * FROM sessions WHERE updated_at < datetime('now', '-' || ? || ' days')`).all(SESSION_TTL_DAYS);
    const kept = { running: 0, terminal: 0, unmerged: 0 };
    const doomed = expired.filter(s => {
      if (activeTasks.has(s.id) || activeChatSessions.has(s.id)) { kept.running++; return false; }
      let live = false;
      try { live = termBridge.tmuxAvailable() && termBridge.hasSession(tmuxNameFor(s.id)); } catch {}
      if (live) { kept.terminal++; return false; }
      if (sessionHasUnmergedWork(s, { failSafe: true })) { kept.unmerged++; return false; }
      return true;
    });
    teardownSessions(doomed, { deleteTasks: false });
    if (doomed.length > 0) {
      log.info(`[cleanup] Deleted ${doomed.length} sessions older than ${SESSION_TTL_DAYS} days`);
    }
    if (kept.running + kept.terminal + kept.unmerged > 0) {
      log.info('[cleanup] expired sessions kept', { ...kept, ttlDays: SESSION_TTL_DAYS });
    }
    pruneOrphanWorktrees();
    return doomed.length;
  } catch (err) {
    log.error('[cleanup] Failed to clean old sessions:', err.message);
    return 0;
  }
}

/**
 * Remove worktrees no row owns — the ones expiry leaked before it went through
 * teardownSessions(). Every table that stores a unit's workdir counts as an owner;
 * the cautious rules (age, unmerged work, no --force) live in worktree-manager.
 */
function pruneOrphanWorktrees() {
  // Directory first: an install that never minted a worktree must not spawn git here.
  if (!fs.existsSync(path.join(APP_DIR, 'data', 'worktrees')) || !WM.gitAvailable()) return;
  let owned;
  try {
    owned = new Set();
    for (const t of ['sessions', 'tasks', 'task_chains']) {
      for (const r of db.prepare(`SELECT DISTINCT workdir FROM ${t} WHERE workdir IS NOT NULL`).all()) {
        owned.add(path.resolve(r.workdir));
        try { owned.add(fs.realpathSync.native(r.workdir)); } catch {}
      }
    }
  } catch (e) {
    // Fail SAFE: without the owner list every tree would read as an orphan.
    log.warn('[cleanup] orphan worktree scan skipped — owner list unreadable', { err: e?.message });
    return;
  }
  // `.native`, not plain realpathSync: the JS one keeps the caller's LETTER CASE, so on
  // a case-insensitive disk (macOS, Windows) a row stored as /Users/x and a scan of
  // /users/x name one tree and still compare unequal — and an owned tree reads as an
  // orphan. The native call returns the on-disk spelling for both sides.
  const isReferenced = (dir) => {
    if (owned.has(path.resolve(dir))) return true;
    try { return owned.has(fs.realpathSync.native(dir)); } catch { return true; }   // unreadable: keep
  };
  const { removed, kept } = WM.pruneOrphanWorktrees({ appDir: APP_DIR, isReferenced });
  if (removed.length) log.info(`[cleanup] Removed ${removed.length} orphan worktrees`);
  const unmerged = kept.filter(k => k.reason === 'unmerged or uncommitted work');
  if (unmerged.length) log.info('[cleanup] orphan worktrees kept — they hold work', { dirs: unmerged.map(k => k.dir) });
}

/**
 * Run WAL checkpoint to merge WAL file into main database.
 * Prevents unbounded WAL growth and keeps DB file compact.
 */
function checkpointDatabase() {
  try {
    // TRUNCATE mode: blocks writers briefly but fully resets WAL file
    const result = db.pragma('wal_checkpoint(TRUNCATE)');
    if (result[0]?.checkpointed > 0) {
      log.info(`[cleanup] WAL checkpoint: moved ${result[0].checkpointed} pages to main DB`);
    }
    return result;
  } catch (err) {
    log.error('[cleanup] WAL checkpoint failed:', err.message);
    return null;
  }
}

/**
 * Full cleanup routine: old sessions + checkpoint.
 */
function runDatabaseMaintenance() {
  const deleted = cleanOldSessions();
  if (deleted > 0) {
    // Only checkpoint if we actually deleted something
    checkpointDatabase();
  }
}

// ============================================
// SESSION ID SANITIZATION
// ============================================
// Extracts a clean UUID string from potentially corrupted claude_session_id values.
// Bug: runMultiAgent fallback could store { cid, completed } objects or nested JSON
// like {"cid":"{\"cid\":\"uuid\",\"completed\":true}","completed":false}
// This helper recursively unwraps to find the actual UUID.
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function sanitizeSessionId(val) {
  if (!val) return null;
  // Already a clean UUID
  if (typeof val === 'string' && UUID_RE.test(val)) return val;
  // Object with .cid field (from runCliSingle return value)
  if (typeof val === 'object' && val !== null && val.cid) return sanitizeSessionId(val.cid);
  // JSON string — try to parse and extract
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (parsed && typeof parsed === 'object' && parsed.cid) return sanitizeSessionId(parsed.cid);
    } catch {}
    // Maybe a UUID is embedded somewhere in the string
    const m = val.match(/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i);
    if (m) return m[1];
  }
  return null;
}

// ============================================
// DATABASE
// ============================================
const db = openDatabase(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT 'New session',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    claude_session_id TEXT,
    active_mcp TEXT DEFAULT '[]',
    active_skills TEXT DEFAULT '[]',
    mode TEXT DEFAULT 'auto',
    agent_mode TEXT DEFAULT 'single',
    model TEXT DEFAULT 'sonnet',
    workdir TEXT
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'text',
    content TEXT NOT NULL,
    tool_name TEXT,
    agent_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_msg_session ON messages(session_id);
  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT 'New task',
    description TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'backlog',
    sort_order REAL DEFAULT 0,
    session_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
  );
`);
// Safe migration for existing databases
try { db.exec(`ALTER TABLE sessions ADD COLUMN workdir TEXT`); } catch {}
try { db.exec(`ALTER TABLE messages ADD COLUMN reply_to_id INTEGER REFERENCES messages(id)`); } catch {}
try { db.exec(`ALTER TABLE sessions ADD COLUMN last_user_msg TEXT`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN workdir TEXT`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN notes TEXT DEFAULT ''`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN model TEXT DEFAULT 'sonnet'`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN mode TEXT DEFAULT 'auto'`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN agent_mode TEXT DEFAULT 'single'`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN max_turns INTEGER DEFAULT 30`); } catch {}
try { db.exec(`ALTER TABLE sessions ADD COLUMN retry_count INTEGER DEFAULT 0`); } catch {}
// #196: how many automatic resumes after an account usage limit this chat has spent
try { db.exec(`ALTER TABLE sessions ADD COLUMN usage_limit_pauses INTEGER DEFAULT 0`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN worker_pid INTEGER`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN attachments TEXT`); } catch {}
try { db.exec(`ALTER TABLE messages ADD COLUMN attachments TEXT`); } catch {}
try { db.exec(`ALTER TABLE sessions ADD COLUMN engine TEXT`); } catch {}
// run_engine: api/subscription choice for the web UI — DISTINCT from `engine` (owned by telegram-bot.js, value 'cli')
try { db.exec(`ALTER TABLE sessions ADD COLUMN run_engine TEXT`); } catch {}
try { db.exec(`ALTER TABLE sessions ADD COLUMN partial_text TEXT`); } catch {}
// Task Dispatch: chain dependencies + auto-recovery columns
try { db.exec(`ALTER TABLE tasks ADD COLUMN depends_on TEXT`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN chain_id TEXT`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN source_session_id TEXT`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN failure_reason TEXT`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN task_retry_count INTEGER DEFAULT 0`); } catch {}
// #27: how many times this task was paused by an account usage limit (bounded auto-resume)
try { db.exec(`ALTER TABLE tasks ADD COLUMN usage_limit_pauses INTEGER DEFAULT 0`); } catch {}
// Scheduled tasks: time-based triggers + recurring runs
try { db.exec(`ALTER TABLE tasks ADD COLUMN scheduled_at INTEGER`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN recurrence TEXT`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN recurrence_end_at INTEGER`); } catch {}
// Task Manager MCP: autonomous task creation by Claude during task execution
try { db.exec(`ALTER TABLE tasks ADD COLUMN task_output TEXT`); } catch {}        // Structured result from report_result
try { db.exec(`ALTER TABLE tasks ADD COLUMN context TEXT`); } catch {}            // Curated context passed by parent task
try { db.exec(`ALTER TABLE tasks ADD COLUMN parent_task_id TEXT`); } catch {}     // Task that created this task via MCP
try { db.exec(`ALTER TABLE tasks ADD COLUMN effort TEXT`); } catch {}             // claude --effort dial: low|medium|high|xhigh|max (NULL = CLI default)
try { db.exec(`ALTER TABLE tasks ADD COLUMN run_engine TEXT`); } catch {}         // api/subscription billing choice — mirrors sessions.run_engine
try { db.exec(`ALTER TABLE sessions ADD COLUMN remote_host TEXT`); } catch {}
try { db.exec(`ALTER TABLE sessions ADD COLUMN remote_workdir TEXT`); } catch {}
try { db.exec(`ALTER TABLE sessions ADD COLUMN sort_order REAL`); } catch {}
try { db.exec(`ALTER TABLE sessions ADD COLUMN fork_from_cid TEXT`); } catch {}
try { db.exec(`ALTER TABLE sessions ADD COLUMN notes TEXT DEFAULT ''`); } catch {}
// transcript_offset: catch-up cursor (byte offset into <cid>.jsonl). NULL = not yet
// baselined; advanced to transcript EOF after every web turn + by /catch-up.
try { db.exec(`ALTER TABLE sessions ADD COLUMN transcript_offset INTEGER`); } catch {}
// Terminal sessions: kind is fixed at creation and never switched — a session is
// either driven by the chat engine or by a human in a terminal, never both. That
// removes the two-drivers contention (engine send-keys vs human typing) by
// construction instead of policing it at runtime.
try { db.exec(`ALTER TABLE sessions ADD COLUMN kind TEXT DEFAULT 'chat'`); } catch {}
try { db.exec(`ALTER TABLE sessions ADD COLUMN terminal_agent TEXT`); } catch {}   // external-agent id, e.g. 'claude'
try { db.exec(`ALTER TABLE sessions ADD COLUMN agent_conv_id TEXT`); } catch {}    // the agent's own conversation id, for exact resume
// Whether this terminal session has ever been launched. A minted-but-unused
// conversation id is NOT resumable: starting with `--resume <uuid>` before the
// first run makes the agent fail on a conversation that does not exist yet.
try { db.exec(`ALTER TABLE sessions ADD COLUMN terminal_started INTEGER DEFAULT 0`); } catch {}
// Worktree isolation (issue: git-worktree-per-session). git_root is the ORIGINAL
// project workdir (session.workdir becomes the worktree path once isolated);
// git_conflict is a stored flag, not derived from git state — a merge conflict
// happens in git_root, not in the session's own worktree, so it cannot be
// recomputed from the worktree alone. See worktree-manager.js.
// Per-chat run dials. mode/agent_mode/model were persisted from the start; these two
// were not, so a chat that already existed had nowhere to read them from and the
// toolbar kept whatever the markup shipped (turns=50) or whatever the previously
// opened chat had left there — issue #81, reported as "Kanban chats ignore the
// default", but true of every existing chat.
try { db.exec(`ALTER TABLE sessions ADD COLUMN max_turns INTEGER`); } catch {}
try { db.exec(`ALTER TABLE sessions ADD COLUMN effort TEXT`); } catch {}
try { db.exec(`ALTER TABLE sessions ADD COLUMN git_root TEXT`); } catch {}
try { db.exec(`ALTER TABLE sessions ADD COLUMN git_branch TEXT`); } catch {}
try { db.exec(`ALTER TABLE sessions ADD COLUMN git_conflict INTEGER DEFAULT 0`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN git_root TEXT`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN git_branch TEXT`); } catch {}
try { db.exec(`ALTER TABLE tasks ADD COLUMN git_conflict INTEGER DEFAULT 0`); } catch {}
// Performance indexes — safe to re-run (IF NOT EXISTS)
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_task_status   ON tasks(status)`); } catch {}
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_task_session  ON tasks(session_id)`); } catch {}
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_msg_created   ON messages(created_at)`); } catch {}
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_task_chain    ON tasks(chain_id)`); } catch {}
// #25 global workspace: the cross-project rollup groups by exactly (workdir, status),
// and the per-project Kanban already filters on workdir with no index of its own —
// idx_task_status alone cannot serve either. One composite index covers both, and
// SQLite answers the rollup straight from it without touching the table.
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_task_wd_status ON tasks(workdir, status)`); } catch {}
// messages.reply_to_id is a self-referencing FK; without this index every
// cascaded message delete triggers a full-table FK scan (O(N²) session cleanup)
try { db.exec(`CREATE INDEX IF NOT EXISTS idx_msg_reply_to  ON messages(reply_to_id)`); } catch {}
// Stats archive: preserve dashboard data when sessions are deleted
db.exec(`
  CREATE TABLE IF NOT EXISTS stats_archived (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    total_sessions INTEGER DEFAULT 0,
    total_messages INTEGER DEFAULT 0,
    total_tool_calls INTEGER DEFAULT 0,
    assistant_messages INTEGER DEFAULT 0,
    total_chars INTEGER DEFAULT 0,
    agent_messages INTEGER DEFAULT 0,
    max_messages_in_session INTEGER DEFAULT 0
  );
  INSERT OR IGNORE INTO stats_archived (id) VALUES (1);
  CREATE TABLE IF NOT EXISTS stats_archived_detail (
    category TEXT NOT NULL,
    key TEXT NOT NULL,
    count INTEGER DEFAULT 0,
    tool_count INTEGER DEFAULT 0,
    PRIMARY KEY (category, key)
  );
`);
// Telegram bot: telegram_devices table is created by TelegramBot constructor (single source of truth)
// Telegram Phase 2: session persistence + message source tracking
try { db.exec(`ALTER TABLE telegram_devices ADD COLUMN last_session_id TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE telegram_devices ADD COLUMN last_workdir TEXT`); } catch(e) {}
try { db.exec(`ALTER TABLE messages ADD COLUMN source TEXT DEFAULT 'web'`); } catch(e) {}
// Where in the turn's text a tool call happened: the length of the text the turn had produced when
// the call was made (9.0.0, T2). NULL for every row written before 9.0 and for paths that do not
// keep one append-only text (multi-agent, bots) — those render exactly as before.
try { db.exec(`ALTER TABLE messages ADD COLUMN text_at INTEGER`); } catch(e) {}
// 9.0.0, T3 — what a tool call ANSWERED. tool_error: 1 = the call failed, 0 = it answered, NULL = not known
// (every row written before 9.0, a multi-agent / bot row, a catch-up row). tool_brief: the one-line preview of a
// FAILED call, NULL for everything else — a success's output is never kept (see tool-input.js).
try { db.exec(`ALTER TABLE messages ADD COLUMN tool_error INTEGER`); } catch(e) {}
try { db.exec(`ALTER TABLE messages ADD COLUMN tool_brief TEXT`); } catch(e) {}
// Task chains (groups): lightweight metadata for manually-created sequential task groups
db.exec(`
  CREATE TABLE IF NOT EXISTS task_chains (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT 'Task Group',
    workdir TEXT,
    model TEXT DEFAULT 'sonnet',
    mode TEXT DEFAULT 'auto',
    agent_mode TEXT DEFAULT 'single',
    max_turns INTEGER DEFAULT 30,
    session_id TEXT,
    scheduled_at INTEGER,
    recurrence TEXT,
    recurrence_end_at INTEGER,
    source_session_id TEXT,
    sort_order REAL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chain_session ON task_chains(session_id);
  CREATE INDEX IF NOT EXISTS idx_chain_workdir ON task_chains(workdir);

  -- Bots: named participants a user can @mention inside a normal chat. Their id IS
  -- the handle. Kept in SQLite rather than config.json because system prompts run to
  -- kilobytes, the roster grows, and it joins against messages.agent_id — config.json
  -- is rewritten wholesale on every settings change.
  CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    engine TEXT NOT NULL DEFAULT 'claude',
    model TEXT,
    system_prompt TEXT NOT NULL DEFAULT '',
    active_skills TEXT NOT NULL DEFAULT '[]',
    active_mcp TEXT NOT NULL DEFAULT '[]',
    avatar TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    -- Soft delete. A freed handle that is later reused would make a new bot appear
    -- as the author of the old one's messages, since messages.agent_id stores the
    -- handle. The row stays; the handle is reserved forever.
    deleted_at TEXT
  );

  -- One CLI session per (chat, bot). Required, not an optimisation: claude-cli.js
  -- passes --system-prompt only when there is NO session to resume, so a bot sharing
  -- the chat's session would silently run with no system prompt at all — its identity
  -- would not exist. A private session also gives the bot memory of its own thread.
  -- Which bots are available in which project. Identity stays global — the handle is
  -- the identity and messages.agent_id stores it — but AVAILABILITY is per project, so
  -- a crypto-research project does not offer a philosophy bot in its @ palette.
  -- Queued chat messages. The in-memory queue dies with the process, so a message
  -- waiting behind a running turn used to vanish on restart with no trace anywhere.
  -- The row is written when the message is queued and deleted the moment it is
  -- dequeued — BEFORE the run starts. A crash mid-run therefore loses that one
  -- message rather than replaying it, which is the safer direction: re-running a
  -- chat turn spends money and can edit files a second time.
  CREATE TABLE IF NOT EXISTS queued_messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    payload    TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_queued_session ON queued_messages(session_id);

  -- #196 — a chat resumed after an account usage limit. queued_messages holds a message
  -- waiting behind a RUNNING turn and is deleted the moment it is dequeued, on purpose;
  -- this row is the opposite: it must outlive the process, because the reset can be hours
  -- away and a restart in between must not lose what the chat promised. One row per chat
  -- (the latest stop wins). The tick in server.js dispatches it as a normal chat turn.
  CREATE TABLE IF NOT EXISTS chat_resumes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    resume_at  INTEGER NOT NULL,
    prompt     TEXT NOT NULL,
    reason     TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_resume_session ON chat_resumes(session_id);
  CREATE INDEX IF NOT EXISTS idx_chat_resume_due ON chat_resumes(resume_at);

  CREATE TABLE IF NOT EXISTS project_bots (
    project_id TEXT NOT NULL,
    bot_id     TEXT NOT NULL,
    added_at   TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (project_id, bot_id)
  );

  CREATE TABLE IF NOT EXISTS bot_sessions (
    chat_session_id   TEXT NOT NULL,
    bot_id            TEXT NOT NULL,
    claude_session_id TEXT,
    created_at        TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (chat_session_id, bot_id)
  );

  -- Hand-offs that missed their turn. message_bot refuses once the turn owning the
  -- session has ended, so a peer named late was lost outright; these wait here until the
  -- recipient next runs IN THE SAME conversation. Scoped to (session, bot) on purpose:
  -- delivering a letter from one project inside another would leak context across
  -- projects, and "next run" would stop meaning anything the user can predict.
  -- Rows are kept after delivery (delivered_at set) rather than deleted, so a bot that
  -- crashes mid-run does not silently lose the letter's audit trail.
  CREATE TABLE IF NOT EXISTS bot_inbox (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id   TEXT NOT NULL,
    bot_id       TEXT NOT NULL,
    from_bot     TEXT NOT NULL,
    task         TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    delivered_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_bot_inbox_pending
    ON bot_inbox(session_id, bot_id) WHERE delivered_at IS NULL;
`);
try { db.exec(`ALTER TABLE task_chains ADD COLUMN effort TEXT`); } catch {}      // claude --effort dial; chain-level default for new tasks
// A chain owns ONE worktree, shared by every task in it. Per-task trees would need to
// be created at startTask() — after the previous member's merge — so that member N+1
// branches from a default that already contains member N; that is a different helper
// contract than the create-time one, and it still fights the single --resume session a
// chain runs on. Shared tree, merged once at the end.
try { db.exec(`ALTER TABLE task_chains ADD COLUMN git_root TEXT`); } catch {}
try { db.exec(`ALTER TABLE task_chains ADD COLUMN git_branch TEXT`); } catch {}
// bots.deleted_at was added after the table shipped, so CREATE TABLE IF NOT EXISTS is a
// no-op on an existing install and every /api/bots query would fail with
// "no such column: deleted_at". Same pattern as every other schema change here.
try { db.exec(`ALTER TABLE bots ADD COLUMN deleted_at TEXT`); } catch {}
// A role like "programmer" is wanted in every project, and per-project linking is
// pure friction for it. is_global=1 makes a bot appear in EVERY project's roster
// without a project_bots row; is_global=0 keeps the opt-in membership model for
// bots that only make sense somewhere specific. Default 0 — existing bots keep the
// availability they already have.
try { db.exec(`ALTER TABLE bots ADD COLUMN is_global INTEGER NOT NULL DEFAULT 0`); } catch {}
// A task can be assigned to a bot: it then runs with that bot's system prompt and
// model, and its output is attributed to the bot. Combined with the scheduling
// columns already here (scheduled_at / recurrence) this is what makes a recurring
// job belong to a named specialist rather than to nobody.
try { db.exec(`ALTER TABLE tasks ADD COLUMN bot_id TEXT`); } catch {}

// Sanitize a value for better-sqlite3 bind parameters.
// better-sqlite3 EXPANDS arrays: each element counts as a separate bind value.
// An empty array [] contributes 0 binds, causing "Too few parameter values".
// This guard ensures only primitive types reach .run()/.get()/.all().
function sqlVal(v) {
  if (v === undefined) return null;
  if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (Buffer.isBuffer(v)) return v;
  // Array or object — stringify it (and log a warning for debugging)
  log.warn('sqlVal: coerced non-primitive to string', { type: typeof v, isArray: Array.isArray(v), preview: JSON.stringify(v)?.substring(0, 100) });
  return JSON.stringify(v);
}

// Wrap a prepared statement so .run()/.get()/.all() auto-sanitize all args via sqlVal().
// This catches the "Too few parameter values" RangeError at the source — no matter
// which code path triggers it — by ensuring arrays/objects never reach better-sqlite3.
function wrapStmt(stmt, label) {
  const origRun = stmt.run.bind(stmt);
  const origGet = stmt.get.bind(stmt);
  const origAll = stmt.all.bind(stmt);
  stmt.run = function(...args) {
    const safe = args.map(sqlVal);
    try { return origRun(...safe); }
    catch (e) {
      log.error(`stmt.run FAILED [${label}]`, { args: safe.map(a => a === null ? 'NULL' : typeof a === 'string' ? a.substring(0,60) : a), err: e.message, stack: e.stack });
      throw e;
    }
  };
  stmt.get = function(...args) {
    const safe = args.map(sqlVal);
    try { return origGet(...safe); }
    catch (e) {
      log.error(`stmt.get FAILED [${label}]`, { args: safe.map(a => a === null ? 'NULL' : typeof a === 'string' ? a.substring(0,60) : a), err: e.message });
      throw e;
    }
  };
  stmt.all = function(...args) {
    // named-param objects ({w: ...}) — pass through, don't map
    if (args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) && !Buffer.isBuffer(args[0])) {
      return origAll(args[0]);
    }
    const safe = args.map(sqlVal);
    try { return origAll(...safe); }
    catch (e) {
      log.error(`stmt.all FAILED [${label}]`, { args: safe.map(a => a === null ? 'NULL' : typeof a === 'string' ? a.substring(0,60) : a), err: e.message });
      throw e;
    }
  };
  return stmt;
}

// Install after schema migrations and before preparing any polling statements.
const dataRevisions = installRevisionTracking(db);

// Full-text search over message bodies (#190). The mirror is created and filled once,
// on the first boot after the upgrade; afterwards triggers keep it in step. A SQLite
// built without FTS5 reports ready:false and the endpoint answers "nothing" instead of
// the studio refusing to start, so the result is logged, never thrown.
const msgSearch = messageSearch.install(db);
if (msgSearch.ready) {
  if (msgSearch.reason) log.warn('message search index incomplete', { reason: msgSearch.reason });
  else log.info('message search ready', { batches: msgSearch.backfilled || 0, ms: msgSearch.ms || 0 });
} else {
  log.warn('message search unavailable', { reason: msgSearch.reason });
}

const stmts = {
  createSession: db.prepare(`INSERT INTO sessions (id,title,active_mcp,active_skills,mode,agent_mode,model,workdir) VALUES (?,?,?,?,?,?,?,?)`),
  // Terminal sessions get their own INSERT: createSession is called from eight
  // places and must not grow parameters. kind is literal here — a terminal session
  // can never be created as anything else.
  markTerminalStarted: db.prepare(`UPDATE sessions SET terminal_started=1 WHERE id=?`),
  addQueuedMsg: db.prepare(`INSERT INTO queued_messages (session_id,payload) VALUES (?,?)`),
  delQueuedMsg: db.prepare(`DELETE FROM queued_messages WHERE id=?`),
  delQueuedBySession: db.prepare(`DELETE FROM queued_messages WHERE session_id=?`),
  // queue_edit rewrote the in-memory copy only, so the DB kept the PRE-EDIT text and a
  // restart replayed the message the user had already corrected.
  updQueuedMsg: db.prepare(`UPDATE queued_messages SET payload=? WHERE id=?`),
  allQueuedMsgs: db.prepare(`SELECT * FROM queued_messages ORDER BY id`),
  listBots: db.prepare(`SELECT * FROM bots WHERE deleted_at IS NULL ORDER BY label COLLATE NOCASE`),
  getBot: db.prepare(`SELECT * FROM bots WHERE id=? AND deleted_at IS NULL`),
  // Includes soft-deleted rows: used to reserve handles and to attribute old messages.
  getBotAny: db.prepare(`SELECT * FROM bots WHERE id=?`),
  // Every handle ever used, including soft-deleted ones — a handle is reserved forever.
  allBotHandles: db.prepare(`SELECT id FROM bots`),
  // LEFT JOIN, not JOIN: a global bot has no project_bots row and must still appear.
  listProjectBots: db.prepare(`SELECT b.* FROM bots b
    LEFT JOIN project_bots pb ON pb.bot_id=b.id AND pb.project_id=?
    WHERE b.deleted_at IS NULL AND (b.is_global=1 OR pb.bot_id IS NOT NULL)
    ORDER BY b.label COLLATE NOCASE`),
  addBotToProject: db.prepare(`INSERT INTO project_bots (project_id,bot_id) VALUES (?,?)
    ON CONFLICT(project_id,bot_id) DO NOTHING`),
  removeBotFromProject: db.prepare(`DELETE FROM project_bots WHERE project_id=? AND bot_id=?`),
  // Every membership at once. Projects live in a JSON file, not in SQLite, so the
  // project NAME cannot be joined in — the caller pairs these rows with loadProjects().
  allProjectBots: db.prepare(`SELECT project_id, bot_id FROM project_bots`),
  projectsOfBot: db.prepare(`SELECT project_id FROM project_bots WHERE bot_id=?`),
  softDeleteBot: db.prepare(`UPDATE bots SET deleted_at=datetime('now') WHERE id=?`),
  getBotSession: db.prepare(`SELECT claude_session_id FROM bot_sessions WHERE chat_session_id=? AND bot_id=?`),
  setBotSession: db.prepare(`INSERT INTO bot_sessions (chat_session_id,bot_id,claude_session_id) VALUES (?,?,?)
    ON CONFLICT(chat_session_id,bot_id) DO UPDATE SET claude_session_id=excluded.claude_session_id`),
  // Inbox: a hand-off written after the owning turn ended.
  addInboxLetter: db.prepare(`INSERT INTO bot_inbox (session_id,bot_id,from_bot,task,created_at) VALUES (?,?,?,?,?)`),
  pendingInbox: db.prepare(`SELECT id, from_bot AS "from", task, created_at FROM bot_inbox
    WHERE session_id=? AND bot_id=? AND delivered_at IS NULL ORDER BY created_at ASC`),
  markInboxDelivered: db.prepare(`UPDATE bot_inbox SET delivered_at=? WHERE id=?`),
  countPendingInbox: db.prepare(`SELECT COUNT(*) AS n FROM bot_inbox
    WHERE session_id=? AND bot_id=? AND delivered_at IS NULL`),
  // Positional parameters, like every other statement here: this runtime may be
  // node:sqlite (Node >= 22.5), whose named-parameter binding differs from
  // better-sqlite3's and rejects `@name` objects with "column index out of range".
  // `excluded.` lets the upsert reuse the same nine values without repeating them.
  upsertBot: db.prepare(`INSERT INTO bots (id,label,description,engine,model,system_prompt,active_skills,active_mcp,avatar,is_global)
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      label=excluded.label, description=excluded.description, engine=excluded.engine,
      model=excluded.model, system_prompt=excluded.system_prompt,
      active_skills=excluded.active_skills, active_mcp=excluded.active_mcp,
      avatar=excluded.avatar, is_global=excluded.is_global, updated_at=datetime('now')`),
  createTerminalSession: db.prepare(`INSERT INTO sessions (id,title,active_mcp,active_skills,mode,agent_mode,model,workdir,kind,terminal_agent,agent_conv_id) VALUES (?,?,'[]','[]','auto','single',?,?,'terminal',?,?)`),
  updateTitle: db.prepare(`UPDATE sessions SET title=?,updated_at=datetime('now') WHERE id=?`),
  updateClaudeId: (() => {
    const _stmt = db.prepare(`UPDATE sessions SET claude_session_id=?,updated_at=datetime('now') WHERE id=?`);
    const _origRun = _stmt.run.bind(_stmt);
    _stmt.run = (cid, sessionId) => {
      const clean = sanitizeSessionId(cid);
      if (cid && !clean) log.warn('updateClaudeId: rejected non-UUID session_id', { raw: String(cid).substring(0, 80), sessionId });
      return _origRun(clean, sessionId);
    };
    return _stmt;
  })(),
  updateConfig: db.prepare(`UPDATE sessions SET active_mcp=?,active_skills=?,mode=?,agent_mode=?,model=?,workdir=?,max_turns=?,effort=?,updated_at=datetime('now') WHERE id=?`),
  getSessions: db.prepare(`SELECT id,title,created_at,updated_at,mode,agent_mode,model,workdir,claude_session_id FROM sessions ORDER BY CASE WHEN sort_order IS NULL THEN 0 ELSE 1 END ASC, sort_order ASC, updated_at DESC LIMIT 100`),
  getSessionsByWorkdir: db.prepare(`SELECT id,title,created_at,updated_at,mode,agent_mode,model,workdir,claude_session_id FROM sessions WHERE COALESCE(git_root, workdir)=? ORDER BY CASE WHEN sort_order IS NULL THEN 0 ELSE 1 END ASC, sort_order ASC, updated_at DESC LIMIT 100`),
  getSession: db.prepare(`SELECT * FROM sessions WHERE id=?`),
  deleteSession: db.prepare(`DELETE FROM sessions WHERE id=?`),
  addMsg: db.prepare(`INSERT INTO messages (session_id,role,type,content,tool_name,agent_id,reply_to_id,attachments) VALUES (?,?,?,?,?,?,?,?)`),
  addToolMsg: db.prepare(`INSERT INTO messages (session_id,role,type,content,tool_name,agent_id,text_at,tool_error,tool_brief) VALUES (?,'assistant','tool',?,?,?,?,?,?)`),
  setToolResult: db.prepare(`UPDATE messages SET tool_error=?, tool_brief=? WHERE id=? AND session_id=? AND type='tool'`),
  addTelegramMsg: db.prepare(`INSERT INTO messages (session_id,role,type,content,tool_name,agent_id,reply_to_id,attachments,source) VALUES (?,?,?,?,?,?,?,?,'telegram')`),
  markInterruptDelivered: db.prepare(`UPDATE messages SET type='interrupt_delivered' WHERE id=?`),
  getMsgs: db.prepare(`SELECT * FROM messages WHERE session_id=? ORDER BY created_at ASC, CASE WHEN type='thinking' THEN 0 ELSE 1 END ASC, id ASC`),
  // Lightweight: strip tool content (frontend only needs tool_name + agent_id for badge counts)
  getMsgsLite: db.prepare(`SELECT id, session_id, role, type, CASE WHEN type='tool' THEN '' ELSE content END AS content, tool_name, agent_id, created_at, reply_to_id, attachments, source, text_at, tool_error FROM messages WHERE session_id=? ORDER BY created_at ASC, CASE WHEN type='thinking' THEN 0 ELSE 1 END ASC, id ASC`),
  getMsgsPaginated: db.prepare(`SELECT * FROM messages WHERE session_id=? AND (type IS NULL OR type != 'tool') ORDER BY created_at ASC, CASE WHEN type='thinking' THEN 0 ELSE 1 END ASC, id ASC LIMIT ? OFFSET ?`),
  countMsgs: db.prepare(`SELECT COUNT(*) AS total FROM messages WHERE session_id=? AND (type IS NULL OR type != 'tool')`),
  setLastUserMsg: db.prepare(`UPDATE sessions SET last_user_msg=? WHERE id=?`),
  clearLastUserMsg: db.prepare(`UPDATE sessions SET last_user_msg=NULL, retry_count=0 WHERE id=?`),
  // Atomic claim of an interrupted turn: exactly ONE caller may win it. better-sqlite3 is
  // synchronous and there is one server process, so `changes === 1` is a real mutex against
  // a second tab or a second device that pressed Resume a millisecond later. retry_count is
  // deliberately NOT reset here — the cap has to survive the claim.
  claimLastUserMsg: db.prepare(`UPDATE sessions SET last_user_msg=NULL WHERE id=? AND last_user_msg IS NOT NULL`),
  // Boot sweep: a flag alive at boot belongs to the process that just died.
  clearAllLastUserMsg: db.prepare(`UPDATE sessions SET last_user_msg=NULL, retry_count=0 WHERE last_user_msg IS NOT NULL`),
  setPartialText: db.prepare(`UPDATE sessions SET partial_text=? WHERE id=?`),
  getInterrupted: db.prepare(`SELECT id, title, last_user_msg FROM sessions WHERE last_user_msg IS NOT NULL`),
  incrementRetry: db.prepare(`UPDATE sessions SET retry_count = COALESCE(retry_count, 0) + 1 WHERE id=?`),
  // Tasks (Kanban)
  // `bot_model` is joined for the board's run-settings badge (#84): the runner
  // resolves a task's model as `taskBot?.model || session?.model || task.model`
  // (see startTask), so a card that reports only `sess_model` names the wrong model
  // on every task assigned to a bot. The `deleted_at IS NULL` filter is not
  // cosmetic — it is the same filter `stmts.getBot` applies, and without it a card
  // would advertise the model of a bot the runner will refuse to load.
  getTasks: db.prepare(`
    SELECT t.*, s.title as sess_title, s.claude_session_id, s.model as sess_model,
           s.updated_at as sess_updated_at, COALESCE(s.retry_count, 0) as retry_count,
           b.model as bot_model
    FROM tasks t LEFT JOIN sessions s ON t.session_id = s.id
                 LEFT JOIN bots b ON t.bot_id = b.id AND b.deleted_at IS NULL
    WHERE (@w IS NULL OR COALESCE(t.git_root, t.workdir) = @w)
    ORDER BY t.sort_order ASC, t.created_at ASC
  `),
  getTask: db.prepare(`SELECT * FROM tasks WHERE id=?`),
  // Newest-first listing for the external API (#150). getTasks above is the board's
  // order (sort_order, created_at) and needs a workdir; an outside client polling
  // "what happened recently" across projects wants the opposite order and no filter.
  getRecentTasks: db.prepare(`SELECT * FROM tasks ORDER BY updated_at DESC LIMIT @limit`),
  createTask: db.prepare(`INSERT INTO tasks (id,title,description,notes,status,sort_order,session_id,workdir,model,mode,agent_mode,max_turns,attachments,depends_on,chain_id,source_session_id,scheduled_at,recurrence,recurrence_end_at,effort,run_engine,bot_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
  updateTask: db.prepare(`UPDATE tasks SET title=?,description=?,notes=?,status=?,sort_order=?,session_id=?,workdir=?,model=?,mode=?,agent_mode=?,max_turns=?,attachments=?,depends_on=?,chain_id=?,source_session_id=?,scheduled_at=?,recurrence=?,recurrence_end_at=?,effort=?,run_engine=?,bot_id=?,updated_at=datetime('now') WHERE id=?`),
  patchTaskStatus: db.prepare(`UPDATE tasks SET status=?,sort_order=?,updated_at=datetime('now') WHERE id=?`),
  deleteTask: db.prepare(`DELETE FROM tasks WHERE id=?`),
  deleteTasksBySession: db.prepare(`DELETE FROM tasks WHERE session_id=?`),
  countTasksBySession: db.prepare(`SELECT COUNT(*) as n FROM tasks WHERE session_id=?`),
  getTasksEtag: dataRevisions.tasks,
  // ── #25 Global workspace ──────────────────────────────────────────────────
  // One GROUP BY instead of "load every project, then query it" — N projects cost
  // one scan of idx_task_wd_status, not N round trips. Rows whose workdir is NULL
  // (tasks created before the column existed) group under the NULL key and are
  // reported as unassigned rather than silently dropped.
  // COALESCE(git_root, workdir): a worktree-isolated task's `workdir` is its own
  // private worktree subdirectory (see setupUnitWorktree), not the project root —
  // grouping/matching on the bare column would put every isolated task in its own
  // one-task "project". git_root is the original project workdir; NULL for a task
  // that predates isolation or whose project has no git, so the coalesce is a no-op
  // for those and they resolve exactly as before.
  globalTaskRollup: db.prepare(`
    SELECT COALESCE(git_root, workdir) AS wd, status AS status, COUNT(*) AS n
    FROM tasks
    GROUP BY COALESCE(git_root, workdir), status
  `),
  // Bucketing is done by SQL, not by three separate queries or a JS pass: `now` and
  // `dayEnd` are bound once and the CASE labels every row in the single ordered scan.
  // status IN ('todo','in_progress') mirrors what the scheduler will actually run —
  // a dated task left in `backlog` never fires (see test/kanban-schedule.test.js), so
  // listing it as "overdue" would promise something the scheduler does not deliver.
  globalDueTasks: db.prepare(`
    SELECT id, title, status, COALESCE(git_root, workdir) AS workdir, session_id, scheduled_at, recurrence, failure_reason,
           CASE WHEN scheduled_at <  ? THEN 'overdue'
                WHEN scheduled_at <  ? THEN 'today'
                ELSE 'upcoming' END AS bucket
    FROM tasks
    WHERE scheduled_at IS NOT NULL AND status IN ('todo','in_progress')
    ORDER BY scheduled_at ASC
    LIMIT 200
  `),
  // Cross-project search over task text + chat TITLES. Message bodies live in the
  // FTS5 mirror instead (message-search.js, /api/search/messages). The two halves are
  // UNIONed inside SQLite so the ORDER BY / LIMIT applies to the merged set —
  // merging two separately-limited lists in JS would drop the older half.
  globalSearch: db.prepare(`
    SELECT * FROM (
      SELECT 'task' AS kind, t.id AS id, t.title AS title, t.status AS status,
             COALESCE(t.git_root, t.workdir) AS workdir, t.session_id AS session_id,
             t.scheduled_at AS scheduled_at, t.updated_at AS updated_at
      FROM tasks t
      WHERE (? IS NULL OR COALESCE(t.git_root, t.workdir) = ?)
        AND (t.title LIKE ? ESCAPE '\\' OR COALESCE(t.description,'') LIKE ? ESCAPE '\\')
      UNION ALL
      SELECT 'chat', s.id, s.title, NULL,
             COALESCE(s.git_root, s.workdir), s.id,
             NULL, s.updated_at
      FROM sessions s
      WHERE (? IS NULL OR COALESCE(s.git_root, s.workdir) = ?)
        AND COALESCE(s.kind,'chat') = 'chat'
        AND s.title LIKE ? ESCAPE '\\'
    )
    ORDER BY updated_at DESC
    LIMIT ?
  `),
  // processQueue hot-path — prepared once, reused every 60 s
  getTodoTasks:      db.prepare(`SELECT * FROM tasks WHERE status='todo' AND (scheduled_at IS NULL OR scheduled_at <= unixepoch()) ORDER BY sort_order ASC, created_at ASC`),
  getInProgressTasks: db.prepare(`SELECT * FROM tasks WHERE status='in_progress'`),
  getTasksByChain:   db.prepare(`SELECT * FROM tasks WHERE chain_id=? ORDER BY sort_order ASC`),
  // startTask hot-path
  setTaskSession:    db.prepare(`UPDATE tasks SET session_id=?, updated_at=datetime('now') WHERE id=?`),
  setTaskInProgress: db.prepare(`UPDATE tasks SET status='in_progress', updated_at=datetime('now') WHERE id=?`),
  // Worktree isolation
  setSessionGit: db.prepare(`UPDATE sessions SET workdir=?, git_root=?, git_branch=? WHERE id=?`),
  setSessionGitConflict: db.prepare(`UPDATE sessions SET git_conflict=? WHERE id=?`),
  setTaskGit: db.prepare(`UPDATE tasks SET workdir=?, git_root=?, git_branch=? WHERE id=?`),
  setTaskGitConflict: db.prepare(`UPDATE tasks SET git_conflict=? WHERE id=?`),
  // Stats queries
  activeAgents: db.prepare(`
    SELECT DISTINCT agent_id
    FROM messages
    WHERE role = 'assistant'
      AND agent_id IS NOT NULL
      AND datetime(created_at) >= datetime('now', '-5 minutes')
  `),
  dailyMessages: db.prepare(`
    SELECT COUNT(*) AS count
    FROM messages
    WHERE role = 'user'
      AND date(created_at) = date('now')
  `),
  weeklyMessages: db.prepare(`
    SELECT COUNT(*) AS count
    FROM messages
    WHERE role = 'user'
      AND datetime(created_at) >= datetime('now', '-7 days')
  `),
  contextTokens: db.prepare(`
    SELECT COALESCE(SUM(LENGTH(content)), 0) AS total
    FROM messages
    WHERE session_id = ?
  `),
  // getSession endpoint helpers — pre-compiled to avoid re-prepare on every load
  hasRunningTask: db.prepare(`SELECT id FROM tasks WHERE session_id=? AND status='in_progress' LIMIT 1`),
  inProgressTaskSessions: db.prepare(`SELECT DISTINCT session_id FROM tasks WHERE status='in_progress' AND session_id IS NOT NULL`),
  getChainTasks:  db.prepare(`SELECT id, title, status, depends_on, chain_id FROM tasks WHERE source_session_id=? ORDER BY sort_order ASC`),
  // Task chains (groups)
  // COALESCE, exactly like getTasks: once a chain is isolated its `workdir` is the
  // WORKTREE, and a Kanban filter naming the project root would stop matching it —
  // the chain and every member would vanish from their own project's board.
  getChains: db.prepare(`SELECT * FROM task_chains WHERE (@w IS NULL OR COALESCE(git_root, workdir) = @w) ORDER BY sort_order ASC, created_at ASC`),
  getChain: db.prepare(`SELECT * FROM task_chains WHERE id=?`),
  createChain: db.prepare(`INSERT INTO task_chains (id,title,workdir,model,mode,agent_mode,max_turns,session_id,scheduled_at,recurrence,recurrence_end_at,source_session_id,sort_order,effort) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
  setChainGit: db.prepare(`UPDATE task_chains SET workdir=?, git_root=?, git_branch=? WHERE id=?`),
  updateChain: db.prepare(`UPDATE task_chains SET title=?,workdir=?,model=?,mode=?,agent_mode=?,max_turns=?,session_id=?,scheduled_at=?,recurrence=?,recurrence_end_at=?,sort_order=?,effort=?,updated_at=datetime('now') WHERE id=?`),
  deleteChain: db.prepare(`DELETE FROM task_chains WHERE id=?`),
  deleteChainTasks: db.prepare(`DELETE FROM tasks WHERE chain_id=?`),
  getChainTasksList: db.prepare(`SELECT * FROM tasks WHERE chain_id=? ORDER BY sort_order ASC, created_at ASC`),
  getChainsEtag: dataRevisions.task_chains,
  // Dashboard analytics — pre-compiled for performance (11 queries per request)
  dashSummary: db.prepare(`SELECT (SELECT COUNT(*) FROM sessions) AS total_sessions, (SELECT COUNT(*) FROM messages) AS total_messages, (SELECT COUNT(*) FROM messages WHERE type='tool') AS total_tool_calls, (SELECT COUNT(*) FROM messages WHERE role='assistant' AND type='text') AS assistant_messages, (SELECT COALESCE(SUM(LENGTH(content)),0) FROM messages) AS total_chars`),
  dashTools: db.prepare(`SELECT tool_name AS name, COUNT(*) AS count FROM messages WHERE type='tool' AND tool_name IS NOT NULL GROUP BY tool_name ORDER BY count DESC LIMIT 15`),
  dashModels: db.prepare(`SELECT model, COUNT(*) AS count FROM sessions WHERE model IS NOT NULL GROUP BY model`),
  dashAgentModes: db.prepare(`SELECT agent_mode, COUNT(*) AS count FROM sessions WHERE agent_mode IS NOT NULL GROUP BY agent_mode`),
  dashModes: db.prepare(`SELECT mode, COUNT(*) AS count FROM sessions WHERE mode IS NOT NULL GROUP BY mode`),
  dashDailyActivity: db.prepare(`SELECT date(created_at) AS date, COUNT(*) AS count FROM messages WHERE created_at >= date('now', '-90 days') GROUP BY date(created_at) ORDER BY date ASC`),
  dashHourlyDist: db.prepare(`SELECT CAST(strftime('%H', created_at) AS INTEGER) AS hour, COUNT(*) AS count FROM messages GROUP BY hour ORDER BY hour`),
  dashTopSessions: db.prepare(`SELECT s.id, s.title, s.model, s.agent_mode, s.created_at, s.workdir, COUNT(m.id) AS msg_count, SUM(CASE WHEN m.type='tool' THEN 1 ELSE 0 END) AS tool_count FROM sessions s JOIN messages m ON m.session_id = s.id GROUP BY s.id ORDER BY msg_count DESC LIMIT 10`),
  dashSessionStats: db.prepare(`SELECT ROUND(AVG(cnt),1) AS avg_messages_per_session, MAX(cnt) AS max_messages_in_session FROM (SELECT COUNT(*) AS cnt FROM messages GROUP BY session_id)`),
  dashMultiAgentStats: db.prepare(`SELECT COUNT(DISTINCT agent_id) AS unique_agents, COUNT(*) AS agent_messages FROM messages WHERE agent_id IS NOT NULL`),
  dashWeeklyTrend: db.prepare(`SELECT strftime('%Y-W%W', created_at) AS week, COUNT(*) AS count, SUM(CASE WHEN type='tool' THEN 1 ELSE 0 END) AS tool_count FROM messages WHERE created_at >= date('now', '-84 days') GROUP BY week ORDER BY week ASC`),
  // Archived stats (merged into dashboard for deleted sessions)
  archSummary: db.prepare(`SELECT * FROM stats_archived WHERE id = 1`),
  archTools: db.prepare(`SELECT key AS name, count FROM stats_archived_detail WHERE category='tool' ORDER BY count DESC`),
  archModels: db.prepare(`SELECT key AS model, count FROM stats_archived_detail WHERE category='model'`),
  archAgentModes: db.prepare(`SELECT key AS agent_mode, count FROM stats_archived_detail WHERE category='agent_mode'`),
  archModes: db.prepare(`SELECT key AS mode, count FROM stats_archived_detail WHERE category='mode'`),
  archDailyActivity: db.prepare(`SELECT key AS date, count FROM stats_archived_detail WHERE category='daily' AND key >= date('now', '-90 days') ORDER BY key ASC`),
  archHourlyDist: db.prepare(`SELECT CAST(key AS INTEGER) AS hour, count FROM stats_archived_detail WHERE category='hourly' ORDER BY hour`),
  archWeeklyTrend: db.prepare(`SELECT key AS week, count, tool_count FROM stats_archived_detail WHERE category='weekly' AND key >= strftime('%Y-W%W', date('now', '-84 days')) ORDER BY key ASC`),
  // Task Manager MCP prepared statements
  // Board rows are counted separately from runnable children: only 'todo' is ever
  // picked up by processQueue, so a 'backlog' or 'done' card cannot recurse and the
  // runaway-execution budget MAX_TASK_CHILDREN_PER_RUN is guarding against something
  // it does not do (see the create_task case).
  //
  // The predicate is a status read after the fact, so a real child that reached
  // 'done' moves from the first count to the second and frees a runnable slot. A
  // 'cancelled' child does NOT — it is in neither list, so it stays charged against
  // the runnable budget for the rest of the parent's run. That asymmetry is
  // deliberate: a child that failed is the case where a parent is most likely to
  // retry in a loop. The 'done' leak is known and bounded, and not worth a column:
  // the child has to finish while its parent is still running, the parent has to
  // spend a turn on each extra call, and its own max_turns is the backstop.
  countChildTasksRunnable: db.prepare(`SELECT COUNT(*) AS cnt FROM tasks WHERE parent_task_id=? AND status NOT IN ('backlog','done')`),
  countChildTasksBoard: db.prepare(`SELECT COUNT(*) AS cnt FROM tasks WHERE parent_task_id=? AND status IN ('backlog','done')`),
  getParentTaskId: db.prepare(`SELECT parent_task_id FROM tasks WHERE id=?`),
  setTaskContext: db.prepare(`UPDATE tasks SET context=?, parent_task_id=?, updated_at=datetime('now') WHERE id=?`),
  setTaskOutput: db.prepare(`UPDATE tasks SET task_output=?, updated_at=datetime('now') WHERE id=?`),
  cancelTask: db.prepare(`UPDATE tasks SET status='cancelled', failure_reason=?, updated_at=datetime('now') WHERE id=?`),
};

// Auto-sanitize ALL prepared statements — prevents "Too few parameter values"
// on every code path (chat, tasks, queue, reconnect, telegram, etc.)
for (const [name, stmt] of Object.entries(stmts)) wrapStmt(stmt, name);

// ─── The one door for a tool call (release 9.0.0, track T1) ──────────────────────────────
// A tool call reaches SQLite and the socket through these two functions and nowhere else, so how
// much of it is kept is decided once, in tool-input.js. There used to be sixteen copies of
// `.substring(0, 500)` / `.substring(0, 600)`; test/tool-input.test.js counts the doors and fails
// when a seventeenth appears. `agentId` is the bot / agent that made the call, or null.
// `textAt` is how much of the turn's text existed when the call was made (see the migration); only
// a path that keeps ONE append-only text and saves it as ONE row may pass it, and it falls back to
// NULL — "render as before" — for anything that is not a non-negative integer.
// `result` ({ isError, brief }) is what the call ANSWERED when that is already known at insert time — the
// subscription engine reads a whole turn's transcript before anything is written. A streamed path writes the
// row when the call is announced and attaches the answer later through saveToolResult(). Returns the row id,
// or null when the insert failed.
function addToolRow(sessionId, name, input, agentId = null, textAt = null, result = null) {
  const at = Number.isInteger(textAt) && textAt >= 0 ? textAt : null;
  const known = !!result && typeof result.isError === 'boolean';
  try {
    const info = stmts.addToolMsg.run(sessionId, toolInput.toolRowContent(name, input), name, agentId, at,
      known ? (result.isError ? 1 : 0) : null, known && result.isError ? (String(result.brief || '') || null) : null);
    return Number(info.lastInsertRowid);
  } catch { return null; }
}
// A streamed path keeps `calls`, a Map of tool_use id -> { row, shown } for the turn it is running: the row the
// call was written to, and whether the page was told about it (a hidden tool — ask_user and friends — is stored
// but never shown, so its answer is stored but never sent).
function noteToolCall(calls, id, row, shown) {
  const useId = toolInput.cleanToolUseId(id);
  if (calls && useId && row != null) calls.set(useId, { row, shown: !!shown });
  return useId;
}
// The answer to a call this run announced: written to its row, and returned as the frame to send (or null when
// there is nothing to send — an id this run never announced, or a hidden tool). The ONE place that writes an
// answer and the ONE place that builds the frame on the streamed paths.
function saveToolResult(sessionId, calls, r, extra) {
  const c = calls && r && calls.get(r.id);
  if (!c) return null;
  try { stmts.setToolResult.run(r.isError ? 1 : 0, r.isError ? (String(r.brief || '') || null) : null, c.row, sessionId); } catch {}
  return c.shown ? toolInput.toolResultFrame(r, extra) : null;
}
// The frame object, not a string: callers differ on how they send it (ws.send, broadcast, tab id).
function toolFrame(name, input, extra) {
  return { type: 'tool', tool: name, input: toolInput.toolFrameInput(name, input), ...extra };
}

function genId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

/**
 * Merge two arrays of row objects by a key field, summing numeric fields.
 * Used to combine live dashboard data with archived stats from deleted sessions.
 * @param {Array} liveRows - Rows from live sessions/messages tables
 * @param {Array} archivedRows - Rows from stats_archived_detail
 * @param {string} keyField - Field to group by (e.g. 'name', 'model', 'date')
 * @param {string[]} sumFields - Numeric fields to sum (e.g. ['count', 'tool_count'])
 * @returns {Array} Merged rows
 */
function mergeDashRows(liveRows, archivedRows, keyField, sumFields) {
  const map = new Map();
  for (const row of liveRows) map.set(String(row[keyField]), { ...row });
  for (const row of archivedRows) {
    const k = String(row[keyField]);
    const existing = map.get(k);
    if (existing) {
      for (const f of sumFields) existing[f] = (existing[f] || 0) + (row[f] || 0);
    } else {
      map.set(k, { ...row });
    }
  }
  return [...map.values()];
}

/**
 * Archive dashboard statistics for sessions about to be deleted.
 * Must be called BEFORE deleting sessions (ON DELETE CASCADE removes messages).
 * Preserves cumulative stats so the dashboard remains accurate after cleanup.
 */
function archiveSessionStats(sessionIds) {
  if (!sessionIds || sessionIds.length === 0) return;
  const json = JSON.stringify(sessionIds);

  const archiveTxn = db.transaction((jsonIds) => {
    // Count ALL sessions being deleted (including those with no messages)
    const sessionCount = db.prepare(`
      SELECT COUNT(*) AS cnt FROM sessions WHERE id IN (SELECT value FROM json_each(?))
    `).get(jsonIds)?.cnt || 0;

    if (sessionCount === 0) return;

    // Aggregate message-level stats (may be zero if sessions had no messages)
    const stats = db.prepare(`
      SELECT
        COUNT(*) AS total_messages,
        SUM(CASE WHEN type='tool' THEN 1 ELSE 0 END) AS total_tool_calls,
        SUM(CASE WHEN role='assistant' AND type='text' THEN 1 ELSE 0 END) AS assistant_messages,
        COALESCE(SUM(LENGTH(content)), 0) AS total_chars,
        SUM(CASE WHEN agent_id IS NOT NULL THEN 1 ELSE 0 END) AS agent_messages
      FROM messages
      WHERE session_id IN (SELECT value FROM json_each(?))
    `).get(jsonIds);

    const totalMessages = stats?.total_messages || 0;

    // Max messages in a single session (0 if no messages)
    const maxRow = totalMessages > 0 ? db.prepare(`
      SELECT MAX(cnt) AS max_msg FROM (
        SELECT COUNT(*) AS cnt FROM messages
        WHERE session_id IN (SELECT value FROM json_each(?))
        GROUP BY session_id
      )
    `).get(jsonIds) : null;

    // Upsert cumulative counters (singleton row)
    db.prepare(`
      INSERT INTO stats_archived (id, total_sessions, total_messages, total_tool_calls, assistant_messages, total_chars, agent_messages, max_messages_in_session)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        total_sessions = total_sessions + excluded.total_sessions,
        total_messages = total_messages + excluded.total_messages,
        total_tool_calls = total_tool_calls + excluded.total_tool_calls,
        assistant_messages = assistant_messages + excluded.assistant_messages,
        total_chars = total_chars + excluded.total_chars,
        agent_messages = agent_messages + excluded.agent_messages,
        max_messages_in_session = MAX(max_messages_in_session, excluded.max_messages_in_session)
    `).run(
      sessionCount,
      totalMessages,
      stats?.total_tool_calls || 0,
      stats?.assistant_messages || 0,
      stats?.total_chars || 0,
      stats?.agent_messages || 0,
      maxRow?.max_msg || 0
    );

    // Reusable upsert for dimensional data
    const upsertDetail = db.prepare(`
      INSERT INTO stats_archived_detail (category, key, count, tool_count)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(category, key) DO UPDATE SET
        count = count + excluded.count,
        tool_count = tool_count + excluded.tool_count
    `);

    // Session-level distributions (always archive, even for sessions with no messages)
    const models = db.prepare(`
      SELECT model AS key, COUNT(*) AS count
      FROM sessions WHERE id IN (SELECT value FROM json_each(?)) AND model IS NOT NULL GROUP BY model
    `).all(jsonIds);
    for (const m of models) upsertDetail.run('model', m.key, m.count, 0);

    const agentModes = db.prepare(`
      SELECT agent_mode AS key, COUNT(*) AS count
      FROM sessions WHERE id IN (SELECT value FROM json_each(?)) AND agent_mode IS NOT NULL GROUP BY agent_mode
    `).all(jsonIds);
    for (const a of agentModes) upsertDetail.run('agent_mode', a.key, a.count, 0);

    const modes = db.prepare(`
      SELECT mode AS key, COUNT(*) AS count
      FROM sessions WHERE id IN (SELECT value FROM json_each(?)) AND mode IS NOT NULL GROUP BY mode
    `).all(jsonIds);
    for (const m of modes) upsertDetail.run('mode', m.key, m.count, 0);

    // Message-level distributions (only if messages exist)
    if (totalMessages > 0) {
      const tools = db.prepare(`
        SELECT tool_name AS key, COUNT(*) AS count
        FROM messages
        WHERE session_id IN (SELECT value FROM json_each(?)) AND type='tool' AND tool_name IS NOT NULL
        GROUP BY tool_name
      `).all(jsonIds);
      for (const t of tools) upsertDetail.run('tool', t.key, t.count, 0);

      const daily = db.prepare(`
        SELECT date(created_at) AS key, COUNT(*) AS count,
          SUM(CASE WHEN type='tool' THEN 1 ELSE 0 END) AS tool_count
        FROM messages WHERE session_id IN (SELECT value FROM json_each(?))
        GROUP BY date(created_at)
      `).all(jsonIds);
      for (const d of daily) upsertDetail.run('daily', d.key, d.count, d.tool_count);

      const hourly = db.prepare(`
        SELECT CAST(strftime('%H', created_at) AS INTEGER) AS key, COUNT(*) AS count
        FROM messages WHERE session_id IN (SELECT value FROM json_each(?)) GROUP BY key
      `).all(jsonIds);
      for (const h of hourly) upsertDetail.run('hourly', String(h.key), h.count, 0);

      const weekly = db.prepare(`
        SELECT strftime('%Y-W%W', created_at) AS key, COUNT(*) AS count,
          SUM(CASE WHEN type='tool' THEN 1 ELSE 0 END) AS tool_count
        FROM messages WHERE session_id IN (SELECT value FROM json_each(?)) GROUP BY key
      `).all(jsonIds);
      for (const w of weekly) upsertDetail.run('weekly', w.key, w.count, w.tool_count);
    }

    log.info(`[archive] Archived stats for ${sessionCount} sessions (${totalMessages} messages)`);
  });

  try {
    archiveTxn(json);
  } catch (err) {
    log.error('[archive] Failed to archive session stats:', err.message);
    // Don't block deletion on archive failure
  }
}

// Derive chain status from its child tasks (no stored status — eliminates sync bugs)
function deriveChainStatusFromTasks(tasks) {
  if (!tasks.length) return 'backlog';
  if (tasks.every(t => t.status === 'done')) return 'done';
  if (tasks.some(t => t.status === 'in_progress')) return 'in_progress';
  if (tasks.some(t => t.status === 'cancelled') &&
      !tasks.some(t => t.status === 'in_progress' || t.status === 'todo')) return 'cancelled';
  if (tasks.some(t => t.status === 'todo')) return 'todo';
  return 'backlog';
}
function deriveChainStatus(chainId) {
  return deriveChainStatusFromTasks(stmts.getChainTasksList.all(chainId));
}

// Build chain summary for API responses (single query per chain)
function chainWithSummary(chain) {
  const tasks = stmts.getChainTasksList.all(chain.id);
  const total = tasks.length;
  const done = tasks.filter(t => t.status === 'done').length;
  const in_progress = tasks.filter(t => t.status === 'in_progress').length;
  const failed = tasks.filter(t => t.status === 'cancelled').length;
  return {
    ...chain,
    derived_status: deriveChainStatusFromTasks(tasks),
    tasks_summary: { total, done, in_progress, failed },
    tasks,
  };
}

// ─── Active task registry ─────────────────────────────────────────────────
// Keeps running Claude subprocesses alive when the browser tab closes/reloads.
// Key: localSessionId, Value: { proxy, abortController, cleanupTimer }
const activeTasks = new Map();
// How long a task keeps running after its browser WebSocket detaches (tab closed,
// laptop asleep, network drop) before it is aborted. This is NOT an idle timer — the
// task may be working the whole time. Re-attaching clears it. 0 disables the abort
// entirely, so a detached task runs to completion. Default 30 min.
const TASK_DISCONNECT_TIMEOUT_MS = (() => {
  const v = parseInt(process.env.TASK_DISCONNECT_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(v) && v >= 0 ? v : 30 * 60 * 1000;
})();

// ─── Session Watchers (real-time task worker → chat streaming) ────────────
// When chat client opens a session, it subscribes via WS. Task worker broadcasts
// text/tool/done events to all watchers of that session.
const sessionWatchers = new Map(); // sessionId → Set<WebSocket>
const taskBuffers = new Map();     // taskId → accumulated text (for late subscribers)
const chatBuffers = new Map();     // sessionId → accumulated text for direct chat (for catch-up on reconnect)
const MAX_CHAT_BUFFER = 2 * 1024 * 1024; // 2 MB cap per session — prevents unbounded growth
// How often a streaming turn writes its text so far to `sessions.partial_text` (what a reload shows if the turn is
// interrupted). It used to be every fifth `onText` call, which was a few times per MINUTE while each call was a whole
// message; with the text arriving as it is written (stream-events.js) a call is a few words and every fifth one is
// several writes per second of an ever-longer string. Time, not a count, is what bounds the cost.
const PARTIAL_TEXT_EVERY_MS = 1500;
const sessionQueues = new Map();   // sessionId → [msg, ...] — queue persistence across WS reconnects (page refresh)
const activeChatSessions = new Set(); // Cross-connection lock: prevents two WS connections from running processChat on the same session
const sessionQueueCleanupTimers = new Map(); // sessionId → setTimeout handle — delayed cleanup to survive WS reconnect race

// ─── Liveness: one source of truth for "a chat turn is running in this process" ──
// Two maps carry that state and BOTH must be consulted:
//   activeTasks        — set once the CLI subprocess is spawned (web + telegram workers)
//   activeChatSessions — set at the very top of processChat, i.e. it also covers the
//                        window BEFORE activeTasks.set(). With autoSkill that window
//                        holds `await classifyTask()` (~10-15s), so an activeTasks-only
//                        check reports a live turn as idle for the whole classification.
// Every membership test must go through isSessionLive(); every "which sessions are
// live" enumeration through liveSessionIds(). Do not re-inline the union.
// The DB term is not optional. `activeTasks` holds web/Telegram CHAT workers only —
// startTask() never registers there, its liveness lives in tasks.status='in_progress'.
// Without hasRunningTask a Kanban worker and a chat turn could hold the same session
// at once: two `claude --resume <same cid>` processes appending to one transcript, or
// on the subscription engine two paste-buffers into the one tmux pane `ccs-<id>`.
const hasRunningTaskFor = (id) => { try { return !!stmts.hasRunningTask.get(id); } catch { return false; } };
const isSessionLive = (id) => activeTasks.has(id) || activeChatSessions.has(id) || hasRunningTaskFor(id);
const liveSessionIds = () => {
  const ids = new Set(activeChatSessions);
  for (const id of activeTasks.keys()) ids.add(id);
  try { for (const r of stmts.inProgressTaskSessions.all()) if (r.session_id) ids.add(r.session_id); } catch {}
  return ids;
};

// ─── Interrupted-turn recovery ───────────────────────────────────────────
// A turn that died mid-flight leaves sessions.last_user_msg armed. Re-running it is never
// safe to do automatically: the prompt may already have executed Bash, pushed to git or
// spent money, the server has no record of how far it got, and the run costs the user
// money they did not authorise. So the flag only ever produces an OFFER — the re-run
// happens on an explicit `resume_interrupted` from a button.
const INTERRUPT_MAX_RETRIES = 3;   // hard ceiling on recoveries of ONE turn
// Returns true when it has handled the socket, false when there is nothing to recover so
// callers with their own fallback (task_lost) can still send it.
function offerInterruptedRecovery(ws, sessionId, tabId, session) {
  if (!ws || ws.readyState !== 1) return false;
  const sess = session || stmts.getSession.get(sessionId);
  if (!sess?.last_user_msg) return false;
  const _tab = tabId || sessionId;
  const retries = sess.retry_count || 0;
  // Exhausted: drop the flag instead of offering a turn we would refuse to run anyway.
  // A promptless task_interrupted is what tells the client to stop spinning.
  if (retries >= INTERRUPT_MAX_RETRIES) {
    try { stmts.clearLastUserMsg.run(sessionId); } catch {}
    log.info('interrupted flag reaped, retry cap reached', { sessionId, retries });
    ws.send(JSON.stringify({ type: 'task_interrupted', sessionId, tabId: _tab }));
    return true;
  }
  // `recoverable` is what tells the client to render the ask-card. The shape is otherwise
  // unchanged, so an older cached client degrades to its previous behaviour, not to a break.
  ws.send(JSON.stringify({ type: 'task_interrupted', sessionId, tabId: _tab, prompt: sess.last_user_msg, retryCount: retries, recoverable: true }));
  return true;
}

// ─── Ask User (Internal MCP) ─────────────────────────────────────────────
// Pending user questions: requestId → { resolve, sessionId, timer, question, options, inputType }
const pendingAskUser = new Map();
const ASK_USER_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const ASK_USER_SECRET = require('crypto').randomBytes(16).toString('hex');
// `!==` on a secret leaks its prefix through comparison time. The window is small
// here (loopback, 128-bit secret, per-process) but the fix costs three lines.
function timingSafeStrEq(a, b) {
  const ab = Buffer.from(String(a || ''), 'utf8'), bb = Buffer.from(String(b || ''), 'utf8');
  // Different lengths cannot be compared in constant time — hash both to a fixed
  // width first so the length itself does not become the side channel.
  const ah = crypto.createHash('sha256').update(ab).digest();
  const bh = crypto.createHash('sha256').update(bb).digest();
  return crypto.timingSafeEqual(ah, bh);
}


// ─── Notify User (Internal MCP) ──────────────────────────────────────────
const NOTIFY_SECRET = require('crypto').randomBytes(16).toString('hex');

// ─── Set UI State (Internal MCP) ──────────────────────────────────────────
const SET_UI_STATE_SECRET = require('crypto').randomBytes(16).toString('hex');

// ─── Task Manager (Internal MCP) ─────────────────────────────────────────
// The env override exists so a test can drive /api/internal/task-manager the way the
// MCP helper does — same class of hook as CCS_REMOTE_EXEC_HOOK. It is opt-in and the
// default stays a fresh 16-byte random per process; nothing reads it from disk.
//
// The strength floor is CONDITIONAL ON THE BINDING, because this app is a local
// desktop tool first and a server second, and the two deserve different answers:
//
//   loopback (the default, and forced in desktop mode) — the value is HONOURED
//     whatever it is, with a warning if it is short. Nothing on 127.0.0.1 is reachable
//     by anyone who is not already executing code on this machine, and the product
//     itself spawns `claude --dangerously-skip-permissions`: a local attacker who
//     could hit this port already has everything the endpoint would give them. A
//     developer who exports a short secret to drive a test is making a decision about
//     their own machine, and silently ignoring it just breaks their test with a 401.
//
//   non-loopback (HOST=0.0.0.0, docker-compose, a homelab box behind a tunnel) — a
//     value under 32 chars is REFUSED and a random one is used instead. Here the
//     endpoint really is pre-auth on a reachable interface: it is registered before
//     auth.authMiddleware and mints tasks that run `claude` with an arbitrary prompt,
//     so `secret` or `test123` would be an unauthenticated execution primitive. The
//     server posture is the one that has something to defend.
//
// The floor is not an entropy check either way and does not pretend to be one:
// `'a'.repeat(32)` passes. It cannot be one — no cheap test tells a weak 32-char string
// from a strong one — so it closes the plausible-typo case and nothing more. The
// supported configuration remains to leave the var unset.
//
// "Loopback" here is a NUMERIC LITERAL, not auth.isLoopbackAddress(). That helper
// classifies a REQUEST's remote address, which is always an IP; HOST is a config
// string that server.listen() will resolve, so its `/^127\./` would accept
// `127.attacker.example` and its `localhost` accepts whatever the resolver says
// today. A carve-out may not rest on a name someone else controls.
const _tmHostIsLoopbackLiteral =
  /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(HOST) || HOST === '::1' || HOST === '[::1]';
const _tmSecretEnv = process.env.CCS_TASK_MANAGER_SECRET || '';
const _tmSecretWeak = !!_tmSecretEnv && _tmSecretEnv.length < 32;
const _tmSecretRefused = _tmSecretWeak && !_tmHostIsLoopbackLiteral;
const TASK_MANAGER_SECRET = (_tmSecretEnv && !_tmSecretRefused)
  ? _tmSecretEnv
  : require('crypto').randomBytes(16).toString('hex');
// True only while the secret actually in use is the short one. When the override was
// refused, TASK_MANAGER_SECRET is a fresh 16-byte random and none of the extra gates
// below apply — there is nothing weak left to protect.
const TM_SECRET_IS_WEAK = _tmSecretWeak && !_tmSecretRefused;
let _tmWeakRevokedByTunnel = false;

// A loopback BIND is not the same thing as being unreachable, and two things this app
// does itself break that equivalence. So a weak secret is re-checked PER REQUEST:
//
//   * `tunnel-manager.js` starts cloudflared against `http://localhost:PORT` — the
//     studio publishes its own loopback port to the internet on a button press, long
//     after this constant was computed. A tunnel (or TRUST_PROXY, which says an
//     operator put something in front on purpose) means remote traffic arrives from
//     127.0.0.1 and the premise no longer holds.
//   * A page on the internet can reach a loopback port through DNS rebinding. The
//     cross-origin guard compares Origin against the request's own Host, and after a
//     rebind both are the attacker's name, so it passes by construction. A weak secret
//     is therefore spendable only by a client that sends NO Origin at all — a CLI, a
//     test, the MCP child — or a loopback one. A browser always sends Origin on a
//     JSON POST, so no page can spend it, rebound or not.
//
// KNOWN LIMIT, stated rather than papered over: a raw TCP relay — `ssh -R`, `socat`,
// any port forwarder — carries an internet client to this loopback listener with no HTTP
// headers at all, a loopback peer address and no Origin. Nothing at the HTTP layer can
// tell that apart from a local curl, so a SHORT secret is spendable through one. This is
// the ceiling of loopback trust in general, not something this gate introduced:
// `setupCallerIsLocal()` guards account claim on a fresh install — which hands out a
// shell — on exactly the same evidence. Setting up such a relay AND choosing a guessable
// secret are two deliberate acts; the supported configuration is to leave the var unset,
// and a 32-char value is immune because it is guessed rather than reached.
//
// A 32-char-or-longer secret is unaffected by all of this: it is guessed, not reached.
function taskManagerWeakSecretAllowed(req) {
  // A LATCH, not a live read. tunnelManager.isRunning() only turns true when cloudflared
  // prints its URL, which lags the spawn by up to 30s — and during that window the proxy
  // is already accepting connections. It is also two doors (HTTP and Telegram), only one
  // of which holds _tunnelStartLock. Once a tunnel has been ASKED FOR in this process the
  // weak secret is gone until restart: monotonic, so there is no window to race.
  if (_tmWeakRevokedByTunnel || tunnelManager?.isRunning?.()) return false;
  if (TRUST_PROXY_ENV) return false;
  // The mere PRESENCE of a forwarding header is proof a hop happened, whatever
  // TRUST_PROXY says — the same rule setupCallerIsLocal() already applies, and for the
  // same reason: an nginx/Caddy/ssh -L in front makes every visitor look like 127.0.0.1.
  // A genuinely local CLI or MCP child sends none of them, so this only fails closed.
  if ('x-forwarded-for' in req.headers || 'x-real-ip' in req.headers || 'forwarded' in req.headers) return false;
  if (!auth.isLoopbackAddress(req.socket?.remoteAddress)) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  let h;
  try { h = new URL(origin).hostname; } catch { return false; }
  // NOT auth.isLoopbackAddress(): an Origin hostname is a NAME, and that helper's
  // `/^127\./` would accept `127.attacker.example` — a name anyone can register with an
  // A record of 127.0.0.1, which is exactly how a rebinding page is built. Literals only.
  // `localhost` is safe to allow because a page cannot be served from a name it does not
  // control, and nobody controls `localhost`.
  return h === 'localhost' || h === '[::1]' || h === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}
if (_tmSecretRefused) {
  console.warn(`[task-manager] CCS_TASK_MANAGER_SECRET is shorter than 32 chars and HOST is ${HOST} (not a loopback literal) — ignored, using a random per-process secret`);
} else if (_tmSecretWeak) {
  console.warn('[task-manager] CCS_TASK_MANAGER_SECRET is shorter than 32 chars — honoured because the server is bound to loopback; it stops working if a public tunnel is started, and never authorises a request from a browser');
}

// ─── Bot-to-bot dispatch (Internal MCP) ─────────────────────────────────
const BOTS_SECRET = require('crypto').randomBytes(16).toString('hex');
// Hand-offs allowed per USER MESSAGE, shared by every bot in the turn — not per bot.
// A per-bot allowance multiplies with the line-up size, so three mentioned bots at
// three hand-offs each is a nine-bot turn nobody asked for. 3 is enough for the real
// case (specialist pulls in one or two peers) and keeps the worst case legible.
const BOT_DISPATCH_BUDGET = 3;
// sessionId -> { roster, queued, pending, budget } for the turn currently running.
// Lives only for the duration of runBotTurns: the MCP subprocess posts into it and
// the turn loop drains it. Absent entry = no bot turn in flight, so a stray call is
// rejected rather than queued against the next message.
const botDispatch = new Map();

// ─── User Interrupt (Internal MCP) ──────────────────────────────────────
const INTERRUPT_SECRET = require('crypto').randomBytes(16).toString('hex');
// How long an interrupt's saved files stay on disk after the agent is told about
// them. 60 s was too short: the agent is handed a path and may run several other
// tools before reading it, and a long turn can easily outlast a minute — the Read
// would then fail on a path that no longer exists. These live in the OS temp
// directory, so an occasional leftover is swept up by the system anyway.
const INTERRUPT_FILE_TTL_MS = parseInt(process.env.CCS_INTERRUPT_FILE_TTL_MS || '1800000', 10) || 1800000;
// Follow-up turns a subscription TASK may spend delivering clarifications it could
// not paste live. Bounded: without it, a pane that rejects every paste re-queues the
// same message and the task never ends.
const MAX_CLARIFY_TURNS = parseInt(process.env.CCS_MAX_CLARIFY_TURNS || '3', 10) || 3;
const pendingInterrupts = new Map(); // sessionId → [{ id, content, attachments?, createdAt }]
let _interruptIdCounter = 0;

// Save interrupt attachments to temp dir for MCP consumption.
// Returns array of saved attachment descriptors (with path, base64 for images, etc.)
function saveInterruptAttachments(rawAttachments, sessionId, interruptId, { enrichSsh = false } = {}) {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return [];
  const saved = [];
  const tmpDir = path.join(os.tmpdir(), `claude-int-${sessionId}-${interruptId}`);
  // Lazily: an ssh-type attachment writes no file at all, so creating the directory
  // up front leaked one empty dir per SSH-only interrupt, permanently.
  let tmpDirReady = false;
  const ensureTmpDir = () => {
    if (!tmpDirReady) { try { fs.mkdirSync(tmpDir, { recursive: true }); } catch {} tmpDirReady = true; }
    return tmpDir;
  };
  for (const att of rawAttachments) {
    const normalized = normalizeStoredAttachment(att);
    if (!normalized) continue;
    if (normalized.type === 'ssh') {
      if (enrichSsh && normalized.hostId) {
        try {
          const rh = loadRemoteHosts().find(h => h.id === normalized.hostId);
          if (rh) {
            normalized.sshKeyPath = rh.sshKeyPath || '';
            normalized.password = decryptPassword(rh.password) || '';
          }
        } catch {}
      }
      // This object is returned verbatim to the MCP subprocess and lands in a tool result
      // the model reads, so it is a transcript surface like any other. sshKeyPath is a path
      // and is safe to hand over; the password is not. Report the method, not the value —
      // the model only needs to know how the host authenticates, never with what.
      saved.push({
        type: 'ssh',
        label: normalized.label,
        host: normalized.host,
        port: normalized.port,
        sshKeyPath: normalized.sshKeyPath || '',
        authMethod: normalized.sshKeyPath ? 'key' : (normalized.password ? 'password' : 'none'),
      });
      continue;
    }
    if (normalized.base64) {
      ensureTmpDir();
      let safeName = (normalized.name || `att-${Date.now()}`).replace(/[^a-zA-Z0-9._-]/g, '_');
      // Avoid name collisions within the same interrupt
      if (fs.existsSync(path.join(tmpDir, safeName))) {
        const ext = path.extname(safeName);
        const base = safeName.slice(0, -ext.length || undefined);
        safeName = `${base}-${Date.now()}${ext}`;
      }
      const filePath = path.join(tmpDir, safeName);
      try {
        fs.writeFileSync(filePath, Buffer.from(normalized.base64, 'base64'));
        const entry = { type: normalized.type, name: normalized.name || safeName, path: filePath };
        if (isImageAttachment(normalized)) {
          entry.base64 = normalized.base64;
          entry.mimeType = getImageMimeType(normalized);
        }
        saved.push(entry);
      } catch (err) {
        log.warn('[interrupt] failed to save attachment', { name: normalized.name, err: err.message });
      }
    }
  }
  return saved;
}

// Clean up temp files created for interrupt attachments.
// delayMs: delay cleanup to give Claude time to read files after MCP delivery.
function cleanupInterruptAttachments(messages, delayMs = 0) {
  if (!Array.isArray(messages) || messages.length === 0) return;
  const dirs = new Set();
  for (const m of messages) {
    if (!Array.isArray(m.attachments)) continue;
    for (const att of m.attachments) {
      if (att.path) dirs.add(path.dirname(att.path));
    }
  }
  if (dirs.size === 0) return;
  const doCleanup = () => {
    for (const dir of dirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  };
  if (delayMs > 0) setTimeout(doCleanup, delayMs);
  else doCleanup();
}

// Flatten drained interrupts into ONE prompt for a follow-up turn.
// Mirrors the mid-turn injection builder in claude-interactive.js: an attachment
// travels as its temp-file path plus a read instruction, and an SSH entry carries
// host and key path only — the credential never reaches a prompt or a transcript.
// Callers that use this must delay cleanupInterruptAttachments, or the paths point
// at files that are already gone.
function interruptFollowUpPrompt(messages) {
  const parts = [];
  for (const m of (messages || [])) {
    if (m.content) parts.push(m.content);
    for (const att of (Array.isArray(m.attachments) ? m.attachments : [])) {
      if (att.type === 'ssh') {
        let t = `[SSH Host: ${att.label || att.host || 'SSH'}]\nHost: ${att.host}:${att.port || 22}`;
        if (att.sshKeyPath) t += `\nSSH Key: ${att.sshKeyPath}`;
        else if (att.authMethod === 'password') t += `\nAuth: password (held server-side, not exposed)`;
        parts.push(t);
      } else if (att.path) {
        parts.push(`[Attached ${att.mimeType && att.mimeType.startsWith('image/') ? 'image' : 'file'}: ${att.name || 'file'}]\nSaved at: ${att.path}\nRead it before continuing.`);
      }
    }
  }
  return parts.join('\n\n');
}

function broadcastToSession(sessionId, data) {
  const watchers = sessionWatchers.get(sessionId);
  if (!watchers?.size) return;
  const msg = JSON.stringify(data);
  for (const w of watchers) {
    if (w.readyState === 1) {
      try { w.send(msg); } catch { watchers.delete(w); }
    } else if (w.readyState > 1) {
      watchers.delete(w); // CLOSING/CLOSED — won't recover
    }
  }
  if (!watchers.size) sessionWatchers.delete(sessionId);
}

// Same fan-out, minus one socket. Used by the plain-chat path, where the originating
// socket is served by its own WsProxy (which buffers while the browser is away) and
// would otherwise receive the frame twice — double-firing _bgNotify and loadHist.
function broadcastToSessionExcept(sessionId, exceptWs, data) {
  const watchers = sessionWatchers.get(sessionId);
  if (!watchers?.size) return;
  const msg = JSON.stringify(data);
  for (const w of watchers) {
    if (w === exceptWs) continue;
    if (w.readyState === 1) {
      try { w.send(msg); } catch { watchers.delete(w); }
    } else if (w.readyState > 1) {
      watchers.delete(w);
    }
  }
  if (!watchers.size) sessionWatchers.delete(sessionId);
}

// ─── Activity panel: tell ALL connected clients the live/scheduled state changed.
// Debounced (~400ms) + lightweight signal only — clients re-fetch /api/activity and
// diff-render just the Activity section. Clients also reconciliation-poll as a
// backstop, so a missed signal self-heals.
let _activityDirtyTimer = null;
function markActivityDirty() {
  if (_activityDirtyTimer) return;
  _activityDirtyTimer = setTimeout(() => {
    _activityDirtyTimer = null;
    const msg = JSON.stringify({ type: 'activity_dirty' });
    for (const w of wss.clients) {
      if (w.readyState === 1) { try { w.send(msg); } catch {} }
    }
  }, 400);
}

// ─── Kanban Task Queue Worker ─────────────────────────────────────────────
const MAX_TASK_WORKERS = Math.max(1, parseInt(process.env.MAX_TASK_WORKERS || '5', 10));
// `taskRunning` is the authoritative count for the MAX_TASK_WORKERS cap: startTask()
// adds an id synchronously on entry and its finally removes it, so the set is exactly
// "task subprocesses this process has alive". The DB cannot answer that question — a
// `session_id IS NULL` count vanished as soon as startTask() assigned a session (the
// cap reset each tick → unbounded parallel `claude`), and an `in_progress` count also
// includes rows stranded by a crashed worker.
const taskRunning = new Set();        // task IDs currently executing
const runningTaskAborts = new Map();  // taskId → AbortController
const stoppingTasks = new Set();      // task IDs being manually stopped (onDone must not overwrite status)
const activeDelegations = new Map();  // delegationId -> { id, agentId, mode, workdir, delegationDir, startedAt, watcher, taskId }
// task IDs started via the independent-worker path. Not a cap counter — the cap is
// global (see processQueue) — this only tells /api/running-sessions whether a task row
// still has a worker behind it.
const independentRunning = new Set();
// Tasks already reported as waiting on a BOARD dependency — see the depends_on gate
// in processQueue. The gate runs on every tick; without this the same task would warn
// on every pass for as long as it stays parked.
//
// It is rebuilt from the queue on EVERY pass rather than deleted from at each exit.
// Clearing it at the deletion sites instead would mean finding all of them — cancel,
// cascade-cancel, task delete, session delete, chain delete, a PUT that rewrites
// depends_on — and each one missed is both a leaked id AND a suppressed warning, because
// a task that returns to the blocked state would find its own id already latched. The
// queue is the single place that knows which tasks are blocked RIGHT NOW, so the pass
// that decides that is the pass that owns the set.
const blockedOnBoardWarned = new Set();

async function startTask(task) {
  if (taskRunning.has(task.id)) return;
  taskRunning.add(task.id);
  markActivityDirty();
  console.log(`[taskWorker] starting "${task.title}" (${task.id})`);
  let _retryBackoffMs = 0; // Set by auto-retry logic, used by finally for processQueue delay
  let sessionId = task.session_id;
  let _taskStartedAt = Date.now();
  try {
    // Create session + link task + mark in_progress — all atomic
    db.transaction(() => {
      if (!sessionId) {
        sessionId = genId();
        stmts.createSession.run(sessionId, task.title.substring(0, 200), '[]', '[]', task.mode || 'auto', task.agent_mode || 'single', task.model || 'sonnet', task.workdir || null);
        // This session is a SIDECAR of the task: it runs in the worktree the task was
        // already given at creation time, so it inherits the metadata rather than
        // minting a second tree. Copying `workdir` alone left git_root/git_branch NULL,
        // which reads as "not isolated" to every consumer — the git chip, the
        // status/commit/merge endpoints and the delete path all key off git_root.
        if (task.git_root && task.workdir) {
          try { stmts.setSessionGit.run(task.workdir, task.git_root, task.git_branch, sessionId); } catch {}
        }
        stmts.setTaskSession.run(sessionId, task.id);
      }
      stmts.setTaskInProgress.run(task.id);
    })();
    // Before the agent looks at the tree: a dependent task's worktree predates its dependency's merge.
    syncDependentWorktree(task);
    // Build prompt
    const parts = [task.title];
    if (task.description?.trim()) parts.push(task.description.trim());
    if (task.notes?.trim()) parts.push(`---\nУточнення:\n${task.notes.trim()}`);
    // Write attachment files to workspace so Claude Code can read them
    if (task.attachments) {
      try {
        const atts = JSON.parse(task.attachments);
        if (Array.isArray(atts) && atts.length) {
          const attDir = path.join(task.workdir || WORKDIR, '.kanban-attachments', task.id);
          fs.mkdirSync(attDir, { recursive: true });
          const names = [];
          for (const att of atts) {
            if (att.base64 && att.name) {
              // Sanitize filename: strip directory traversal, keep only the base name
              const safeName = path.basename(att.name);
              if (!safeName) continue;
              fs.writeFileSync(path.join(attDir, safeName), Buffer.from(att.base64, 'base64'));
              names.push(safeName);
            }
          }
          if (names.length) {
            parts.push(`---\nAttached files (in .kanban-attachments/${task.id}/):\n${names.map(n => `- ${n}`).join('\n')}`);
          }
        }
      } catch (e) { console.error('[taskWorker] attachments write error:', e); }
    }
    // Chain task: add dependency context as safety net (primary context via --resume)
    if (task.depends_on) {
      try {
        const deps = JSON.parse(task.depends_on);
        const depNames = deps.map(depId => { const dep = stmts.getTask.get(depId); return dep ? dep.title : null; }).filter(Boolean);
        if (depNames.length) {
          parts.push(`---\nPrevious tasks completed: ${depNames.join(', ')}\nTheir results are in your session context via --resume.`);
        }
      } catch {}
    }
    // Parent context: if this task was created by another task via MCP, include the curated context
    if (task.context) {
      let contextStr = task.context;
      try { const parsed = JSON.parse(task.context); contextStr = typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2); } catch {}
      parts.push(`---\nContext from parent task:\n${contextStr}`);
    }
    // A bot-owned task runs AS that bot: its system prompt defines who is working,
    // and the roster lets it hand work on. Falls back to an ordinary task run if the
    // bot was deleted — the handle stays reserved, so history still reads correctly.
    let taskBot = null;
    if (task.bot_id) {
      try {
        taskBot = stmts.getBot.get(task.bot_id) || null;
        if (!taskBot) log.warn('task bot not found — running without it', { taskId: task.id, botId: task.bot_id });
      } catch {}
    }
    // Task manager instruction: inform Claude about available task management tools
    parts.push(TASK_MANAGER_INSTRUCTION);
    // BACKGROUND_TASK_INSTRUCTION rides the task prompt, not taskBotSp, because that
    // system prompt is `undefined` for a task with no bot AND is dropped by
    // claude-cli.js:252 whenever the task resumes an existing session. The prompt is
    // the only channel that reaches every task — which is also why the verification
    // suffix lives here. Unattended is where a stranded background job hurts most:
    // nobody is reading that chat.
    const prompt = parts.join('\n\n') + BACKGROUND_TASK_INSTRUCTION + TASK_VERIFICATION_SUFFIX;
    _taskStartedAt = Date.now(); // reset to accurate time after prompt building
    // Check if this is a restart: only skip saving if the LAST user message
    // has the exact same prompt (crash recovery). Previously checked for ANY
    // user message which broke when a new task reused an existing session.
    const lastUserMsg = db.prepare(`SELECT id, content FROM messages WHERE session_id=? AND role='user' ORDER BY id DESC LIMIT 1`).get(sessionId);
    const isRetry = lastUserMsg && lastUserMsg.content === prompt;
    if (!isRetry) {
      // New task or different prompt — save user message
      try { stmts.addMsg.run(sessionId, 'user', 'text', prompt, null, null, null, null); }
      catch (e) { log.error('startTask addMsg failed', { sessionId, promptLen: prompt.length, err: e.message, stack: e.stack }); throw e; }
    } else {
      // Restart after crash with same prompt — increment retry counter, don't duplicate
      try { stmts.incrementRetry.run(sessionId); } catch (e) { log.error('startTask incrementRetry failed', { err: e.message }); }
    }
    // Resume existing claude session if any
    const session = stmts.getSession.get(sessionId);
    const claudeSessionId = sanitizeSessionId(session?.claude_session_id) || null;
    // Remote SSH projects are not supported by the TASK runner. runSshSingle() is wired
    // into the chat and Telegram paths only; there is no SSH branch here, so this line
    // would spawn the LOCAL cli with a path that exists on another machine. On Windows
    // Node resolves a POSIX-absolute cwd against the current drive and the agent starts
    // in C:\home\... (issue #53); on Linux/macOS it either fails obscurely or, worse,
    // runs against a same-named local directory. Refuse and say why.
    //
    // This is a missing capability, not a broken path: ClaudeSSH supports neither
    // mcpServers nor extraEnv/extraSettings, all of which this loop passes, and there
    // is no remote equivalent of worker_pid for orphan recovery.
    // A task on a REMOTE project runs on that host, exactly as a chat on it does.
    // Before this, runSshSingle() was reachable from the chat and Telegram paths only,
    // so a remote task fell through to the local CLI with a workdir that lives on
    // another machine — on Windows, Node resolves a POSIX-absolute cwd against the
    // current drive and the agent started in C:\home\... (issue #53).
    //
    // ClaudeSSH exposes the same send()/onText/onResult/onDone surface as ClaudeCLI,
    // so the loop below is unchanged. Three things do NOT cross the wire, and each
    // degrades rather than breaks:
    //   * mcpServers — the remote `claude` uses whatever MCP config it has of its own;
    //   * the interrupt hook — its callback is 127.0.0.1, unreachable from the remote
    //     host, so a mid-run clarification is delivered after the turn instead of
    //     during it. The SSH chat path has always had this same limitation.
    //   * worker_pid — there is no local process to record, so restart-recovery
    //     cannot kill an orphan; the abort controller still stops it in-process.
    const _taskRemote = findRemoteProject(task.workdir);
    const cli = _taskRemote
      ? new ClaudeSSH({
          host:       _taskRemote.remoteHost,
          workdir:    _taskRemote.workdir,
          sshKeyPath: _taskRemote.sshKeyPath || '',
          password:   decryptPassword(_taskRemote.password) || '',
          port:       _taskRemote.port || 22,
        })
      : new ClaudeCLI({ cwd: task.workdir || WORKDIR });
    if (_taskRemote) {
      log.info('task routed over SSH', { taskId: task.id, host: _taskRemote.remoteHost, workdir: _taskRemote.workdir });
      try { db.prepare(`UPDATE sessions SET remote_host=? WHERE id=?`).run(_taskRemote.remoteHost, sessionId); } catch {}
    }
    const taskAbort = new AbortController();
    runningTaskAborts.set(task.id, taskAbort);
    let fullText = '', newCid = claudeSessionId, hasError = false;
    taskBuffers.set(task.id, '');
    // Notify watchers — use task_retrying for restarts, task_started for first run
    // Include prompt so client can show user message bubble during live streaming
    if (isRetry) {
      const retryCount = session?.retry_count || 1;
      broadcastToSession(sessionId, { type: 'task_retrying', taskId: task.id, title: task.title, prompt, retryCount, tabId: sessionId });
    } else {
      broadcastToSession(sessionId, { type: 'task_started', taskId: task.id, title: task.title, prompt, tabId: sessionId });
    }
    // Auto-continue loop: keep resuming until agent completes or budget exhausted
    let taskContinueCount = 0;
    let taskOverloadRetryCount = 0;
    // #86 — set when a turn stopped on an authentication failure. Survives the loop so
    // the card is failed with a reason that names the cause instead of a generic stop.
    let taskAuthStop = null;
    let clarifyTurns = 0; // follow-up turns spent on undelivered clarifications — see MAX_CLARIFY_TURNS
    let currentTaskPrompt = prompt;
    let currentTaskCid = claudeSessionId;
    let lastTaskResult = null;
    let lastTaskTurnUsage = null; // usage of the most recent assistant turn → real ctx-window occupancy
    const effectiveTaskMaxTurns = task.max_turns || UNATTENDED_MAX_TURNS;

    // Build MCP config for task execution — user MCPs from config + internal task-manager
    const taskMcpServers = {};
    // Include user-configured MCPs from config.json (all enabled servers)
    try {
      const cfg = loadConfig();
      for (const [mid, m] of Object.entries(cfg.mcpServers || {})) {
        if (!m || m.enabled === false) continue;
        if (m.type === 'http' || m.type === 'sse' || m.url) {
          taskMcpServers[mid] = { type: m.type || 'http', url: m.url, ...(m.headers ? { headers: m.headers } : {}), ...(m.env ? { env: expandTildeInObj(m.env) } : {}) };
        } else if (m.command) {
          taskMcpServers[mid] = { command: m.command, args: m.args || [], env: expandTildeInObj(m.env || {}) };
        }
      }
    } catch {}
    // Always inject internal task-manager MCP
    // The pull channel too: with the tool absent the worker cannot check for messages
    // even if it wants to.
    taskMcpServers['_ccs_user_interrupt'] = {
      command: NODE_CMD,
      args: [helperPath('mcp-user-interrupt.js')],
      env: {
        INTERRUPT_SERVER_URL: `http://127.0.0.1:${PORT}`,
        INTERRUPT_SESSION_ID: sessionId,
        INTERRUPT_SECRET,
      },
    };
    taskMcpServers['_ccs_task_manager'] = {
      command: NODE_CMD,
      args: [helperPath('mcp-task-manager.js')],
      env: {
        TASK_MANAGER_SERVER_URL: `http://127.0.0.1:${PORT}`,
        TASK_MANAGER_TASK_ID: task.id,
        TASK_MANAGER_SESSION_ID: sessionId,
        TASK_MANAGER_SECRET: TASK_MANAGER_SECRET,
      },
    };

    // Engine selection: subscription tasks run via the persistent interactive
    // tmux Claude session (billed on Claude Max), one-shot, no auto-continue.
    const _taskEngine = (task.run_engine === 'subscription') ? 'subscription' : 'api';

    while (true) {
      lastTaskResult = null;
      hasError = false; // Reset per iteration — only the LAST iteration's error state matters for final status
      const _ftBefore = fullText.length; // baseline to isolate THIS iteration's output (overload detection)

      if (_taskEngine === 'subscription') {
        // One-shot: interactive Claude runs to end_turn naturally. The proxy only
        // broadcasts live frames to the session; persistence is mirrored from the
        // returned value below (same shape the chat path uses).
        const _proxy = { send: (str) => { try { broadcastToSession(sessionId, JSON.parse(str)); } catch {} } };
        const r = await runInteractiveSingle({
          prompt: currentTaskPrompt, systemPrompt: '', model: session?.model || task.model || 'sonnet',
          mode: task.mode || 'auto', ws: _proxy, sessionId, abortController: taskAbort,
          claudeSessionId: currentTaskCid, workdir: task.workdir || WORKDIR, mcpServers: taskMcpServers,
          // The same --name the api branch below passes: the engine launches the pane
          // with it and recognises it as the input box's label (claude-interactive.js).
          name: taskBot?.label || task.title,
          onPromptState: (f, m) => enginePrompts.track(sessionId, f, m),
          // Same gap the chat path had, and found while reviewing that fix: the api
          // engine below delivers clarifications through the check-interrupt hook, but
          // the subscription engine has no hooks. Without these three callbacks a
          // clarification sent to a running task was stored, badged "pending" in the UI,
          // and never handed to the agent. A failed paste is NOT marked delivered — it
          // comes back through requeueInterrupts and the block after the run turns it
          // into one more turn, because a one-shot path has no "next turn" of its own.
          drainInterrupts: () => {
            const msgs = pendingInterrupts.get(sessionId) || [];
            if (msgs.length) pendingInterrupts.delete(sessionId);
            return msgs;
          },
          markInterruptsDelivered: (msgs) => {
            for (const m of (msgs || [])) {
              if (m.dbId) { try { stmts.markInterruptDelivered.run(m.dbId); } catch {} }
              try { broadcastToSession(sessionId, { type: 'interrupt_delivered', interruptId: m.id, tabId: sessionId }); } catch {}
            }
          },
          requeueInterrupts: (msgs) => {
            if (!msgs?.length) return;
            if (!pendingInterrupts.has(sessionId)) pendingInterrupts.set(sessionId, []);
            pendingInterrupts.get(sessionId).unshift(...msgs);
          },
        });
        for (const ev of (r.toolEvents || [])) {
          // startTask's text is every iteration's r.fullText, appended — an engine event's offset
          // is relative to ITS run's text, so it is shifted by what was already there.
          addToolRow(sessionId, ev.name, ev.input, null, toolInput.textOffset(fullText.length, ev.textAt), ev);
        }
        if (r.fullText) {
          fullText += r.fullText;
          const _tb = (taskBuffers.get(task.id) || '') + r.fullText;
          taskBuffers.set(task.id, _tb.length > MAX_CHAT_BUFFER ? _tb.slice(-MAX_CHAT_BUFFER) : _tb);
        }
        if (r.cid) { newCid = r.cid; currentTaskCid = r.cid; try { stmts.updateClaudeId.run(r.cid, sessionId); } catch {} syncTranscriptCursor(sessionId, r.cid); }
        if (!r.completed) hasError = true;
        lastTaskResult = r.completed ? { subtype: 'success' } : { subtype: 'error' };

        // Whatever is still queued here could not be typed into the pane (paste budget
        // spent) or arrived between end_turn and this line. Breaking on it — which is
        // what this branch used to do — left it in pendingInterrupts with no next turn
        // to collect it, while the final `done` repainted its badge as a finished task.
        // Run it as one more turn instead: the loop is already here and currentTaskCid
        // resumes the same Claude session, so the clarification lands in the run it was
        // written for. MAX_CLARIFY_TURNS bounds it, because a pane that rejects every
        // paste would otherwise re-queue the same message forever.
        const leftover = pendingInterrupts.get(sessionId) || [];
        if (leftover.length) pendingInterrupts.delete(sessionId);
        if (leftover.length && !taskAbort.signal.aborted && clarifyTurns < MAX_CLARIFY_TURNS) {
          clarifyTurns++;
          currentTaskPrompt = interruptFollowUpPrompt(leftover);
          for (const m of leftover) {
            if (m.dbId) { try { stmts.markInterruptDelivered.run(m.dbId); } catch {} }
            try { broadcastToSession(sessionId, { type: 'interrupt_delivered', interruptId: m.id, tabId: sessionId }); } catch {}
          }
          // TTL, not immediate: the prompt hands the agent file PATHS, so the temp dir
          // has to outlive the turn that reads them.
          cleanupInterruptAttachments(leftover, INTERRUPT_FILE_TTL_MS);
          log.info(`[taskWorker] task ${task.id}: ${leftover.length} clarification(s) delivered as follow-up turn ${clarifyTurns}/${MAX_CLARIFY_TURNS}`);
          continue;
        }
        if (leftover.length) {
          // Budget spent or the task was stopped. Put it back rather than dropping it —
          // the next chat turn on this session drains the same map — but say so out
          // loud, because silence here is the original bug.
          if (!pendingInterrupts.has(sessionId)) pendingInterrupts.set(sessionId, []);
          pendingInterrupts.get(sessionId).unshift(...leftover);
          broadcastToSession(sessionId, {
            type: 'notification', level: 'warn', tabId: sessionId,
            title: 'Clarification not delivered',
            detail: `The task ended before ${leftover.length} message(s) could be handed to the agent. They will be sent with your next message in this chat.`,
          });
        }
        break; // one-shot: interactive runs to end_turn, no auto-continue
      }

      // Interrupt delivery, same as a chat turn. A running task ACCEPTS clarifications
      // — the interrupt handler explicitly checks activeTasks — but without these the
      // message was stored, never handed to the worker, and cleaned up at the end.
      const taskInterruptCmd = `"${NODE_CMD}" "${helperPath('hooks', 'check-interrupt.js')}"`;
      const taskInterruptSettings = {
        hooks: {
          PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: taskInterruptCmd, timeout: 3 }] }],
          Stop: [{ hooks: [{ type: 'command', command: taskInterruptCmd, timeout: 3 }] }],
        },
      };
      const taskInterruptEnv = {
        CCS_INTERRUPT_URL: `http://127.0.0.1:${PORT}`,
        CCS_INTERRUPT_SESSION: sessionId,
        CCS_INTERRUPT_SECRET: INTERRUPT_SECRET,
      };
      // The background rule is NOT appended here: this is undefined for a task with no
      // bot, and dropped entirely when the task resumes a session. It rides the task
      // prompt instead — see where `prompt` is built above.
      const taskBotSp = taskBot
        ? botsLogic.buildBotSystemPrompt(taskBot, stmts.listBots.all()) + USER_INTERRUPT_INSTRUCTION
        : undefined;
      const stream = cli.send({ prompt: currentTaskPrompt, sessionId: currentTaskCid,
        // The bot's own model wins over the task's: picking a bot is picking who does
        // the work, and its model is part of that choice.
        model: taskBot?.model || session?.model || task.model || 'sonnet',
        systemPrompt: taskBotSp,
        // A bot-owned task follows the project's conventions but not the user's
        // personal CLAUDE.md — same boundary as a bot answering in chat, or every
        // reply opens with the user's own activation preamble.
        ...(taskBot ? { settingSources: 'project,local' } : {}),
        maxTurns: effectiveTaskMaxTurns, mcpServers: taskMcpServers, abortController: taskAbort, name: taskBot?.label || task.title, effort: task.effort || null, extraEnv: taskInterruptEnv, extraSettings: taskInterruptSettings });
      // Save subprocess PID so startup recovery can kill orphans on restart
      if (stream.process?.pid) {
        db.prepare(`UPDATE tasks SET worker_pid=? WHERE id=?`).run(stream.process.pid, task.id);
      }
      const toolCalls = new Map();   // tool_use id -> { row, shown }: where an answer goes (9.0.0, T3)
      await new Promise(resolve => {
        stream
          .onText(t => {
            fullText += t;
            { const _tb = (taskBuffers.get(task.id) || '') + t; taskBuffers.set(task.id, _tb.length > MAX_CHAT_BUFFER ? _tb.slice(-MAX_CHAT_BUFFER) : _tb); }
            broadcastToSession(sessionId, { type: 'text', text: t, tabId: sessionId });
          })
          .onTool((name, inp, useId) => {
            const shown = !toolInput.isHiddenTool(name);
            noteToolCall(toolCalls, useId, addToolRow(sessionId, name, inp, null, fullText.length), shown);
            if (shown) {
              const _id = toolInput.cleanToolUseId(useId);
              broadcastToSession(sessionId, toolFrame(name, inp, { ...(_id ? { id: _id } : {}), tabId: sessionId }));
            }
          })
          .onToolResult(r => {
            const f = saveToolResult(sessionId, toolCalls, r, { tabId: sessionId });
            if (f) broadcastToSession(sessionId, f);
          })
          .onSessionId(sid => { newCid = sid; currentTaskCid = sid; try { stmts.updateClaudeId.run(sid, sessionId); } catch {} })
          .onResult(r => { lastTaskResult = r; })
          .onUsage(u => { if (u) lastTaskTurnUsage = u; })
          .onError(err => {
            hasError = true;
            console.error(`[taskWorker] task ${task.id} error:`, err);
            try { stmts.addMsg.run(sessionId, 'assistant', 'text', `❌ ${err.substring(0, 500)}`, null, null, null, null); } catch {}
            broadcastToSession(sessionId, { type: 'error', error: err.substring(0, 500), tabId: sessionId });
          })
          .onDone(sid => {
            if (sid) { newCid = sid; currentTaskCid = sid; }
            resolve();
          });
      });

      // 🌐 Transient server overload (HTTP 429/529) — short pause + retry, before the
      // success break and WITHOUT consuming the auto-continue budget. Same root cause as
      // the chat loop: the CLI reports the throttle as text/result, not stderr, so it can
      // ride along with subtype:'success'. Notice text avoids the trigger phrases so it
      // does not pollute the post-loop isRateLimited classifier (which scans fullText).
      {
        const _lastTurn = fullText.slice(_ftBefore);
        const _resultText = typeof lastTaskResult?.result === 'string' ? lastTaskResult.result : '';
        if (shouldRetryOverload({ texts: [_lastTurn, _resultText], subtype: lastTaskResult?.subtype, isError: lastTaskResult?.is_error }) &&
            !(taskAbort?.signal?.aborted || stoppingTasks.has(task.id))) {
          if (taskOverloadRetryCount < MAX_OVERLOAD_RETRIES) {
            taskOverloadRetryCount++;
            const _bMs = Math.min(OVERLOAD_BACKOFF_BASE_MS + (taskOverloadRetryCount - 1) * OVERLOAD_BACKOFF_STEP_MS, OVERLOAD_BACKOFF_MAX_MS);
            log.warn(`[taskWorker] task ${task.id}: server throttled, backing off ${Math.ceil(_bMs/1000)}s (${taskOverloadRetryCount}/${MAX_OVERLOAD_RETRIES})`);
            const _n = `\n⏳ Server busy (throttled) — pausing ~${Math.ceil(_bMs/1000)}s and retrying (${taskOverloadRetryCount}/${MAX_OVERLOAD_RETRIES})...\n`;
            fullText += _n;
            { const _tb = (taskBuffers.get(task.id) || '') + _n; taskBuffers.set(task.id, _tb.length > MAX_CHAT_BUFFER ? _tb.slice(-MAX_CHAT_BUFFER) : _tb); }
            broadcastToSession(sessionId, { type: 'text', text: _n, tabId: sessionId });
            await _sleepAbortable(_bMs, taskAbort?.signal);
            if (taskAbort?.signal?.aborted || stoppingTasks.has(task.id)) break;
            // If a session exists, switch to continuation so non-idempotent task work is not
            // re-executed; with no session yet, keep the original prompt so the retry re-sends it.
            if (currentTaskCid) {
              currentTaskPrompt = 'Continue where you left off. Complete the remaining work. When finished, run the MANDATORY POST-TASK VERIFICATION from your original instructions.';
            }
            continue; // retry; do not increment taskContinueCount
          }
          // Retries exhausted — fall through to normal handling (will be classified rate_limited).
        }
      }

      // 🔐 Authentication failure (#86) — never auto-continued. An expired OAuth session
      // needs a human, so the remaining budget would buy nothing but identical failures.
      {
        const _lastTurn = fullText.slice(_ftBefore);
        const _resultText = typeof lastTaskResult?.result === 'string' ? lastTaskResult.result : '';
        taskAuthStop = detectAuthError({ texts: [_lastTurn, _resultText], subtype: lastTaskResult?.subtype, isError: lastTaskResult?.is_error });
        if (taskAuthStop) {
          log.error('[taskWorker] auth failure', { taskId: task.id, kind: taskAuthStop.kind, message: taskAuthStop.message });
          const _n = authErrorNotice(taskAuthStop);
          fullText += _n;
          { const _tb = (taskBuffers.get(task.id) || '') + _n; taskBuffers.set(task.id, _tb.length > MAX_CHAT_BUFFER ? _tb.slice(-MAX_CHAT_BUFFER) : _tb); }
          broadcastToSession(sessionId, { type: 'text', text: _n, tabId: sessionId });
          break;
        }
      }

      // ✅ Success — agent finished naturally
      if (lastTaskResult?.subtype === 'success') break;
      // 💰 Budget limit — can't continue
      if (lastTaskResult?.subtype === 'error_max_budget_usd') break;
      // 🛑 User stopped or aborted
      if (taskAbort?.signal?.aborted || stoppingTasks.has(task.id)) break;
      // 🔄 Auto-continue budget exhausted
      if (taskContinueCount >= MAX_AUTO_CONTINUES) {
        console.log(`[taskWorker] task ${task.id}: auto-continue budget exhausted (${MAX_AUTO_CONTINUES})`);
        break;
      }

      // 🔄 Auto-continue — agent stopped but didn't finish
      taskContinueCount++;
      console.log(`[taskWorker] task ${task.id}: auto-continuing (${taskContinueCount}/${MAX_AUTO_CONTINUES}), reason: ${lastTaskResult?.subtype || 'unknown'}`);
      const notice = `\n⏳ Auto-continuing (${taskContinueCount}/${MAX_AUTO_CONTINUES})...\n`;
      fullText += notice;
      { const _tb = (taskBuffers.get(task.id) || '') + notice; taskBuffers.set(task.id, _tb.length > MAX_CHAT_BUFFER ? _tb.slice(-MAX_CHAT_BUFFER) : _tb); }
      broadcastToSession(sessionId, { type: 'text', text: notice, tabId: sessionId });
      currentTaskPrompt = 'Continue where you left off. Complete the remaining work. When finished, run the MANDATORY POST-TASK VERIFICATION from your original instructions.';
    }

    // After loop: persist text and determine task status
    try {
      if (newCid) { try { stmts.updateClaudeId.run(newCid, sessionId); } catch (e) { log.error('taskWorker updateClaudeId failed', { cid: String(newCid).substring(0,50), sessionId, err: e.message, stack: e.stack }); } }
      if (fullText) { try { stmts.addMsg.run(sessionId, 'assistant', 'text', fullText, null, null, null, null); } catch (e) { log.error('taskWorker addMsg(assistant) failed', { sessionId, textLen: fullText.length, err: e.message, stack: e.stack }); } }
      const wasStopped = stoppingTasks.has(task.id);
      stoppingTasks.delete(task.id);
      if (!wasStopped) {
        // ⏸ #27 — an account quota banner ("You've hit your session limit · resets 11pm
        // (Europe/Paris)") ends the turn with subtype:'success', so the old
        // `subtype === 'success'` check marked an interrupted task Done. taskStatusForStop()
        // in rate-limit-utils.js owns that decision now. Only the TAIL of the run is scanned:
        // the banner is the last thing the CLI emits, whereas an agent that merely *discusses*
        // rate limits does so mid-run.
        const _resultText = typeof lastTaskResult?.result === 'string' ? lastTaskResult.result : '';
        const _stopTexts = [fullText.slice(-USAGE_LIMIT_TAIL_CHARS), _resultText];
        const _stopStatus = taskStatusForStop({ texts: _stopTexts, subtype: lastTaskResult?.subtype, isError: hasError });
        const _pausesSoFar = task.usage_limit_pauses || 0;
        const usageLimit = (_stopStatus === 'paused' && _pausesSoFar < MAX_USAGE_LIMIT_PAUSES)
          ? detectUsageLimit({ texts: _stopTexts })
          : null;
        // Pause budget spent: stop re-queuing, fail with a reason that names the cause.
        const usageLimitExhausted = _stopStatus === 'paused' && !usageLimit;
        const isSuccess = _stopStatus === 'done';
        const isRateLimited = isTransientOverload(fullText)
          || (hasError && (fullText.includes('rate_limit') || fullText.includes('overloaded') || fullText.includes('Too many')));
        const MAX_CHAIN_RETRIES = 2;

        if (usageLimit) {
          // Re-queue instead of completing: getTodoTasks() skips a todo row until its
          // scheduled_at passes, and processQueue() (15s tick) starts it right after — the
          // same machinery recurring tasks use. session_id is kept, so the run resumes the
          // same Claude session via --resume.
          const _nowSec = Math.floor(Date.now() / 1000);
          const resumeAt = (usageLimit.resetAt && usageLimit.resetAt > _nowSec)
            ? usageLimit.resetAt
            : _nowSec + USAGE_LIMIT_FALLBACK_WAIT_S;
          // Format: "usage_limit:<unix> <banner>" — public/kanban.html parses the prefix.
          const reason = `usage_limit:${resumeAt} ${usageLimit.message || ''}`.trim().substring(0, 300);
          db.prepare(`UPDATE tasks SET status='todo', scheduled_at=?, failure_reason=?, usage_limit_pauses=COALESCE(usage_limit_pauses,0)+1, worker_pid=NULL, updated_at=datetime('now') WHERE id=?`)
            .run(resumeAt, reason, task.id);
          log.warn(`[taskWorker] task ${task.id}: usage limit — paused, resuming ${new Date(resumeAt * 1000).toISOString()} (${_pausesSoFar + 1}/${MAX_USAGE_LIMIT_PAUSES})`);
          if (task.source_session_id) {
            const _ctx = getNotificationContext(task.source_session_id);
            broadcastToSession(task.source_session_id, {
              type: 'notification', level: 'warn',
              title: `Paused: "${task.title}"`,
              detail: `Usage limit. Resuming ${new Date(resumeAt * 1000).toLocaleString()}.`,
              tabId: task.source_session_id,
              chainTaskId: task.id, chainStatus: 'paused',
              sessionTitle: _ctx.sessionTitle, projectName: _ctx.projectName,
            });
          }
        } else if (isSuccess) {
          // ✅ Success — recurring standalone tasks re-arm directly (skip intermediate 'done')
          const reArmed = (task.recurrence && !task.chain_id) ? scheduleNextRun(task) : false;
          if (!reArmed) {
            // Autonomous tasks auto-merge into the project's default branch the
            // moment they would be marked done (actor-differentiated merge
            // policy — interactive sessions never auto-merge). A conflict must
            // not retry silently: it lands on the existing 'cancelled' terminal
            // state (same convention the usage-limit-exhausted/rate-limited
            // branches below already use) with git_conflict set so the branch
            // status chip can show 'purple' and failure_reason naming the cause.
            let _mergeConflict = false;
            // A CHAIN MEMBER NEVER MERGES ON ITS OWN. Members share one tree and one
            // branch; merging after member N and removing that tree would leave member
            // N+1 starting in a directory that is gone. The chain merges once, in the
            // allDone block below. Independent tasks are unaffected — they own their
            // tree and merge when they finish, exactly as before.
            //   Belt and braces: members are not given git_root/git_branch either, so
            // this condition is already false for them. The explicit test is here so
            // that granting a member those columns later cannot silently re-enable a
            // mid-chain merge.
            if (!task.chain_id && task.git_root && task.git_branch) {
              try {
                // Auto-commit any edits the task left uncommitted before merging.
                // mergeBranch() only merges already-committed history, and nothing
                // forces the claude subprocess to `git commit` as its last action —
                // without this, an ordinary task run would have its own edits
                // silently destroyed by the removeWorktree() below. Only commit if
                // the worktree is still actually on the task's own branch — a stray
                // `git checkout` inside the task (or a detached HEAD, which reports
                // '' from `branch --show-current`) would otherwise commit real work
                // onto the wrong ref, or silently no-op into limbo.
                const _defaultBranch = WM.getDefaultBranch(task.git_root);
                if (task.workdir) {
                  const _wtStatus = WM.getStatus({ worktreeDir: task.workdir, defaultBranch: _defaultBranch });
                  if (_wtStatus.branch === task.git_branch) {
                    WM.commitAll({ worktreeDir: task.workdir, message: `Auto-commit: task ${task.id} completion` });
                  } else {
                    log.warn('[taskWorker] worktree not on expected branch, skipping auto-commit', { taskId: task.id, expected: task.git_branch, actual: _wtStatus.branch });
                  }
                }
                const _merge = await WM.mergeBranch({ projectDir: task.git_root, defaultBranch: _defaultBranch, branch: task.git_branch });
                _mergeConflict = !_merge.ok;
              } catch (e) {
                log.error('[taskWorker] auto-merge failed', { taskId: task.id, err: e.message });
                _mergeConflict = true;
              }
            }
            if (_mergeConflict) {
              stmts.setTaskGitConflict.run(1, task.id);
              db.prepare(`UPDATE tasks SET status='cancelled', failure_reason='merge_conflict', worker_pid=NULL, updated_at=datetime('now') WHERE id=?`)
                .run(task.id);
              log.warn(`[taskWorker] task ${task.id}: merge conflict — cancelled instead of done, not retried`);
            } else {
              stmts.setTaskGitConflict.run(0, task.id);
              db.prepare(`UPDATE tasks SET status='done', failure_reason=NULL, usage_limit_pauses=0, worker_pid=NULL, updated_at=datetime('now') WHERE id=?`)
                .run(task.id);
              // Merged cleanly — the branch's commits now live on the default branch,
              // so the worktree/branch pair is safe to remove. On conflict, leave both
              // in place: removeWorktree also deletes the branch, which would strand
              // the unmerged commits with no ref pointing at them.
              if (task.git_root && task.workdir && task.git_branch) {
                // The task's own session runs in THIS tree (startTask copies the task's
                // workdir onto its sidecar), and a compact of that session shares it too.
                // Merging is done, but the conversation is not: removing here left the
                // next turn of a live chat in a cwd that no longer exists, silently,
                // because force:true reports nothing.
                if (task.chain_id) {
                  // Never mid-chain: the tree belongs to the chain, and its later
                  // members are still going to run in it. The merge above is already
                  // gated on !task.chain_id; the removal needs the same gate, or a
                  // member that somehow acquired git columns takes the tree with it.
                  log.info('worktree kept — a chain member finished, the chain has not', { taskId: task.id, chainId: task.chain_id });
                } else if (_worktreeStillInUse(task.workdir, { exceptTask: task.id })) {
                  log.info('worktree kept after auto-merge — a session still runs in it', { taskId: task.id, workdir: task.workdir });
                } else
                try { WM.removeWorktree({ projectDir: task.git_root, worktreeDir: task.workdir, branch: task.git_branch, force: true }); } catch (e) { log.warn('removeWorktree failed after task auto-merge', { taskId: task.id, err: e.message }); }
              }
            }
          }
          db.prepare(`UPDATE sessions SET retry_count=0 WHERE id=?`).run(sessionId);
          log.info(`[taskWorker] task ${task.id}: ${reArmed ? 're-armed' : 'done'}`);
          // 🔗 Chain completion: check if all tasks in a manual chain are done
          if (task.chain_id) {
            try {
              const chain = stmts.getChain.get(task.chain_id);
              if (chain) {
                const allChainTasks = stmts.getChainTasksList.all(task.chain_id);
                const allDone = allChainTasks.every(ct => ct.status === 'done');
                if (allDone) {
                  db.prepare(`UPDATE task_chains SET updated_at=datetime('now') WHERE id=?`).run(task.chain_id);
                  log.info(`[taskWorker] chain ${task.chain_id} completed: all ${allChainTasks.length} tasks done`);
                  // THE CHAIN MERGES HERE, ONCE — the counterpart of the `!task.chain_id`
                  // gate on the per-task merge above. Every member worked in this one
                  // tree on this one branch, and the whole of it lands in the project's
                  // default branch now that the last member is done. A conflict is
                  // recorded rather than retried: the members are already done, and
                  // re-running them is not a resolution.
                  // Did this cycle's work actually reach the default branch? Only then
                  // may a recurring chain re-arm — re-arming over a conflict abandons a
                  // branch whose commits are real work, and the next cycle would start
                  // from a default that does not contain it.
                  let _chainLanded = !(chain.git_root && chain.git_branch && chain.workdir);
                  if (chain.git_root && chain.git_branch && chain.workdir) {
                    try {
                      const _dflt = WM.getDefaultBranch(chain.git_root);
                      // Commit first, or work a member left uncommitted is destroyed by
                      // the removal below — mergeBranch only merges committed history.
                      // A SWALLOWED failure here is data loss on the happy path: the
                      // merge would carry only what was already committed, the removal
                      // below would delete the rest, and force:true reports nothing.
                      // If the commit cannot be made, stop. A kept tree is recoverable.
                      let _committed = true;
                      try { WM.commitAll({ worktreeDir: chain.workdir, message: `chain: ${chain.title || task.chain_id}` }); }
                      catch (e) { _committed = false; log.error('chain commit failed — not merging, not removing', { chainId: task.chain_id, err: e?.message }); }
                      const _m = _committed
                        ? await WM.mergeBranch({ projectDir: chain.git_root, defaultBranch: _dflt, branch: chain.git_branch })
                        : { ok: false };
                      _chainLanded = !!_m.ok;
                      if (!_m.ok) {
                        // Distinguish the two: a real conflict, versus a merge that was
                        // never attempted because the commit failed. Reporting both as
                        // "conflict" sends the reader looking for a conflict that is not
                        // there.
                        log.warn(_committed ? 'chain auto-merge conflict' : 'chain not merged — commit failed',
                          { chainId: task.chain_id, branch: chain.git_branch });
                      } else if (_chainWorktreeStillInUse(chain, allChainTasks)) {
                        // The chain's own session lives in this tree, so it is normally
                        // kept. The refcount decides that, not this code.
                        log.info('chain worktree kept after merge — still in use', { chainId: task.chain_id, workdir: chain.workdir });
                      } else {
                        try { WM.removeWorktree({ projectDir: chain.git_root, worktreeDir: chain.workdir, branch: chain.git_branch, force: true }); } catch (e) { log.warn('removeWorktree failed after chain merge', { chainId: task.chain_id, err: e.message }); }
                      }
                    } catch (e) { log.error('chain auto-merge failed', { chainId: task.chain_id, error: e.message }); }
                  }
                  if (chain.recurrence && _chainLanded) {
                    scheduleNextChainRun(chain, allChainTasks);
                  } else if (chain.recurrence) {
                    log.warn('chain recurrence NOT re-armed — this cycle did not merge', { chainId: task.chain_id, branch: chain.git_branch });
                  }
                } else {
                  db.prepare(`UPDATE task_chains SET updated_at=datetime('now') WHERE id=?`).run(task.chain_id);
                }
              }
            } catch (e) { log.error('Chain completion check failed', { chainId: task.chain_id, error: e.message }); }
          }
          // Notify Telegram about completed task
          if (telegramBot && telegramBot.isRunning()) {
            telegramBot.notifyTaskComplete({
              sessionId,
              title: task.title || 'Task',
              status: 'done',
              duration: Date.now() - _taskStartedAt,
              botId: task.bot_id || null,
            }).catch(() => {});
          }
        } else if (task.chain_id && !usageLimitExhausted && !taskAuthStop && (task.task_retry_count || 0) < MAX_CHAIN_RETRIES) {
          // 🔄 Auto-retry for chain tasks — don't give up on first failure
          const reason = isRateLimited ? 'rate_limited' : 'agent_incomplete';
          _retryBackoffMs = isRateLimited ? Math.min(60000 * ((task.task_retry_count || 0) + 1), 300000) : 3000;
          db.prepare(`UPDATE tasks SET status='todo', failure_reason=?, task_retry_count=COALESCE(task_retry_count,0)+1, worker_pid=NULL, updated_at=datetime('now') WHERE id=?`)
            .run(reason, task.id);
          log.warn(`[taskWorker] task ${task.id}: chain retry ${(task.task_retry_count||0)+1}/${MAX_CHAIN_RETRIES}, reason: ${reason}, backoff: ${_retryBackoffMs}ms`);
          if (task.source_session_id) {
            const _ctx = getNotificationContext(task.source_session_id);
            broadcastToSession(task.source_session_id, {
              type: 'notification', level: 'warn',
              title: `Retrying: "${task.title}"`,
              detail: `Attempt ${(task.task_retry_count||0)+2}/${MAX_CHAIN_RETRIES+1}${isRateLimited ? '. Rate limited, backing off.' : ''}`,
              tabId: task.source_session_id,
              chainTaskId: task.id, chainStatus: 'retry',
              sessionTitle: _ctx.sessionTitle, projectName: _ctx.projectName,
            });
          }
        } else {
          // ❌ Failed — retries exhausted or not a chain task
          // #86: an auth stop is reported as itself. It is neither "incomplete work" nor
          // a rate limit, and naming it is the whole point — the card is the only place a
          // user sees WHY unattended work stopped. Format "auth_error:<kind> <line>"
          // mirrors the parseable "usage_limit:<unix> …" prefix above.
          const reason = taskAuthStop
            ? `auth_error:${taskAuthStop.kind} ${taskAuthStop.message || ''}`.trim().substring(0, 300)
            : usageLimitExhausted ? 'usage_limit_exhausted' : isRateLimited ? 'rate_limited' : 'agent_incomplete';
          db.prepare(`UPDATE tasks SET status='cancelled', failure_reason=?, worker_pid=NULL, updated_at=datetime('now') WHERE id=?`)
            .run(reason, task.id);
          log.error(`[taskWorker] task ${task.id}: cancelled (${reason}, subtype: ${lastTaskResult?.subtype || 'unknown'})`);
          // Notify source chat about the failed task
          if (task.source_session_id) {
            const _ctx = getNotificationContext(task.source_session_id);
            broadcastToSession(task.source_session_id, {
              type: 'notification', level: 'error',
              title: `Task failed: "${task.title}"`,
              detail: task.chain_id ? `Retries exhausted (${reason}). Dependent tasks will be cancelled.` : reason,
              tabId: task.source_session_id,
              chainTaskId: task.id, chainStatus: 'cancelled',
              sessionTitle: _ctx.sessionTitle, projectName: _ctx.projectName,
            });
          }
          // Notify Telegram about failed task
          if (telegramBot && telegramBot.isRunning()) {
            telegramBot.notifyTaskComplete({
              sessionId,
              title: task.title || 'Task',
              status: 'error',
              duration: Date.now() - _taskStartedAt,
              error: reason,
              botId: task.bot_id || null,
            }).catch(() => {});
          }
          // Cascade cancel of dependents happens in next processQueue() run
          // 🔄 Recurring tasks: schedule next run even after failure (fresh session)
          scheduleNextRun(task);
        }
      } else {
        // User manually stopped — mark as user_cancelled, cascade will follow
        db.prepare(`UPDATE tasks SET status='cancelled', failure_reason='user_cancelled', worker_pid=NULL, updated_at=datetime('now') WHERE id=?`)
          .run(task.id);
        log.info(`[taskWorker] task ${task.id}: stopped by user`);
        // 🔄 Recurring tasks: stopping one run should not kill the entire schedule
        scheduleNextRun(task);
      }
    } catch (e) {
      console.error(`[taskWorker] task ${task.id} onDone DB error:`, e);
    }
    const _taskModelInfo = lastTaskResult?.modelUsage ? Object.values(lastTaskResult.modelUsage)[0] : null;
    const _taskMeta = lastTaskResult ? { cost: lastTaskResult.total_cost_usd, usage: lastTaskResult.usage, lastTurnUsage: lastTaskTurnUsage, numTurns: lastTaskResult.num_turns, durationMs: lastTaskResult.duration_ms, contextWindow: _taskModelInfo?.contextWindow || 0 } : null;
    broadcastToSession(sessionId, { type: 'done', tabId: sessionId, taskId: task.id, duration: Date.now() - _taskStartedAt, ...(_taskMeta ? { resultMeta: _taskMeta } : {}) });
  } catch (err) {
    log.error(`[taskWorker] task ${task.id} exception`, { message: err.message, name: err.name, stack: err.stack });
    try {
      // Exception: auto-retry for chain tasks, cancel for non-chain
      const failureMsg = `${err.name}: ${err.message}`;
      if (task.chain_id && (task.task_retry_count || 0) < 2) {
        db.prepare(`UPDATE tasks SET status='todo', failure_reason=?, task_retry_count=COALESCE(task_retry_count,0)+1, worker_pid=NULL, updated_at=datetime('now') WHERE id=?`).run(failureMsg, task.id);
        _retryBackoffMs = 5000;
        log.warn(`[taskWorker] task ${task.id}: exception → auto-retry`);
      } else {
        db.prepare(`UPDATE tasks SET status='cancelled', failure_reason=?, worker_pid=NULL, updated_at=datetime('now') WHERE id=?`).run(failureMsg, task.id);
        // 🔄 Recurring tasks: schedule next run even after exception (fresh session)
        scheduleNextRun(task);
      }
    } catch {}
    // Send done so the client doesn't wait forever for an event that will never arrive.
    if (sessionId) broadcastToSession(sessionId, { type: 'done', tabId: sessionId, taskId: task.id, duration: Date.now() - _taskStartedAt });
  } finally {
    taskBuffers.delete(task.id);
    taskRunning.delete(task.id);
    independentRunning.delete(task.id);
    markActivityDirty();
    runningTaskAborts.delete(task.id);
    setTimeout(processQueue, _retryBackoffMs || 500);
  }
}

// ─── Recurring task scheduler ────────────────────────────────────────────────
// Recurrence token grammar (stored verbatim in the `recurrence` TEXT column):
//   every:N:unit    unit ∈ hour|day|week|month, N≥1  — fixed interval
//   times:N:month   N≥1                              — N runs per calendar month
//   hourly|daily|weekly|monthly                      — legacy aliases (= every:1:<unit>)
// Returns the next run (unix secs), or null when the token is unrecognised so the
// caller can end the series instead of spinning the catch-up loop.
//
// Design notes:
// • Local wall-clock arithmetic is intentional — a "daily" task fires at the same
//   local time the user picked, even across DST. (Trade-off: a DST shift can move an
//   hourly run by ±1h on the transition day. Acceptable for a personal scheduler.)
// • Sub-hour intervals are deliberately NOT exposed, so the catch-up loop in
//   scheduleNextRun stays bounded (guard 10000 ≈ 416 days of hourly catch-up).
// • "times:N:month" uses a rubber-band step (days-in-current-month / N): ~N runs per
//   calendar month, phase-relative to the anchor, with no fixed-date pinning.
const RECUR_ALIASES = { hourly: 'every:1:hour', daily: 'every:1:day', weekly: 'every:1:week', monthly: 'every:1:month' };
function calcNextRun(scheduled_at, recurrence) {
  const token = RECUR_ALIASES[recurrence] || recurrence;
  const d = new Date(scheduled_at * 1000);
  let m;
  if ((m = /^every:(\d+):(hour|day|week|month)$/.exec(token))) {
    const n = parseInt(m[1], 10);
    if (!n) return null;
    if (m[2] === 'hour')  d.setHours(d.getHours() + n);
    if (m[2] === 'day')   d.setDate(d.getDate() + n);
    if (m[2] === 'week')  d.setDate(d.getDate() + 7 * n);
    if (m[2] === 'month') d.setMonth(d.getMonth() + n);
    return Math.floor(d.getTime() / 1000);
  }
  if ((m = /^times:(\d+):month$/.exec(token))) {
    const n = parseInt(m[1], 10);
    if (!n) return null;
    const daysInMonth = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    return scheduled_at + Math.floor((daysInMonth * 86400) / n);
  }
  return null; // unknown recurrence — caller ends the series
}

// Returns true if task was re-armed, false if series ended or skipped.
function scheduleNextRun(task) {
  if (!task.recurrence) return false;
  const now = Math.floor(Date.now() / 1000);
  // If no scheduled_at (recurring without fixed date), calculate next from now
  const baseTime = task.scheduled_at || now;
  let next = calcNextRun(baseTime, task.recurrence);
  if (next == null) { log.warn(`[schedule] Unrecognised recurrence "${task.recurrence}" for "${task.title}", ending series`); return false; }
  let guard = 0;
  while (next != null && next <= now && guard < 10000) { next = calcNextRun(next, task.recurrence); guard++; }
  if (next == null || guard >= 10000) { log.warn(`[schedule] Could not compute next run for "${task.title}", skipping`); return false; }
  // Respect end date
  if (task.recurrence_end_at && next > task.recurrence_end_at) {
    log.info(`[schedule] Recurrence series ended for "${task.title}"`);
    return false;
  }
  // Re-arm: reset same task to 'todo' with next scheduled_at (no cloning)
  db.prepare(`UPDATE tasks SET status='todo', scheduled_at=?, session_id=NULL, failure_reason=NULL, worker_pid=NULL, updated_at=datetime('now') WHERE id=?`)
    .run(next, task.id);
  log.info(`[schedule] Re-armed: "${task.title}" → ${new Date(next * 1000).toISOString()}`);
  return true;
}

// Re-arm entire chain + tasks for recurring chain execution
function scheduleNextChainRun(chain, oldTasks) {
  if (!chain.recurrence) return;
  const now = Math.floor(Date.now() / 1000);
  const baseTime = chain.scheduled_at || now;
  let next = calcNextRun(baseTime, chain.recurrence);
  if (next == null) { log.warn(`[schedule] Unrecognised chain recurrence "${chain.recurrence}": "${chain.title}", ending series`); return; }
  let guard = 0;
  while (next != null && next <= now && guard < 10000) { next = calcNextRun(next, chain.recurrence); guard++; }
  if (next == null || guard >= 10000) { log.warn(`[schedule] Could not compute next chain run: "${chain.title}"`); return; }
  if (chain.recurrence_end_at && next > chain.recurrence_end_at) {
    log.info(`[schedule] Chain recurrence ended: "${chain.title}"`); return;
  }
  const newSessionId = genId();
  // A NEW worktree for the next cycle. The previous one was merged and removed when
  // the chain completed, so re-arming the members against `chain.workdir` would point
  // the whole next run at a directory that is gone. Minted OUTSIDE the transaction:
  // it shells out to git, and a transaction is not the place for that.
  //   The unit id carries the run, not just the chain, or the second cycle would try
  // to reuse a branch name whose worktree git still has registered.
  let _nwt = null;
  if (chain.git_root || chain.workdir) {
    try { _nwt = setupUnitWorktree('chain', `${chain.id}-${next}`, chain.git_root || chain.workdir); }
    catch (e) { log.warn('chain re-arm could not mint a worktree — next run uses the project root', { chainId: chain.id, err: e?.message }); }
  }
  const _nextWd = _nwt ? _nwt.workdir : (chain.git_root || chain.workdir || null);
  db.transaction(() => {
    // Fresh shared session for next chain run
    stmts.createSession.run(newSessionId, chain.title, '[]', '[]',
      chain.mode || 'auto', chain.agent_mode || 'single', chain.model || 'sonnet',
      _nextWd);
    if (_nwt) stmts.setSessionGit.run(_nwt.workdir, _nwt.git_root, _nwt.git_branch, newSessionId);
    // Re-arm chain with next scheduled_at + new session
    db.prepare(`UPDATE task_chains SET scheduled_at=?, session_id=?, updated_at=datetime('now') WHERE id=?`)
      .run(next, newSessionId, chain.id);
    if (_nwt) stmts.setChainGit.run(_nwt.workdir, _nwt.git_root, _nwt.git_branch, chain.id);
    // Re-arm all tasks back to 'todo' with shared session — and into the NEW tree,
    // since the one they ran in last cycle no longer exists.
    for (const t of oldTasks) {
      // git_branch too, not just workdir: the members still carried the PREVIOUS
      // cycle's branch name, so hasUnmergedWork() on a member delete looked at a
      // branch that no longer belongs to the tree it is checking.
      db.prepare(`UPDATE tasks SET status='todo', scheduled_at=?, session_id=?, workdir=?, git_root=?, git_branch=?, failure_reason=NULL, worker_pid=NULL, task_retry_count=0, updated_at=datetime('now') WHERE id=?`)
        .run(next, newSessionId, _nextWd, _nwt ? _nwt.git_root : null, _nwt ? _nwt.git_branch : null, t.id);
    }
  })();
  log.info(`[schedule] Chain re-armed: "${chain.title}" → ${new Date(next * 1000).toISOString()}, ${oldTasks.length} tasks reset`);
}

function processQueue() {
  // Every task found blocked on a backlog dependency during THIS pass. Swapped into
  // blockedOnBoardWarned at the end, so an id survives only while it is still blocked:
  // a task that is cancelled, deleted, unblocked or has its depends_on rewritten simply
  // stops appearing here and drops out on the next tick.
  const blockedStillParked = new Set();
  const todo = stmts.getTodoTasks.all();
  // No queue means nothing is blocked on anything.
  if (!todo.length) { blockedOnBoardWarned.clear(); return; }
  const inProg = stmts.getInProgressTasks.all();
  // Sessions currently occupied (in_progress or just started by taskRunning)
  const occupiedSids = new Set(inProg.filter(t => t.session_id).map(t => t.session_id));
  // Workdir-level lock: prevents parallel chain tasks from writing to the same directory concurrently
  const occupiedWorkdirs = new Set(inProg.filter(t => t.workdir).map(t => t.workdir));
  // Live worker count for the MAX_TASK_WORKERS cap — see the gate below.
  let running = taskRunning.size;
  const startedSids = new Set();
  const startedWorkdirs = new Set();
  for (const task of todo) {
    if (taskRunning.has(task.id)) continue;
    // Dependency gate: check depends_on before starting chain tasks
    if (task.depends_on) {
      try {
        const deps = JSON.parse(task.depends_on);
        if (deps.length) {
          const failedDep = deps.find(depId => {
            const dep = stmts.getTask.get(depId);
            return dep && dep.status === 'cancelled';
          });
          if (failedDep) {
            // Cascade cancel: dependency failed, this task can't run
            db.prepare(`UPDATE tasks SET status='cancelled', failure_reason='dep_failed', notes=?, updated_at=datetime('now') WHERE id=?`)
              .run(`Blocked: dependency ${failedDep} failed`, task.id);
            log.warn('Task cascade-cancelled', { taskId: task.id, failedDep });
            if (task.source_session_id) {
              const _ctx = getNotificationContext(task.source_session_id);
              broadcastToSession(task.source_session_id, {
                type: 'notification', level: 'warn',
                title: `Task cancelled: "${task.title}"`,
                detail: 'Dependency failed',
                tabId: task.source_session_id,
                chainTaskId: task.id, chainStatus: 'cancelled',
                sessionTitle: _ctx.sessionTitle, projectName: _ctx.projectName,
              });
            }
            continue;
          }
          const allDone = deps.every(depId => {
            const dep = stmts.getTask.get(depId);
            return !dep || dep.status === 'done'; // deleted dep = satisfied
          });
          if (!allDone) {
            // A dependency sitting on the BOARD will never satisfy this gate on its
            // own: processQueue selects only 'todo', so nothing advances a 'backlog'
            // card and the dependent waits for an event that cannot happen until a
            // human triages it. Waiting is still the right behaviour — the card may
            // be moved tomorrow, and cancelling it would throw away real work — so
            // this only makes the state OBSERVABLE. Silence was the whole defect:
            // the row was skipped on every tick with no log and no notification.
            // #83 made the shape easy to reach in one call, where before it needed
            // the REST/Kanban door: an imported plan lands as backlog cards that
            // already carry depends_on.
            const parked = deps.filter(depId => stmts.getTask.get(depId)?.status === 'backlog');
            if (parked.length) blockedStillParked.add(task.id);
            if (parked.length && !blockedOnBoardWarned.has(task.id)) {
              log.warn('Task blocked by a dependency parked on the board', { taskId: task.id, parked });
              if (task.source_session_id) {
                const _ctx = getNotificationContext(task.source_session_id);
                broadcastToSession(task.source_session_id, {
                  type: 'notification', level: 'warn',
                  title: `Task waiting: "${task.title}"`,
                  detail: `Depends on ${parked.length} card(s) still in Backlog — move them to To Do to start`,
                  tabId: task.source_session_id,
                  sessionTitle: _ctx.sessionTitle, projectName: _ctx.projectName,
                });
              }
            }
            continue; // deps not ready yet
          }
        }
      } catch (e) { log.error('depends_on parse error', { taskId: task.id, error: e.message }); }
    }
    // Workdir lock: only for chain tasks — prevents parallel chains from conflicting in the same directory.
    // Independent tasks (no chain_id) can run in parallel per workdir; the user explicitly chose concurrency.
    if (task.chain_id && task.workdir && (occupiedWorkdirs.has(task.workdir) || startedWorkdirs.has(task.workdir))) continue;
    // MAX_TASK_WORKERS is a GLOBAL cap on `claude` subprocesses started by this queue,
    // which is what .env.example and the settings row have always promised ("max
    // parallel Claude Code processes for Kanban tasks"). It used to guard the
    // independent branch ONLY, so any task carrying a session_id — every chain member,
    // and every task the create modal attached to an existing chat — started outside
    // the cap: the per-session and (chain-only) per-workdir locks were the sole limit,
    // so N chains ran N subprocesses at MAX_TASK_WORKERS=1 (issue #90).
    //
    // The gate sits AFTER the dependency gate on purpose: blockedStillParked is filled
    // there, and skipping it at the cap would drop the latch and re-warn every tick.
    // `continue`, not `break`, for the same reason.
    if (running >= MAX_TASK_WORKERS) continue;
    if (task.session_id) {
      // Shared session: one at a time per session
      if (!occupiedSids.has(task.session_id) && !startedSids.has(task.session_id) && !isSessionLive(task.session_id)) {
        occupiedSids.add(task.session_id);
        startedSids.add(task.session_id);
        if (task.workdir) startedWorkdirs.add(task.workdir);
        running++;
        startTask(task).catch(e => console.error('[taskWorker]', e));
      }
    } else {
      independentRunning.add(task.id);
      if (task.workdir) startedWorkdirs.add(task.workdir);
      running++;
      startTask(task).catch(e => { independentRunning.delete(task.id); console.error('[taskWorker]', e); });
    }
  }
  // Reconcile the latch with what this pass actually saw. Note the loop `continue`s
  // above this line for reasons other than deps (a workdir lock, a busy session), which
  // is exactly why the set is filled at the GATE and not here.
  blockedOnBoardWarned.clear();
  for (const id of blockedStillParked) blockedOnBoardWarned.add(id);
}
// Run every 15s (fast enough to pick up unblocked tasks promptly,
// light enough to be negligible — just two SELECT queries on SQLite)
setInterval(processQueue, 15000);
// Safety net: periodically clean up orphaned activeChatSessions entries.
// An entry is orphaned if no WS connection has _tabBusy=true for it AND no activeTasks entry exists.
// This prevents permanent session lock from edge cases in the stale-finally path.
setInterval(() => {
  if (activeChatSessions.size === 0) return;
  for (const sid of activeChatSessions) {
    if (activeTasks.has(sid)) continue; // still running — keep
    let anyWsBusy = false;
    for (const client of wss.clients) {
      if (client._tabBusy?.[sid]) { anyWsBusy = true; break; }
    }
    if (!anyWsBusy) {
      activeChatSessions.delete(sid);
      log.warn('activeChatSessions orphan cleaned', { sessionId: sid });
      // Trigger dequeue on any live WS watching this session (queue may have been stuck)
      const watchers = sessionWatchers.get(sid);
      if (watchers) {
        for (const liveWs of watchers) {
          if (liveWs.readyState === 1 && liveWs._tabQueue?.[sid]?.length > 0) {
            liveWs.emit('message', JSON.stringify({ type: '_dequeue_next', tabId: sid }));
            break;
          }
        }
      }
    }
  }
}, 30000);
// Kick off on startup — smart recovery for in_progress tasks
setTimeout(() => {
  // Any session still carrying last_user_msg at boot was armed by the process that just
  // died. That flag is a handle on a LIVE turn — its WsProxy, AbortController and
  // chatBuffer all died with that process — so nothing here is resumable: the row is
  // garbage that used to make the SPA silently re-run the prompt on next open.
  // NB the `claude` child is NOT necessarily dead. Chat turns record no pid (unlike
  // tasks.worker_pid below), so we cannot kill theirs — which is the second reason not to
  // re-run: that would put two `claude --resume` processes on one workdir.
  try {
    const _orphaned = stmts.clearAllLastUserMsg.run();
    if (_orphaned.changes) log.warn('[startup] cleared orphaned last_user_msg flags', { count: _orphaned.changes });
  } catch (e) { log.error('[startup] clearAllLastUserMsg failed', { err: e.message }); }
  const stuck = db.prepare(`SELECT * FROM tasks WHERE status='in_progress'`).all();
  for (const task of stuck) {
    // Step 1: Kill orphaned subprocess to prevent double-execution.
    // When Node restarts, spawned 'claude' processes become OS orphans and keep running.
    // We kill them before deciding what to do with the task.
    if (task.worker_pid) {
      killByPid(task.worker_pid);
      console.log(`[startup] sent kill to orphan PID ${task.worker_pid} for task "${task.title}"`);
    }
    // Step 2: Determine if the task actually completed.
    // Assistant text is only written to DB on onDone — so its presence means success.
    let newStatus = 'todo'; // default: retry (task was interrupted)
    if (task.chain_id) {
      // Chain task: ALWAYS retry. Shared session has messages from other tasks in the
      // chain, so the "has assistant message" heuristic gives false positives.
      // --resume will recover full context from the shared Claude session.
      newStatus = 'todo';
    } else if (task.session_id) {
      const assistantMsg = db.prepare(
        `SELECT id FROM messages WHERE session_id=? AND role='assistant' AND type='text' LIMIT 1`
      ).get(task.session_id);
      if (assistantMsg) {
        if (task.recurrence && scheduleNextRun(task)) {
          // 🔄 Recurring: re-arm sets status='todo' + next scheduled_at, skip overwrite below
          newStatus = null; // signal: already handled
        } else {
          newStatus = 'done'; // completed before/during restart
        }
      }
    }
    if (newStatus) {
      db.prepare(`UPDATE tasks SET status=?, worker_pid=NULL, updated_at=datetime('now') WHERE id=?`)
        .run(newStatus, task.id);
    }
    console.log(`[startup] recovered task "${task.title}" (${task.id}): in_progress → ${newStatus || 're-armed'}`);
  }
  processQueue();
  // Unconditional and on console (not `log`, which LOG_LEVEL filters): tests that seed
  // in_progress rows wait for this line, or this pass re-arms them mid-assertion.
  console.log('[startup] in_progress recovery complete');
}, 3000);

// Watchdog: detect tasks stuck in 'in_progress' with no live worker process.
// Runs every 60s. If a task is in_progress in DB but not in taskRunning (memory),
// or if its worker_pid died, recover the task.
setInterval(() => {
  const inProg = stmts.getInProgressTasks.all();
  for (const task of inProg) {
    if (taskRunning.has(task.id)) {
      if (task.worker_pid && !isPidAlive(task.worker_pid)) {
        log.warn(`[watchdog] task "${task.title}" (${task.id}) worker_pid ${task.worker_pid} died, evicting from taskRunning`);
        taskRunning.delete(task.id);
      } else {
        continue; // worker is alive
      }
    }
    // Check if task is actively delegated to an external agent
    let isDelegated = false;
    for (const d of activeDelegations.values()) {
      if (d.taskId === task.id) {
        isDelegated = true;
        break;
      }
    }
    if (isDelegated) {
      continue; // actively being handled by external agent, do not evict
    }
    // Worker is dead — recover
    log.warn(`[watchdog] task "${task.title}" (${task.id}) stuck in_progress with no live worker, recovering`);
    if (task.worker_pid) killByPid(task.worker_pid);
    const recovered = task.recurrence ? scheduleNextRun(task) : false;
    if (!recovered) {
      db.prepare(`UPDATE tasks SET status='todo', worker_pid=NULL, updated_at=datetime('now') WHERE id=?`)
        .run(task.id);
    }
    if (task.session_id) broadcastToSession(task.session_id, { type: 'done', tabId: task.session_id, taskId: task.id });
  }
}, 60000);

// How much text one buffered frame may hold for a viewer that is away (see mergeFrames in stream-events.js).
const PROXY_MERGE_MAX_CHARS = 4096;

class WsProxy {
  constructor(ws) { this._ws = ws; this._buffer = []; }
  send(data) {
    if (this._ws && this._ws.readyState === 1) {
      this._ws.send(data);
      return;
    }
    // Away: a turn streams its text a few words at a time, so a thousand entries are a few minutes of ONE answer —
    // and everything after the cap, the calls and `done` included, was dropped. Neighbouring text frames of the same
    // destination are kept as one entry instead; the text is the same, the slots are not spent on it.
    const last = this._buffer.length ? this._buffer[this._buffer.length - 1] : null;
    const merged = last === null ? null : streamEvents.mergeFrames(last, data, PROXY_MERGE_MAX_CHARS);
    if (merged !== null) {
      this._buffer[this._buffer.length - 1] = merged;
    } else if (this._buffer.length < 1000) {
      this._buffer.push(data);
    } else {
      // Past the cap the stream is dropped rather than grown without bound. Count it
      // so the reattaching client can be told its view is incomplete instead of
      // quietly missing tool cards.
      this._dropped = (this._dropped || 0) + 1;
    }
  }
  attach(newWs) {
    this._ws = newWs;
    const buf = this._buffer.splice(0);
    for (const msg of buf) { try { newWs.send(msg); } catch {} }
    // Tell the client its replay is incomplete instead of letting it believe an
    // unbroken stream. The text itself is re-read from the database on done; what
    // goes missing here is live activity, so say so rather than show a gap.
    if (this._dropped) {
      try { newWs.send(JSON.stringify({ type: 'stream_gap', dropped: this._dropped })); } catch {}
      this._dropped = 0;
    }
  }
  detach() { this._ws = null; }
}

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico', '.avif']);
const TEXT_MIME_PREFIXES = ['text/'];
const TEXT_MIME_EXACT = new Set([
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/typescript',
  'application/x-typescript',
  'application/sql',
  'application/x-sh',
  'application/x-shellscript',
  'image/svg+xml',
]);
const TEXT_FILE_EXTS = new Set([
  '.txt', '.md', '.mdx', '.json', '.csv', '.log', '.xml', '.yaml', '.yml', '.toml', '.ini', '.cfg',
  '.env', '.py', '.js', '.ts', '.jsx', '.tsx', '.html', '.css', '.scss', '.less', '.sh', '.bash',
  '.zsh', '.sql', '.graphql', '.php', '.rb', '.go', '.rs', '.java', '.kt', '.c', '.h', '.cpp', '.hpp',
  '.swift', '.cs', '.vue', '.svelte', '.mjs', '.cjs', '.lock', '.pine',
]);

function isImageAttachment(att) {
  const type = String(att?.type || '').toLowerCase();
  if (type.startsWith('image/')) return true;
  const name = String(att?.name || '').toLowerCase();
  const ext = path.extname(name);
  return IMAGE_EXTS.has(ext);
}

function getImageMimeType(att) {
  const type = String(att?.type || '').toLowerCase();
  if (type.startsWith('image/')) return type;
  switch (path.extname(String(att?.name || '').toLowerCase())) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    case '.svg':
      return 'image/svg+xml';
    case '.bmp':
      return 'image/bmp';
    case '.ico':
      return 'image/x-icon';
    case '.avif':
      return 'image/avif';
    default:
      return 'image/png';
  }
}

function isTextAttachment(att) {
  const type = String(att?.type || '').toLowerCase();
  if (TEXT_MIME_PREFIXES.some(prefix => type.startsWith(prefix))) return true;
  if (TEXT_MIME_EXACT.has(type)) return true;
  const name = String(att?.name || '').toLowerCase();
  const ext = path.extname(name);
  return TEXT_FILE_EXTS.has(ext);
}

function normalizeStoredAttachment(att = {}) {
  if (!att || typeof att !== 'object') return null;
  if (isImageAttachment(att)) {
    return {
      type: getImageMimeType(att),
      name: att.name || 'image.png',
      base64: att.base64 || '',
    };
  }
  if (att.type === 'ssh') {
    return {
      type: 'ssh',
      hostId: att.hostId || null,
      label: att.label || att.host || 'SSH',
      host: att.host || '',
      port: Number(att.port) || 22,
      sshKeyPath: att.sshKeyPath || '',
      password: att.password || '',
    };
  }
  return {
    type: att.type || att.mimeType || 'application/octet-stream',
    name: att.name || 'attachment.bin',
    base64: att.base64 || '',
  };
}

// What gets written to messages.attachments in SQLite. An SSH attachment keeps its
// hostId — the pointer to the credential — but never the credential itself: the DB
// is plaintext on disk and would outlive by months the chat that needed it. The
// stripping lives here, on the write path, rather than in normalizeStoredAttachment,
// so the in-memory shape callers rely on stays unchanged.
function serializeMessageAttachments(attachments = []) {
  return attachments
    .map(normalizeStoredAttachment)
    .filter(Boolean)
    .map(a => (a && a.type === 'ssh' ? { ...a, password: '' } : a));
}

function parseMessageAttachments(raw) {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw || '[]') : raw;
    return Array.isArray(parsed) ? parsed.map(normalizeStoredAttachment).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function buildAttachmentContentBlocks(attachments = []) {
  const blocks = [];
  for (const att of attachments) {
    if (isImageAttachment(att)) {
      blocks.push({ type: 'image', source: { type: 'base64', media_type: getImageMimeType(att), data: att.base64 } });
      continue;
    }
    if (att.type === 'ssh') {
      let sshKeyPath = att.sshKeyPath || '';
      let password = att.password || '';
      if ((!sshKeyPath && !password) && att.hostId) {
        try {
          const rh = loadRemoteHosts().find(h => h.id === att.hostId);
          if (rh) {
            sshKeyPath = rh.sshKeyPath || '';
            password = decryptPassword(rh.password) || '';
          }
        } catch {}
      }
      let sshText = `[SSH Host: ${att.label || att.host || 'SSH'}]\nHost: ${att.host}:${att.port || 22}`;
      if (sshKeyPath) sshText += `\nSSH Key: ${sshKeyPath}`;
      // The credential NEVER goes into the prompt. This text block is persisted in
      // messages.content and written to the CLI transcript on disk, so a secret put here
      // leaks at rest — and it buys nothing: there is no sshpass anywhere in this project,
      // so the model cannot use a password non-interactively even if it had one. Real SSH
      // runs server-side in claude-ssh.js, which reads the credential from the host entry.
      else if (password) sshText += `\nAuth: password (held server-side, not exposed)`;
      blocks.push({ type: 'text', text: sshText });
      continue;
    }
    if (isTextAttachment(att)) {
      // Pass text files as 'file' blocks (same as images/binaries) so claude-cli.js
      // saves them to temp and passes paths — Claude CLI reads them via its Read tool.
      // This keeps the prompt small and avoids Windows command-line length limits.
      blocks.push({
        type: 'file',
        source: {
          type: 'base64',
          media_type: att.type || 'text/plain',
          data: att.base64,
          name: att.name || 'attachment.txt',
        },
      });
      continue;
    }
    blocks.push({
      type: 'file',
      source: {
        type: 'base64',
        media_type: att.type || 'application/octet-stream',
        data: att.base64,
        name: att.name || 'attachment.bin',
      },
    });
  }
  return blocks;
}

// Build Claude content blocks from text + file attachments.
// Returns plain string when no attachments, or ContentBlock[] when attachments present.
function buildUserContent(text, attachments = []) {
  if (!attachments || attachments.length === 0) return text;
  const blocks = buildAttachmentContentBlocks(attachments);
  if (text) blocks.push({ type: 'text', text });
  return blocks;
}

function buildReplyQuoteFromHistory(msgMap, replyToId) {
  if (!replyToId) return '';
  const ref = msgMap.get(replyToId);
  if (!ref?.content) return '';
  const snippet = String(ref.content).slice(0, 200);
  return `[Replying to: ${ref.role || 'user'}: ${snippet}]`;
}

function buildSessionReplayContent(sessionId) {
  const rawMsgs = stmts.getMsgsLite.all(sessionId);
  if (!rawMsgs.length) return null;

  const msgMap = new Map(rawMsgs.map(m => [m.id, m]));
  const blocks = [{
    type: 'text',
    text: '[Session recovery]\nThe previous Claude session was unavailable. Treat the following replay as the full prior conversation history for this chat. The latest user turn appears last and should be answered next.',
  }];

  let userTurn = 0;
  let assistantTurn = 0;
  for (const msg of rawMsgs) {
    if (msg.type === 'tool' || msg.type === 'thinking') continue;

    const attachments = parseMessageAttachments(msg.attachments);
    const replyQuote = buildReplyQuoteFromHistory(msgMap, msg.reply_to_id);

    if (msg.role === 'user') {
      userTurn++;
      blocks.push({ type: 'text', text: `[User turn ${userTurn}]` });
      if (replyQuote) blocks.push({ type: 'text', text: replyQuote });
      if (attachments.length) {
        blocks.push({ type: 'text', text: `[Attachments from user turn ${userTurn}]` });
        blocks.push(...buildAttachmentContentBlocks(attachments));
      }
      if (msg.content) blocks.push({ type: 'text', text: msg.content });
      continue;
    }

    if (msg.role === 'assistant' && msg.content) {
      assistantTurn++;
      blocks.push({ type: 'text', text: `[Assistant turn ${assistantTurn}]\n${msg.content}` });
    }
  }

  return blocks;
}

// ============================================
// CONFIG
// ============================================

/** Default slash commands — seeded into config.json on first run / fresh install. */
// `template` is the one-shot delegation form (existing behaviour). The terminal
// fields are what a live attached session needs: `interactive` starts a TUI,
// `newIdFlag` pins the conversation id we generate so a later resume is exact,
// `resume`/`resumeLast` restore after a host reboot or a reap.
//
// Every modern agent CLI can resume by id — the flag spelling is all that differs,
// which is why it lives in config and not in code. Only some can PIN the id of a
// new conversation (`newIdFlag`); for the rest we resume by id once we know one and
// otherwise fall back to "the agent's most recent conversation".
//
// Flags measured against the binaries installed on 2026-08-18 (codex-cli 0.147.0
// has no --session-id / --resume: it uses the `codex resume <id>` subcommand). A
// user whose CLI version differs edits these in the agent settings.
const DEFAULT_EXTERNAL_AGENTS = {
  // `models` / `efforts` are the catalogs the delegate modal offers, and the ONLY
  // values the endpoint will accept — the check is an allow-list, not a charset,
  // because with a bare `{model}` in a template any well-formed string arrives as
  // its own argv entry and could be a flag. A CLI with no catalog here simply
  // offers no choice, which is honest: the studio does not know what it takes.
  claude:       { label: 'Claude Code',    template: 'claude --model {model} --effort {effort} -p {prompt}', interactive: 'claude', newIdFlag: '--session-id {sid}', resume: 'claude --resume {sid}', resumeLast: 'claude --continue',
                  models: ['haiku', 'sonnet', 'opus', 'fable'], efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  codex:        { label: 'OpenAI Codex',   template: 'codex {prompt}',        interactive: 'codex',        resume: 'codex resume {sid}',        resumeLast: 'codex resume --last' },
  grok:         { label: 'Grok CLI',       interactive: 'grok',         newIdFlag: '-s {sid}',          resume: 'grok --resume {sid}',         resumeLast: 'grok --continue' },
  agy:          { label: 'Antigravity CLI', template: 'agy -i {prompt}',      interactive: 'agy',          resume: 'agy --conversation {sid}',  resumeLast: 'agy --continue' },
  opencode:     { label: 'opencode',       template: 'opencode run {prompt}', interactive: 'opencode',     resume: 'opencode -s {sid}',         resumeLast: 'opencode -c' },
  hermes:       { label: 'Hermes',         interactive: 'hermes',       resume: 'hermes --resume {sid}',       resumeLast: 'hermes --continue' },
  'cursor-agent': { label: 'Cursor Agent', interactive: 'cursor-agent', newIdCommand: 'cursor-agent create-chat', resume: 'cursor-agent --resume {sid}', resumeLast: 'cursor-agent --continue' },
  kimi:         { label: 'Kimi',           interactive: 'kimi',         resume: 'kimi --session {sid}',        resumeLast: 'kimi --continue' },
};

const DEFAULT_SLASH_COMMANDS = [
  { id: 'sc1', name: '/check',    text: 'Check this step by step: syntax, logic, edge cases, and potential bugs. Be thorough.' },
  { id: 'sc2', name: '/review',   text: 'Do a thorough code review: readability, performance, security, and adherence to best practices. Point out issues with severity levels (critical / warning / suggestion).' },
  { id: 'sc3', name: '/fix',      text: 'Find and fix the bug. Explain what caused it and exactly what you changed.' },
  { id: 'sc4', name: '/explain',  text: 'Explain this code clearly: what it does, how it works, and why it\'s structured this way. Use examples if helpful.' },
  { id: 'sc5', name: '/refactor', text: 'Refactor this code for clarity and maintainability. Keep the exact same behavior. Show what changed and why.' },
  { id: 'sc6', name: '/test',     text: 'Write comprehensive tests: happy path, edge cases, and error scenarios. Explain what each test covers.' },
  { id: 'sc7', name: '/docs',     text: 'Write clear documentation: purpose, parameters, return values, usage examples, and any gotchas.' },
  { id: 'sc8', name: '/optimize', text: 'Analyze performance and optimize. Identify bottlenecks, propose improvements, quantify the expected gains.' },
  { id: 'sc9', name: '/compact',  text: 'Summarize our conversation so far into a concise recap: key decisions made, what was built or changed, current state, and what still needs to be done. Be brief and structured.' },
  { id: 'sc10', name: '/init',    text: 'Analyze this project and create a CLAUDE.md file in the project root. Include: project overview, tech stack, architecture, key conventions, common commands (build, test, lint), and any gotchas a developer should know. Be thorough but concise.' },
];

/** Load LOCAL config only — used by write operations (add/delete MCP, upload/delete skill).
 *  Seeds default slash commands AND external agents into config.json on fresh install
 *  and after updates: only adds defaults not yet present — never overwrites user entries. */
function loadConfig() {
  let c;
  try { c = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')); } catch { c = {}; }
  if (!c.mcpServers)      c.mcpServers      = {};
  if (!c.skills)          c.skills          = {};
  if (!c.slashCommands)   c.slashCommands   = [];
  if (!c.externalAgents)  c.externalAgents  = {};
  if (!c._removedAgents)  c._removedAgents  = [];
  // Merge-in any default commands the user doesn't have yet (match by name).
  // This handles fresh installs AND version upgrades that add new defaults.
  let dirty = false;
  const existingNames = new Set(c.slashCommands.map(cmd => cmd.name));
  const toAdd = DEFAULT_SLASH_COMMANDS.filter(def => !existingNames.has(def.name));
  if (toAdd.length > 0) {
    c.slashCommands.push(...toAdd);
    dirty = true;
  }
  // Merge-in default external agents (skip explicitly removed ones). Backfills
  // newly-introduced fields (interactive/resume/...) onto agents the user already
  // customised, without touching any field they set themselves.
  if (mergeAgentDefaults(c, DEFAULT_EXTERNAL_AGENTS).dirty) dirty = true;
  // Terminal sessions are off until explicitly enabled: a browser terminal is
  // remote code execution by design, and this studio can be published through a
  // tunnel.
  if (!c.terminal) { c.terminal = { enabled: false, idleTimeoutMin: 30, maxLive: 3 }; dirty = true; }
  if (dirty) {
    // atomicWriteJSON, not a bare writeFileSync: this is the writer that CREATES
    // config.json on a fresh install, and config.json holds MCP `Authorization:
    // Bearer <api key>` headers — it must land at 0600 like every other write path.
    try { atomicWriteJSON(CONFIG_PATH, c); } catch {}
  }
  return c;
}

function readJsonIfExists(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf-8')); } catch { return null; }
}

function extractSkillUiMeta(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    let frontmatterDescription = '';
    const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
    if (fmMatch) {
      const descMatch = fmMatch[1].match(/^description:\s*(.+)$/m);
      if (descMatch) frontmatterDescription = descMatch[1].trim().replace(/^["']|["']$/g, '');
    }

    const body = content
      .replace(/^---\n[\s\S]*?\n---\n?/, '')
      .replace(/\r/g, '');
    const bodyLines = body.split('\n').map(line => line.trim());
    let paragraph = '';
    for (let i = 0; i < bodyLines.length; i++) {
      const line = bodyLines[i];
      if (!line || line.startsWith('#') || line.startsWith('```') || line.startsWith('|') || line.startsWith('- ') || line.startsWith('* ')) continue;
      if (i > 0 && (bodyLines[i - 1].startsWith('#') || bodyLines[i - 1] === '')) {
        paragraph = line;
        break;
      }
      if (!paragraph) paragraph = line;
    }

    const summary = frontmatterDescription || paragraph || '';
    return { summary: summary.slice(0, 320) };
  } catch {
    return { summary: '' };
  }
}

function normalizeSkillKeyPart(value, fallback) {
  const normalized = String(value || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized || fallback;
}

function discoverFlatSkills(dirPath, makeEntry) {
  const out = {};
  if (!fs.existsSync(dirPath)) return out;
  for (const fileName of fs.readdirSync(dirPath).filter(f => f.endsWith('.md'))) {
    const id = path.parse(fileName).name;
    out[id] = makeEntry(fileName, id);
  }
  return out;
}

function addDiscoveredSkill(target, id, entry) {
  if (!target[id]) target[id] = entry;
}

function discoverPluginSkillsFromRoot(pluginRoot, source) {
  const out = {};
  const manifestPath = path.join(pluginRoot, '.claude-plugin', 'plugin.json');
  if (!fs.existsSync(manifestPath)) return out;
  const skillsDir = path.join(pluginRoot, 'skills');
  if (!fs.existsSync(skillsDir)) return out;

  const manifest = readJsonIfExists(manifestPath) || {};
  const pluginName = String(manifest.name || path.basename(pluginRoot) || 'plugin').trim();
  const pluginKey = normalizeSkillKeyPart(pluginName, 'plugin');
  const pluginVersion = typeof manifest.version === 'string' ? manifest.version.trim() : '';
  const sourceLabel = source === 'marketplace'
    ? 'Marketplace plugin skill'
    : 'Installed plugin skill';

  for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillName = entry.name;
    const skillDir = path.join(skillsDir, skillName);
    const skillFile = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillFile)) continue;
    const uiMeta = extractSkillUiMeta(skillFile);
    const skillKey = normalizeSkillKeyPart(skillName, 'skill');
    const id = `plugin:${pluginKey}:${skillKey}`;
    const technicalDescription = pluginVersion
      ? `${sourceLabel} (${pluginName} v${pluginVersion})`
      : `${sourceLabel} (${pluginName})`;
    const tooltip = [
      uiMeta.summary || technicalDescription,
      technicalDescription,
      `Skill: ${skillName}`,
    ].join('\n\n');
    out[id] = {
      label: `🧩 ${pluginName}/${skillName}`,
      shortLabel: skillName,
      description: uiMeta.summary || technicalDescription,
      technicalDescription,
      tooltip,
      file: skillFile,
      plugin: true,
      pluginName,
      pluginVersion,
      pluginRoot,
      skillDir,
      category: 'plugin',
      external: true,
      source,
    };
  }

  return out;
}

function discoverMarketplacePluginSkills() {
  const out = {};
  if (!fs.existsSync(GLOBAL_PLUGIN_MARKETPLACES_DIR)) return out;
  for (const entry of fs.readdirSync(GLOBAL_PLUGIN_MARKETPLACES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pluginRoot = path.join(GLOBAL_PLUGIN_MARKETPLACES_DIR, entry.name);
    const discovered = discoverPluginSkillsFromRoot(pluginRoot, 'marketplace');
    for (const [id, skill] of Object.entries(discovered)) addDiscoveredSkill(out, id, skill);
  }
  return out;
}

function discoverCachedPluginSkills() {
  const out = {};
  if (!fs.existsSync(GLOBAL_PLUGIN_CACHE_DIR)) return out;
  for (const vendor of fs.readdirSync(GLOBAL_PLUGIN_CACHE_DIR, { withFileTypes: true })) {
    if (!vendor.isDirectory()) continue;
    const vendorDir = path.join(GLOBAL_PLUGIN_CACHE_DIR, vendor.name);
    for (const plugin of fs.readdirSync(vendorDir, { withFileTypes: true })) {
      if (!plugin.isDirectory()) continue;
      const pluginDir = path.join(vendorDir, plugin.name);
      for (const version of fs.readdirSync(pluginDir, { withFileTypes: true })) {
        if (!version.isDirectory()) continue;
        const pluginRoot = path.join(pluginDir, version.name);
        const discovered = discoverPluginSkillsFromRoot(pluginRoot, 'cache');
        for (const [id, skill] of Object.entries(discovered)) addDiscoveredSkill(out, id, skill);
      }
    }
  }
  return out;
}

function addAutoDiscoveredSkills(config) {
  const merged = {
    ...config,
    skills: { ...(config.skills || {}) },
  };

  const globalSkills = discoverFlatSkills(GLOBAL_SKILLS_DIR, (fileName, id) => ({
    label: `🌐 ${id}`,
    description: 'Global skill (~/.claude/skills/)',
    file: path.join(GLOBAL_SKILLS_DIR, fileName),
    global: true,
  }));
  for (const [id, skill] of Object.entries(globalSkills)) addDiscoveredSkill(merged.skills, id, skill);

  const localSkills = discoverFlatSkills(SKILLS_DIR, (fileName, id) => {
    const meta = BUNDLED_SKILL_META[id] || {};
    return {
      label: meta.label || `📄 ${id}`,
      description: 'Local skill',
      file: `skills/${fileName}`,
      ...(meta.category ? { category: meta.category } : {}),
    };
  });
  for (const [id, skill] of Object.entries(localSkills)) addDiscoveredSkill(merged.skills, id, skill);

  const bundledSkillsDir = path.join(__dirname, 'skills');
  if (bundledSkillsDir !== SKILLS_DIR) {
    const bundledSkills = discoverFlatSkills(bundledSkillsDir, (fileName, id) => {
      const meta = BUNDLED_SKILL_META[id] || {};
      return {
        label: meta.label || `📄 ${id}`,
        description: 'Bundled skill',
        file: path.join(bundledSkillsDir, fileName),
        ...(meta.category ? { category: meta.category } : {}),
      };
    });
    for (const [id, skill] of Object.entries(bundledSkills)) addDiscoveredSkill(merged.skills, id, skill);
  }

  const marketplaceSkills = discoverMarketplacePluginSkills();
  for (const [id, skill] of Object.entries(marketplaceSkills)) addDiscoveredSkill(merged.skills, id, skill);

  const cachedPluginSkills = discoverCachedPluginSkills();
  for (const [id, skill] of Object.entries(cachedPluginSkills)) addDiscoveredSkill(merged.skills, id, skill);

  return merged;
}

/** Write to temp file then atomic rename — prevents partial reads on concurrent access.
 *  0600 because everything routed through here can carry secrets: config.json holds MCP
 *  `Authorization: Bearer <api key>` headers, remote-hosts.json / projects.json hold SSH
 *  user+port and encrypted passwords. Mirrors atomicWrite() in auth.js.
 *  The explicit chmod is not belt-and-braces: the { mode } option is applied only when
 *  the file is CREATED, so a .tmp left behind by an older version (or a crash) keeps its
 *  old 0644 — and rename() carries the tmp inode's mode onto the target. Verified both
 *  behaviours on darwin/APFS before writing this. */
function atomicWriteJSON(filePath, data) {
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {} // filesystem without POSIX modes — write still succeeds
  fs.renameSync(tmp, filePath);
}

function saveConfig(c) {
  atomicWriteJSON(CONFIG_PATH, c);
  _mergedConfigCache = null; // invalidate on every write
  _skillContentCache.clear(); // skill files may have changed
  _systemPromptCache.clear(); // prompts depend on skill content
}

// In-memory cache for the merged (global + local) config.
// Hot path: processChat calls loadMergedConfig() on every request — caching
// eliminates 2× readFileSync per chat turn.
// Invalidated by saveConfig() and by GET /api/config (which forces a fresh
// read so the config UI always reflects the current state on disk).
let _mergedConfigCache = null;

/** Merge global (~/.claude/config.json) + local config.json for read/display/execution.
 *  Local entries override global entries with the same key. */
function loadMergedConfig() {
  if (_mergedConfigCache !== null) return _mergedConfigCache;
  let g = {}, l = {};
  try { g = JSON.parse(fs.readFileSync(GLOBAL_CONFIG_PATH, 'utf-8')); } catch {}
  try { l = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')); } catch {}
  _mergedConfigCache = addAutoDiscoveredSkills({
    mcpServers:    { ...(g.mcpServers||{}), ...(l.mcpServers||{}) },
    skills:        { ...(g.skills||{}),     ...(l.skills||{})     },
    slashCommands: [...(l.slashCommands||[])],
    lang:          l.lang || g.lang || 'en',
    defaultEngine: l.defaultEngine || g.defaultEngine || 'api',
    // Which desktop editor "Open in …" targets (#63). `||`, like lang and
    // defaultEngine: an empty string in a config file means "unset", and
    // editorFor() falls back once more on an unknown id.
    editor:        l.editor || g.editor || editorLinks.DEFAULT_EDITOR,
    // Per KEY, not per object: a local config that pins only `model` must not
    // wipe a global `mode`. Same shape as mcpServers/skills above, and it is what
    // the settings catalog reports for chatDefaults.* (merge:'merged').
    //
    // Each layer is sanitised BEFORE the spread, not after. Spreading raw objects
    // lets a local `model:""` (or a typo) mask a valid global `model:"opus"`, and
    // the merged garbage then falls all the way to BUILTIN instead of to the
    // global — while the settings catalog, which walks the two files separately
    // under `falsyFallsThrough`, keeps reporting "opus" as effective. Two answers
    // for one key. Sanitising per layer IS the `||` semantics the flag advertises.
    chatDefaults:  { ...chatDefaults.sanitize(g.chatDefaults).value,
                     ...chatDefaults.sanitize(l.chatDefaults).value },
    recentProjectsCount: l.recentProjectsCount ?? g.recentProjectsCount ?? 5,
  });
  return _mergedConfigCache;
}

/** Resolve skill file path.
 *  - Absolute path → used as-is.
 *  - Relative path → try ~/.claude/skills/<basename> first, then project root. */
function resolveSkillFile(file) {
  if (path.isAbsolute(file)) return file;
  const globalPath = path.join(GLOBAL_SKILLS_DIR, path.basename(file));
  if (fs.existsSync(globalPath)) return globalPath;
  // Try APP_DIR first (user-uploaded skills), then __dirname (bundled skills)
  const appPath = path.join(APP_DIR, file);
  if (fs.existsSync(appPath)) return appPath;
  return path.join(__dirname, file);
}

// ─── Skill content cache (avoids fs.readFileSync on every chat turn) ─────────
// Key: resolved file path → { content, mtimeMs }
// Invalidated when file mtime changes. saveConfig() clears entire cache.
const _skillContentCache = new Map();
function getSkillContent(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const cached = _skillContentCache.get(filePath);
    if (cached && cached.mtimeMs >= stat.mtimeMs) return cached.content;
    const content = fs.readFileSync(filePath, 'utf-8');
    _skillContentCache.set(filePath, { content, mtimeMs: stat.mtimeMs });
    return content;
  } catch { return ''; }
}

// ─── System prompt builder with caching ──────────────────────────────────────
// Caches assembled system prompt by sorted skill IDs → avoids repeated string
// concatenation + disk reads on every chat turn with the same skill set.
const _systemPromptCache = new Map();
const MAX_PROMPT_CACHE_SIZE = 32;

// Base instructions (always included) — kept concise to save tokens
const BASE_SYSTEM_INSTRUCTIONS = `When you are answering a specific question or task that is one of several questions or tasks in the user's message, begin your response with a short quote (1–2 lines) of that specific question or task formatted as a markdown blockquote:
> <original question or task text>
Then provide your answer below it. Do not add the blockquote if the message contains only a single question or task.`;

// Language names for UI language instruction
const LANG_NAMES = { en: 'English', uk: 'Ukrainian', ru: 'Russian', fr: 'French', he: 'Hebrew' };

// Internal MCP tool instructions — compact versions (~140 tokens vs original ~240)
const ASK_USER_INSTRUCTION = `\n\nYou have access to an "ask_user" tool (via MCP server "_ccs_ask_user"). When you need user input BEFORE proceeding — such as choosing between approaches, confirming an action, or clarifying requirements — you MUST call ask_user instead of writing questions as text. The ask_user tool pauses execution and waits for the user's response. Do NOT ask questions in your text output and then continue working — always use the ask_user tool for questions.`;

const NOTIFY_USER_INSTRUCTION = `\n\nYou have access to a "notify_user" tool (via MCP server "_ccs_notify"). Use it to send non-blocking progress updates to the user. Call notify_user for milestones ("Completed database migration"), warnings ("Rate limit approaching"), errors ("Test suite has 3 failures"), or progress tracking (with current/total steps). Unlike ask_user, notify_user does NOT pause execution — you continue working immediately. Do NOT overuse it: send notifications only for meaningful status changes, not for every minor step.`;

const SET_UI_STATE_INSTRUCTION = `\n\nYou have access to a "set_ui_state" tool (via MCP server "_ccs_set_ui_state"). You MUST call this tool when you transition between phases so the UI toolbar reflects your current state. Specifically:
- When you finish PLANNING and start EXECUTING: call set_ui_state({ mode: "auto" }) IMMEDIATELY
- When you switch models: call set_ui_state({ model: "opus" }) or set_ui_state({ model: "haiku" })
This is REQUIRED behavior, not optional. The tool is fire-and-forget — execution continues immediately.`;

const TASK_MANAGER_INSTRUCTION = `\n\nYou have access to task management tools (via MCP server "_ccs_task_manager"):
- **create_task**: Create a new task for follow-up work. Pass curated context so the child task knows what to do. It is QUEUED AND RUNS by default; pass status:"backlog" to add a card to the Kanban board without starting anything, or status:"done" for an item an imported plan already marks finished (a "- [x]" line). Use the board statuses when you are turning an existing plan, roadmap, tasks/ folder or checklist into cards for a human to triage — check list_tasks first so a re-run does not duplicate cards, and put the source file path in the description so each card says where it came from.
- **create_chain**: Create multiple sequential tasks in one call. Tasks run in order with shared session.
- **list_tasks**: Check existing tasks (useful to avoid duplicates before creating new ones).
- **get_current_task**: Read YOUR task details including context passed by the parent. Call this FIRST if you were created by another task.
- **report_result**: Store structured output (JSON) so dependent tasks can read it via get_task_result.
- **get_task_result**: Read the result of a completed task you depend on.
- **cancel_task**: Cancel a task that is no longer needed.
When creating child tasks, decide carefully what context to pass — include only what the child needs (issue details, file paths, error messages), not your entire conversation.
Most tasks should be completed directly without creating subtasks. Only create child tasks when the work genuinely requires decomposition into independent units.`;

const USER_INTERRUPT_INSTRUCTION = `\n\nYou have access to a "check_user_messages" tool (via MCP server "_ccs_user_interrupt"). The user can send clarifications or corrections WHILE you are working. Call check_user_messages BEFORE starting each major step (e.g. before editing files, running commands, or making design decisions). If it returns messages, acknowledge them and adjust your approach. If no messages, continue normally. This check is lightweight — do not skip it.`;

// Only appended when the bot actually has peers. The roster block already lists them;
// without this the bot reads the list as trivia, because nothing tells it the list is
// actionable. Says "after you finish" twice on purpose — the failure mode in testing was
// a bot calling message_bot and then writing its answer as if the reply had come back.
const BOTS_DISPATCH_INSTRUCTION = `\n\nYou can hand work to any bot in the roster above with the "message_bot" tool (MCP server "_ccs_bots"): message_bot(handle, task). Use it when the work genuinely belongs to someone else's specialty — not to split your own task or to ask a peer's opinion. The bot runs AFTER you finish your turn, in the same conversation, and the user sees its answer directly. You will NOT see its reply, so never write as if you had: finish your own answer completely, and mention the hand-off in one line. Write "task" so it stands alone — the callee sees only that text, not this conversation.`;

// Status line + tool call instructions (~100 tokens vs original ~170)
const STATUS_LINE_INSTRUCTION = `\n\nIMPORTANT: Always end your response with a single clear status line separated by "---". Use one of these patterns:
- "✅ Done — [brief summary of what was completed]." when the task is fully finished.
- "⏳ In progress — [what's happening now and what comes next]." when you're still working and will continue. Your turn ENDS when you write this line — nothing resumes it. Never use it to announce that you are waiting on something you cannot observe; either wait for that inside this turn, or finish and say plainly what the user must do next.
- "❓ Waiting for input — [what you need from the user]." when you need the user to answer or decide something. If the "ask_user" tool is available, CALL IT — a question written only as text ends your turn and leaves the user with nothing to answer into.
- "⚠️ Blocked — [what went wrong and what's needed to proceed]." when something prevents you from continuing.
This status line must always be the very last thing in your response. Never skip it.`;

const TOOL_CALL_INSTRUCTION = `\n\nCRITICAL: After finishing tool calls (Read, Bash, Edit, Write, Grep, etc.), you MUST write a final text response with the status line. NEVER end your turn on a tool call without a text summary. The user cannot see tool results — they only see your text. If you called tools, summarize what you found or did in 1-3 sentences, then add the "---" status line.`;

// Background shells are the concrete case the status-line rule keeps losing. A run
// that starts one and then writes "I'll wait for it and continue" ends as a clean
// end_turn, so no auto-continue rung fires — and there is nothing to resume it:
// this is a headless `claude -p`, the process exits and takes the background shell
// with it. The chat printed "✅ Done" over work that had not happened.
// The run loops now spend one extra run harvesting such a task, but a turn that
// never strands one is strictly better than a turn that gets rescued.
const BACKGROUND_TASK_INSTRUCTION = `\n\nBACKGROUND TASKS: if you start anything with run_in_background (or any command that keeps running after the call returns), you MUST collect its result inside this same turn — poll BashOutput, or read the log it writes, until it is done. Your turn does not resume: there is no later moment in which you get that output. Never end a turn saying you will wait for a background job, check on it later, or continue once it finishes. If a job is genuinely too long to wait for, finish the turn by telling the user it is still running and exactly how to check it.`;


// Mandatory verification suffix — appended to every Kanban task prompt.
// Stays in context on --resume turns because it is part of the first user message.
const TASK_VERIFICATION_SUFFIX = `

---
## MANDATORY POST-TASK VERIFICATION

After completing all work above, run this verification loop BEFORE finishing:

### Step 1 — Requirements Audit
Re-read the task and list every requirement explicitly (numbered).

### Step 2 — Proof of Completion
For each requirement: run a command or inspect output that PROVES it is satisfied.
Do NOT skip — execute actual commands and show the output.

### Step 3 — Fix & Re-verify
If any check fails: fix it immediately, then re-run the exact check to confirm it passes.

### Step 4 — Self-Audit
Ask: "If a senior engineer reviews this right now, would they approve without any changes?"
If the answer is no — fix the issues first.

### Verification Report (required, always at the end)
\`\`\`
VERIFICATION:
✅ [requirement 1]: [command / output as proof]
✅ [requirement 2]: [command / output as proof]
❌ [requirement N]: ISSUE FOUND → FIXED: [what was done] → ✅ confirmed
FINAL: ✅ All requirements verified [/ ⚠️ N issues found and fixed]
\`\`\``;

/**
 * Build system prompt for a chat turn.
 * Caches by sorted skill IDs + UI language to avoid rebuilding identical prompts.
 * @param {string[]} skillIds - active skill IDs
 * @param {object} config - merged config with skills definitions and UI language
 * @returns {string} assembled system prompt
 */
function buildSystemPrompt(skillIds, config) {
  const uiLang = config.lang || 'en';
  const cacheKey = [...skillIds].sort().join('|') + `|lang:${uiLang}`;
  const cached = _systemPromptCache.get(cacheKey);
  if (cached) return cached;

  let prompt = BASE_SYSTEM_INSTRUCTIONS;

  // Language instruction: reasoning in English, user-facing in UI language
  const langName = LANG_NAMES[uiLang] || 'English';
  prompt += `\n\nLANGUAGE: All internal reasoning, thinking, and inter-agent communication MUST be in English (token-efficient). All user-facing text (responses, explanations, questions) MUST be in ${langName}.`;

  for (const sid of skillIds) {
    const s = config.skills[sid];
    if (!s) continue;
    const resolvedFile = resolveSkillFile(s.file);
    const content = getSkillContent(resolvedFile);
    if (!content) continue;
    if (s.plugin) {
      const skillDir = s.skillDir || path.dirname(resolvedFile);
      const pluginRoot = s.pluginRoot || path.resolve(skillDir, '..', '..');
      prompt += `\n\n--- SKILL: ${s.label} ---\nPLUGIN CONTEXT:\n- Plugin root: ${pluginRoot}\n- Skill directory: ${skillDir}\n- If the skill text references \${CLAUDE_PLUGIN_ROOT}, use the plugin root above.\n- Relative paths like references/, examples/, and scripts/ are relative to the skill directory above.\n${content}`;
      continue;
    }
    prompt += `\n\n--- SKILL: ${s.label} ---\n${content}`;
  }

  prompt += ASK_USER_INSTRUCTION;
  prompt += NOTIFY_USER_INSTRUCTION;
  prompt += SET_UI_STATE_INSTRUCTION;
  prompt += USER_INTERRUPT_INSTRUCTION;
  prompt += STATUS_LINE_INSTRUCTION;
  prompt += TOOL_CALL_INSTRUCTION;
  prompt += BACKGROUND_TASK_INSTRUCTION;

  // Evict oldest if cache full
  if (_systemPromptCache.size >= MAX_PROMPT_CACHE_SIZE) {
    const oldest = _systemPromptCache.keys().next().value;
    _systemPromptCache.delete(oldest);
  }
  _systemPromptCache.set(cacheKey, prompt);
  return prompt;
}

// ============================================
// LLM-BASED TASK CLASSIFIER (haiku)
// ============================================
// Single haiku call returns both specialist skills AND a short chat title.
// Replaces client-side keyword matching + ugly message truncation.
// Haiku via CLI → ~10-15s (CLI overhead), but runs before main agent.
const CLASSIFY_TIMEOUT_MS = 45000;

async function classifyTask(userMessage, currentSkills, config, workdir) {
  // Filter out meta/system skills that are never useful for task classification
  const CLASSIFIER_SKIP = /^auto-mode$|:cancel$|:help$|:doctor$|:setup$|:omc-setup$|:release$|:skill$|:learner$|:local-skills-setup$|:mcp-setup$|:hud$|:note$|:psm$|:project-session-manager$|:learn-about-omc$/;
  const catalog = Object.entries(config.skills || {})
    .filter(([id]) => !CLASSIFIER_SKIP.test(id))
    .map(([id, s]) => {
      const label = (s.label || id).replace(/^\S+\s/, '');
      const desc = s.description || '';
      const kw = Array.isArray(s.keywords) && s.keywords.length ? ` [${s.keywords.join(', ')}]` : '';
      return `- ${id}: ${label} — ${desc}${kw}`;
    })
    .join('\n');

  const currentCtx = currentSkills.length
    ? `\nCurrently active: ${currentSkills.filter(id => id !== 'auto-mode').join(', ')}`
    : '';

  const prompt = `Specialists:\n${catalog}${currentCtx}\n\nUser task: "${userMessage.substring(0, 600)}"`;

  const cli = new ClaudeCLI({ cwd: workdir });

  return new Promise((resolve) => {
    let fullText = '';
    let settled = false;
    const fallback = { skills: [], title: '' };
    const timer = setTimeout(() => {
      if (!settled) { settled = true; resolve(fallback); }
    }, CLASSIFY_TIMEOUT_MS);

    cli.send({
      prompt,
      model: 'haiku',
      maxTurns: 1,
      settingSources: 'user', // skip project CLAUDE.md — service call, everything explicit
      tools: '',           // disable all built-in tools (--tools "")
      mcpServers: {},
      systemPrompt: 'You are a task classifier. Analyze the user task and:\n1. Select 1-4 most relevant specialist IDs from the list\n2. Generate a short chat title (3-7 words, in the SAME language as user\'s message)\n\nRules:\n- Match the INTENT and DOMAIN of the task to specialists. The user may write in any language — match meaning, not exact words.\n- When the task clearly relates to a domain (design, UI, UX, security, backend, frontend, etc.) — always select ALL matching specialists from the list, including plugin specialists (IDs starting with "plugin:").\n- For coding tasks — select the most relevant engineering specialist(s).\n- Prefer selecting a relevant specialist over skipping. When in doubt, include it.\n- Plugin skills (IDs like "plugin:name:skill") are equally valid — select them when their description matches the task.\n- Skip only: generic meta/system/setup/cancel skills, and pure general-knowledge questions with no coding/design/engineering aspect.\n- Use the keywords field [in brackets] (if present) to improve matching — they describe typical tasks for each specialist.\n- Return the EXACT skill IDs as shown in the list. Copy them precisely, including any "plugin:" prefix.\n\nReturn ONLY a JSON object: {"skills":["id1","id2"],"title":"Short title here"}\nNo explanation, no markdown.',
    })
    .onText(t => { fullText += t; })
    .onDone(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        const match = fullText.match(/\{[\s\S]*\}/);
        if (match) {
          const parsed = JSON.parse(match[0]);
          const rawSkills = parsed.skills || [];
          const skills = rawSkills.filter(id => typeof id === 'string' && config.skills[id] && id !== 'auto-mode');
          const rejected = rawSkills.filter(id => typeof id === 'string' && !config.skills[id]);
          const title = typeof parsed.title === 'string' ? parsed.title.trim().substring(0, 80) : '';
          if (rejected.length) log.warn('[classify] Haiku returned unknown skill IDs', { rejected });
          log.info('[classify] raw response', { rawSkills, accepted: skills, title });
          resolve({
            skills: skills.length > 0 && config.skills['auto-mode'] ? ['auto-mode', ...skills] : skills,
            title,
          });
          return;
        }
        log.warn('[classify] No JSON found in Haiku response', { fullText: fullText.substring(0, 300) });
        resolve(fallback);
      } catch {
        resolve(fallback);
      }
    })
    .onError(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(fallback);
    });
  });
}

// ============================================
// PROJECTS
// ============================================
function loadProjects() { try { return JSON.parse(fs.readFileSync(PROJECTS_FILE, 'utf-8')); } catch { return []; } }
function saveProjects(p) { const d=path.dirname(PROJECTS_FILE); if(!fs.existsSync(d)) fs.mkdirSync(d,{recursive:true}); atomicWriteJSON(PROJECTS_FILE, p); }

// ============================================
// WORKTREE ISOLATION — see docs/superpowers/specs/2026-08-25-worktree-isolation-design.md
// ============================================
// Namespaces the worktree path by project. A registered project keeps its own id;
// most sessions run against the bare default WORKDIR with no project record at
// all, so those get a stable hash of the resolved root instead.
function _worktreeProjectSlug(root) {
  let resolved; try { resolved = path.resolve(root); } catch { resolved = String(root); }
  const proj = loadProjects().find(p => { try { return path.resolve(p.workdir) === resolved; } catch { return false; } });
  if (proj) return proj.id;
  return crypto.createHash('sha1').update(resolved).digest('hex').slice(0, 12);
}

/**
 * Creates (or reuses) a per-unit git worktree so a chat/terminal session or an
 * autonomous task never writes into the same directory another one is using —
 * holds for all three write channels (claude CLI, tmux pane, Telegram bot)
 * because it is filesystem isolation, not an interceptable lock.
 *
 * Returns null for a remote project (out of scope — different filesystem
 * boundary) or when no local root is given at all. Throws GIT_UNAVAILABLE
 * when git is missing — session/task creation must hard-block, not silently
 * fall back to the shared workdir that isolation exists to remove.
 * @param {'session'|'task'} kind
 * @param {string} unitId
 * @param {string|null} requestedWorkdir
 */
function setupUnitWorktree(kind, unitId, requestedWorkdir) {
  // No workdir at all means "not tied to a project" — a legitimate, distinct state
  // (see test/global-workspace.test.js: a task with no workdir keeps workdir=NULL
  // in the aggregation instead of being folded into a phantom default-WORKDIR
  // project). Defaulting to the global WORKDIR here would silently attribute it
  // to one.
  if (!requestedWorkdir) return null;
  if (isRegisteredRemoteWorkdir(requestedWorkdir)) return null;
  const root = requestedWorkdir;
  if (!WM.gitAvailable()) {
    const err = new Error('Git is required for session isolation but is not available on this server');
    err.code = 'GIT_UNAVAILABLE';
    throw err;
  }
  // Every git step below can fail for an environment reason that has nothing to do
  // with this request — no identity configured, a read-only mount, a stale index
  // lock. Those used to travel out of here as a bare throw and were reported only
  // as a dead HTTP request: the v7.10.0 release candidate failed CI as
  // `SocketError: other side closed`, with nothing anywhere saying `git`. Whatever
  // else happens, the reason is now on the record before it propagates.
  try {
    const defaultBranch = WM.ensureGitInitialized(root);
    const slug = _worktreeProjectSlug(root);
    const worktreeDir = WM.worktreePath(APP_DIR, slug, `${kind}-${unitId}`);
    const branch = WM.branchNameFor(kind, unitId);
    WM.ensureWorktree({ projectDir: root, worktreeDir, branch });
    return { workdir: worktreeDir, git_root: root, git_branch: branch, defaultBranch };
  } catch (e) {
    log.error('worktree setup failed', {
      kind, unitId, root,
      message: e?.message,
      // execFileSync puts git's own diagnosis on stderr, not in the message.
      stderr: String(e?.stderr || '').slice(0, 500),
    });
    throw e;
  }
}

// A task's worktree is cut when its CARD is created. A task that depends on another is created
// before that one runs and merges, so by the time the dependency gate lets it start, the code it
// depends on is on the default branch but not in the tree the agent will work in. Bring the tree
// up to date first — fast-forward only, and only when the task has done nothing of its own yet
// (worktree-manager.syncWorktreeToDefault). Chain members are left alone: they share one tree and
// session, so "the previous task's work" is already in it. Never throws; a failure is the old
// behaviour.
function syncDependentWorktree(task) {
  try {
    if (!task || task.chain_id || !task.git_root || !task.workdir || !task.git_branch) return null;
    let deps = [];
    try { deps = JSON.parse(task.depends_on || '[]'); } catch {}
    if (!Array.isArray(deps) || !deps.length) return null;
    const r = WM.syncWorktreeToDefault({
      worktreeDir: task.workdir, projectDir: task.git_root,
      defaultBranch: WM.getDefaultBranch(task.git_root), branch: task.git_branch,
    });
    if (r.synced) log.info('dependent task worktree brought up to date', { taskId: task.id, commits: r.behind, branch: task.git_branch });
    else if (r.reason === 'error') log.warn('could not bring the dependent task worktree up to date', { taskId: task.id, error: r.error });
    return r;
  } catch (e) {
    log.warn('could not bring the dependent task worktree up to date', { taskId: task.id, error: e?.message });
    return null;
  }
}

/** Is this worktree still someone else's working directory?
 *
 *  A worktree is shared more often than it looks: a compact continues its origin's
 *  tree, and startTask()'s sidecar session runs in the TASK's tree. Removing it
 *  because one holder was deleted strands the others — and `force: true` means that
 *  removal reports no error at all, so the check has to happen before the call.
 *
 *  Both tables are counted. Counting only `sessions` missed the case that actually
 *  destroys work: a recurring task SURVIVES the deletion of its session (the row is
 *  unlinked, not deleted) and its auto-merge is deliberately skipped, so that
 *  worktree is its live cwd.
 */
function _worktreeStillInUse(workdir, { exceptSession = null, exceptTask = null } = {}) {
  if (!workdir) return false;
  try {
    const s = db.prepare(`SELECT COUNT(*) c FROM sessions WHERE workdir=? AND id<>COALESCE(?, '')`).get(workdir, exceptSession).c;
    const t = db.prepare(`SELECT COUNT(*) c FROM tasks    WHERE workdir=? AND id<>COALESCE(?, '')`).get(workdir, exceptTask).c;
    return (s + t) > 0;
  } catch (e) {
    // Fail SAFE, not fail open. The caller's fallback is removeWorktree(force:true),
    // which destroys a working tree and reports nothing — so a COUNT that failed must
    // read as "in use". Leaving a stale worktree is recoverable; deleting a live one
    // is not.
    log.warn('worktree in-use check failed — keeping the tree', { workdir, err: e?.message });
    return true;
  }
}

/** Mint the ONE worktree a chain runs in, and hand back the pieces every door needs.
 *
 *  Four doors create chains — REST, MCP create_chain, and both dispatch paths — and
 *  each used to write its own `workdir` straight into the rows. Open-coding the
 *  isolation at four sites is exactly how three of them end up isolated and the
 *  fourth does not; this is the single place that decides.
 *
 *  Returns `workdir` even when nothing was minted (no workdir, remote project, git
 *  unavailable), so a caller can always use it: it is then the project root, which is
 *  the behaviour that predates isolation.
 */
function setupChainWorktree(chainId, requestedWorkdir) {
  const wt = setupUnitWorktree('chain', chainId, requestedWorkdir);
  return {
    workdir: wt ? wt.workdir : (requestedWorkdir || null),
    applyChain() { if (wt) stmts.setChainGit.run(wt.workdir, wt.git_root, wt.git_branch, chainId); },
    applySession(sessionId) { if (wt) stmts.setSessionGit.run(wt.workdir, wt.git_root, wt.git_branch, sessionId); },
    // Members carry the columns so the project filter still finds them — getTasks
    // resolves a project with COALESCE(git_root, workdir). Safe because the per-task
    // merge and removal are both gated on `!task.chain_id`.
    applyTask(taskId) { if (wt) stmts.setTaskGit.run(wt.workdir, wt.git_root, wt.git_branch, taskId); },
  };
}

/** Is a completed chain's tree held by anything OTHER than that chain?
 *
 *  The plain refcount cannot answer this: every member and the chain's own session
 *  carry that workdir, so it always counted them and the tree was never removed —
 *  and then the next cycle minted another one, leaking a worktree, a branch and a
 *  session per run. Only holders that are not part of this chain count.
 */
function _chainWorktreeStillInUse(chain, chainTasks) {
  if (!chain?.workdir) return false;
  const mine = new Set((chainTasks || []).map(t => t.id));
  try {
    const sess = db.prepare(`SELECT id FROM sessions WHERE workdir=?`).all(chain.workdir).map(r => r.id);
    if (sess.some(id => id !== chain.session_id)) return true;
    const tasks = db.prepare(`SELECT id, chain_id FROM tasks WHERE workdir=?`).all(chain.workdir);
    return tasks.some(t => t.chain_id !== chain.id && !mine.has(t.id));
  } catch (e) {
    log.warn('chain worktree in-use check failed — keeping the tree', { chainId: chain.id, err: e?.message });
    return true;
  }
}

/** Batch variant of _worktreeStillInUse: every id in `ids` is being deleted, so none
 *  of them counts as a holder. Excluding only the current row lets two holders in one
 *  batch keep each other's tree alive and then both vanish. */
function _worktreeStillInUseExcluding(workdir, ids) {
  if (!workdir) return false;
  try {
    const rows = db.prepare(`SELECT id FROM sessions WHERE workdir=?`).all(workdir).map(r => r.id);
    if (rows.some(id => !ids.has(id))) return true;
    const t = db.prepare(`SELECT COUNT(*) c FROM tasks WHERE workdir=?`).get(workdir).c;
    // A chain owns its tree before any member carries it (setupChainWorktree writes the
    // chain row first), so a chain's session expiring must not take the tree with it.
    // A COMPLETED chain's tree is removed by its own rule; a stale path here only keeps
    // a tree that is already gone.
    const c = db.prepare(`SELECT COUNT(*) c FROM task_chains WHERE workdir=?`).get(workdir).c;
    return t + c > 0;
  } catch (e) {
    log.warn('worktree in-use check failed — keeping the tree', { workdir, err: e?.message });
    return true;
  }
}

/** Worktree isolation for units Telegram creates with direct SQL.
 *
 *  telegram-bot.js does not require server.js — it takes its dependencies through the
 *  constructor, the way getRoster already does — so the policy is injected rather than
 *  imported, and stays defined in one place. Without it a Telegram chat writes into
 *  the project root while a browser chat in the same project writes into its own
 *  worktree, and the browser's merge lands on top of Telegram's uncommitted work.
 *
 *  Returns null when the unit is not isolatable (no workdir, a remote project, git
 *  unavailable); the caller treats that as "stay in the project root", which is the
 *  behaviour that predates isolation.
 */
function _isolateTelegramUnit(kind, unitId, workdir) {
  const wt = setupUnitWorktree(kind, unitId, workdir);
  if (!wt) return null;
  if (kind === 'task') stmts.setTaskGit.run(wt.workdir, wt.git_root, wt.git_branch, unitId);
  else stmts.setSessionGit.run(wt.workdir, wt.git_root, wt.git_branch, unitId);
  return wt;
}

/**
 * Branch-status for the chat UI chip. green/amber/red from git state; purple
 * (merge conflict) overlays the stored git_conflict flag — a conflict happens
 * in git_root, the shared project root, not in the unit's own worktree, so it
 * cannot be recomputed from the worktree alone.
 */
function getUnitGitStatus(row) {
  if (!row || !row.git_root || !row.workdir) return null;
  if (row.git_conflict) return { state: 'purple', branch: row.git_branch, git_root: row.git_root };
  try {
    const defaultBranch = WM.getDefaultBranch(row.git_root);
    const status = WM.getStatus({ worktreeDir: row.workdir, defaultBranch });
    return { ...status, git_root: row.git_root };
  } catch {
    return null;
  }
}

/**
 * The five new-chat dials (#58) resolved for a workdir: project override > global > BUILTIN.
 * Sessions carry no `project_id` column, so the project is matched by workdir the same way
 * /api/activity does. Used as the WS `chat` fallback for a client that omits a field — an
 * older cached SPA, an API client, a hand-built message. Before this it fell to a private
 * literal set (turns 30, model sonnet) that matched neither the toolbar nor BUILTIN, so the
 * same omitted field answered differently depending on which door the turn came through.
 * @param {string|null} workdir
 */
function chatDefaultsForWorkdir(workdir) {
  let proj = null;
  if (workdir) {
    let key; try { key = path.resolve(workdir); } catch { key = workdir; }
    proj = loadProjects().find(p => {
      try { return path.resolve(p.workdir) === key; } catch { return false; }
    }) || null;
  }
  // The FLAT effective row, not the {effective, global, overridden} envelope the
  // REST endpoints hand the browser: callers here want a value per dial.
  return chatDefaults.resolveChatDefaults(loadMergedConfig().chatDefaults, proj && proj.defaults).effective;
}

/**
 * Get notification context (session title + project name) for enriching notification payloads.
 * @param {string} sessionId - session ID to look up
 * @returns {{ sessionTitle: string|null, projectName: string|null }}
 */
function getNotificationContext(sessionId) {
  if (!sessionId) return { sessionTitle: null, projectName: null };
  try {
    const sess = stmts.getSession.get(sessionId);
    if (!sess) return { sessionTitle: null, projectName: null };
    const sessionTitle = (sess.title && !DEFAULT_SESSION_TITLES.has(sess.title)) ? sess.title : null;
    let projectName = null;
    const sessWd = sess.git_root || sess.workdir;
    if (sessWd) {
      const proj = loadProjects().find(p => p.workdir === sessWd);
      projectName = proj?.name || null;
    }
    return { sessionTitle, projectName };
  } catch {
    return { sessionTitle: null, projectName: null };
  }
}

function loadRemoteHosts() { try { return JSON.parse(fs.readFileSync(REMOTE_HOSTS_FILE, 'utf-8')); } catch { return []; } }
function saveRemoteHosts(h) { const d=path.dirname(REMOTE_HOSTS_FILE); if(!fs.existsSync(d)) fs.mkdirSync(d,{recursive:true}); atomicWriteJSON(REMOTE_HOSTS_FILE, h); }

// ─── SSH password encryption (AES-256-GCM, persistent key) ───────────────────
// Key is generated once and stored in data/hosts.key (600 perms).
// Stored format: "enc:<base64(16-byte-IV + 16-byte-authTag + ciphertext)>"
// Prefix "enc:" enables backward compatibility with existing plaintext entries.
function _loadOrCreateHostsKey() {
  try { const k = fs.readFileSync(HOSTS_KEY_FILE); if (k.length === 32) return k; } catch {}
  const k = crypto.randomBytes(32);
  const d = path.dirname(HOSTS_KEY_FILE);
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(HOSTS_KEY_FILE, k, { mode: 0o600 });
  return k;
}
const HOSTS_ENCRYPT_KEY = _loadOrCreateHostsKey();

function encryptPassword(plain) {
  if (!plain) return '';
  const iv  = crypto.randomBytes(16);
  const c   = crypto.createCipheriv('aes-256-gcm', HOSTS_ENCRYPT_KEY, iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return 'enc:' + Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}

function decryptPassword(stored) {
  if (!stored) return '';
  if (!stored.startsWith('enc:')) return stored; // backward compat: plaintext
  try {
    const buf = Buffer.from(stored.slice(4), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', HOSTS_ENCRYPT_KEY, buf.subarray(0, 16));
    d.setAuthTag(buf.subarray(16, 32));
    return d.update(buf.subarray(32)).toString('utf8') + d.final('utf8');
  } catch { return ''; }
}

// A remote project keeps its own copy of the host's SSH password. Projects created
// before encryption landed stored it as plaintext, and decryptPassword's
// backward-compat branch reads plaintext happily — so those rows were never upgraded
// and sat readable on disk indefinitely. Rewrite them once, at boot.
(function migratePlaintextProjectPasswords() {
  try {
    const projects = loadProjects();
    let n = 0;
    for (const pr of projects) {
      if (pr.password && !String(pr.password).startsWith('enc:')) {
        pr.password = encryptPassword(String(pr.password));
        n++;
      }
    }
    if (n) { saveProjects(projects); log.info('encrypted plaintext project passwords', { count: n }); }
  } catch (e) {
    log.warn('project password migration skipped', { err: e.message });
  }
})();

// testSshConnection is now exported from claude-ssh.js (uses ssh2 library, supports password auth)

// ============================================
// EXECUTION ENGINES
// ============================================

// Maximum number of auto-continue attempts when agent hits --max-turns limit.
// Each continue resumes the session, giving the agent another maxTurns window.
const MAX_AUTO_CONTINUES = 3;
const MAX_RATE_LIMIT_WAITS = 3;
const MAX_RATE_LIMIT_WAIT_MS = 30 * 60 * 1000; // 30 min — skip auto-wait if reset is further out
const MIN_RATE_LIMIT_WAIT_MS = 10 * 1000; // 10s floor to avoid rapid-fire retries
// Transient server-side overload (HTTP 429/529 "temporarily limiting requests") — a brief
// throttle, NOT the account usage quota. Short pause + retry (per "15–30s" guidance), not the
// long reset-based wait above. Backoff grows mildly so a sustained throttle eases off.
const MAX_OVERLOAD_RETRIES = 5;
const OVERLOAD_BACKOFF_BASE_MS = 20 * 1000; // 20s — first pause
const OVERLOAD_BACKOFF_STEP_MS = 10 * 1000; // +10s per subsequent attempt
const OVERLOAD_BACKOFF_MAX_MS = 60 * 1000;  // cap at 60s
// Account usage-quota limit (#27) — "You've hit your session limit · resets 11pm (Europe/Paris)".
// The turn is NOT a completed task: the card is re-queued (status='todo') at the reset time and
// the ordinary 15s scheduler tick resumes it. Bounded, so a misparsed reset cannot loop forever.
const MAX_USAGE_LIMIT_PAUSES = 8;
const USAGE_LIMIT_FALLBACK_WAIT_S = 30 * 60; // 30 min when the banner carries no reset time
const USAGE_LIMIT_TAIL_CHARS = 2000;         // only the tail of a run can hold the stop banner

// Sleep that resolves on timeout or when signal fires (whichever first)
function _sleepAbortable(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return; }
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// ─── #196 — scheduled chat resumes ─────────────────────────────────────────────────────
//
// A chat stopped by the account usage quota is not finished work, and the promise to finish
// it has to survive a restart (the reset can be hours away). The row is written here, the
// decision and the wording live in chat-resume.js, and the tick at the bottom of this block
// dispatches the resume through the session's own socket — the only thing in this server
// that can drive processChat, which is scoped to the WebSocket that owns the turn.
const chatResumeStmts = {
  // One row per session: a second stop before the first fired simply moves the deadline.
  upsert: db.prepare(`INSERT INTO chat_resumes (session_id,resume_at,prompt,reason) VALUES (?,?,?,?)
    ON CONFLICT(session_id) DO UPDATE SET resume_at=excluded.resume_at, prompt=excluded.prompt, reason=excluded.reason`),
  get: db.prepare(`SELECT * FROM chat_resumes WHERE session_id=?`),
  del: db.prepare(`DELETE FROM chat_resumes WHERE session_id=?`),
  due: db.prepare(`SELECT * FROM chat_resumes WHERE resume_at<=? ORDER BY resume_at LIMIT 20`),
  bumpPauses: db.prepare(`UPDATE sessions SET usage_limit_pauses=COALESCE(usage_limit_pauses,0)+1 WHERE id=?`),
  clearPauses: db.prepare(`UPDATE sessions SET usage_limit_pauses=0 WHERE id=?`),
};

/**
 * Turn a quota stop into a scheduled resume, or explain why this one gets none.
 * @returns {{action:'schedule'|'exhausted'|'skip', resumeAt?:number, notice:string}}
 */
function scheduleChatResume({ sessionId, tabId, limit, weekly = false, now = Date.now() } = {}) {
  const sess = sessionId ? stmts.getSession.get(sessionId) : null;
  const plan = chatResume.planResume({
    limit,
    nowSec: Math.floor(now / 1000),
    pauses: sess?.usage_limit_pauses || 0,
    maxPauses: MAX_USAGE_LIMIT_PAUSES,
    fallbackWaitSec: USAGE_LIMIT_FALLBACK_WAIT_S,
    weekly,
  });
  if (plan.action !== 'schedule') {
    log.warn('usage-limit-no-resume', { sessionId, action: plan.action, reason: plan.reason });
    return { action: plan.action, notice: chatResume.stopNotice(plan) };
  }
  try {
    chatResumeStmts.upsert.run(sessionId, plan.resumeAt, chatResume.RESUME_PROMPT, plan.reason);
    chatResumeStmts.bumpPauses.run(sessionId);
  } catch (e) {
    // The notice is still worth showing: the turn is over either way, and the wording tells
    // the user to send a message rather than wait for a resume that was never stored.
    log.error('chat resume persist failed', { sessionId, err: e.message });
    return { action: 'failed', notice: chatResume.stopNotice({ action: 'failed', reason: 'the resume could not be saved' }) };
  }
  const frame = { type: 'chat_resume_scheduled', sessionId, resumeAt: plan.resumeAt, timeZone: limit?.timeZone || null, ...(tabId ? { tabId } : {}) };
  try { broadcastToSession(sessionId, frame); } catch {}
  log.warn('usage-limit-resume-scheduled', { sessionId, resumeAt: new Date(plan.resumeAt * 1000).toISOString(), reason: plan.reason });
  return {
    action: 'schedule',
    resumeAt: plan.resumeAt,
    notice: chatResume.resumeNotice({ resumeAt: plan.resumeAt, timeZone: limit?.timeZone, message: limit?.message }),
  };
}

// Every 15s: fire the resumes whose reset has passed. Nothing else in the server reads the
// table, so a row that is dispatched here is deleted FIRST — the same invariant queued_messages
// states: re-running a chat turn bills again and can edit files twice, losing one row cannot.
const CHAT_RESUME_TICK_MS = Number(process.env.CCS_CHAT_RESUME_MS) > 0 ? Number(process.env.CCS_CHAT_RESUME_MS) : 15000; // env: a test hook
function dispatchDueChatResumes(now = Date.now()) {
  let rows = [];
  try { rows = chatResumeStmts.due.all(Math.floor(now / 1000)); } catch (e) { log.error('chat resume scan failed', { err: e.message }); return 0; }
  let fired = 0;
  for (const row of rows) {
    const sess = stmts.getSession.get(row.session_id);
    if (!sess) { try { chatResumeStmts.del.run(row.session_id); } catch {} continue; }
    // A live turn owns the chat; dispatching now would only queue a second turn behind it.
    if (isSessionLive(row.session_id)) continue;
    const watchers = sessionWatchers.get(row.session_id);
    const live = watchers ? [...watchers].find(w => w.readyState === 1) : null;
    // No page is watching this chat, and nothing here can drive a chat turn without the
    // socket that owns processChat. The row WAITS — durably, unlike the old in-memory wait —
    // and fires on the first tick after the chat is opened again.
    if (!live) continue;
    try { chatResumeStmts.del.run(row.session_id); } catch {}
    let mcp = [], skills = [];
    try { mcp = JSON.parse(sess.active_mcp || '[]'); } catch {}
    try { skills = JSON.parse(sess.active_skills || '[]'); } catch {}
    // Rebuilt from the SESSION row, not from whatever the last browser had selected — the
    // same rule resume_interrupted states, and for the same reason: a stored chat must not
    // come back on another model, mode or skill set than the one it was cut off in.
    const frame = {
      type: 'chat', sessionId: row.session_id, tabId: row.session_id,
      text: row.prompt, retry: true, resumeReason: 'usage_limit',
      ...(sess.max_turns != null ? { maxTurns: sess.max_turns } : {}),
      ...(sess.effort != null ? { effort: sess.effort } : {}),
      ...(sess.workdir ? { workdir: sess.workdir } : {}),
      skills, mcpServers: mcp,
      mode: sess.mode || 'auto', agentMode: sess.agent_mode || 'single',
      model: sess.model || 'sonnet',
      ...(sess.run_engine === 'subscription' ? { engine: 'subscription' } : {}),
    };
    try {
      live.emit('message', JSON.stringify(frame));
      fired++;
      log.info('usage-limit-resume-fired', { sessionId: row.session_id, resumeAt: row.resume_at });
    } catch (e) {
      // The row is already gone; say so plainly rather than leave a silent gap.
      log.error('chat resume dispatch failed', { sessionId: row.session_id, err: e.message });
      try { broadcastToSession(row.session_id, { type: 'text', text: '\n\n⚠️ **Usage limit** — the scheduled resume could not be started. Send a message to continue.\n\n', sessionId: row.session_id, tabId: row.session_id }); } catch {}
    }
  }
  return fired;
}
setInterval(() => { try { dispatchDueChatResumes(); } catch (e) { log.warn('chat resume tick failed', { err: e.message }); } }, CHAT_RESUME_TICK_MS).unref();

// Turn the CLI's stop `subtype` (plus whatever landed on stderr) into a sentence a
// user can act on. Kept next to isResettableClaudeSessionError because both read the
// same two fields, and both are the only places that interpret them.
function describeStopReason(subtype, errorText = '') {
  const err = (errorText || '').trim();
  if (subtype === 'error_max_turns') return 'it kept hitting the per-run turn limit (raise "Max turns" for this chat)';
  if (subtype === 'error_during_execution') return 'the agent errored mid-run';
  if (/SSH (error|connection|stream|exec)|timed out|ECONNRESET|Host not found|auth failed/i.test(err)) {
    return `the SSH connection to the remote host kept failing (${err.split('\n')[0].substring(0, 160)})`;
  }
  if (err) return `last error: ${err.split('\n')[0].substring(0, 160)}`;
  if (subtype) return `the run kept ending as "${subtype}"`;
  return 'the run kept ending before the agent finished';
}

function isResettableClaudeSessionError(errorText = '') {
  return /Invalid signature in thinking block|invalid session|session .* not found|could not find .*session|no conversation found|resume .*failed|failed to resume|conversation .* not found/i.test(errorText || '');
}

/** Mirror one status notice into the chat buffer (trimmed to MAX_CHAT_BUFFER) and
 *  down the socket. The caller still does its own `fullText += notice` FIRST, so the
 *  order of effects is exactly what the hand-rolled copies did.
 *
 *  Twenty-six copies of it lived in `runCliSingle` and `runSshSingle`, and each had
 *  to get the same two details right — the buffer tail-trim and the conditional
 *  `tabId` spread — where one that missed either grew the buffer without bound or
 *  delivered into the wrong tab.
 *
 *  The `onText` handlers keep their own inline copy on purpose: that is streamed model
 *  output, not a status notice. It also writes `stmts.setPartialText` on a timer
 *  (PARTIAL_TEXT_EVERY_MS), so folding it in here would put a SQLite write behind a "send a notice" name.
 *  Runners outside these two loops (taskWorker, the multi-agent members, bots) are
 *  untouched too — they buffer into `taskBuffers`, tag frames with `agent:`, or persist
 *  only, so they are structurally similar rather than the same thing.
 *
 *  `restartAvailable` is a FLAG, not a free-form object. An `extra` spread would sit
 *  between `text` and `tabId` and let a future caller silently overwrite `type` or
 *  `text`, or leak a `tabId` the frame is not supposed to carry. The two keys the
 *  restart affordance needs are the only ones any caller has ever attached, so they
 *  are named here and the frame's key order is fixed by construction.
 */
function emitTurnNotice({ ws, sessionId, tabId, text, restartAvailable }) {
  const cb = (chatBuffers.get(sessionId) || '') + text;
  chatBuffers.set(sessionId, cb.length > MAX_CHAT_BUFFER ? cb.slice(-MAX_CHAT_BUFFER) : cb);
  const frame = { type: 'text', text };
  if (restartAvailable) { frame.session_restart_available = true; frame.sessionId = sessionId; }
  if (tabId) frame.tabId = tabId;
  try { ws.send(JSON.stringify(frame)); } catch {}
}

// --- CLI Single Agent ---
async function runCliSingle(p) {
  const { prompt, userContent, systemPrompt, mcpServers, model, maxTurns, ws, sessionId, abortController, claudeSessionId, forkSession, mode, workdir, tabId, name, effort } = p;
  const mp = mode==='planning' ? 'MODE: PLANNING ONLY. Analyze, plan, DO NOT modify files.\n\n' : mode==='task' ? 'MODE: EXECUTION.\n\n' : '';
  const sp = (mp + (systemPrompt||'')).trim() || undefined;
  // MCP tools must use the mcp__<serverName>__<toolName> format in allowedTools
  const mcpTools = ['mcp___ccs_set_ui_state__set_ui_state', 'mcp___ccs_ask_user__ask_user', 'mcp___ccs_notify__notify_user', 'mcp___ccs_user_interrupt__check_user_messages'];
  const tools = mode==='planning'
    ? ['View','GlobTool','GrepTool','ListDir','ReadNotebook', ...mcpTools]
    : ['Bash','View','GlobTool','GrepTool','ReadNotebook','NotebookEditCell','ListDir','SearchReplace','Write', ...mcpTools];
  const effectiveMaxTurns = maxTurns || 30;
  let fullText = '', fullThinking = '', newCid = claudeSessionId, lastPartialAt = 0;
  let currentPrompt = prompt;
  let continueCount = 0;
  let rateLimitWaitCount = 0;
  let overloadRetryCount = 0;
  // Background-harvest runs spent this turn (issue: "waiting for a background task"
  // that nothing ever resumes). Capped by run-continuation.MAX_BACKGROUND_NUDGES.
  let bgNudges = 0;
  // TURN-level, deliberately not per-run. A rescue run that answers in text and
  // touches no tool has no counts of its own; if the debt lived inside runOnce it
  // would reset to zero there and the turn would claim success — the original bug,
  // one run later. The rule itself lives in run-continuation.js so the local and
  // remote loops cannot drift apart.
  const bgState = runContinuation.newBackgroundState();
  const toolCalls = new Map();   // tool_use id -> { row, shown } for this turn: where an answer goes (9.0.0, T3)
  // Usage of the most recent assistant turn (real context-window occupancy at the
  // end). Persists across auto-continue iterations; the last write wins.
  let lastTurnUsage = null;
  // First invocation carries attachments; subsequent auto-continues do not
  let currentContentBlocks = Array.isArray(userContent) ? userContent : null;

  const cli = new ClaudeCLI({ cwd: workdir || WORKDIR });
  let pendingFork = !!forkSession; // only fork on first CLI call

  // Run a single CLI invocation and return { resultData, sid, errorText, rateLimitInfo }
  const runOnce = (runPrompt, contentBlocks, resumeId) => new Promise((resolve) => {
    let resultData = null;
    let errorText = '';
    let rateLimitInfo = null;
    let _done = false;
    const _finish = (sid) => { if (!_done) { _done = true; resolve({ resultData, sid, errorText, rateLimitInfo }); } };
    const useFork = pendingFork; pendingFork = false;

    // Inject PreToolUse + Stop hooks for mid-task interrupt delivery via --settings.
    // PreToolUse covers tasks that call tools; Stop closes the gap for text-only answers
    // (or the text tail after the last tool call), where a user clarification would
    // otherwise be drained undelivered in finally (see pendingInterrupts cleanup below).
    // Both consume the same one-shot queue, so an emptied queue makes the next Stop
    // approve — no infinite loop.
    const interruptCmd = `"${NODE_CMD}" "${helperPath('hooks', 'check-interrupt.js')}"`;
    const interruptHookSettings = {
      hooks: {
        PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: interruptCmd, timeout: 3 }] }],
        Stop: [{ hooks: [{ type: 'command', command: interruptCmd, timeout: 3 }] }],
      },
    };
    const interruptEnv = {
      CCS_INTERRUPT_URL: `http://127.0.0.1:${PORT}`,
      CCS_INTERRUPT_SESSION: sessionId,
      CCS_INTERRUPT_SECRET: INTERRUPT_SECRET,
    };

    cli.send({ prompt: runPrompt, contentBlocks, sessionId: resumeId, model, maxTurns: effectiveMaxTurns, systemPrompt: sp, mcpServers, allowedTools: tools, abortController, forkSession: useFork, extraEnv: interruptEnv, extraSettings: interruptHookSettings, name, effort })
      .onText(t => {
        // A stopped turn says nothing more. The CLI is killed on abort, but what it had already written sits in the
        // pipe and is still read — and with text arriving a few words at a time that is dozens of frames, which the
        // page drew as a second bubble under the "Stopped" one while the database kept them too. See stream-stop.test.js.
        if (abortController?.signal?.aborted) return;
        fullText += t;
        { const _cb = (chatBuffers.get(sessionId) || '') + t; chatBuffers.set(sessionId, _cb.length > MAX_CHAT_BUFFER ? _cb.slice(-MAX_CHAT_BUFFER) : _cb); }
        ws.send(JSON.stringify({ type:'text', text:t, ...(tabId ? { tabId } : {}) }));
        if (Date.now() - lastPartialAt >= PARTIAL_TEXT_EVERY_MS) {
          lastPartialAt = Date.now();
          try { stmts.setPartialText.run(fullText, sessionId); } catch {}
        }
      })
      .onThinking(t => { if (abortController?.signal?.aborted) return; fullThinking += t; ws.send(JSON.stringify({ type:'thinking', text:t, ...(tabId ? { tabId } : {}) })); })
      .onTool((name, inp, useId) => {
        // Before the MCP early-return: a background launch is a fact about the run,
        // not about how this particular tool is rendered.
        runContinuation.applyBackgroundTool(bgState, name, inp);
        if (toolInput.isHiddenTool(name)) {
          noteToolCall(toolCalls, useId, addToolRow(sessionId, name, inp, null, fullText.length), false);
          return;
        }
        // AskUserQuestion (the CLI's own question tool) deliberately falls through to the
        // generic tool block; 9b9d8b9 used to drop it here, so the user saw a silent gap
        // where a question should be. Two things that commit got wrong, recorded so nobody
        // reinstates the branch: the bogus "ask card" it was killing came from the `Task*`
        // family (`'task'.includes('ask')` is true in the old substring filter), not from
        // AskUserQuestion; and bypass did NOT auto-resolve this tool on CLI 2.1.59.
        // On 2.1.228 the tool is gated out of headless runs entirely (isEnabled() is false
        // when non-interactive without --permission-prompt-tool), so this line is insurance
        // for older and future builds rather than a live path. Visible-but-unanswerable is
        // the honest behaviour — `claude -p` has stdin closed, so an answerable card would
        // be a lie. Do not add one back unless the CLI gains a way to receive the answer.
        const _id = toolInput.cleanToolUseId(useId);
        ws.send(JSON.stringify(toolFrame(name, inp, { ...(_id ? { id: _id } : {}), ...(tabId ? { tabId } : {}) })));
        noteToolCall(toolCalls, useId, addToolRow(sessionId, name, inp, null, fullText.length), true);
      })
      .onToolResult(r => {
        const f = saveToolResult(sessionId, toolCalls, r, tabId ? { tabId } : {});
        if (f) ws.send(JSON.stringify(f));
      })
      .onSessionId(sid => { newCid = sid; try { stmts.updateClaudeId.run(sid, sessionId); } catch {} })
      .onRateLimit(info => {
        try { ws.send(JSON.stringify({ type:'rate_limit', info, ...(tabId ? { tabId } : {}) })); } catch {}
        if (info && info.status === 'rejected') rateLimitInfo = info;
      })
      .onResult(r => { resultData = r; })
      .onUsage(u => { if (u) lastTurnUsage = u; })
      .onError(err => {
        // Capture error text for the main loop to inspect (e.g. thinking block signature errors)
        errorText += err;
        // Don't resolve here — let onDone be the sole resolver (matches taskWorker pattern).
        // This ensures resultData is fully populated before the loop checks it.
        try { ws.send(JSON.stringify({ type:'error', error:err.substring(0,500), ...(tabId ? { tabId } : {}) })); } catch {}
      })
      .onDone(sid => {
        if (sid) newCid = sid;
        _finish(newCid);
      });
  });

  // Main loop: run agent, auto-continue until it finishes successfully or budget exhausted
  let lastResult = null;
  let totalCostUsd = 0;
  while (true) {
    const fullTextBefore = fullText.length;
    const { resultData, errorText, rateLimitInfo } = await runOnce(currentPrompt, currentContentBlocks, newCid);
    const hadOutputBeforeRateLimit = fullText.length > fullTextBefore;
    lastResult = resultData;
    totalCostUsd += resultData?.total_cost_usd || 0;

    // 🌐 Transient server overload (HTTP 429/529 "temporarily limiting requests").
    // NOT the account usage quota — the server is briefly throttling and the request
    // just needs a short pause + retry. The CLI reports it as assistant text or in the
    // result payload (never stderr), so it bypasses the errorText detector below and can
    // even ride along with subtype:'success'. Detect it here, before the success break.
    {
      const lastTurnText = fullText.slice(fullTextBefore);
      const resultText = typeof resultData?.result === 'string' ? resultData.result : '';
      // shouldRetryOverload skips clean successes (incidental phrase, e.g. the user asking
      // about this very error) and structured usage-quota rejections (own reset-based wait).
      if (shouldRetryOverload({ texts: [lastTurnText, resultText, errorText], subtype: resultData?.subtype, isError: resultData?.is_error, rateLimitRejected: rateLimitInfo?.status === 'rejected' })) {
        if (overloadRetryCount >= MAX_OVERLOAD_RETRIES) {
          const notice = `\n\n⚠️ **Server overloaded** — still limiting after ${MAX_OVERLOAD_RETRIES} retries. Please try again shortly.\n\n`;
          fullText += notice;
          emitTurnNotice({ ws, sessionId, tabId, text: notice, restartAvailable: true });
          break;
        }
        overloadRetryCount++;
        const backoffMs = Math.min(OVERLOAD_BACKOFF_BASE_MS + (overloadRetryCount - 1) * OVERLOAD_BACKOFF_STEP_MS, OVERLOAD_BACKOFF_MAX_MS);
        const backoffSec = Math.ceil(backoffMs / 1000);
        log.warn('overload-backoff', { sessionId, attempt: overloadRetryCount, maxAttempts: MAX_OVERLOAD_RETRIES, backoffMs });
        const notice = `\n\n⏳ **Server busy** — temporarily limiting requests (not your usage limit). Pausing ~${backoffSec}s and retrying (${overloadRetryCount}/${MAX_OVERLOAD_RETRIES})...\n\n`;
        fullText += notice;
        emitTurnNotice({ ws, sessionId, tabId, text: notice });
        try { ws.send(JSON.stringify({ type: 'rate_limit_wait', status: 'waiting', secondsLeft: backoffSec, rateLimitType: 'overloaded', attempt: overloadRetryCount, maxAttempts: MAX_OVERLOAD_RETRIES, ...(tabId ? { tabId } : {}) })); } catch {}

        const waitEnd = Date.now() + backoffMs;
        while (Date.now() < waitEnd) {
          if (abortController?.signal?.aborted) break;
          const remaining = Math.max(0, Math.ceil((waitEnd - Date.now()) / 1000));
          try { ws.send(JSON.stringify({ type: 'rate_limit_wait', status: 'countdown', secondsLeft: remaining, rateLimitType: 'overloaded', ...(tabId ? { tabId } : {}) })); } catch {}
          await _sleepAbortable(Math.min(5000, remaining * 1000), abortController?.signal);
        }
        if (abortController?.signal?.aborted) break;

        try { ws.send(JSON.stringify({ type: 'rate_limit_wait', status: 'resuming', rateLimitType: 'overloaded', ...(tabId ? { tabId } : {}) })); } catch {}
        const resumeNotice = '\n✅ **Resuming**...\n\n';
        fullText += resumeNotice;
        emitTurnNotice({ ws, sessionId, tabId, text: resumeNotice });

        // Switch to a continuation prompt only when a session exists to resume AND real
        // output streamed before the throttle. Otherwise (no session yet, or result-only
        // error) keep the original prompt + attachments so the retry re-sends the request —
        // never "continue where you left off" against an empty/non-existent session.
        if (newCid && hadOutputBeforeRateLimit) {
          currentPrompt = 'Continue where you left off. Complete the remaining work.';
          currentContentBlocks = null;
        }
        continue;
      }
    }

    // 🌱 A clean finish that stranded a background task is not a finish. The agent
    // ended its turn with a job still running, and nothing resumes a headless run —
    // the CLI process exits and takes the background shell with it. Spend one run
    // collecting it instead of printing "✅ Done" over work that did not happen.
    if (runContinuation.shouldNudgeBackgroundWait({
      subtype: resultData?.subtype, outstanding: runContinuation.backgroundOutstanding(bgState),
      nudges: bgNudges, aborted: !!abortController?.signal?.aborted,
    })) {
      bgNudges++;
      log.info('background-harvest', { sessionId, attempt: bgNudges });
      const notice = `\n\n---\n⏳ **Collecting background task output**...\n\n`;
      fullText += notice;
      emitTurnNotice({ ws, sessionId, tabId, text: notice });
      currentPrompt = runContinuation.BACKGROUND_WAIT_PROMPT;
      currentContentBlocks = null;
      continue;
    }

    // 🔐 Authentication failure (#86) — stop NOW, before the auto-continue below.
    // Unlike an overload or a quota stop, this one never clears by itself: the CLI's
    // OAuth session cannot be refreshed without a human. Auto-continuing just repeats
    // the same instant failure until the budget is gone, which is what hid the cause.
    {
      const lastTurnText = fullText.slice(fullTextBefore);
      const resultText = typeof resultData?.result === 'string' ? resultData.result : '';
      const authStop = detectAuthError({ texts: [errorText, resultText, lastTurnText], subtype: resultData?.subtype, isError: resultData?.is_error });
      if (authStop) {
        log.error('auth-failure', { sessionId, kind: authStop.kind, message: authStop.message });
        const notice = authErrorNotice(authStop);
        fullText += notice;
        emitTurnNotice({ ws, sessionId, tabId, text: notice });
        break;
      }
    }

    // ⏸ #196 — an account quota stop has to be read BEFORE the success break below. The CLI
    // reports it as plain text on a turn whose subtype is 'success' (the banner IS that
    // turn's whole output), and detectUsageLimit() was only ever called by the task worker,
    // so a chat answered the banner and ended with nothing to resume it. Same ordering rule
    // as the auth stop above, and the same tail-only scan: an agent that merely *discusses*
    // a rate limit does so mid-run, while the banner is the last thing emitted.
    {
      const _lastTurn = fullText.slice(fullTextBefore);
      const _resultText = typeof resultData?.result === 'string' ? resultData.result : '';
      const _limit = detectChatUsageStop({ texts: [_lastTurn.slice(-USAGE_LIMIT_TAIL_CHARS), _resultText] });
      if (_limit) {
        const _planned = scheduleChatResume({ sessionId, tabId, limit: _limit });
        fullText += _planned.notice;
        emitTurnNotice({ ws, sessionId, tabId, text: _planned.notice });
        break;
      }
    }

    // ✅ Success — agent finished naturally, unless it left a background task behind
    // that even the harvest run did not collect. Saying "Done" there is the bug.
    if (resultData?.subtype === 'success') {
      const _owed = runContinuation.backgroundOutstanding(bgState);
      const _stranded = runContinuation.describeStrandedBackgroundTask({ outstanding: _owed, nudges: bgNudges });
      if (_stranded) {
        log.warn('background-task-stranded', { sessionId, outstanding: _owed, collected: bgState.seen.size });
        const notice = `\n\n---\n\u26a0\ufe0f **Unfinished background work** \u2014 ${_stranded}\n`;
        fullText += notice;
        emitTurnNotice({ ws, sessionId, tabId, text: notice });
      }
      break;
    }

    // 🚦 Rate limit rejected — wait for reset and auto-retry
    {
      const isRateLimitRejected = (rateLimitInfo?.status === 'rejected') ||
        (errorText && /rate.?limit|overloaded|too many requests|429/i.test(errorText));
      if (isRateLimitRejected) {
        const resetsAt = rateLimitInfo?.resetsAt;
        const rateLimitType = rateLimitInfo?.rateLimitType || 'unknown';
        const waitMs = Math.max(MIN_RATE_LIMIT_WAIT_MS, resetsAt ? (resetsAt * 1000) - Date.now() + 5000 : 60000 * (rateLimitWaitCount + 1)); // +5s buffer, fallback 60s

        // Don't auto-wait if retries exhausted, too far away, or 7-day limit
        if (rateLimitWaitCount >= MAX_RATE_LIMIT_WAITS || waitMs > MAX_RATE_LIMIT_WAIT_MS || rateLimitType === 'seven_day') {
          const reason = rateLimitWaitCount >= MAX_RATE_LIMIT_WAITS ? 'retries exhausted' : rateLimitType === 'seven_day' ? '7-day limit' : 'reset too far';
          // #196 — this used to dead-end on "retry manually later" with nothing left
          // behind: a reset further out than the in-memory wait could hold was simply
          // dropped. Persist a resume instead, unless the stop is the transient server
          // throttle (that one never carries a quota signature and keeps its notice).
          const _quota = detectUsageLimit({ texts: [fullText.slice(fullTextBefore).slice(-USAGE_LIMIT_TAIL_CHARS), typeof resultData?.result === 'string' ? resultData.result : '', errorText] });
          const _limit = _quota || (rateLimitType === 'seven_day'
            ? { reason: 'usage_limit', message: `7-day limit (${reason})`, resetAt: resetsAt || null, timeZone: null }
            : null);
          if (_limit) {
            const _planned = scheduleChatResume({ sessionId, tabId, limit: _limit, weekly: rateLimitType === 'seven_day' });
            fullText += _planned.notice;
            emitTurnNotice({ ws, sessionId, tabId, text: _planned.notice });
            break;
          }
          const notice = `\n\n⚠️ **Rate limit** — ${reason}. Please retry manually later.\n\n`;
          fullText += notice;
          emitTurnNotice({ ws, sessionId, tabId, text: notice });
          break;
        }

        rateLimitWaitCount++;
        const waitSec = Math.ceil(waitMs / 1000);
        log.warn('rate-limit-wait', { sessionId, rateLimitType, resetsAt, waitMs, attempt: rateLimitWaitCount, maxAttempts: MAX_RATE_LIMIT_WAITS });

        const notice = `\n\n⏳ **Rate limit** (${rateLimitType}) — auto-waiting ~${Math.ceil(waitSec / 60)} min for reset (${rateLimitWaitCount}/${MAX_RATE_LIMIT_WAITS})...\n\n`;
        fullText += notice;
        emitTurnNotice({ ws, sessionId, tabId, text: notice });
        try { ws.send(JSON.stringify({ type: 'rate_limit_wait', status: 'waiting', secondsLeft: waitSec, resetsAt, rateLimitType, attempt: rateLimitWaitCount, maxAttempts: MAX_RATE_LIMIT_WAITS, ...(tabId ? { tabId } : {}) })); } catch {}

        // Wait loop with periodic countdown updates (every 30s)
        const waitEnd = Date.now() + waitMs;
        while (Date.now() < waitEnd) {
          if (abortController?.signal?.aborted) break;
          const remaining = Math.max(0, Math.ceil((waitEnd - Date.now()) / 1000));
          try { ws.send(JSON.stringify({ type: 'rate_limit_wait', status: 'countdown', secondsLeft: remaining, resetsAt, ...(tabId ? { tabId } : {}) })); } catch {}
          await _sleepAbortable(Math.min(30000, remaining * 1000), abortController?.signal);
        }

        if (abortController?.signal?.aborted) break;

        // Rate limit reset — notify and resume
        try { ws.send(JSON.stringify({ type: 'rate_limit_wait', status: 'resuming', ...(tabId ? { tabId } : {}) })); } catch {}
        const resumeNotice = '\n✅ **Rate limit reset** — resuming...\n\n';
        fullText += resumeNotice;
        emitTurnNotice({ ws, sessionId, tabId, text: resumeNotice });

        // If Claude produced output before rate limit, switch to continuation prompt
        if (hadOutputBeforeRateLimit) {
          currentPrompt = 'Continue where you left off. Complete the remaining work.';
          currentContentBlocks = null;
        }
        // else: keep currentPrompt as-is (retry original request)
        continue;
      }
    }

    // 🔑 Resume/session state is broken — start fresh
    // Covers both signature expiry and missing/invalid remote Claude session state.
    if (errorText && isResettableClaudeSessionError(errorText)) {
      const isThinkingSig = /Invalid signature in thinking block/i.test(errorText);
      log.warn('claude-session-reset', { sessionId, oldCid: newCid, reason: isThinkingSig ? 'thinking-signature' : 'missing-or-invalid-session' });
      const notice = isThinkingSig
        ? '\n\n⚠️ **Session reset** — thinking block signature expired, starting fresh session...\n\n'
        : '\n\n⚠️ **Session reset** — previous Claude session was missing or invalid, starting fresh session...\n\n';
      fullText += notice;
      emitTurnNotice({ ws, sessionId, tabId, text: notice });
      // Clear session ID — next iteration will start a fresh Claude session
      newCid = null;
      fullThinking = ''; // Reset thinking for fresh session — old thinking belongs to the discarded session
      try { stmts.updateClaudeId.run(null, sessionId); } catch {}
      const replayContent = buildSessionReplayContent(sessionId);
      currentPrompt = replayContent
        ? 'Continue this chat from the replayed history above. The latest user turn is included last. Respond to that latest user request.'
        : prompt;
      currentContentBlocks = replayContent || (Array.isArray(userContent) ? userContent : null);
      continueCount++;
      if (continueCount >= MAX_AUTO_CONTINUES) {
        // Was a bare `break`: the turn ended on the "starting a fresh session" line
        // above with no word that it had in fact given up, and without the restart
        // affordance every other exhausted path offers.
        const notice = `\n\n⚠️ **Could not re-establish the Claude session** after ${MAX_AUTO_CONTINUES} attempts.\n\n`;
        fullText += notice;
        emitTurnNotice({ ws, sessionId, tabId, text: notice, restartAvailable: true });
        break;
      }
      continue;
    }

    // 💰 Budget exceeded — hard limit, cannot continue
    if (resultData?.subtype === 'error_max_budget_usd') {
      const notice = '\n\n⚠️ **Budget limit reached** — agent stopped.\n\n';
      fullText += notice;
      emitTurnNotice({ ws, sessionId, tabId, text: notice });
      break;
    }

    // 🛑 User aborted
    if (abortController?.signal?.aborted) break;

    // 🔄 Auto-continue budget exhausted
    if (continueCount >= MAX_AUTO_CONTINUES) {
      // Same reason as the SSH loop's copy below: "gave up" without "why" is not
      // actionable — raising Max turns and fixing a crashing tool are different fixes.
      // And when the CLI stopped far below the budget we asked for, "raise Max turns"
      // is not merely unhelpful but wrong: that cap is not the one being hit.
      const _anomaly = runContinuation.describeTurnBudgetAnomaly({
        subtype: resultData?.subtype, numTurns: resultData?.num_turns, requestedMaxTurns: effectiveMaxTurns,
      });
      if (_anomaly) log.warn('turn-budget-anomaly', { sessionId, numTurns: resultData?.num_turns, requested: effectiveMaxTurns });
      const notice = `\n\n⚠️ **Agent did not complete** after ${MAX_AUTO_CONTINUES} auto-continues — ${_anomaly || describeStopReason(resultData?.subtype, errorText)}. Send another message to continue, or use **Restart Session** to start fresh with this chat's history replayed.\n\n`;
      fullText += notice;
      emitTurnNotice({ ws, sessionId, tabId, text: notice, restartAvailable: true });
      break;
    }

    // 🔄 Auto-continue: agent stopped but didn't finish
    continueCount++;

    if (resultData?.subtype === 'error_max_turns') {
      // Max-turns hit — notify user explicitly. When the run stopped far below the
      // budget, say THAT instead: "hit 50-turn limit" after 3 turns contradicts
      // itself, and the user who stops reading after the first retry never reaches
      // the corrected sentence in the exhausted branch.
      const _anomaly = runContinuation.describeTurnBudgetAnomaly({
        subtype: resultData?.subtype, numTurns: resultData?.num_turns, requestedMaxTurns: effectiveMaxTurns,
      });
      log.info('auto-continue (max_turns)', { sessionId, attempt: continueCount, maxAttempts: MAX_AUTO_CONTINUES, turnsUsed: resultData.num_turns, requested: effectiveMaxTurns, anomaly: !!_anomaly });
      const notice = _anomaly
        ? `\n\n---\n⏳ **Auto-continuing** (${continueCount}/${MAX_AUTO_CONTINUES}) — ${_anomaly} Resuming...\n\n`
        : `\n\n---\n⏳ **Auto-continuing** (${continueCount}/${MAX_AUTO_CONTINUES}) — hit ${effectiveMaxTurns}-turn limit, resuming...\n\n`;
      fullText += notice;
      emitTurnNotice({ ws, sessionId, tabId, text: notice });
    } else {
      // Any other non-success stop (error_during_execution, process crash, etc.) — auto-continue silently
      log.info('auto-continue (non-success)', { sessionId, attempt: continueCount, subtype: resultData?.subtype || 'unknown' });
    }

    // Resume session with continuation prompt — no attachments on subsequent runs
    currentPrompt = 'Continue where you left off. Complete the remaining work.';
    currentContentBlocks = null;
  }

  // Persist final text and clean up
  log.info('[THINKING-DIAG-CLI] save phase', { sessionId, hasThinking: !!fullThinking, thinkingLen: fullThinking.length, hasText: !!fullText, textLen: fullText.length });

  // If stream didn't deliver thinking, extract from JSONL file (CLI always writes thinking there)
  let thinkingFromJsonl = false;
  if (!fullThinking && newCid) {
    try {
      const extracted = extractThinkingFromJsonl(newCid, workdir || WORKDIR);
      if (extracted) {
        fullThinking = extracted;
        thinkingFromJsonl = true;
        log.info('[THINKING-JSONL] extracted thinking from JSONL', { sessionId, claudeSessionId: newCid, len: extracted.length });
      }
    } catch (e) { log.warn('[THINKING-JSONL] extraction failed', { sessionId, error: e.message }); }
  }

  try { if (fullThinking) stmts.addMsg.run(sessionId, 'assistant', 'thinking', fullThinking, null, null, null, null); } catch (e) { log.error('[THINKING-SAVE-ERR] CLI thinking save failed', { sessionId, error: e.message }); }
  // If thinking was extracted from JSONL (not streamed), send it to client now
  // so the badge renders on the done event without requiring a page reload
  if (thinkingFromJsonl && fullThinking) {
    try { ws.send(JSON.stringify({ type: 'thinking', text: fullThinking, ...(tabId ? { tabId } : {}) })); } catch {}
  }
  try { if (fullText) stmts.addMsg.run(sessionId, 'assistant', 'text', fullText, null, null, null, null); } catch (e) { log.error('[THINKING-SAVE-ERR] CLI text save failed', { sessionId, error: e.message }); }
  try { stmts.setPartialText.run(null, sessionId); } catch {}
  const _modelInfo = lastResult?.modelUsage ? Object.values(lastResult.modelUsage)[0] : null;
  const resultMeta = lastResult ? {
    cost: totalCostUsd || lastResult.total_cost_usd,
    usage: lastResult.usage,
    lastTurnUsage,
    numTurns: lastResult.num_turns,
    durationMs: lastResult.duration_ms,
    contextWindow: _modelInfo?.contextWindow || 0,
  } : null;
  return { cid: newCid, completed: lastResult?.subtype === 'success', resultMeta };
}

// --- SSH Remote Agent ---
async function runSshSingle(p) {
  const { prompt, userContent, systemPrompt, model, maxTurns, ws, sessionId, abortController, claudeSessionId, forkSession, mode, remoteHost, remoteWorkdir, sshKeyPath, password, port, tabId, name, effort } = p;
  const mp = mode==='planning' ? 'MODE: PLANNING ONLY. Analyze, plan, DO NOT modify files.\n\n' : mode==='task' ? 'MODE: EXECUTION.\n\n' : '';
  const sp = (mp + (systemPrompt||'')).trim() || undefined;
  // MCP tools must use the mcp__<serverName>__<toolName> format in allowedTools
  const mcpTools = ['mcp___ccs_set_ui_state__set_ui_state', 'mcp___ccs_ask_user__ask_user', 'mcp___ccs_notify__notify_user', 'mcp___ccs_user_interrupt__check_user_messages'];
  const tools = mode==='planning'
    ? ['View','GlobTool','GrepTool','ListDir','ReadNotebook', ...mcpTools]
    : ['Bash','View','GlobTool','GrepTool','ListDir','SearchReplace','Write', ...mcpTools];
  const effectiveMaxTurns = maxTurns || 30;
  let fullText = '', fullThinking = '', newCid = claudeSessionId, lastPartialAt = 0;
  let currentPrompt = prompt;
  let continueCount = 0;
  let rateLimitWaitCount = 0;
  let overloadRetryCount = 0;
  // See the CLI loop: one run may be spent harvesting a stranded background task,
  // and the debt is TURN-level so a text-only rescue run cannot reset it.
  let bgNudges = 0;
  const bgState = runContinuation.newBackgroundState();
  const toolCalls = new Map();   // tool_use id -> { row, shown } for this turn: where an answer goes (9.0.0, T3)
  // Usage of the most recent assistant turn (real context-window occupancy at the end).
  let lastTurnUsage = null;
  let currentContentBlocks = Array.isArray(userContent) ? userContent : null;

  const ssh = new ClaudeSSH({ host: remoteHost, workdir: remoteWorkdir, sshKeyPath, password, port });
  let pendingFork = !!forkSession; // only fork on first SSH call

  const runOnce = (runPrompt, contentBlocks, resumeId) => new Promise((resolve) => {
    let resultData = null;
    let errorText = '';
    let rateLimitInfo = null;
    let _done = false;
    const _finish = (sid) => { if (!_done) { _done = true; resolve({ resultData, sid, errorText, rateLimitInfo }); } };
    const useFork = pendingFork; pendingFork = false;

    ssh.send({ prompt: runPrompt, contentBlocks, sessionId: resumeId, model, maxTurns: effectiveMaxTurns, systemPrompt: sp, allowedTools: tools, abortController, forkSession: useFork, name, effort })
      .onText(t => {
        // A stopped turn says nothing more. The CLI is killed on abort, but what it had already written sits in the
        // pipe and is still read — and with text arriving a few words at a time that is dozens of frames, which the
        // page drew as a second bubble under the "Stopped" one while the database kept them too. See stream-stop.test.js.
        if (abortController?.signal?.aborted) return;
        fullText += t;
        { const _cb = (chatBuffers.get(sessionId) || '') + t; chatBuffers.set(sessionId, _cb.length > MAX_CHAT_BUFFER ? _cb.slice(-MAX_CHAT_BUFFER) : _cb); }
        ws.send(JSON.stringify({ type:'text', text:t, ...(tabId ? { tabId } : {}) }));
        if (Date.now() - lastPartialAt >= PARTIAL_TEXT_EVERY_MS) {
          lastPartialAt = Date.now();
          try { stmts.setPartialText.run(fullText, sessionId); } catch {}
        }
      })
      .onThinking(t => { if (abortController?.signal?.aborted) return; fullThinking += t; ws.send(JSON.stringify({ type:'thinking', text:t, ...(tabId ? { tabId } : {}) })); })
      .onTool((name, inp, useId) => {
        runContinuation.applyBackgroundTool(bgState, name, inp);
        if (toolInput.isHiddenTool(name)) {
          noteToolCall(toolCalls, useId, addToolRow(sessionId, name, inp, null, fullText.length), false);
          return;
        }
        const _id = toolInput.cleanToolUseId(useId);
        ws.send(JSON.stringify(toolFrame(name, inp, { ...(_id ? { id: _id } : {}), ...(tabId ? { tabId } : {}) })));
        noteToolCall(toolCalls, useId, addToolRow(sessionId, name, inp, null, fullText.length), true);
      })
      .onToolResult(r => {
        const f = saveToolResult(sessionId, toolCalls, r, tabId ? { tabId } : {});
        if (f) ws.send(JSON.stringify(f));
      })
      .onSessionId(sid => { newCid = sid; try { stmts.updateClaudeId.run(sid, sessionId); } catch {} })
      .onRateLimit(info => {
        try { ws.send(JSON.stringify({ type:'rate_limit', info, ...(tabId ? { tabId } : {}) })); } catch {}
        if (info && info.status === 'rejected') rateLimitInfo = info;
      })
      .onResult(r => { resultData = r; })
      .onUsage(u => { if (u) lastTurnUsage = u; })
      .onError(err => {
        errorText += err;
        try { ws.send(JSON.stringify({ type:'error', error:err.substring(0,500), ...(tabId ? { tabId } : {}) })); } catch {}
      })
      .onDone(sid => {
        if (sid) newCid = sid;
        _finish(newCid);
      });
  });

  let lastResult = null;
  let totalCostUsd = 0;
  while (true) {
    const fullTextBefore = fullText.length;
    const { resultData, errorText, rateLimitInfo } = await runOnce(currentPrompt, currentContentBlocks, newCid);
    const hadOutputBeforeRateLimit = fullText.length > fullTextBefore;
    lastResult = resultData;
    totalCostUsd += resultData?.total_cost_usd || 0;

    // 🌐 Transient server overload (HTTP 429/529) — short pause + retry, before success break.
    // See the CLI loop above for the full rationale; mirrored here for the SSH engine.
    {
      const lastTurnText = fullText.slice(fullTextBefore);
      const resultText = typeof resultData?.result === 'string' ? resultData.result : '';
      if (shouldRetryOverload({ texts: [lastTurnText, resultText, errorText], subtype: resultData?.subtype, isError: resultData?.is_error, rateLimitRejected: rateLimitInfo?.status === 'rejected' })) {
        if (overloadRetryCount >= MAX_OVERLOAD_RETRIES) {
          const notice = `\n\n⚠️ **Server overloaded** — still limiting after ${MAX_OVERLOAD_RETRIES} retries. Please try again shortly.\n\n`;
          fullText += notice;
          emitTurnNotice({ ws, sessionId, tabId, text: notice, restartAvailable: true });
          break;
        }
        overloadRetryCount++;
        const backoffMs = Math.min(OVERLOAD_BACKOFF_BASE_MS + (overloadRetryCount - 1) * OVERLOAD_BACKOFF_STEP_MS, OVERLOAD_BACKOFF_MAX_MS);
        const backoffSec = Math.ceil(backoffMs / 1000);
        log.warn('ssh-overload-backoff', { sessionId, attempt: overloadRetryCount, maxAttempts: MAX_OVERLOAD_RETRIES, backoffMs });
        const notice = `\n\n⏳ **Server busy** — temporarily limiting requests (not your usage limit). Pausing ~${backoffSec}s and retrying (${overloadRetryCount}/${MAX_OVERLOAD_RETRIES})...\n\n`;
        fullText += notice;
        emitTurnNotice({ ws, sessionId, tabId, text: notice });
        try { ws.send(JSON.stringify({ type: 'rate_limit_wait', status: 'waiting', secondsLeft: backoffSec, rateLimitType: 'overloaded', attempt: overloadRetryCount, maxAttempts: MAX_OVERLOAD_RETRIES, ...(tabId ? { tabId } : {}) })); } catch {}
        const waitEnd = Date.now() + backoffMs;
        while (Date.now() < waitEnd) {
          if (abortController?.signal?.aborted) break;
          const remaining = Math.max(0, Math.ceil((waitEnd - Date.now()) / 1000));
          try { ws.send(JSON.stringify({ type: 'rate_limit_wait', status: 'countdown', secondsLeft: remaining, rateLimitType: 'overloaded', ...(tabId ? { tabId } : {}) })); } catch {}
          await _sleepAbortable(Math.min(5000, remaining * 1000), abortController?.signal);
        }
        if (abortController?.signal?.aborted) break;
        try { ws.send(JSON.stringify({ type: 'rate_limit_wait', status: 'resuming', rateLimitType: 'overloaded', ...(tabId ? { tabId } : {}) })); } catch {}
        const resumeNotice = '\n✅ **Resuming**...\n\n';
        fullText += resumeNotice;
        emitTurnNotice({ ws, sessionId, tabId, text: resumeNotice });
        // Continue only with an established session + streamed output; else retry original (see CLI loop).
        if (newCid && hadOutputBeforeRateLimit) {
          currentPrompt = 'Continue where you left off. Complete the remaining work.';
          currentContentBlocks = null;
        }
        continue;
      }
    }

    // 🌱 Same rule as the CLI loop: a run that stranded a background task has not
    // finished, whatever the subtype says. Nothing on the remote host resumes it —
    // the `claude -p` process is gone and the background shell with it.
    if (runContinuation.shouldNudgeBackgroundWait({
      subtype: resultData?.subtype, outstanding: runContinuation.backgroundOutstanding(bgState),
      nudges: bgNudges, aborted: !!abortController?.signal?.aborted,
    })) {
      bgNudges++;
      log.info('ssh-background-harvest', { sessionId, attempt: bgNudges });
      const notice = `\n\n---\n⏳ **Collecting background task output** on remote...\n\n`;
      fullText += notice;
      emitTurnNotice({ ws, sessionId, tabId, text: notice });
      currentPrompt = runContinuation.BACKGROUND_WAIT_PROMPT;
      currentContentBlocks = null;
      continue;
    }

    // 🔐 Authentication failure (#86) — see the CLI loop above; mirrored for SSH.
    // The credentials live on the REMOTE host, so the fix is `claude login` there.
    {
      const lastTurnText = fullText.slice(fullTextBefore);
      const resultText = typeof resultData?.result === 'string' ? resultData.result : '';
      const authStop = detectAuthError({ texts: [errorText, resultText, lastTurnText], subtype: resultData?.subtype, isError: resultData?.is_error });
      if (authStop) {
        log.error('ssh-auth-failure', { sessionId, kind: authStop.kind, message: authStop.message });
        const notice = authErrorNotice(authStop);
        fullText += notice;
        emitTurnNotice({ ws, sessionId, tabId, text: notice });
        break;
      }
    }

    // ⏸ #196 — an account quota stop has to be read BEFORE the success break below. The CLI
    // reports it as plain text on a turn whose subtype is 'success' (the banner IS that
    // turn's whole output), and detectUsageLimit() was only ever called by the task worker,
    // so a chat answered the banner and ended with nothing to resume it. Same ordering rule
    // as the auth stop above, and the same tail-only scan: an agent that merely *discusses*
    // a rate limit does so mid-run, while the banner is the last thing emitted.
    {
      const _lastTurn = fullText.slice(fullTextBefore);
      const _resultText = typeof resultData?.result === 'string' ? resultData.result : '';
      const _limit = detectChatUsageStop({ texts: [_lastTurn.slice(-USAGE_LIMIT_TAIL_CHARS), _resultText] });
      if (_limit) {
        const _planned = scheduleChatResume({ sessionId, tabId, limit: _limit });
        fullText += _planned.notice;
        emitTurnNotice({ ws, sessionId, tabId, text: _planned.notice });
        break;
      }
    }

    if (resultData?.subtype === 'success') {
      const _owed = runContinuation.backgroundOutstanding(bgState);
      const _stranded = runContinuation.describeStrandedBackgroundTask({ outstanding: _owed, nudges: bgNudges });
      if (_stranded) {
        log.warn('ssh-background-task-stranded', { sessionId, outstanding: _owed, collected: bgState.seen.size });
        const notice = `\n\n---\n\u26a0\ufe0f **Unfinished background work** \u2014 ${_stranded}\n`;
        fullText += notice;
        emitTurnNotice({ ws, sessionId, tabId, text: notice });
      }
      break;
    }

    // 🚦 Rate limit rejected — wait for reset and auto-retry
    {
      const isRateLimitRejected = (rateLimitInfo?.status === 'rejected') ||
        (errorText && /rate.?limit|overloaded|too many requests|429/i.test(errorText));
      if (isRateLimitRejected) {
        const resetsAt = rateLimitInfo?.resetsAt;
        const rateLimitType = rateLimitInfo?.rateLimitType || 'unknown';
        const waitMs = Math.max(MIN_RATE_LIMIT_WAIT_MS, resetsAt ? (resetsAt * 1000) - Date.now() + 5000 : 60000 * (rateLimitWaitCount + 1));
        if (rateLimitWaitCount >= MAX_RATE_LIMIT_WAITS || waitMs > MAX_RATE_LIMIT_WAIT_MS || rateLimitType === 'seven_day') {
          const reason = rateLimitWaitCount >= MAX_RATE_LIMIT_WAITS ? 'retries exhausted' : rateLimitType === 'seven_day' ? '7-day limit' : 'reset too far';
          // #196 — this used to dead-end on "retry manually later" with nothing left
          // behind: a reset further out than the in-memory wait could hold was simply
          // dropped. Persist a resume instead, unless the stop is the transient server
          // throttle (that one never carries a quota signature and keeps its notice).
          const _quota = detectUsageLimit({ texts: [fullText.slice(fullTextBefore).slice(-USAGE_LIMIT_TAIL_CHARS), typeof resultData?.result === 'string' ? resultData.result : '', errorText] });
          const _limit = _quota || (rateLimitType === 'seven_day'
            ? { reason: 'usage_limit', message: `7-day limit (${reason})`, resetAt: resetsAt || null, timeZone: null }
            : null);
          if (_limit) {
            const _planned = scheduleChatResume({ sessionId, tabId, limit: _limit, weekly: rateLimitType === 'seven_day' });
            fullText += _planned.notice;
            emitTurnNotice({ ws, sessionId, tabId, text: _planned.notice });
            break;
          }
          const notice = `\n\n⚠️ **Rate limit** — ${reason}. Please retry manually later.\n\n`;
          fullText += notice;
          emitTurnNotice({ ws, sessionId, tabId, text: notice });
          break;
        }
        rateLimitWaitCount++;
        const waitSec = Math.ceil(waitMs / 1000);
        log.warn('ssh-rate-limit-wait', { sessionId, rateLimitType, resetsAt, waitMs, attempt: rateLimitWaitCount, maxAttempts: MAX_RATE_LIMIT_WAITS });
        const notice = `\n\n⏳ **Rate limit** (${rateLimitType}) — auto-waiting ~${Math.ceil(waitSec / 60)} min for reset (${rateLimitWaitCount}/${MAX_RATE_LIMIT_WAITS})...\n\n`;
        fullText += notice;
        emitTurnNotice({ ws, sessionId, tabId, text: notice });
        try { ws.send(JSON.stringify({ type: 'rate_limit_wait', status: 'waiting', secondsLeft: waitSec, resetsAt, rateLimitType, attempt: rateLimitWaitCount, maxAttempts: MAX_RATE_LIMIT_WAITS, ...(tabId ? { tabId } : {}) })); } catch {}
        const waitEnd = Date.now() + waitMs;
        while (Date.now() < waitEnd) {
          if (abortController?.signal?.aborted) break;
          const remaining = Math.max(0, Math.ceil((waitEnd - Date.now()) / 1000));
          try { ws.send(JSON.stringify({ type: 'rate_limit_wait', status: 'countdown', secondsLeft: remaining, resetsAt, ...(tabId ? { tabId } : {}) })); } catch {}
          await _sleepAbortable(Math.min(30000, remaining * 1000), abortController?.signal);
        }
        if (abortController?.signal?.aborted) break;
        try { ws.send(JSON.stringify({ type: 'rate_limit_wait', status: 'resuming', ...(tabId ? { tabId } : {}) })); } catch {}
        const resumeNotice = '\n✅ **Rate limit reset** — resuming...\n\n';
        fullText += resumeNotice;
        emitTurnNotice({ ws, sessionId, tabId, text: resumeNotice });
        if (hadOutputBeforeRateLimit) {
          currentPrompt = 'Continue where you left off. Complete the remaining work.';
          currentContentBlocks = null;
        }
        continue;
      }
    }

    if (errorText && isResettableClaudeSessionError(errorText)) {
      const isThinkingSig = /Invalid signature in thinking block/i.test(errorText);
      log.warn('ssh-claude-session-reset', { sessionId, oldCid: newCid, reason: isThinkingSig ? 'thinking-signature' : 'missing-or-invalid-session' });
      const notice = isThinkingSig
        ? '\n\n⚠️ **Session reset** — remote thinking block signature expired, starting a fresh session...\n\n'
        : '\n\n⚠️ **Session reset** — previous remote Claude session was missing or invalid, starting a fresh session...\n\n';
      fullText += notice;
      emitTurnNotice({ ws, sessionId, tabId, text: notice });
      newCid = null;
      fullThinking = ''; // Reset thinking for fresh session
      try { stmts.updateClaudeId.run(null, sessionId); } catch {}
      const replayContent = buildSessionReplayContent(sessionId);
      currentPrompt = replayContent
        ? 'Continue this chat from the replayed history above. The latest user turn is included last. Respond to that latest user request.'
        : prompt;
      currentContentBlocks = replayContent || (Array.isArray(userContent) ? userContent : null);
      continueCount++;
      if (continueCount >= MAX_AUTO_CONTINUES) {
        // Was a bare `break`: the turn ended on the "starting a fresh session" line
        // above with no word that it had in fact given up, and without the restart
        // affordance every other exhausted path offers.
        const notice = `\n\n⚠️ **Could not re-establish the Claude session** after ${MAX_AUTO_CONTINUES} attempts.\n\n`;
        fullText += notice;
        emitTurnNotice({ ws, sessionId, tabId, text: notice, restartAvailable: true });
        break;
      }
      continue;
    }
    if (resultData?.subtype === 'error_max_budget_usd') {
      const notice = '\n\n⚠️ **Budget limit reached** — agent stopped.\n\n';
      fullText += notice;
      emitTurnNotice({ ws, sessionId, tabId, text: notice });
      break;
    }
    if (abortController?.signal?.aborted) break;
    if (continueCount >= MAX_AUTO_CONTINUES) {
      // Name why it kept stopping. Without this the message said only that it gave
      // up, so "hit the turn limit three times" (raise maxTurns) was indistinguishable
      // from "the remote link died three times" (fix the connection) — issue #67.
      // The anomaly line comes FIRST when it applies: "raise Max turns" is actively
      // wrong advice when the cap being hit is not the one we sent.
      const _anomaly = runContinuation.describeTurnBudgetAnomaly({
        subtype: resultData?.subtype, numTurns: resultData?.num_turns, requestedMaxTurns: effectiveMaxTurns,
      });
      const _why = _anomaly || describeStopReason(resultData?.subtype, errorText);
      if (_anomaly) log.warn('ssh-turn-budget-anomaly', { sessionId, numTurns: resultData?.num_turns, requested: effectiveMaxTurns });
      const notice = `\n\n⚠️ **Agent did not complete** after ${MAX_AUTO_CONTINUES} auto-continues — ${_why}. The chat is still usable: send another message to continue, or use **Restart Session** to start a fresh remote session with this chat's history replayed.\n\n`;
      fullText += notice;
      emitTurnNotice({ ws, sessionId, tabId, text: notice, restartAvailable: true });
      break;
    }
    continueCount++;
    if (resultData?.subtype === 'error_max_turns') {
      // Name the budget and what was actually spent. The local CLI loop has done this
      // since it was written; the remote one said only "resuming", which is why #67
      // needed a round trip to establish that the cap being hit was not ours.
      log.info('ssh-auto-continue (max_turns)', {
        sessionId, attempt: continueCount, maxAttempts: MAX_AUTO_CONTINUES,
        turnsUsed: resultData?.num_turns, requested: effectiveMaxTurns, durationMs: resultData?.duration_ms,
      });
      // The anomaly wording belongs HERE too, not only in the exhausted branch:
      // "hit the 50-turn limit (used 3)" contradicts itself, and a user who stops
      // reading after the first retry never reaches the corrected sentence.
      const _anomaly = runContinuation.describeTurnBudgetAnomaly({
        subtype: resultData?.subtype, numTurns: resultData?.num_turns, requestedMaxTurns: effectiveMaxTurns,
      });
      const _spent = Number.isFinite(resultData?.num_turns) ? ` (used ${resultData.num_turns})` : '';
      const notice = _anomaly
        ? `\n\n---\n⏳ **Auto-continuing** (${continueCount}/${MAX_AUTO_CONTINUES}) — ${_anomaly} Resuming on remote...\n\n`
        : `\n\n---\n⏳ **Auto-continuing** (${continueCount}/${MAX_AUTO_CONTINUES}) — hit the ${effectiveMaxTurns}-turn limit${_spent}, resuming on remote...\n\n`;
      fullText += notice;
      emitTurnNotice({ ws, sessionId, tabId, text: notice });
    } else {
      // Every non-max_turns stop used to auto-continue in complete silence: the user
      // saw a gap, then a summary that named a reason no notice had mentioned.
      log.info('ssh-auto-continue (non-success)', {
        sessionId, attempt: continueCount, subtype: resultData?.subtype || 'unknown',
        errorHead: (errorText || '').split('\n')[0].slice(0, 160),
      });
    }
    currentPrompt = 'Continue where you left off. Complete the remaining work.';
    currentContentBlocks = null;
  }

  log.info('[THINKING-DIAG-SSH] save phase', { sessionId, hasThinking: !!fullThinking, thinkingLen: fullThinking.length, hasText: !!fullText, textLen: fullText.length });
  try { if (fullThinking) stmts.addMsg.run(sessionId, 'assistant', 'thinking', fullThinking, null, null, null, null); } catch (e) { log.error('[THINKING-SAVE-ERR] SSH thinking save failed', { sessionId, error: e.message }); }
  try { if (fullText) stmts.addMsg.run(sessionId, 'assistant', 'text', fullText, null, null, null, null); } catch (e) { log.error('[THINKING-SAVE-ERR] SSH text save failed', { sessionId, error: e.message }); }
  try { stmts.setPartialText.run(null, sessionId); } catch {}
  const _modelInfo = lastResult?.modelUsage ? Object.values(lastResult.modelUsage)[0] : null;
  const resultMeta = lastResult ? {
    cost: totalCostUsd || lastResult.total_cost_usd,
    usage: lastResult.usage,
    lastTurnUsage,
    numTurns: lastResult.num_turns,
    durationMs: lastResult.duration_ms,
    contextWindow: _modelInfo?.contextWindow || 0,
  } : null;
  return { cid: newCid, completed: lastResult?.subtype === 'success', resultMeta };
}

// --- Multi-Agent (CLI only) ---
// Upper bound on turns per sub-agent. Matches the UI's own limit (public/index.html
// #maxTurns has max="200"), so the number a user types is the number they get; this path
// used to clamp to a hardcoded 50 with no notice. Still bounded on purpose — unbounded
// turns invite tool loops, and each agent may additionally auto-continue up to
// MAX_AUTO_CONTINUES times, so the worst case per agent is cap × (1 + MAX_AUTO_CONTINUES).
const MULTI_AGENT_MAX_TURNS_CAP = parseInt(process.env.MULTI_AGENT_MAX_TURNS_CAP || '200', 10) || 200;
// Plan size and wave width are hard limits, not suggestions. The orchestrator prompt asks
// for "2-5 subtasks" and the schema now says maxItems, but neither is a guarantee — a plan
// that came back with 20 agents used to spawn 20 concurrent `claude` subprocesses on one
// machine, because the wave ran through a bare Promise.all with no semaphore.
const MULTI_AGENT_MAX_PLAN = parseInt(process.env.MULTI_AGENT_MAX_PLAN || '8', 10) || 8;
// Math.max(1, …): Array.from({length: 0}) spawns no workers at all, so a negative or
// zero override made every wave complete instantly with no agent having run — and the
// summarizer then reported on an empty result set.
const MULTI_AGENT_CONCURRENCY = Math.max(1, parseInt(process.env.MULTI_AGENT_CONCURRENCY || '3', 10) || 3);


// ─── Bot dispatch ────────────────────────────────────────────────────────────
// Runs the bots a user @mentioned, in order, each seeing what the ones before it
// produced. Simpler than runMultiAgent on purpose:
//   - bots run SEQUENTIALLY, so there is no concurrent-resume race and no need for
//     --fork-session; each bot instead owns a persistent session of its own
//     (bot_sessions), so it remembers its side of this chat across turns.
//   - the first turn passes the bot's system prompt; later turns resume, where
//     claude-cli.js deliberately does NOT resend it (the prompt is already baked into
//     the session, and changing it invalidates thinking-block signatures).
// Returns the chat's own claude_session_id unchanged: a bot turn must never move the
// assistant's session pointer.
// Hand a bot the letters waiting for it in this conversation, and retire what it got.
//
// Returns a prompt PREFIX (possibly empty). Marking delivered before the run — rather
// than after a successful answer — is deliberate: the alternative redelivers the same
// letter after every crash, and a bot re-doing a peer's request spends money and can edit
// files a second time. Same direction the queued_messages table already chose.
function drainInbox(sessionId, botId) {
  try {
    const letters = stmts.pendingInbox.all(sessionId, botId);
    if (!letters.length) return '';
    const { deliver, expired } = botsLogic.planInboxDelivery({ letters, now: Date.now() });
    const now = Date.now();
    // Expired letters are retired too, or they are re-read on every single run forever.
    for (const id of [...expired, ...deliver.map(d => d.id)]) {
      try { stmts.markInboxDelivered.run(now, id); } catch {}
    }
    if (!deliver.length) return '';
    const lines = deliver.map(d => `[@${d.from}]: ${d.task}`).join('\n\n');
    return 'Messages left for you by other bots after an earlier turn had ended. '
      + 'They are background for what follows, not a replacement for it:\n'
      + `<<<INBOX\n${lines}\nINBOX>>>\n\n`;
  } catch (e) {
    log.warn('inbox drain failed', { err: e.message, botId });
    return '';
  }
}

// ─── Conversation room (agent_mode 'conversation') ───────────────────────────
// 2-6 bots taking SERIAL turns on one user message, for a few rounds, then one artifact.
//
// Why this is a separate mode and not multi-agent with a loop: multi-agent PLANS and then
// executes a DAG of independent subtasks. A room does the opposite — every bot sees what
// the others just said and answers it. Bolting rounds onto runMultiAgent would have given
// the planner a second, incompatible job.
//
// Three invariants, each load-bearing:
//   - The room is the ONLY dispatcher. `_ccs_bots` is deliberately NOT injected: a bot
//     calling message_bot here would make two owners for one bot in one turn, and the
//     turn state in the UI is keyed by handle (one slot per bot).
//   - Serial, never parallel. Two bots writing at once interleave into a transcript
//     nobody can follow, and the room's whole value is that it reads as a conversation.
//   - It never nests inside a multi-agent wave. It is a leaf that emits one artifact,
//     which is what keeps "exactly one budget object per turn" true.
async function runConversationRoom(p, { bots, prompt, rosterBots }) {
  const { mcpServers, model, maxTurns, ws, sessionId, abortController, workdir, tabId, effort, userContent } = p;
  const cli = new ClaudeCLI({ cwd: workdir || WORKDIR });
  const send = (o) => { try { ws.send(JSON.stringify({ ...o, ...(tabId ? { tabId } : {}) })); } catch {} };
  const save = (text, agentId) => { try { stmts.addMsg.run(sessionId, 'assistant', 'text', text, null, agentId, null, null); } catch {} };

  const { room, skipped, reason } = botsLogic.planRoom({ bots });
  if (reason === 'too-few') {
    const note = `⚠️ A conversation needs at least ${botsLogic.ROOM_MIN} bots in this project. Add another, or switch this chat off conversation mode.\n\n`;
    save(note, null); send({ type: 'text', text: note });
    return null;
  }
  if (skipped.length) {
    // Named, never silently dropped: a room that ignored half the roster would read as a
    // roster bug rather than a cap.
    const note = `ℹ️ A room seats ${botsLogic.ROOM_MAX} bots — sitting this one out: ${skipped.map(h => '@@' + h).join(', ')}.\n\n`;
    save(note, null); send({ type: 'text', text: note });
  }

  send({ type: 'bots_turn', bots: room.map(b => ({ id: b.id, label: b.label, avatar: b.avatar || '🤖', model: b.model || model })) });
  const state = (id, s, detail) => send({ type: 'bot_state', bot: id, state: s, detail: detail || '' });

  // The room's own record. Each entry is one bot's contribution, in the order spoken —
  // this is what every later bot reads, and what the closing artifact is built from.
  const transcript = [];
  // `round` is the one ABOUT to run; `roundsRun` is how many actually completed. The
  // artifact must report the second — the first live run closed with "over 4 rounds"
  // when the cap is 3, because the counter had already been bumped for the round the
  // cap then refused.
  let messages = 0, round = 1, roundsRun = 0, escalatedBy = null, stopReason = null;

  const ROOM_RULES = (self) => `You are in a group conversation with other bots about the user's message. `
    + `The others' contributions appear below in the order they were said.\n\n`
    + `How to take part:\n`
    + `- Add what only you can add. Do not restate what someone already said.\n`
    + `- Disagree explicitly when you disagree, and say what you would do instead.\n`
    + `- If you have nothing to add, reply with exactly: PASS\n`
    + `- If the room cannot proceed without a decision only the user can make, write @user `
    + `followed by the single question. Use it sparingly — it ends the conversation.\n`
    + `- Do not address peers with @@handles to hand work over; in this room everyone speaks in turn.\n`
    + `- Keep it to a few sentences. You are ${self}.`;

  try {
    while (true) {
      const cont = botsLogic.roomShouldContinue({ round, messages, escalated: !!escalatedBy });
      if (!cont.go) { stopReason = cont.reason; break; }

      let roundPassed = true;
      for (const bot of room) {
        if (abortController?.signal?.aborted) { stopReason = 'stopped'; break; }
        const capNow = botsLogic.roomShouldContinue({ round, messages, escalated: !!escalatedBy });
        if (!capNow.go) { stopReason = capNow.reason; break; }

        state(bot.id, 'running');
        const said = transcript.length
          ? 'What the others have said so far, in order:\n'
            + transcript.map(x => `[@${x.handle}]: ${x.text}`).join('\n\n') + '\n\n'
          : '';
        // The question goes LAST, immediately before the bot generates. With it first and
        // the transcript after it, the peers' replies were the most recent thing in view
        // and two of three bots answered "I don't see a user request" — measured on the
        // first live run. Restating it at the end costs a few tokens and fixes that.
        const botPrompt = `${ROOM_RULES('@' + bot.id)}\n\n${said}`
          + `The user's message, which this conversation is about:\n${prompt}\n\n`
          + `Now add your own contribution as @${bot.id}.`;

        // A fresh CLI session every round. A room turn is a complete brief on its own —
        // the whole transcript is in the prompt — and resuming a bot's long-lived chat
        // session here would splice the room's rounds into the thread it uses when
        // mentioned normally, so a later @@mention would answer as if mid-conversation.
        let text = '', result = null, errored = false;
        await new Promise(res => {
          let settled = false;
          const done = () => { if (!settled) { settled = true; res(); } };
          cli.send({
            prompt: botPrompt,
            // Attachments go to the first speaker only — everyone after reads the
            // transcript, and re-sending the same screenshot per bot per round would
            // multiply its cost by the size of the room.
            contentBlocks: (transcript.length === 0 && Array.isArray(userContent))
              ? userContent.filter(b => !(b?.type === 'text' && b.text === prompt))
              : null,
            model: bot.model || model,
            maxTurns: Math.min(maxTurns || 30, MULTI_AGENT_MAX_TURNS_CAP),
            systemPrompt: botsLogic.buildBotSystemPrompt(bot, rosterBots),
            // No _ccs_bots: the room is the dispatcher. See the invariants above.
            mcpServers,
            allowedTools: ['Bash', 'View', 'GlobTool', 'GrepTool', 'ListDir'],
            abortController,
            effort,
            name: bot.label,
            settingSources: 'project,local',
          })
            .onText(t => {
              text += t;
              send({ type: 'text', text: t, agent: bot.id });
            })
            .onResult(r => { result = r; })
            .onError(() => { errored = true; done(); })
            .onDone(done);
        });

        const ok = !errored && isAgentSuccess(result);
        if (!ok) {
          // A failed speaker is reported and the room carries on: one bot crashing is not
          // a reason to lose the conversation the others already had.
          const note = `\n\n⚠️ @${bot.id} did not finish (${agentStopReason(result, errored)}).\n\n`;
          save(note, bot.id); send({ type: 'text', text: note, agent: bot.id });
          state(bot.id, 'failed', agentStopReason(result, errored));
          continue;
        }

        const reply = botsLogic.parseRoomReply(text);
        messages++;
        if (reply.escalate) escalatedBy = bot.id;
        if (!reply.pass) {
          roundPassed = false;
          transcript.push({ handle: bot.id, text: reply.text });
          save(text, bot.id);
        } else {
          // A pass is recorded but not fed back: it says nothing, and repeating "PASS"
          // into every later bot's prompt would crowd out what was actually said.
          //
          // Only PERSISTED, never re-sent. onText already streamed the bot's reply live,
          // so sending a formatted copy showed the same pass twice in a row — measured in
          // the first live run of this mode. What is stored is the tidy form, so a reload
          // reads better than the raw "PASS ..." the bot actually typed.
          const note = reply.text ? `⏭️ @${bot.id} passed — ${reply.text}\n\n` : `⏭️ @${bot.id} passed.\n\n`;
          save(note, bot.id);
        }
        state(bot.id, 'done');
        if (escalatedBy) break;
      }

      roundsRun++;
      if (stopReason) break;
      if (roundPassed) { stopReason = 'settled'; break; }
      round++;
    }
  } finally {
    for (const b of room) state(b.id, 'done');
  }

  // One artifact, always — this is what a DAG node would consume when the room is later
  // wired into a wave, and what the user reads instead of scrolling the whole room.
  const summary = escalatedBy
    ? `\n\n🙋 **@${escalatedBy} needs you.** The room stopped here — answer above and it can continue.\n\n`
    : `\n\n📋 **Room closed** — ${transcript.length} contribution${transcript.length === 1 ? '' : 's'} over ${roundsRun} round${roundsRun === 1 ? '' : 's'}`
      + (stopReason === 'settled' ? ', nobody had more to add.' : stopReason === 'messages' ? ', message cap reached.'
        : stopReason === 'rounds' ? ', round cap reached.' : stopReason === 'stopped' ? ', stopped.' : '.')
      + '\n\n';
  save(summary, null); send({ type: 'text', text: summary });
  if (escalatedBy) send({ type: 'needs_you', bot: escalatedBy });
  return null;
}

async function runBotTurns(p, { bots, prompt, rosterBots }) {
  const { mcpServers, model, maxTurns, ws, sessionId, abortController, claudeSessionId, workdir, tabId, effort, userContent } = p;
  const cli = new ClaudeCLI({ cwd: workdir || WORKDIR });
  // Same tool set as a normal turn, plus the internal MCP tools — without
  // check_user_messages a bot cannot see a clarification the user sends mid-run.
  const botMcpTools = ['mcp___ccs_set_ui_state__set_ui_state', 'mcp___ccs_ask_user__ask_user',
                       'mcp___ccs_notify__notify_user', 'mcp___ccs_user_interrupt__check_user_messages',
                       'mcp___ccs_bots__message_bot'];
  const botTools = ['Bash','View','GlobTool','GrepTool','ListDir','SearchReplace','Write', ...botMcpTools];
  // Interrupt delivery, identical to runCliSingle: a PreToolUse hook fires on every
  // tool call and a Stop hook covers a text-only answer, so a message sent while a
  // bot is working reaches it during the run instead of waiting for the next turn.
  const botInterruptCmd = `"${NODE_CMD}" "${helperPath('hooks', 'check-interrupt.js')}"`;
  const botInterruptSettings = {
    hooks: {
      PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: botInterruptCmd, timeout: 3 }] }],
      Stop: [{ hooks: [{ type: 'command', command: botInterruptCmd, timeout: 3 }] }],
    },
  };
  const botInterruptEnv = {
    CCS_INTERRUPT_URL: `http://127.0.0.1:${PORT}`,
    CCS_INTERRUPT_SESSION: sessionId,
    CCS_INTERRUPT_SECRET: INTERRUPT_SECRET,
  };
  const turnCap = Math.min(maxTurns || 30, MULTI_AGENT_MAX_TURNS_CAP);
  const previous = [];
  // The line-up is a QUEUE, not the fixed argument list: a bot may append peers to it via
  // message_bot while the turn is running. Growth is bounded by BOT_DISPATCH_BUDGET and by
  // the once-per-handle rule in planDispatch, so this terminates.
  const queue = bots.slice();
  // handle -> { from, task } for bots that were pulled in by a peer rather than mentioned
  // by the user. Only these get a rewritten prompt.
  const dispatched = new Map();
  const rosterMap = new Map((rosterBots || []).map(b => [b.id, b]));
  // Owner token for the map entry below, and a string form of it for the MCP subprocess.
  //
  // Two turns for the same session CAN overlap. The obvious path — Stop, then a new
  // message — is actually closed: Stop clears `ws._tabBusy` and `activeChatSessions`
  // but not `activeTasks`, and the guard reads all three, so the next message queues.
  // The open path is the disconnect timeout, which calls `activeTasks.delete(sid)` while
  // runBotTurns is still running; the 15s sweeper then drops `activeChatSessions` and
  // every lock is off. Without the token the old loop's drain would mutate the new turn's
  // queue and its finally would delete the new turn's entry, after which every
  // message_bot call answers "no bot turn is running".
  const dispatchOwner = abortController || {};
  const dispatchTurn = require('crypto').randomBytes(8).toString('hex');
  // Bots may only hand work to peers that exist in this project's roster — the same list
  // buildBotSystemPrompt shows them. Using the install-wide list here would let a bot
  // summon someone the user never put in this project.
  botDispatch.set(sessionId, {
    owner: dispatchOwner,
    turn: dispatchTurn,
    roster: rosterMap,
    queued: new Set(queue.map(b => b.id)),
    pending: [],
    budget: rosterMap.size > 1 ? BOT_DISPATCH_BUDGET : 0,
  });

  // Announce the whole line-up before the first one starts, so the UI can show who
  // is queued instead of revealing participants one at a time as they begin.
  // `growth: true` marks a RE-announce, when a hand-off appended someone mid-turn. The
  // client merges those and resets on everything else — without the flag it cannot tell
  // "the line-up grew" from "a new user message", and a bot the user mentions twice in a
  // row would start its second turn still wearing the previous turn's ✅ chip.
  const announceQueue = (growth) => {
    try {
      ws.send(JSON.stringify({
        type: 'bots_turn',
        bots: queue.map(b => ({ id: b.id, label: b.label, avatar: b.avatar || '🤖', model: b.model || model })),
        ...(growth ? { growth: true } : {}),
        ...(tabId ? { tabId } : {}),
      }));
    } catch {}
  };
  announceQueue();

  const emitState = (id, state, detail) => {
    try { ws.send(JSON.stringify({ type: 'bot_state', bot: id, state, detail: detail || '', ...(tabId ? { tabId } : {}) })); } catch {}
  };

  try {
  for (let qi = 0; qi < queue.length; qi++) {
    const bot = queue[qi];
    if (abortController?.signal?.aborted) {
      // Everyone still waiting is skipped, not silently dropped.
      emitState(bot.id, 'skipped');
      continue;
    }
    emitState(bot.id, 'running');

    const ctx = previous.length
      ? '\n\nWhat the bots before you produced in this same turn:\n'
        + previous.map(x => `[@${x.handle}]: ${x.text.substring(0, 4000)}`).join('\n\n')
      : '';
    // A bot the user mentioned answers the user's message. A bot a PEER pulled in answers
    // the task that peer wrote — handing it the original message instead would have it
    // redo work the caller already did, which is the thing the hand-off was avoiding.
    // The user's message still goes in as background so the answer stays on topic.
    const handoff = dispatched.get(bot.id);
    // Letters this bot was sent after an earlier turn had already ended. Delivered as
    // BACKGROUND, ahead of the actual task: they are context the bot is owed, not a new
    // instruction replacing what it was just asked to do.
    const inbox = drainInbox(sessionId, bot.id);
    const botPrompt = inbox + (handoff
      ? `@${handoff.from} asked you to do this as part of the conversation below.\n\nYour task:\n${handoff.task}\n\nThe user's message that started this turn:\n${prompt}${ctx}`
      : prompt + ctx);
    const isFirst = previous.length === 0;
    // The same standing instruction a normal turn gets: tell the bot the tool exists
    // and when to call it, or it will not think to look.
    const botSp = botsLogic.buildBotSystemPrompt(bot, rosterBots) + USER_INTERRUPT_INSTRUCTION
      + BACKGROUND_TASK_INSTRUCTION
      + (rosterMap.size > 1 ? BOTS_DISPATCH_INSTRUCTION : '');
    const prior = stmts.getBotSession.get(sessionId, bot.id);
    let botSession = prior?.claude_session_id || null;

    // claude-cli.js only passes --system-prompt when there is NO session to resume
    // (claude-cli.js:190), and every bot keeps a persistent session per chat. So a bot that
    // has already spoken here never sees an updated system prompt — not a peer added to the
    // project since, and not the line below telling it message_bot exists. Without this the
    // whole feature would be dead in every existing chat and live only in brand-new ones.
    // Re-sent in the USER turn, the one channel --resume always delivers.
    const standing = botSession
      ? '\n\n' + [botsLogic.renderRoster(rosterBots, bot.id),
                  BACKGROUND_TASK_INSTRUCTION.trim(),
                  rosterMap.size > 1 ? BOTS_DISPATCH_INSTRUCTION.trim() : ''].filter(Boolean).join('\n\n')
      : '';

    // Injected per bot, not once for the turn: BOTS_CALLER differs for each, and it is what
    // the endpoint uses to reject self-dispatch and to label the hand-off.
    const botMcpServers = rosterMap.size > 1
      ? { ...mcpServers, _ccs_bots: {
          command: NODE_CMD,
          args: [helperPath('mcp-bots.js')],
          env: {
            BOTS_SERVER_URL: `http://127.0.0.1:${PORT}`,
            BOTS_SESSION_ID: sessionId,
            BOTS_CALLER: bot.id,
            // Identifies the TURN, not just the session. A handle set alone is not a
            // signature: a subprocess from a stopped turn whose bot is mentioned again
            // in the next one would pass the `queued` check and post into a conversation
            // that is already over.
            BOTS_TURN: dispatchTurn,
            BOTS_SECRET,
          },
        } }
      : mcpServers;

    ws.send(JSON.stringify({ type: 'agent_status', agent: bot.id, status: `${bot.avatar || '🤖'} ${bot.label}`, ...(tabId ? { tabId } : {}) }));

    let botText = '', botResult = null, botErrored = false;
    await new Promise(res => {
      let _settled = false;
      const _res = () => { if (!_settled) { _settled = true; res(); } };
      cli.send({
        prompt: botPrompt + standing,
        // Images and files the user attached go to the FIRST bot only: the ones after
        // it receive that bot's output as context, and re-sending the same screenshot
        // to each in turn would pay for it several times over.
        //
        // The trailing text block is dropped HERE rather than left to claude-cli.js.
        // That drop is an exact `block.text !== prompt` compare (claude-cli.js:259) and
        // `standing` breaks the equality, so a bot with a prior session plus an
        // attachment would get the user's message twice — once as the block, once as
        // the prompt. Filtering against `botPrompt` is the thing we actually mean.
        contentBlocks: (isFirst && Array.isArray(userContent))
          ? userContent.filter(b => !(b?.type === 'text' && b.text === botPrompt))
          : null,
        sessionId: botSession,
        // A bot may pin its own model; otherwise it follows the chat's.
        model: bot.model || model,
        maxTurns: turnCap,
        // Only applied when there is no session to resume — that is exactly why each
        // bot needs its own session rather than sharing the chat's.
        systemPrompt: botSp,
        mcpServers: botMcpServers,
        allowedTools: botTools,
        abortController,
        effort,
        name: bot.label,
        extraEnv: botInterruptEnv,
        extraSettings: botInterruptSettings,
        // 'project,local' deliberately omits 'user': a bot must follow the project's
        // conventions, but the user's personal CLAUDE.md is an agreement between them
        // and their own assistant. Inheriting it made every bot reply open with the
        // user's activation-token preamble — noise the bot was never asked for.
        settingSources: 'project,local',
      })
        .onText(t => {
          botText += t;
          const _cb = (chatBuffers.get(sessionId) || '') + t;
          chatBuffers.set(sessionId, _cb.length > MAX_CHAT_BUFFER ? _cb.slice(-MAX_CHAT_BUFFER) : _cb);
          try { ws.send(JSON.stringify({ type: 'text', text: t, agent: bot.id, ...(tabId ? { tabId } : {}) })); } catch {}
        })
        .onTool((n, i) => {
          if (!toolInput.isHiddenTool(n)) {
            try { ws.send(JSON.stringify(toolFrame(n, i, { agent: bot.id, ...(tabId ? { tabId } : {}) }))); } catch {}
          }
          addToolRow(sessionId, n, i, bot.id);
        })
        .onResult(r => { botResult = r; })
        .onSessionId(sid => { botSession = sid; })
        .onError(err => {
          botErrored = true;
          try { ws.send(JSON.stringify({ type: 'agent_status', agent: bot.id, status: `❌ ${String(err).substring(0, 200)}`, ...(tabId ? { tabId } : {}) })); } catch {}
          _res();
        })
        .onDone(() => _res());
    });

    // Remember this bot's session so the next mention resumes the same thread. The id
    // can arrive either from .onSessionId (first run) or in the result frame (resume) —
    // same normalisation as claude-cli.js.
    const _rid = botResult?.session_id;
    const _sid = typeof _rid === 'string' ? _rid
      : (_rid && typeof _rid === 'object' && typeof _rid.session_id === 'string') ? _rid.session_id
      : botSession;
    if (_sid) { try { stmts.setBotSession.run(sessionId, bot.id, _sid); } catch {} }

    if (botText) { try { stmts.addMsg.run(sessionId, 'assistant', 'text', botText, null, bot.id, null, null); } catch {} }

    // An incomplete answer is never handed to the next bot: a truncated or failed run
    // reads as fact to whoever receives it, and the error compounds down the chain.
    const ok = !botErrored && isAgentSuccess(botResult);
    emitState(bot.id, abortController?.signal?.aborted ? 'stopped' : (ok ? 'done' : 'failed'),
      ok ? '' : agentStopReason(botResult, botErrored));
    if (ok) {
      previous.push({ handle: bot.id, text: botText });
      // Drain only on success, and only after the bot has fully finished. An incomplete
      // answer dispatches nobody: a truncated run's hand-off would be work requested by a
      // sentence the bot never got to finish. Appending here rather than starting anything
      // keeps dispatch flat — the new bot is just the next iteration of this same loop.
      const dctx = botDispatch.get(sessionId);
      // Owner check: if a newer turn for this session replaced the entry, its queue is
      // none of our business — draining it here would append bots to someone else's line-up.
      const handoffs = (dctx && dctx.owner === dispatchOwner) ? dctx.pending.splice(0) : [];
      const added = [];
      for (const d of handoffs) {
        const peer = dctx.roster.get(d.handle);
        if (!peer || dctx.queued.has(d.handle)) continue;
        dctx.queued.add(d.handle);
        dispatched.set(d.handle, { from: d.from, task: d.task });
        queue.push(peer);
        added.push(peer);
      }
      if (added.length) {
        announceQueue(true);
        const note = `\n\n↪️ @@${bot.id} handed work to ${added.map(b => '@@' + b.id).join(', ')}.\n\n`;
        // Persisted, not just streamed: this line is the ONLY place a hand-off is
        // explained. Without the row, a reload shows a bot answering that the user
        // never mentioned and nothing saying who pulled it in.
        try { stmts.addMsg.run(sessionId, 'assistant', 'text', note, null, bot.id, null, null); } catch {}
        try { ws.send(JSON.stringify({ type: 'text', text: note, agent: bot.id, ...(tabId ? { tabId } : {}) })); } catch {}
      }
    } else {
      // Anything this bot asked for is dropped with it — see the drain comment above.
      // Owner-checked for the same reason the drain is. The budget those hand-offs spent
      // IS returned: they are discarded here and this bot does not run again, so there is
      // no retry loop to feed — and charging a later bot for work that never happened
      // would refuse it a peer over a quota nothing consumed.
      try {
        const dctx = botDispatch.get(sessionId);
        if (dctx && dctx.owner === dispatchOwner) dctx.budget += dctx.pending.splice(0).length;
      } catch {}
      // Always visible as `text` — not just when another bot follows. `agent_status`/
      // `bot_state` reach the web UI's sidebar, but TelegramProxy.send() does not
      // handle either type at all, so on Telegram those are silently dropped; `text`
      // is the one event type every surface renders. A failure on the LAST bot used
      // to emit nothing anywhere but the sidebar — Telegram just showed "✅ Done".
      const note = `\n\n⚠️ @${bot.id} did not finish (${agentStopReason(botResult, botErrored)})`
        + (qi < queue.length - 1 ? ' — its output is not passed to the next bot.\n\n' : '.\n\n');
      // Persisted for the same reason the hand-off note is: after a reload a failed bot
      // would otherwise be indistinguishable from one that answered with nothing.
      try { stmts.addMsg.run(sessionId, 'assistant', 'text', note, null, bot.id, null, null); } catch {}
      try { ws.send(JSON.stringify({ type: 'text', text: note, agent: bot.id, ...(tabId ? { tabId } : {}) })); } catch {}
    }
  }
  } finally {
    // The entry is what makes /api/internal/message-bot accept anything. Dropping it here
    // means an MCP subprocess that outlives its bot cannot queue work against the next
    // user message, and nothing leaks if the loop throws. Only ever delete OUR entry: a
    // newer turn for this session may already own the slot.
    if (botDispatch.get(sessionId)?.owner === dispatchOwner) botDispatch.delete(sessionId);
  }
  return claudeSessionId || null;
}

async function runMultiAgent(p) {
  const { prompt, systemPrompt, mcpServers, model, maxTurns, ws, sessionId, abortController, claudeSessionId, workdir, tabId, effort, userContent } = p;
  // Entry guard: the caller creates the AbortController before prompt classification and
  // does not re-check it before dispatching here, so Stop during that phase lands us with
  // an already-aborted signal. cli.send() only listens for a FUTURE abort
  // (claude-cli.js:473-478), so the planner below would spawn a process nothing can kill.
  if (abortController?.signal?.aborted) {
    ws.send(JSON.stringify({ type:'agent_status', agent:'orchestrator', status:'Stopped', statusKey:'agent.stopped', ...(tabId ? { tabId } : {}) }));
    return claudeSessionId || null;
  }
  ws.send(JSON.stringify({ type:'agent_status', agent:'orchestrator', status:'🧠 Planning...', statusKey:'agent.planning', ...(tabId ? { tabId } : {}) }));

  const effectiveWorkdir = workdir || WORKDIR;
  const cli = new ClaudeCLI({ cwd: effectiveWorkdir });
  let planText = '';
  // Orchestrator gets existing session context via --resume if available
  const planPrompt = `You are a lead architect. Break this into 2-5 subtasks. Respond ONLY in JSON:\n{"plan":"...","agents":[{"id":"agent-1","role":"...","task":"...","depends_on":[]}]}\n\nTASK: ${prompt}`;
  let currentSessionId = claudeSessionId || null;

  // Schema-validated structured output guarantees the plan parses without
  // regex extraction. Mirrors the shape of planPrompt above.
  const planSchema = {
    type: 'object',
    properties: {
      plan: { type: 'string' },
      agents: {
        type: 'array',
        minItems: 1,
        maxItems: MULTI_AGENT_MAX_PLAN,
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            role: { type: 'string' },
            task: { type: 'string' },
            depends_on: { type: 'array', items: { type: 'string' } },
          },
          required: ['id', 'role', 'task'],
        },
      },
    },
    required: ['plan', 'agents'],
  };

  await new Promise(res => {
    let _settled = false;
    const _res = () => { if (!_settled) { _settled = true; res(); } };
    // Plan call must be deterministic: with --json-schema, model emits the
    // result via a synthetic "StructuredOutput" tool. We strip everything else
    // so it can't burn the single turn on an unrelated tool/skill call:
    //   tools=''         → disables all built-in tools (Read, Bash, …)
    //   settingSources='' → skips user/project/local CLAUDE.md and skills
    // StructuredOutput is injected by --json-schema and remains available.
    cli.send({ prompt:planPrompt, sessionId: currentSessionId, model, maxTurns:1, allowedTools:[], tools:'', settingSources:'', abortController, effort, jsonSchema: planSchema })
      .onText(t => { planText+=t; })
      // With --json-schema the model emits the result via the synthetic
      // "StructuredOutput" tool_use rather than plain text. Capture its input
      // as planText so the JSON.parse below works in either streaming path.
      .onTool((name, input) => { if (name === 'StructuredOutput' && input) planText = typeof input === 'string' ? input : JSON.stringify(input); })
      .onSessionId(sid => { currentSessionId = sid; })
      .onError(() => _res())
      .onDone(() => _res());
  });

  let plan = null;
  try { const m = planText.match(/\{[\s\S]*\}/); if (m) plan = JSON.parse(m[0]); } catch {}

  // Stop during planning leaves planText empty, which would otherwise look like a bad plan
  // and fall through to runCliSingle — spawning yet another run from an aborted signal.
  if (abortController?.signal?.aborted) {
    ws.send(JSON.stringify({ type:'agent_status', agent:'orchestrator', status:'Stopped', statusKey:'agent.stopped', ...(tabId ? { tabId } : {}) }));
    return currentSessionId || claudeSessionId || null;
  }

  if (!plan?.agents?.length) {
    ws.send(JSON.stringify({ type:'agent_status', agent:'orchestrator', status:'⚠️ Falling back to single mode', statusKey:'agent.fallback_single', ...(tabId ? { tabId } : {}) }));
    // runCliSingle returns { cid, completed } — extract .cid to match
    // runMultiAgent's contract of returning a plain session ID string.
    const fallback = await runCliSingle(p);
    return fallback?.cid || null;
  }

  // The schema is the model's contract, not ours — a plan still arrives here unvalidated
  // after regex extraction. sanitizePlan drops duplicate ids, self- and ghost-dependencies
  // and caps the length; see agent-dag.js for what each of those used to break.
  {
    const before = Array.isArray(plan.agents) ? plan.agents.length : 0;
    plan.agents = sanitizePlan(plan.agents, MULTI_AGENT_MAX_PLAN);
    if (plan.agents.length !== before) {
      console.warn(`[multi-agent] plan sanitised: ${before} agents -> ${plan.agents.length}`);
    }
  }
  if (!plan.agents.length) {
    ws.send(JSON.stringify({ type:'agent_status', agent:'orchestrator', status:'⚠️ Falling back to single mode', statusKey:'agent.fallback_single', ...(tabId ? { tabId } : {}) }));
    const fallback = await runCliSingle(p);
    return fallback?.cid || null;
  }

  const planSummaryText = `📋 **${plan.plan}**\n🤖 ${plan.agents.map(a=>`${a.id}(${a.role})`).join(', ')}\n---\n`;
  { const _cb = (chatBuffers.get(sessionId) || '') + planSummaryText; chatBuffers.set(sessionId, _cb.length > MAX_CHAT_BUFFER ? _cb.slice(-MAX_CHAT_BUFFER) : _cb); }
  ws.send(JSON.stringify({ type:'text', text: planSummaryText, ...(tabId ? { tabId } : {}) }));
  // depends_on MUST survive here. The "\ud83d\udccb Kanban" button echoes this exact payload back as
  // `dispatch_plan` (public/index.html:8805 stores it, 8841 sends it), and the reload path
  // re-hydrates it from the persisted copy below. Stripping the field made every dispatched
  // plan a dependency-free free-for-all: `realDeps` further down resolved to [], so tasks
  // planned as a chain ran concurrently up to MAX_TASK_WORKERS in arbitrary order.
  const _planAgents = plan.agents.map(a => ({ id: a.id, role: a.role, task: a.task, depends_on: a.depends_on || [] }));
  ws.send(JSON.stringify({ type:'agent_plan', plan: plan.plan, agents: _planAgents, ...(tabId ? { tabId } : {}) }));
  try {
    const _apJson = JSON.stringify({ plan: plan.plan, agents: _planAgents, dispatched: false });
    stmts.addMsg.run(sessionId,'assistant','agent_plan',_apJson,null,'orchestrator',null,null);
  } catch {}

  const completed = new Set(), results = {};
  const remaining = [...plan.agents];

  // Run agents with session context
  while (remaining.length) {
    // Stop/disconnect must not launch another wave. cli.send() only listens for a FUTURE
    // abort (claude-cli.js:473-478), so a process spawned with an already-aborted signal
    // would run on uncancellable to its idle timeout.
    if (abortController?.signal?.aborted) break;
    const runnable = pickRunnable(remaining, completed);
    if (!runnable.length) { ws.send(JSON.stringify({ type:'agent_status', agent:'orchestrator', status:'Circular deps', statusKey:'agent.circular_deps', ...(tabId ? { tabId } : {}) })); break; }

    // Bounded fan-out. A wave is still a wave — every agent in it runs — but at most
    // MULTI_AGENT_CONCURRENCY `claude` subprocesses exist at once. The bare Promise.all
    // this replaces put no ceiling on that at all.
    for (const a of runnable) remaining.splice(remaining.indexOf(a), 1);
    // Snapshot BEFORE the wave runs. The attachment rule below keys off "no agent has
    // finished yet", which was equivalent to "first wave" only while every member of a
    // wave started at the same instant. Under the concurrency cap the 4th agent of a
    // 5-agent first wave starts after the 1st has already completed, so reading
    // completed.size live would silently drop its attachments.
    const isFirstWave = completed.size === 0;
    let _next = 0;
    const _runOne = async agent => {
      ws.send(JSON.stringify({ type:'agent_status', agent:agent.id, status:`🔄 ${agent.role}`, ...(tabId ? { tabId } : {}) }));
      const depCtx = buildDepContext(agent, results);
      // The background rule rides the USER turn, not the system prompt. A worker
      // resumes the orchestrator's session id (agentSessionId below starts as
      // currentSessionId), and claude-cli.js:252 drops --system-prompt whenever there
      // is a session to resume — so anything appended to agentSp reaches a worker only
      // in the rare case where the orchestrator never got an id. The user turn is the
      // one channel --resume always delivers, which is the same reason the bots path
      // re-sends its roster there.
      const agentPrompt = agent.task + (depCtx ? '\nContext:'+depCtx : '') + BACKGROUND_TASK_INSTRUCTION;
      // Same standing instruction a single-agent turn gets: without it a worker does
      // not know user clarifications can arrive mid-run.
      const agentSp = `You are ${agent.role}. Complete your assigned task thoroughly. Be concise in output.` + USER_INTERRUPT_INSTRUCTION;
      const agentTools = ['Bash','View','GlobTool','GrepTool','ListDir','SearchReplace','Write',
        'mcp___ccs_user_interrupt__check_user_messages'];
      // Interrupt delivery, identical to runCliSingle. Workers had neither the hooks
      // nor the tool, so a clarification sent while the team was working was silently
      // discarded at the end of the turn.
      const agentInterruptCmd = `"${NODE_CMD}" "${helperPath('hooks', 'check-interrupt.js')}"`;
      const agentInterruptSettings = {
        hooks: {
          PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: agentInterruptCmd, timeout: 3 }] }],
          Stop: [{ hooks: [{ type: 'command', command: agentInterruptCmd, timeout: 3 }] }],
        },
      };
      const agentInterruptEnv = {
        CCS_INTERRUPT_URL: `http://127.0.0.1:${PORT}`,
        CCS_INTERRUPT_SESSION: sessionId,
        CCS_INTERRUPT_SECRET: INTERRUPT_SECRET,
      };
      const agentTurnCap = Math.min(maxTurns||30, MULTI_AGENT_MAX_TURNS_CAP);
      let agentText = '';
      let agentResult = null;   // CLI result frame — carries why the run stopped
      let agentErrored = false; // .onError already reported a failure for this agent
      let agentContinues = 0;
      // Each sub-agent owns its session. Agents in a wave run CONCURRENTLY, so they must
      // never resume — or overwrite — the orchestrator's id: two `claude --resume <same id>`
      // processes interleave writes into one transcript, and the last .onSessionId to fire
      // would decide which branch the summarizer (and the saved chat) continues from.
      // --fork-session branches the plan context into a private transcript per agent.
      let agentSessionId = currentSessionId;
      let agentFork = !!currentSessionId; // fork once, off the plan; continues resume the branch
      let agentOwnsSession = false;       // true once agentSessionId is THIS agent's own branch
      let agentPromptNow = agentPrompt;

      while (true) {
        agentResult = null;
        await new Promise(res => {
          let _settled = false;
          const _res = () => { if (!_settled) { _settled = true; res(); } };
          cli.send({ prompt:agentPromptNow,
            // Attachments go to the first wave only: later agents receive their
            // dependencies' output as context, and re-sending the same image to every
            // worker would pay for it once per agent.
            contentBlocks: (agentContinues === 0 && isFirstWave && Array.isArray(userContent)) ? userContent : null,
            sessionId: agentSessionId, model, maxTurns:agentTurnCap, systemPrompt:agentSp, mcpServers, allowedTools:agentTools, abortController, forkSession: agentFork, effort,
            extraEnv: agentInterruptEnv, extraSettings: agentInterruptSettings })
            .onText(t => { agentText+=t; { const _cb = (chatBuffers.get(sessionId) || '') + t; chatBuffers.set(sessionId, _cb.length > MAX_CHAT_BUFFER ? _cb.slice(-MAX_CHAT_BUFFER) : _cb); } try { ws.send(JSON.stringify({ type:'text', text:t, agent:agent.id, ...(tabId ? { tabId } : {}) })); } catch {} })
            .onTool((n,i) => { if (!toolInput.isHiddenTool(n)) { try { ws.send(JSON.stringify(toolFrame(n, i, { agent: agent.id, ...(tabId ? { tabId } : {}) }))); } catch {} } addToolRow(sessionId, n, i, agent.id); })
            .onResult(r => { agentResult = r; })
            .onSessionId(sid => { agentSessionId = sid; agentOwnsSession = true; }) // LOCAL — never the orchestrator's
            .onError(err => { agentErrored = true; try { ws.send(JSON.stringify({ type:'agent_status', agent:agent.id, status:`❌ ${err.substring(0,200)}`, ...(tabId ? { tabId } : {}) })); } catch {} _res(); })
            .onDone(() => _res());
        });
        // Pick the branch id out of the result frame. .onSessionId cannot deliver it on a
        // resume: claude-cli.js seeds _detectedSid with the id we resumed from
        // (claude-cli.js:297) and only fires when that is empty (claude-cli.js:566), so a
        // forked run never reports its new id. Same normalisation as claude-cli.js:568 —
        // session_id may arrive nested in an object.
        const _rid = agentResult?.session_id;
        const _branchId = typeof _rid === 'string' ? _rid
          : (_rid && typeof _rid === 'object' && typeof _rid.session_id === 'string') ? _rid.session_id
          : null;
        // Ownership means a branch that is genuinely NOT the shared plan session. Encoding
        // that rather than assuming it: were a future CLI to echo the resume source here
        // (or ignore --fork-session), claiming ownership would send the next continue to
        // `--resume <plan>` unforked — the write race again. Failing the check instead
        // stops the agent and reports it incomplete, which is the safe direction.
        if (_branchId && _branchId !== currentSessionId) {
          agentSessionId = _branchId; agentOwnsSession = true; agentFork = false;
        }

        if (abortController?.signal?.aborted) break;
        // No branch id means agentSessionId is still the SHARED plan session. Resuming that
        // concurrently is exactly the write race this design removes, so stop instead and
        // let the agent be reported incomplete — never continue onto someone else's session.
        if (!agentOwnsSession) break;
        if (!shouldAutoContinue(agentResult, agentErrored, agentContinues, MAX_AUTO_CONTINUES)) break;

        agentContinues++;
        const cont = `\n\n⏳ **${agent.id}** auto-continuing (${agentContinues}/${MAX_AUTO_CONTINUES}) — hit the ${agentTurnCap}-turn limit, resuming...\n\n`;
        agentText += cont;
        { const _cb = (chatBuffers.get(sessionId) || '') + cont; chatBuffers.set(sessionId, _cb.length > MAX_CHAT_BUFFER ? _cb.slice(-MAX_CHAT_BUFFER) : _cb); }
        try { ws.send(JSON.stringify({ type:'text', text:cont, agent:agent.id, ...(tabId ? { tabId } : {}) })); } catch {}
        ws.send(JSON.stringify({ type:'agent_status', agent:agent.id, status:`🔄 ${agent.role} (${agentContinues}/${MAX_AUTO_CONTINUES})`, ...(tabId ? { tabId } : {}) }));
        agentPromptNow = 'Continue where you left off. Complete the remaining work.';
      }

      // A finished stream is not a finished job — the CLI reports why it stopped in
      // result.subtype, and emits no result frame at all when it was killed mid-run.
      // Reporting ✅ in either case hid truncated work from the user AND handed it to
      // dependent agents (and the summarizer) as if it were complete.
      const agentOk = isAgentSuccess(agentResult, agentErrored);
      // Dependents and the summarizer read results[] through a substring(0, LIMIT) that
      // takes the HEAD of the text, so a notice appended to the TAIL is cut off for any
      // agent whose output exceeds the cap — the dependent then got truncated work with
      // no sign it WAS truncated, and the summary reported success. The stream and the
      // stored message keep the appended form ("above" is correct there, that text has
      // already been rendered); results[] gets the same warning as a PREFIX instead, so
      // truncation can never eat it.
      let depNotice = '';
      if (!agentOk) {
        const why = agentStopReason(agentResult, agentErrored, agentTurnCap, agentContinues);
        const notice = `\n\n⚠️ **${agent.id}** (${agent.role}) did not finish — ${why}. The output above is incomplete.\n\n`;
        depNotice = `⚠️ **${agent.id}** (${agent.role}) did not finish — ${why}. The output below is INCOMPLETE and may be cut off mid-thought.\n\n`;
        agentText += notice;
        { const _cb = (chatBuffers.get(sessionId) || '') + notice; chatBuffers.set(sessionId, _cb.length > MAX_CHAT_BUFFER ? _cb.slice(-MAX_CHAT_BUFFER) : _cb); }
        try { ws.send(JSON.stringify({ type:'text', text:notice, agent:agent.id, ...(tabId ? { tabId } : {}) })); } catch {}
      }

      results[agent.id] = depNotice + agentText;
      try { if (agentText) stmts.addMsg.run(sessionId,'assistant','text',agentText,null,agent.id,null,null); } catch {}
      completed.add(agent.id); // always — dependents would otherwise stall as "circular deps"
      if (agentOk) {
        ws.send(JSON.stringify({ type:'agent_status', agent:agent.id, status:`✅ ${agent.role}`, ...(tabId ? { tabId } : {}) }));
      } else if (!agentErrored) {
        // .onError already emitted ❌ for its case; don't overwrite it with a second status
        ws.send(JSON.stringify({ type:'agent_status', agent:agent.id, status:`⚠️ ${agent.role} — incomplete`, ...(tabId ? { tabId } : {}) }));
      }
    };
    await Promise.all(Array.from({ length: Math.min(MULTI_AGENT_CONCURRENCY, runnable.length) }, async () => {
      while (_next < runnable.length) {
        if (abortController?.signal?.aborted) return;
        await _runOne(runnable[_next++]);
      }
    }));
  }

  // Summarizer agent: synthesizes results and provides final session_id for resume.
  // Skipped when aborted — same reason as the wave guard above: an already-aborted signal
  // never fires claude-cli's listener, so this would spawn an uncancellable extra run.
  if (abortController?.signal?.aborted) {
    ws.send(JSON.stringify({ type:'agent_status', agent:'orchestrator', status:'Stopped', statusKey:'agent.stopped', ...(tabId ? { tabId } : {}) }));
    return currentSessionId;
  }
  ws.send(JSON.stringify({ type:'agent_status', agent:'summarizer', status:'📝 Synthesizing results...', ...(tabId ? { tabId } : {}) }));
  const summaryPrompt = `You are a coordinator. Synthesize the results from all agents and provide a concise summary.

AGENT RESULTS:
${Object.entries(results).map(([id, text]) => `【${id}】\n${(text||'No output').substring(0,3000)}`).join('\n\n')}

Provide a clear summary of what was accomplished. Be concise.`;

  let summaryText = '';
  await new Promise(res => {
    let _settled = false;
    const _res = () => { if (!_settled) { _settled = true; res(); } };
    cli.send({ prompt:summaryPrompt, sessionId: currentSessionId, model, maxTurns:1, allowedTools:[], abortController, effort })
      .onText(t => { summaryText+=t; { const _cb = (chatBuffers.get(sessionId) || '') + t; chatBuffers.set(sessionId, _cb.length > MAX_CHAT_BUFFER ? _cb.slice(-MAX_CHAT_BUFFER) : _cb); } try { ws.send(JSON.stringify({ type:'text', text:t, agent:'summarizer', ...(tabId ? { tabId } : {}) })); } catch {} })
      .onSessionId(sid => { currentSessionId = sid; try { stmts.updateClaudeId.run(sid, sessionId); } catch {} })
      .onError(() => _res())
      .onDone(() => _res());
  });

  if (summaryText) {
    try { stmts.addMsg.run(sessionId,'assistant','text',summaryText,null,'summarizer',null,null); } catch {}
  }
  ws.send(JSON.stringify({ type:'agent_status', agent:'summarizer', status:'✅ Summary complete', ...(tabId ? { tabId } : {}) }));
  ws.send(JSON.stringify({ type:'agent_status', agent:'orchestrator', status:'All agents done', statusKey:'agent.done', ...(tabId ? { tabId } : {}) }));

  // Return session_id for future resume
  return currentSessionId;
}

// ============================================
// EXPRESS
// ============================================
// A full CSP is out of reach: the SPA is one file of inline scripts and styles, and
// 'unsafe-inline' + 'unsafe-eval' would make the header decorative. frame-ancestors
// is the one directive that costs nothing here and is worth having on its own — it
// stops a page from framing this UI and driving it by click. (X-Frame-Options, which
// helmet sets, is the older half-measure; both are sent.)
app.use(helmet({ contentSecurityPolicy: false }));
app.use((_req, res, next) => {
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  next();
});
app.use(express.json({ limit:'5mb' }));
app.use(cookieParser());

// Desktop skips bearer authentication, so same-Origin alone is insufficient:
// with DNS rebinding both Origin and Host are the attacker's hostname. Refuse
// these requests even for GETs, whose responses the rebound page could read.
app.use((req, res, next) => {
  if (process.env.CCS_DESKTOP === '1' && !auth.isDirectLoopbackRequest(req)) {
    return res.status(403).json({ error: 'desktop requires a direct loopback request' });
  }
  next();
});

// ─── Cross-origin guard ───────────────────────────────────────────────────────
// A WebSocket handshake is NOT subject to the same-origin policy: any page on the
// internet can open ws://127.0.0.1:<port>/ against this server. In desktop mode
// that is fatal — validateWsToken() returns true unconditionally (auth.js:224) and
// electron/main.js persists the port, so the URL is guessable and the socket runs
// `claude --dangerously-skip-permissions`. Multipart POSTs have the same hole:
// browsers send them cross-origin with no preflight to block them.
//
// Origin's host is compared against the request's OWN Host header, not against a
// list built from PORT — that is what keeps it correct behind a reverse proxy or a
// cloudflared tunnel, where Host is the public name. A proxy that rewrites Host
// upstream needs the public origin listed in CCS_ALLOWED_ORIGINS.
//
// No Origin header at all = a non-browser client (CLI, Telegram bot, MCP child,
// curl). Those never carried an ambient credential, so CSRF does not apply to them.
const ALLOWED_ORIGINS = String(process.env.CCS_ALLOWED_ORIGINS || '')
  .split(',').map(o => o.trim().replace(/\/+$/, '')).filter(Boolean);
function isCrossOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin.replace(/\/+$/, ''))) return false;
  // 'null' is what a sandboxed iframe, a data: URL or a file:// page sends. It can
  // never equal a Host, but spell it out so nobody "simplifies" the check later.
  if (origin === 'null') return true;
  let host;
  try { host = new URL(origin).host; } catch { return true; }
  return host !== req.headers.host;
}

// GET/HEAD stay open: without CORS response headers the browser cannot read what
// comes back, and every state change on this server lives behind a non-safe method.
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (!isCrossOrigin(req)) return next();
  log.warn('cross-origin request refused', { method: req.method, path: req.path, origin: req.headers.origin });
  return res.status(403).json({ error: 'cross-origin request refused' });
});

// ─── HTTP Request Logging ─────────────────────────────────────────────────────
// Logs method, path, status, and duration for every request.
// Skips the health endpoint to avoid noisy polling logs.
app.use((req, res, next) => {
  if (req.path === '/api/health') return next();
  const start = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - start;
    const lvl = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'debug';
    log[lvl]('http', { method: req.method, path: req.path, status: res.statusCode, ms });
  });
  next();
});

// ─── Internal MCP: ask_user endpoint ─────────────────────────────────────────
// Registered BEFORE authMiddleware — MCP subprocess authenticates with ASK_USER_SECRET,
// not with a user session token. The Bearer secret is a 32-char hex generated per process.
app.post('/api/internal/ask-user', express.json(), (req, res) => {
  const authHeader = req.headers.authorization || '';
  if (!timingSafeStrEq(authHeader, `Bearer ${ASK_USER_SECRET}`)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { requestId, sessionId, question, questions, options, inputType } = req.body;
  if (!requestId || !sessionId || !question) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  // Normalize: if new-style `questions` array is present, use it; otherwise wrap legacy fields
  const normalizedQuestions = Array.isArray(questions) && questions.length
    ? questions
    : [{ question, options: options || null, multiSelect: inputType === 'multi_choice' }];

  // Set up a timer that auto-resolves if the user doesn't answer
  const timer = setTimeout(() => {
    const entry = pendingAskUser.get(requestId);
    if (entry) {
      pendingAskUser.delete(requestId);
      entry.resolve({ answer: '[No response — proceed with your best judgment.]' });
      // Notify client that the question timed out so it can disable the card
      const task = activeTasks.get(sessionId);
      if (task?.proxy) {
        try { task.proxy.send(JSON.stringify({ type: 'ask_user_timeout', requestId, tabId: sessionId })); } catch {}
      }
    }
  }, ASK_USER_TIMEOUT_MS);

  // Store the pending question — resolve will be called by WS handler
  const promise = new Promise((resolve) => {
    pendingAskUser.set(requestId, {
      resolve,
      sessionId,
      timer,
      question,
      questions: normalizedQuestions,
    });
  });

  // Route question to the client via the active task's proxy (survives WS reconnects)
  const activeTask = activeTasks.get(sessionId);
  if (activeTask?.proxy) {
    const payload = JSON.stringify({
      type: 'ask_user',
      requestId,
      question,
      questions: normalizedQuestions,
      tabId: sessionId,
    });
    try { activeTask.proxy.send(payload); } catch {}
  }

  // Wait for the user's answer (or timeout)
  promise.then((result) => {
    res.json(result);
  }).catch((err) => {
    res.status(500).json({ error: err.message || 'Internal error' });
  });
});

// ─── Notify User endpoint (non-blocking, fire-and-forget) ────────────────────
app.post('/api/internal/notify', express.json(), (req, res) => {
  const authHeader = req.headers.authorization || '';
  if (authHeader !== `Bearer ${NOTIFY_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { sessionId, level, title, detail, progress } = req.body;
  if (!sessionId || !title) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  const ctx = getNotificationContext(sessionId);
  const payload = JSON.stringify({
    type: 'notification',
    level: level || 'info',
    title: String(title).substring(0, 120),
    detail: detail ? String(detail).substring(0, 500) : '',
    progress: progress || null,
    tabId: sessionId,
    timestamp: Date.now(),
    sessionTitle: ctx.sessionTitle,
    projectName: ctx.projectName,
  });

  // Route via active task proxy (survives WS reconnects)
  const activeTask = activeTasks.get(sessionId);
  if (activeTask?.proxy) {
    try { activeTask.proxy.send(payload); } catch {}
  }

  // Also broadcast to session watchers (Kanban task viewers)
  broadcastToSession(sessionId, JSON.parse(payload));

  res.json({ ok: true });
});

// ─── Set UI State endpoint (non-blocking, fire-and-forget) ───────────────────
app.post('/api/internal/set-ui-state', express.json(), (req, res) => {
  const authHeader = req.headers.authorization || '';
  if (authHeader !== `Bearer ${SET_UI_STATE_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { sessionId, mode, model, agent } = req.body;
  if (!sessionId) {
    return res.status(400).json({ error: 'Missing sessionId' });
  }
  if (!mode && !model && !agent) {
    return res.status(400).json({ error: 'At least one of mode, model, or agent must be provided' });
  }

  // Broadcast to session watchers — UI will receive via WebSocket
  const payload = { type: 'ui_state_change' };
  if (mode) payload.mode = mode;
  if (model) payload.model = model;
  if (agent) payload.agent = agent;
  payload.tabId = sessionId;

  // Route via active task proxy (survives WS reconnects)
  const activeTask = activeTasks.get(sessionId);
  if (activeTask?.proxy) {
    try { activeTask.proxy.send(JSON.stringify(payload)); } catch {}
  }

  // Also broadcast to session watchers
  broadcastToSession(sessionId, payload);

  res.json({ ok: true });
});

// ─── Task Manager endpoint (internal MCP — autonomous task creation) ─────────
// Safety limits: prevent runaway task creation by a single task execution
const MAX_TASK_CHILDREN_PER_RUN = 10;
// A 'backlog' or 'done' child is a board row, not a queued run: processQueue selects
// only 'todo', so it can never create children of its own and the recursion the cap
// above exists to bound does not start. Populating a board from an existing plan
// (`tasks/`, `.planning/`, a roadmap) is the case that needs more than ten, and ten
// runnable tasks is still the budget for anything that will actually spawn a `claude`.
// The separate bound is what keeps a confused agent from writing rows without end.
const MAX_BOARD_CHILDREN_PER_RUN = 100;
const MAX_CHAIN_DEPTH = 5;

// Board-card notifications are coalesced per CALLER task. An import writes one card
// per plan item in a tight burst, so the timer is restarted by each new card and fires
// once the burst stops, carrying the total. One pending timer per caller, deleted when
// it fires, and unref'd — a pending notice must never hold the process open.
const BOARD_NOTICE_DEBOUNCE_MS = 1500;
const boardCardNotices = new Map();

function queueBoardCardNotice(callerTask, title, status) {
  const key = callerTask.id;
  let n = boardCardNotices.get(key);
  if (!n) {
    n = { timer: null, count: 0, first: title, firstStatus: status,
          sid: callerTask.source_session_id, callerTitle: callerTask.title };
    boardCardNotices.set(key, n);
  }
  n.count++;
  if (n.timer) clearTimeout(n.timer);
  n.timer = setTimeout(() => {
    boardCardNotices.delete(key);
    try {
      const _ctx = getNotificationContext(n.sid);
      broadcastToSession(n.sid, {
        type: 'notification', level: 'info',
        title: n.count === 1
          ? `Board card added (${n.firstStatus}): "${n.first.substring(0, 60)}"`
          : `${n.count} board cards added`,
        detail: `Created by task "${n.callerTitle}"`,
        tabId: n.sid,
        sessionTitle: _ctx.sessionTitle, projectName: _ctx.projectName,
      });
    } catch (e) { log.warn('board card notice failed', { error: e.message }); }
  }, BOARD_NOTICE_DEBOUNCE_MS);
  if (typeof n.timer.unref === 'function') n.timer.unref();
}

app.post('/api/internal/task-manager', express.json({ limit: '1mb' }), (req, res) => {
  const authHeader = req.headers.authorization || '';
  if (!timingSafeStrEq(authHeader, `Bearer ${TASK_MANAGER_SECRET}`)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  // The token matched, but a SHORT one is only spendable from a purely local posture
  // (see taskManagerWeakSecretAllowed — no tunnel, no proxy, no browser).
  if (TM_SECRET_IS_WEAK && !taskManagerWeakSecretAllowed(req)) {
    log.warn('[task-manager] short CCS_TASK_MANAGER_SECRET refused — the request did not come from a purely local client', { origin: req.headers.origin || null });
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { action, taskId: callerTaskId } = req.body;
  if (!action) return res.status(400).json({ error: 'Missing action' });

  // Helper: convert ISO string or Unix timestamp to integer seconds
  const toUnixTs = (v) => {
    if (!v) return null;
    if (typeof v === 'number') return v > 1e12 ? Math.floor(v / 1000) : v; // ms → s
    const ms = Date.parse(v);
    return isNaN(ms) ? null : Math.floor(ms / 1000);
  };

  try {
    switch (action) {

      // ── create_task ────────────────────────────────────────────────────
      case 'create_task': {
        const { title, description = '', context = null, model, mode, agent_mode,
                depends_on, chain_id, scheduled_at, max_turns, status: reqStatus } = req.body;
        if (!title) return res.status(400).json({ error: 'Missing title' });

        // 'todo' is the default because that is what this tool has always done — every
        // caller that omits the key still queues a run. The other two are board states
        // an import needs: 'backlog' for "put this on the board, do not start it", and
        // 'done' because a plan being imported carries `- [x]` items whose whole point
        // is that they are already finished.
        //
        // Whitelisted against three literals, never taken verbatim. 'in_progress' is
        // the one deliberately missing: it would hand the board a row that no worker
        // owns and that processQueue will never select — a card that looks live and is
        // not. A run that wants work started asks for 'todo' and lets the queue own it.
        const BOARD_STATUSES = ['backlog', 'done'];
        if (reqStatus !== undefined && reqStatus !== 'todo' && !BOARD_STATUSES.includes(reqStatus)) {
          return res.status(400).json({ error: `Invalid status: ${reqStatus}. Use "todo" (queue it), "backlog" (board only) or "done" (already-finished item from an imported plan).` });
        }
        const newStatus = BOARD_STATUSES.includes(reqStatus) ? reqStatus : 'todo';
        const willRun = newStatus === 'todo';

        // Safety: count how many children this task has already created.
        // The two budgets are separate — see MAX_BOARD_CHILDREN_PER_RUN.
        if (callerTaskId) {
          if (willRun) {
            const childCount = stmts.countChildTasksRunnable.get(callerTaskId);
            if (childCount.cnt >= MAX_TASK_CHILDREN_PER_RUN) {
              return res.status(429).json({ error: `Child task limit reached (${MAX_TASK_CHILDREN_PER_RUN}). Cannot create more tasks in this run.` });
            }
          } else {
            const boardCount = stmts.countChildTasksBoard.get(callerTaskId);
            if (boardCount.cnt >= MAX_BOARD_CHILDREN_PER_RUN) {
              return res.status(429).json({ error: `Board card limit reached (${MAX_BOARD_CHILDREN_PER_RUN}). Cannot create more cards in this run.` });
            }
          }
        }

        // Safety: check chain depth to prevent infinite recursion
        if (callerTaskId) {
          let depth = 0, cursor = callerTaskId;
          while (cursor && depth < MAX_CHAIN_DEPTH + 1) {
            const parent = stmts.getParentTaskId.get(cursor);
            if (!parent?.parent_task_id) break;
            cursor = parent.parent_task_id;
            depth++;
          }
          if (depth >= MAX_CHAIN_DEPTH) {
            return res.status(429).json({ error: `Chain depth limit reached (${MAX_CHAIN_DEPTH}). Cannot create deeper nested tasks.` });
          }
        }

        // Inherit workdir from caller task
        // Same reason as create_task above: inherit the PROJECT, never the caller's
        // own worktree — a child that runs inside its parent's tree races it.
        const callerTask = callerTaskId ? stmts.getTask.get(callerTaskId) : null;
        const workdir = callerTask?.git_root || callerTask?.workdir || null;

        // NOT isolated, and that is a decision rather than an omission. Minting a
        // worktree here writes git_root/git_branch onto the row, and those two columns
        // are what ARM the auto-merge in startTask (server.js ~2137) — which never ran
        // for MCP children before, because they were NULL. A unique worktree also walks
        // straight past the chain workdir lock (~2449), so a chain created through MCP
        // would start its members in parallel while auto-merge writes into git_root
        // underneath them. And `get_task_result`/`cancel_task` still compare a RAW
        // workdir where `list_tasks` uses COALESCE(git_root, workdir). Those two guards
        // resolve through git_root now, so that half is closed; what remains is the
        // auto-merge and the chain lock below.
        // This belongs to the chain bundle, which moves as one piece or not at all.
        const id = genId();
        const contextJson = context ? (typeof context === 'string' ? context : JSON.stringify(context)).substring(0, 10000) : null;
        const depsJson = depends_on ? JSON.stringify(depends_on) : null;

        stmts.createTask.run(
          id, String(title).substring(0, 200), String(description).substring(0, MAX_TASK_TEXT),
          '', // notes
          newStatus, // 'todo' → immediately eligible for processQueue; the rest are board rows
          0,  // sort_order
          (chain_id ? callerTask?.session_id : null) || null, // session_id — only inherit for chain tasks
          workdir,
          model || callerTask?.model || 'sonnet',
          mode || callerTask?.mode || 'auto',
          agent_mode || callerTask?.agent_mode || 'single',
          max_turns || callerTask?.max_turns || UNATTENDED_MAX_TURNS,
          null, // attachments
          depsJson,
          chain_id || null,
          callerTask?.source_session_id || null,
          toUnixTs(scheduled_at),
          null, // recurrence
          null, // recurrence_end_at
          callerTask?.effort || null,  // effort: inherit from caller task by default
          callerTask?.run_engine || null  // run_engine: inherit from caller task by default
        ,
          botsLogic.inheritBotId(callerTask)  // bot_id: a bot's subtask stays that bot's
        );

        // Set new columns that aren't in createTask prepared statement
        stmts.setTaskContext.run(contextJson, callerTaskId || null, id);

        // Trigger queue to pick up new task. Skipped for a board row: processQueue
        // selects only 'todo', so waking it would walk the queue for nothing — and an
        // import writing 80 cards would wake it 80 times.
        if (willRun) setImmediate(processQueue);

        // Notify UI. A queued task is an EVENT and is announced immediately; a board
        // row is a passive artifact and an import writes them in a burst, so they are
        // coalesced into one toast per caller. Announcing each one turned an 80-card
        // import into 80 stacked notifications — the same burst the queue wake above
        // is already guarded against.
        if (callerTask?.source_session_id) {
          if (willRun) {
            const _ctx = getNotificationContext(callerTask.source_session_id);
            broadcastToSession(callerTask.source_session_id, {
              type: 'notification', level: 'info',
              title: `New task created: "${String(title).substring(0, 60)}"`,
              detail: `Created by task "${callerTask.title}"`,
              tabId: callerTask.source_session_id,
              sessionTitle: _ctx.sessionTitle, projectName: _ctx.projectName,
            });
          } else {
            queueBoardCardNotice(callerTask, String(title), newStatus);
          }
        }

        const task = stmts.getTask.get(id);
        log.info('[task-manager] create_task', { id, title, status: newStatus, parentId: callerTaskId });
        return res.json({ task_id: id, status: task.status, title: task.title });
      }

      // ── create_chain ───────────────────────────────────────────────────
      case 'create_chain': {
        const { title = 'Task Chain', tasks: taskDefs, model: chainModel,
                scheduled_at: chainScheduledAt, recurrence, recurrence_end_at,
                effort: chainEffort } = req.body;
        if (!Array.isArray(taskDefs) || !taskDefs.length) {
          return res.status(400).json({ error: 'Missing or empty tasks array' });
        }
        if (taskDefs.length > MAX_TASK_CHILDREN_PER_RUN) {
          return res.status(429).json({ error: `Too many tasks in chain (max ${MAX_TASK_CHILDREN_PER_RUN})` });
        }

        // Chain depth check (same as create_task)
        if (callerTaskId) {
          let depth = 0, cursor = callerTaskId;
          while (cursor && depth < MAX_CHAIN_DEPTH + 1) {
            const parent = stmts.getParentTaskId.get(cursor);
            if (!parent?.parent_task_id) break;
            cursor = parent.parent_task_id;
            depth++;
          }
          if (depth >= MAX_CHAIN_DEPTH) {
            return res.status(429).json({ error: `Chain depth limit reached (${MAX_CHAIN_DEPTH}). Cannot create deeper nested tasks.` });
          }
        }

        // Same reason as create_task above: inherit the PROJECT, never the caller's
        // own worktree — a child that runs inside its parent's tree races it.
        const callerTask = callerTaskId ? stmts.getTask.get(callerTaskId) : null;
        const workdir = callerTask?.git_root || callerTask?.workdir || null;

        // Create chain + shared session
        const chainId = genId();
        const chainSessionId = genId();
        const effectiveModel = chainModel || callerTask?.model || 'sonnet';

        // One tree for the chain, same as the REST door. GIT_UNAVAILABLE is a 400, not
        // a throw and not a 200 body: mcp-task-manager.js only rejects on
        // statusCode >= 400, so a 200 with {ok:false} resolves as success and the model
        // is told a chain was created that does not exist.
        let _mchain = null;
        try { _mchain = setupChainWorktree(chainId, workdir); }
        catch (e) { if (e.code === 'GIT_UNAVAILABLE') return res.status(400).json({ error: e.message }); throw e; }
        const _mchainWd = _mchain.workdir;

        stmts.createSession.run(chainSessionId, String(title).substring(0, 200), '[]', '[]',
          'auto', 'single', effectiveModel, _mchainWd);
        _mchain.applySession(chainSessionId);
        const effectiveEffort = chainEffort || callerTask?.effort || null;
        stmts.createChain.run(chainId, String(title).substring(0, 200), _mchainWd,
          effectiveModel, 'auto', 'single', UNATTENDED_MAX_TURNS,
          chainSessionId, toUnixTs(chainScheduledAt), recurrence || null,
          toUnixTs(recurrence_end_at), callerTask?.source_session_id || null, 0,
          effectiveEffort);
        _mchain.applyChain();

        // Create tasks with auto-linked depends_on
        const taskIds = [];
        const localIdMap = {}; // maps local ref index → real task ID

        for (let i = 0; i < taskDefs.length; i++) {
          const td = taskDefs[i];
          const taskId = genId();
          taskIds.push(taskId);
          localIdMap[i] = taskId;

          // Resolve depends_on: can reference by index (0-based) in the chain
          let depsJson = null;
          if (td.depends_on_index && Array.isArray(td.depends_on_index)) {
            const resolved = td.depends_on_index.map(idx => localIdMap[idx]).filter(Boolean);
            if (resolved.length) depsJson = JSON.stringify(resolved);
          } else if (i > 0) {
            // Default: sequential — depends on previous task
            depsJson = JSON.stringify([taskIds[i - 1]]);
          }

          const contextJson = td.context ? (typeof td.context === 'string' ? td.context : JSON.stringify(td.context)).substring(0, 10000) : null;

          stmts.createTask.run(
            taskId, String(td.title || `Step ${i + 1}`).substring(0, 200),
            String(td.description || '').substring(0, MAX_TASK_TEXT),
            '', // notes
            'todo',
            i * 1000, // sort_order
            chainSessionId,
            _mchainWd,
            td.model || effectiveModel,
            'auto', 'single',
            td.max_turns || UNATTENDED_MAX_TURNS,
            null, // attachments
            depsJson,
            chainId,
            callerTask?.source_session_id || null,
            toUnixTs(chainScheduledAt),
            null, null,
            td.effort || effectiveEffort,  // effort: per-task override, else chain default
            td.run_engine || callerTask?.run_engine || null  // run_engine: per-task override, else inherit from caller
          ,
          botsLogic.inheritBotId(callerTask)  // bot_id: a bot's chain stays that bot's
        );
          _mchain.applyTask(taskId);

          stmts.setTaskContext.run(contextJson, callerTaskId || null, taskId);
        }

        setImmediate(processQueue);
        log.info('[task-manager] create_chain', { chainId, taskCount: taskIds.length, parentId: callerTaskId });
        return res.json({ chain_id: chainId, task_ids: taskIds });
      }

      // ── list_tasks ─────────────────────────────────────────────────────
      case 'list_tasks': {
        const { status: filterStatus, chain_id: filterChain, limit = 20 } = req.body;
        let query = 'SELECT id, title, status, sort_order, chain_id, depends_on, parent_task_id, scheduled_at, created_at FROM tasks WHERE 1=1';
        const params = [];

        // Scope to same workdir as caller (explicit NULL handling). git_root, when set,
        // is the project root a worktree-isolated task actually belongs to — its own
        // `workdir` is a private per-task worktree no sibling task shares.
        const callerTask = callerTaskId ? stmts.getTask.get(callerTaskId) : null;
        const callerWd = callerTask ? (callerTask.git_root || callerTask.workdir) : null;
        if (callerWd) {
          query += ' AND COALESCE(git_root, workdir)=?';
          params.push(callerWd);
        } else if (callerTask) {
          query += ' AND COALESCE(git_root, workdir) IS NULL';
        }
        if (filterStatus) { query += ' AND status=?'; params.push(filterStatus); }
        if (filterChain) { query += ' AND chain_id=?'; params.push(filterChain); }

        // Capped at the BOARD budget, not below it: MAX_BOARD_CHILDREN_PER_RUN lets one
        // run write 100 cards, and a 50-row answer would hide the older half from the
        // dedup check create_task's own description tells an agent to make first.
        //
        // Math.min ALONE is not a maximum, which is the trap here: SQLite reads a
        // negative LIMIT as unbounded, so `limit: -1` would return the whole table
        // through a cap that looks like it is doing its job. The value arrives from a
        // model filling in a JSON schema, so a nonsense one is ordinary input, not an
        // attack — it is clamped into [1, MAX] and a non-number falls back to the
        // documented default rather than reaching the driver as NaN.
        const _lim = Number(limit);
        query += ' ORDER BY created_at DESC LIMIT ?';
        params.push(Number.isFinite(_lim)
          ? Math.max(1, Math.min(Math.trunc(_lim), MAX_BOARD_CHILDREN_PER_RUN))
          : 20);

        const tasks = db.prepare(query).all(...params);
        return res.json({ tasks });
      }

      // ── get_current_task ───────────────────────────────────────────────
      case 'get_current_task': {
        if (!callerTaskId) return res.status(400).json({ error: 'No task ID provided (not running as a task?)' });
        const task = stmts.getTask.get(callerTaskId);
        if (!task) return res.status(404).json({ error: 'Task not found' });

        // Parse context
        let context = task.context;
        if (context) {
          try { context = JSON.parse(context); } catch { /* keep as string */ }
        }

        return res.json({
          task_id: task.id,
          title: task.title,
          description: task.description,
          context,
          chain_id: task.chain_id,
          parent_task_id: task.parent_task_id,
          depends_on: task.depends_on ? JSON.parse(task.depends_on) : [],
          workdir: task.workdir,
          model: task.model,
          status: task.status,
        });
      }

      // ── report_result ──────────────────────────────────────────────────
      case 'report_result': {
        const { data } = req.body;
        if (!callerTaskId) return res.status(400).json({ error: 'No task ID' });
        if (data === undefined) return res.status(400).json({ error: 'Missing data' });

        const outputJson = (typeof data === 'string' ? data : JSON.stringify(data)).substring(0, 10000);
        stmts.setTaskOutput.run(outputJson, callerTaskId);

        log.info('[task-manager] report_result', { taskId: callerTaskId, outputLen: outputJson.length });
        return res.json({ ok: true });
      }

      // ── get_task_result ────────────────────────────────────────────────
      case 'get_task_result': {
        const { task_id } = req.body;
        if (!task_id) return res.status(400).json({ error: 'Missing task_id' });
        const task = stmts.getTask.get(task_id);
        if (!task) return res.status(404).json({ error: 'Task not found' });

        // Workdir scoping: only allow reading results from same project
        const _callerTask = callerTaskId ? stmts.getTask.get(callerTaskId) : null;
        // COALESCE, like list_tasks: once either side is isolated `workdir` is a
        // WORKTREE, so two units of the same project stop comparing equal — a parent
        // got 403 on the result of the very task it had just created.
        if (_callerTask && ((_callerTask.git_root || _callerTask.workdir || null) !== (task.git_root || task.workdir || null))) {
          return res.status(403).json({ error: 'Cannot read task results outside your project' });
        }

        let output = task.task_output;
        if (output) {
          try { output = JSON.parse(output); } catch { /* keep as string */ }
        }

        return res.json({
          task_id: task.id,
          title: task.title,
          status: task.status,
          output,
          completed_at: task.status === 'done' ? task.updated_at : null,
        });
      }

      // ── cancel_task ────────────────────────────────────────────────────
      case 'cancel_task': {
        const { task_id, reason } = req.body;
        if (!task_id) return res.status(400).json({ error: 'Missing task_id' });
        const task = stmts.getTask.get(task_id);
        if (!task) return res.status(404).json({ error: 'Task not found' });

        // Workdir scoping: only allow cancelling tasks in same project
        const _callerTask2 = callerTaskId ? stmts.getTask.get(callerTaskId) : null;
        // Same rule as the read guard above — see the comment there.
        if (_callerTask2 && ((_callerTask2.git_root || _callerTask2.workdir || null) !== (task.git_root || task.workdir || null))) {
          return res.status(403).json({ error: 'Cannot cancel tasks outside your project' });
        }

        if (task.status === 'done') {
          return res.status(400).json({ error: 'Cannot cancel a completed task' });
        }

        // Abort running process if in_progress
        if (task.status === 'in_progress') {
          const ctrl = runningTaskAborts.get(task_id);
          if (ctrl) { stoppingTasks.add(task_id); ctrl.abort(); }
          else if (task.worker_pid) { stoppingTasks.add(task_id); killByPid(task.worker_pid); }
        }

        stmts.cancelTask.run(reason || 'Cancelled by task-manager MCP', task_id);

        log.info('[task-manager] cancel_task', { taskId: task_id, reason, cancelledBy: callerTaskId });
        return res.json({ ok: true, task_id, status: 'cancelled' });
      }

      default:
        return res.status(400).json({ error: `Unknown action: ${action}` });
    }
  } catch (err) {
    log.error('[task-manager] endpoint error', { action, err: err.message, stack: err.stack });
    return res.status(500).json({ error: err.message });
  }
});

// ─── Internal MCP: user-interrupt endpoint ──────────────────────────────────
// Called by mcp-user-interrupt.js to fetch and consume pending clarifications.
// Registered BEFORE authMiddleware — MCP subprocess authenticates with INTERRUPT_SECRET.
app.post('/api/internal/user-interrupt', express.json(), (req, res) => {
  const authHeader = req.headers.authorization || '';
  if (authHeader !== `Bearer ${INTERRUPT_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { sessionId } = req.body;
  if (!sessionId) return res.status(400).json({ error: 'Missing sessionId' });

  // Atomically read and clear pending messages for this session
  const messages = pendingInterrupts.get(sessionId) || [];
  if (messages.length > 0) {
    pendingInterrupts.delete(sessionId);

    // Persist delivery status in DB + notify clients + track count for done-event reconciliation
    const task = activeTasks.get(sessionId);
    for (const m of messages) {
      if (m.dbId) { try { stmts.markInterruptDelivered.run(m.dbId); } catch {} }
      const payload = JSON.stringify({ type: 'interrupt_delivered', interruptId: m.id, tabId: sessionId });
      // Send via proxy (direct processChat connection) AND broadcast (all session watchers).
      // Both are needed: proxy covers new sessions not yet subscribed; broadcast covers multi-tab.
      if (task?.proxy) {
        try { task.proxy.send(payload); } catch {}
        task.proxy._deliveredInterruptCount = (task.proxy._deliveredInterruptCount || 0) + 1;
      }
      broadcastToSession(sessionId, { type: 'interrupt_delivered', interruptId: m.id, tabId: sessionId });
    }

    // Schedule temp file cleanup after delay (Claude needs time to read attached files)
    cleanupInterruptAttachments(messages, INTERRUPT_FILE_TTL_MS);
  }

  return res.json({ messages });
});

// ─── Internal MCP: bot-to-bot dispatch endpoint ─────────────────────────────
// Called by mcp-bots.js when a running bot hands work to a peer.
// Registered BEFORE authMiddleware — MCP subprocess authenticates with BOTS_SECRET.
//
// Always answers 200 with { ok, accepted, reason? }. A refusal is a normal outcome the
// model must be able to read and adapt to, not an HTTP error it would surface as a tool
// failure. Only a bad secret or a malformed body get a 4xx.
//
// This records an intent; it does not start anything. The turn loop in runBotTurns drains
// the queue after the calling bot finishes, so dispatch stays flat and sequential — no
// nested run, no concurrent resume of the same bot session.
app.post('/api/internal/message-bot', express.json(), (req, res) => {
  const authHeader = req.headers.authorization || '';
  if (authHeader !== `Bearer ${BOTS_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { sessionId, from, handle, task, turn } = req.body || {};
  if (!sessionId || !from) return res.status(400).json({ error: 'Missing sessionId or from' });

  const ctx = botDispatch.get(sessionId);
  // No entry means the turn already ended — a late call from a subprocess that outlived
  // its bot. The work still belongs to this conversation, so it goes to the recipient's
  // inbox and is handed over on its next run here, rather than being refused outright.
  // This is NOT a live interrupt: nothing below reaches a running engine.
  if (!ctx) return res.json(inboxFallback({ sessionId, from, handle, task }));

  // The caller must belong to the turn that currently owns this session. An MCP subprocess
  // from a stopped turn can still be alive when the user's next message starts a new one;
  // without this it would post into the new turn's queue and summon a bot on behalf of a
  // conversation that is already over. The turn token is what makes that check exact —
  // membership in `queued` alone would still pass for a bot mentioned in both turns.
  const caller = String(from).trim().toLowerCase();
  if (ctx.turn !== turn || !ctx.queued.has(caller)) {
    return res.json({ ok: true, accepted: false, reason: 'this turn is no longer running' });
  }

  const want = String(handle || '').trim().toLowerCase();
  if (!ctx.roster.has(want)) {
    return res.json({ ok: true, accepted: false, reason: `no bot @${want || '?'} in this project` });
  }

  // planDispatch owns every other rule. Pending hand-offs count as queued so a peer named
  // twice in the same round is caught, and the budget passed is what is actually left.
  const already = [...ctx.queued, ...ctx.pending.map(d => d.handle)];
  const { accepted, rejected } = botsLogic.planDispatch({
    requested: [{ from, handle: want, task }],
    alreadyQueued: already,
    budget: ctx.budget,
  });

  if (accepted.length) {
    ctx.pending.push(accepted[0]);
    // Spent on record, returned only if the calling bot fails and its hand-offs are
    // discarded (see the failure branch in runBotTurns). Returning it there cannot loop —
    // the failed bot does not run again — while charging for a hand-off that never
    // happened would refuse a later bot a peer over a quota nothing consumed.
    ctx.budget -= 1;
    return res.json({ ok: true, accepted: true });
  }
  return res.json({ ok: true, accepted: false, reason: DISPATCH_REASONS[rejected[0]?.reason] || 'refused' });
});

// A hand-off written after the turn that owned the session ended. Rather than dropping
// it, park it in the recipient's inbox for its next run in THIS conversation.
//
// The handle is checked against the bot table, not against a roster: there is no turn
// context left to say which project this was, and a letter addressed to a bot that does
// not exist can never be rendered into a prompt.
//
// The queue depth is bounded here as well as at delivery. Delivery caps how many letters
// a bot is handed AT ONCE (the rest wait); this caps how many may accumulate at all, so a
// pair of bots writing to each other after hours cannot grow the table without limit.
const INBOX_MAX_PENDING = 20;

function inboxFallback({ sessionId, from, handle, task }) {
  const to = String(handle || '').trim().toLowerCase();
  const sender = String(from || '').trim().toLowerCase();
  if (!botsLogic.isValidHandle(to) || !botsLogic.isValidHandle(sender)) {
    return { ok: true, accepted: false, reason: DISPATCH_REASONS.invalid };
  }
  if (to === sender) return { ok: true, accepted: false, reason: DISPATCH_REASONS.self };

  const { task: clipped } = botsLogic.clipTask(task);
  if (!clipped.trim()) return { ok: true, accepted: false, reason: DISPATCH_REASONS.invalid };

  try {
    const bot = stmts.getBot.get(to);
    if (!bot) return { ok: true, accepted: false, reason: `no bot @${to} exists` };
    const pending = stmts.countPendingInbox.get(sessionId, to)?.n || 0;
    if (pending >= INBOX_MAX_PENDING) {
      return { ok: true, accepted: false,
        reason: `@${to} already has ${pending} undelivered messages in this conversation` };
    }
    stmts.addInboxLetter.run(sessionId, to, sender, clipped, Date.now());
    return { ok: true, accepted: true, queued: 'inbox',
      note: `This turn is over, so @${to} was not run. The message is in its inbox and will be delivered the next time it runs in this conversation.` };
  } catch (e) {
    log.warn('inbox write failed', { err: e.message });
    return { ok: true, accepted: false, reason: 'this turn is no longer running' };
  }
}

// Rejection codes from planDispatch are terse identifiers; the model reads prose.
// `already-queued` says what to do instead, not just what was refused: the peer is
// already in line and every bot after this one is handed this bot's answer as context
// (`previous` in runBotTurns), so instructions written into the answer DO reach it.
// Without that sentence the model reads "refused" and the task text it wrote is lost.
const DISPATCH_REASONS = {
  invalid: 'the handle or task was empty or malformed',
  self: 'a bot cannot hand work to itself',
  'already-queued': 'that bot is already part of this turn and runs after you — it will be '
    + 'shown your answer, so put anything you wanted to tell it in your answer instead',
  duplicate: 'you already handed work to that bot in this turn',
  budget: 'the hand-off budget for this message is used up',
};

// ─── External API: /api/external/v1 (dedicated token — issue #150) ───────────
// mcp-ccs.js runs OUTSIDE this process: on the operator's laptop, in another
// container. It cannot present a browser session cookie, and it must not borrow
// the internal per-process TASK_MANAGER_SECRET, which is random on every restart
// and deliberately unreachable from outside. So this surface is registered BEFORE
// auth.authMiddleware and authenticates with its own bearer token (api-token.js).
//
// What the token does NOT open is why it lives here instead of being folded into
// authMiddleware: chats, sessions, files, settings, terminals and project
// management stay behind the session wall. This block plus api-token.js is the
// entire contract an external client gets.
//
// The rules below are decisions, not omissions:
//   - a request carrying an Origin header is refused. Browsers attach one to every
//     cross-site fetch and a stdio MCP client never sends one, so refusing it stops
//     a page the owner visits from spending the token that is sitting in the shell.
//   - `read` lists and reads; `full` also creates and cancels. Creating a task runs
//     `claude` in a project workdir — code execution with this container's
//     permissions — and a monitoring client should not need that.
//   - `project` is REQUIRED on create and is never inherited. An outside caller has
//     no parent task to inherit a workdir from, and guessing one would start an
//     unattended run in an arbitrary tree.
//   - creating a task defaults to `backlog`, like POST /api/tasks does: nothing
//     starts until the caller asks for `todo` explicitly.
function externalTokenFrom(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  return apiToken.verifyToken(header.slice(7).trim());
}

function externalApiGuard(need) {
  return (req, res, next) => {
    if (req.headers.origin) {
      return res.status(403).json({ error: 'the external API refuses browser requests (Origin header present)' });
    }
    const tok = externalTokenFrom(req);
    if (!tok) return res.status(401).json({ error: 'unauthorized' });
    if (need === 'full' && tok.scope !== 'full') {
      return res.status(403).json({ error: 'this token is read-only' });
    }
    req.externalToken = tok;
    next();
  };
}

// `id` first because it is stable; then an exact case-insensitive name. Two
// projects sharing a name is a real state, so an ambiguous name is refused with
// the ids instead of resolved to whichever happened to be first.
function resolveExternalProject(ref) {
  if (!ref || typeof ref !== 'string') return null;
  const projects = loadProjects();
  const byId = projects.find(p => p.id === ref);
  if (byId) return byId;
  const wanted = ref.trim().toLowerCase();
  const byName = projects.filter(p => String(p.name || '').trim().toLowerCase() === wanted);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) return { ambiguous: true, ids: byName.map(p => p.id) };
  return null;
}

// A task stores `workdir`, and an isolated unit stores its WORKTREE there with the
// project in `git_root` — matching raw `workdir` would drop every isolated card,
// which is the same reason stmts.getTasks uses COALESCE.
function externalProjectOfTask(task, projects) {
  const root = task && (task.git_root || task.workdir || null);
  if (!root) return null;
  const hit = projects.find(p => {
    try { return path.resolve(p.workdir) === path.resolve(root); } catch { return false; }
  });
  return hit ? { id: hit.id, name: hit.name } : null;
}

function externalTaskShape(task, projects, withDescription) {
  const proj = externalProjectOfTask(task, projects);
  const out = {
    id: task.id,
    title: task.title,
    status: task.status,
    project_id: proj ? proj.id : null,
    project_name: proj ? proj.name : null,
    model: task.model || null,
    max_turns: task.max_turns || null,
    scheduled_at: task.scheduled_at || null,
    chain_id: task.chain_id || null,
    parent_task_id: task.parent_task_id || null,
    created_at: task.created_at || null,
    updated_at: task.updated_at || null,
    failure_reason: task.failure_reason || null,
  };
  if (withDescription) {
    out.description = task.description || '';
    out.depends_on = task.depends_on ? (() => { try { return JSON.parse(task.depends_on); } catch { return null; } })() : [];
  }
  return out;
}

app.get('/api/external/v1/me', externalApiGuard('read'), (req, res) => {
  res.json({ ok: true, token: req.externalToken.name, scope: req.externalToken.scope, api: 'claude-code-studio/external-v1' });
});

app.get('/api/external/v1/projects', externalApiGuard('read'), (_req, res) => {
  res.json(loadProjects().map(p => ({ id: p.id, name: p.name, workdir: p.workdir, isRemote: !!p.isRemote })));
});

app.get('/api/external/v1/tasks', externalApiGuard('read'), (req, res) => {
  const projects = loadProjects();
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  let rows;
  if (req.query.project) {
    const proj = resolveExternalProject(String(req.query.project));
    if (proj && proj.ambiguous) {
      return res.status(400).json({ error: `ambiguous project name; use an id: ${proj.ids.join(', ')}` });
    }
    if (!proj) return res.status(404).json({ error: 'unknown project' });
    rows = stmts.getTasks.all({ w: proj.workdir }).slice().reverse();
  } else {
    rows = stmts.getRecentTasks.all({ limit });
  }
  if (req.query.status) rows = rows.filter(t => t.status === String(req.query.status));
  res.json(rows.slice(0, limit).map(t => externalTaskShape(t, projects, false)));
});

app.get('/api/external/v1/tasks/:id', externalApiGuard('read'), (req, res) => {
  const task = stmts.getTask.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'task not found' });
  res.json(externalTaskShape(task, loadProjects(), true));
});

// The result is whatever a run stored via `_ccs_task_manager.report_result` — the
// same column the internal get_task_result reads, so an outside client sees what a
// dependent task would.
app.get('/api/external/v1/tasks/:id/result', externalApiGuard('read'), (req, res) => {
  const task = stmts.getTask.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'task not found' });
  let output = task.task_output;
  if (output) { try { output = JSON.parse(output); } catch { /* keep the string */ } }
  res.json({
    task_id: task.id,
    title: task.title,
    status: task.status,
    output: output === undefined ? null : output,
    completed_at: task.status === 'done' ? task.updated_at : null,
    failure_reason: task.failure_reason || null,
  });
});

app.post('/api/external/v1/tasks', externalApiGuard('full'), (req, res) => {
  const body = req.body || {};
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const description = typeof body.description === 'string' ? body.description : '';
  const status = body.status === undefined ? 'backlog' : String(body.status);
  if (!title) return res.status(400).json({ error: 'title is required' });
  if (!body.project) return res.status(400).json({ error: 'project is required (id or name); the external API never inherits a workdir' });
  if (!['backlog', 'todo'].includes(status)) {
    return res.status(400).json({ error: 'status must be "backlog" (board only, the default) or "todo" (queue a run now)' });
  }
  const proj = resolveExternalProject(String(body.project));
  if (proj && proj.ambiguous) {
    return res.status(400).json({ error: `ambiguous project name; use an id: ${proj.ids.join(', ')}` });
  }
  if (!proj) return res.status(404).json({ error: 'unknown project' });
  if (proj.isRemote) return res.status(400).json({ error: 'remote projects are not supported by the external API yet' });
  if (!isWorkdirAllowed(proj.workdir)) return res.status(403).json({ error: 'project workdir is outside the allowed roots' });

  // Same isolation as a card created in the UI: a task that names a project gets
  // its own worktree, because a task auto-merges on success and two runs in one
  // tree race each other.
  const id = genId();
  let wt = null;
  try { wt = setupUnitWorktree('task', id, proj.workdir); }
  catch (e) {
    if (e.code === 'GIT_UNAVAILABLE') return res.status(409).json({ error: e.message });
    throw e;
  }
  // scheduled_at is stored as unix seconds (getTodoTasks compares it to unixepoch());
  // a client may send ISO 8601 or seconds, so normalise here rather than trusting it.
  let schedAt = null;
  if (body.scheduled_at !== undefined && body.scheduled_at !== null && body.scheduled_at !== '') {
    const v = body.scheduled_at;
    if (typeof v === 'number') schedAt = v > 1e12 ? Math.floor(v / 1000) : Math.floor(v);
    else { const ms = Date.parse(String(v)); if (isNaN(ms)) return res.status(400).json({ error: 'scheduled_at must be ISO 8601 or unix seconds' }); schedAt = Math.floor(ms / 1000); }
  }
  const deps = Array.isArray(body.depends_on) ? JSON.stringify(body.depends_on.map(String)) : null;
  const maxTurns = Number(body.max_turns) > 0 ? Math.floor(Number(body.max_turns)) : UNATTENDED_MAX_TURNS;

  stmts.createTask.run(
    id, title.substring(0, 200), description.substring(0, MAX_TASK_TEXT), '',
    status, 0, null, wt ? wt.workdir : proj.workdir,
    typeof body.model === 'string' && body.model ? body.model : 'sonnet',
    'auto', 'single', maxTurns,
    null, deps, typeof body.chain_id === 'string' && body.chain_id ? body.chain_id : null,
    null, schedAt, null, null, null, null, null
  );
  if (wt) stmts.setTaskGit.run(wt.workdir, wt.git_root, wt.git_branch, id);
  if (status === 'todo') setImmediate(processQueue);

  log.info('[external-api] create_task', { id, project: proj.id, status, token: req.externalToken.name });
  res.status(201).json(externalTaskShape(stmts.getTask.get(id), loadProjects(), true));
});

app.post('/api/external/v1/tasks/:id/cancel', externalApiGuard('full'), (req, res) => {
  const task = stmts.getTask.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'task not found' });
  if (task.status === 'done') return res.status(400).json({ error: 'cannot cancel a completed task' });
  if (task.status === 'cancelled') return res.json({ ok: true, task_id: task.id, status: 'cancelled' });
  if (task.status === 'in_progress') {
    const ctrl = runningTaskAborts.get(task.id);
    if (ctrl) { stoppingTasks.add(task.id); ctrl.abort(); }
    else if (task.worker_pid) { stoppingTasks.add(task.id); killByPid(task.worker_pid); }
  }
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 500) : '';
  stmts.cancelTask.run(reason || 'Cancelled via external API', task.id);
  log.info('[external-api] cancel_task', { id: task.id, token: req.externalToken.name });
  res.json({ ok: true, task_id: task.id, status: 'cancelled' });
});

app.use(auth.authMiddleware);
// Prevent browser caching for all API responses.
// Without this Express sends ETag but no Cache-Control, so browsers may
// serve stale cached JSON (e.g. task list after a DELETE still contains
// the deleted item until the heuristic cache expires).
app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

// ─── External API tokens: management (session-authenticated) ────────────────
// These stay behind authMiddleware on purpose: only the owner, from a logged-in
// session, may mint or revoke a credential that can execute code in a project.
app.get('/api/api-tokens', (_req, res) => res.json(apiToken.listTokens()));

app.post('/api/api-tokens', express.json(), (req, res) => {
  try {
    const { token, record } = apiToken.createToken({
      name: req.body?.name,
      // Absent means the safe default; a typo means a 400 from the module, not a
      // silent downgrade to some other scope.
      scope: req.body?.scope === undefined ? 'read' : req.body.scope,
    });
    // The one response that ever carries the plaintext. The log line deliberately
    // names the token by id so it can be revoked later without recording the secret.
    log.info('[api-token] created', { id: record.id, name: record.name, scope: record.scope });
    res.status(201).json({ ...record, token });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/api-tokens/:id', (req, res) => {
  if (!apiToken.revokeToken(req.params.id)) return res.status(404).json({ error: 'not found' });
  log.info('[api-token] revoked', { id: req.params.id });
  res.json({ ok: true });
});

app.use(express.static(path.join(__dirname, 'public')));

// ─── Language ─────────────────────────────────────────────────────────────────
app.get('/api/lang', (req, res) => {
  // Merged, not local: the settings catalog documents `lang` as merge:'merged' and
  // the resolver reports it that way, so a value living only in the global
  // ~/.claude/config.json has to reach the browser too. `defaultEngine` at
  // /api/default-engine already reads it merged; this endpoint did not.
  const c = loadMergedConfig();
  res.json({ lang: c.lang || 'en' });
});

app.put('/api/lang', express.json(), (req, res) => {
  const lang = req.body.lang;
  if (!['uk', 'en', 'ru', 'fr', 'he'].includes(lang)) return res.status(400).json({ error: 'Invalid lang' });
  const c = loadConfig();
  c.lang = lang;
  saveConfig(c);
  // Update bot language if running
  if (telegramBot) telegramBot.lang = lang;
  res.json({ ok: true });
});

// Global default engine for NEW chats/tasks ('api' | 'subscription'). Per-item
// run_engine override still persists; this only seeds fresh selectors.
app.put('/api/default-engine', express.json(), (req, res) => {
  const e = req.body.engine === 'subscription' ? 'subscription' : 'api';
  const c = loadConfig();
  c.defaultEngine = e;
  saveConfig(c);
  res.json({ ok: true, defaultEngine: e });
});

// ─── Translate via Claude CLI ─────────────────────────────────────────────────
// One-shot translation using haiku model, no session persistence.
// Source text is written to a temp file to avoid OS ARG_MAX limits on large thinking blocks.
// Translation result is read from a temp file written by Claude via the Write tool.

app.post('/api/translate', express.json({ limit: '500kb' }), (req, res) => {
  const { text, targetLang } = req.body;
  if (!text || typeof text !== 'string') return res.status(400).json({ error: 'text required' });
  const langName = LANG_NAMES[targetLang] || 'English';

  const bin = claudeCli.claudeBin;
  const env = { ...process.env };
  delete env.CLAUDECODE;
  if (!env.ANTHROPIC_BASE_URL) delete env.ANTHROPIC_API_KEY;

  // Write source text to temp file — avoids CLI argument length limits
  const tmpId = `claude-translate-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpDir = path.join(os.tmpdir(), tmpId);
  fs.mkdirSync(tmpDir, { recursive: true });
  const srcFile = path.join(tmpDir, 'source.txt');
  const dstFile = path.join(tmpDir, 'translated.txt');
  fs.writeFileSync(srcFile, text, 'utf-8');

  const sysPrompt = 'You are a translator. Follow file I/O instructions exactly. Never add commentary.';
  const prompt = `Read the file ${srcFile}. Translate the entire content to ${langName}. Write ONLY the pure translation (no comments, no explanations, preserve all line breaks and structure) to ${dstFile}.`;
  const args = [
    '--print',
    '--model', 'haiku',
    '--max-turns', '3',
    '--no-session-persistence',
    '--dangerously-skip-permissions',
    '--tools', 'Read,Write',
    '--output-format', 'text',
    '--system-prompt', sysPrompt,
    prompt,
  ];

  const needsShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
  const proc = spawnProc(bin, args, { cwd: tmpDir, env, stdio: ['pipe', 'pipe', 'pipe'], shell: needsShell });
  proc.stdin.end();

  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', d => { stdout += d; });
  proc.stderr.on('data', d => { stderr += d; });

  const timeout = setTimeout(() => { try { proc.kill('SIGTERM'); } catch {} }, 120_000);
  let responded = false;

  proc.on('close', code => {
    clearTimeout(timeout);
    if (responded) return;
    responded = true;
    try {
      if (code !== 0) {
        console.error('[translate] claude exit code', code, stderr.substring(0, 500));
        return res.status(502).json({ error: 'Translation failed' });
      }
      // Primary: read from output file; fallback: use stdout if file was not created
      let translated = '';
      if (fs.existsSync(dstFile)) {
        translated = fs.readFileSync(dstFile, 'utf-8').trim();
      } else if (stdout.trim()) {
        translated = stdout.trim();
      }
      if (!translated) {
        console.error('[translate] empty translation, stderr:', stderr.substring(0, 500));
        return res.status(502).json({ error: 'Translation failed' });
      }
      res.json({ translated });
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  });

  proc.on('error', err => {
    clearTimeout(timeout);
    if (responded) return;
    responded = true;
    console.error('[translate] spawn error', err.message);
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    res.status(500).json({ error: 'Failed to spawn translator' });
  });
});

// ─── Health check ─────────────────────────────────────────────────────────────
// Deep health check: verifies DB connectivity, reports uptime / memory / WS connections.
// Returns HTTP 503 if any critical subsystem is degraded.
app.get('/api/version', (_, res) => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf-8'));
  // tmuxAvailable: lets the UI disable the "Subscription" engine up front when the
  // server lacks tmux (e.g. native Windows) instead of failing only after a send.
  // `editor` lets the UI label its button with the editor the user actually
  // configured ("Open in Cursor") instead of hardcoding VS Code (#63).
  // claudeCli: same up-front-capability idea as tmuxAvailable — lets the UI warn
  // before a chat send fails on a missing/unauthenticated local `claude` binary.
  const _ed = editorLinks.editorFor(loadMergedConfig().editor);
  res.json({ version: pkg.version, name: pkg.name, tmuxAvailable: tmuxAvailable(), gitAvailable: WM.gitAvailable(), defaultEngine: (loadMergedConfig().defaultEngine === 'subscription' ? 'subscription' : 'api'), editor: { id: _ed.id, label: _ed.label }, claudeCli: ClaudeCLI.claudeCliStatus() });
});

// Capability-checked, never OS-sniffed — the same pattern as tmuxAvailable for the
// subscription engine. Native Windows has no tmux (and Node has no ConPTY API
// without a native module), so terminal sessions are simply unavailable there and
// the UI disables the entry point instead of failing after a click.
app.get('/api/terminal/capability', (_, res) => {
  const cfg = loadConfig();
  const enabled = cfg.terminal?.enabled === true;
  const tmuxOk = termBridge.tmuxAvailable();
  const tunnelOn = !!tunnelManager?.isRunning?.();
  // reasonKey lets the UI show a localized, actionable explanation; `reason` stays
  // for logs and any older client. A bare "disabled in config (terminal.enabled)"
  // told the user nothing about how to turn the feature on.
  let reason = '', reasonKey = '';
  if (!enabled) { reason = 'disabled in config (terminal.enabled)'; reasonKey = 'term.off.config'; }
  else if (!tmuxOk) { reason = 'tmux not found on this host'; reasonKey = 'term.off.tmux'; }
  else if (tunnelOn) { reason = 'a public tunnel is active — terminal access is blocked'; reasonKey = 'term.off.tunnel'; }
  res.json({ available: enabled && tmuxOk && !tunnelOn, reason, reasonKey });
});

// ─── Open the active workspace in a desktop editor (issue #63) ────────────────
// Resolution walks $PATH in-process instead of shelling out to `which` / `where`.
// A subprocess would need a shell on Windows, and a shell is the one thing this
// must not involve: the value being launched is a filesystem path chosen by the
// user, and cmd.exe re-parses arguments a second time through the npm .cmd shims
// (the BatBadBut family the Delegate feature already had to work around).
//
// On Windows that same rule makes `code` UNRESOLVABLE on purpose: VS Code puts
// `code.cmd` on PATH, not `code.exe`, and Node refuses to spawn a .cmd without
// `shell: true`. So only directly-spawnable extensions count, and Windows simply
// falls through to the browser deep link — which is the better answer there anyway,
// since the desktop installer registers the `vscode://` handler.
const _EXEC_EXTS = process.platform === 'win32' ? ['.EXE', '.COM'] : [''];
const _editorCliCache = new Map();
function editorCliPath(bin) {
  if (_editorCliCache.has(bin)) return _editorCliCache.get(bin);
  let found = null;
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of _EXEC_EXTS) {
      const candidate = path.join(dir, bin + ext);
      try { fs.accessSync(candidate, fs.constants.X_OK); found = candidate; break; } catch { /* next */ }
    }
    if (found) break;
  }
  _editorCliCache.set(bin, found);
  return found;
}

app.post('/api/editor/open', (req, res) => {
  const { workdir = '', path: rel = '', isFile = false } = req.body || {};
  if (typeof workdir !== 'string' || typeof rel !== 'string') {
    return res.status(400).json({ error: 'workdir and path must be strings' });
  }
  // The SAME resolver the file browser uses, deliberately: the rule this endpoint
  // enforces is "you may open in an editor whatever you may browse". It returns null
  // for a workdir that is not a registered project (deny), falls back to the default
  // WORKDIR when the client sends none, and reports isRemote from the PROJECT RECORD
  // rather than from the shape of the path — a local project whose workdir happens to
  // look POSIX-absolute must not be handed to Remote-SSH.
  const resolved = resolveFilesWorkdir(workdir);
  if (!resolved) return res.status(403).json({ error: 'workdir is outside the allowed roots' });

  const proj = resolved.project;
  const target = editorLinks.resolveEditorTarget({
    editor: loadMergedConfig().editor,
    isRemote: resolved.isRemote,
    workdir: resolved.workdir,
    remoteHost: proj ? proj.remoteHost : '',
    port: proj ? proj.port : 0,
    rel,
    isFile: !!isFile,
  });
  if (!target.ok) return res.status(400).json({ error: target.error, code: target.code });

  const cli = editorCliPath(target.editor.cli);
  if (!cli) {
    // Nothing left to detect and nothing to report as broken: hand the browser the
    // deep link and let the machine with the screen decide. The SPA says so out loud
    // afterwards, because no browser reports whether a protocol handler ran.
    return res.json({ ok: true, opened: 'client', url: target.url, editor: target.editor.label, kind: target.kind });
  }
  try {
    // detached + unref so the editor outlives this process, and stdio ignored so a
    // chatty CLI cannot fill a pipe nobody is draining.
    const child = spawnProc(cli, target.cliArgs, { detached: true, stdio: 'ignore' });
    child.on('error', e => log.warn('editor launch failed', { cli, err: e.message }));
    child.unref();
  } catch (e) {
    log.warn('editor launch threw', { cli, err: e.message });
    return res.json({ ok: true, opened: 'client', url: target.url, editor: target.editor.label, kind: target.kind });
  }
  res.json({ ok: true, opened: 'server', url: target.url, editor: target.editor.label, kind: target.kind });
});

app.get('/api/health', (_, res) => {
  let dbOk = false;
  try { db.prepare('SELECT 1').get(); dbOk = true; } catch { /* db unavailable */ }

  const mem   = process.memoryUsage();
  const status = dbOk ? 'healthy' : 'degraded';
  const payload = {
    ok:           dbOk,
    status,
    uptime:       Math.floor(process.uptime()),       // seconds
    timestamp:    new Date().toISOString(),
    version:      (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf-8')).version; } catch { return 'unknown'; } })(),
    db:           dbOk ? 'ok' : 'error',
    connections:  wss.clients.size,
    memory: {
      rss_mb:  Math.round(mem.rss        / 1024 / 1024),
      heap_mb: Math.round(mem.heapUsed   / 1024 / 1024),
    },
  };
  res.status(dbOk ? 200 : 503).json(payload);
});

// Test endpoint to simulate Ask tool (for UI testing)
// Stats
app.get('/api/stats', (req, res) => {
  const sessionId = req.query.session_id || null;

  // Unique agent_ids active in the last 5 minutes (assistant messages only)
  const activeAgents = stmts.activeAgents.all().map(r => r.agent_id);

  // User message counts — used only for pct calculation, not exposed raw
  const daily  = stmts.dailyMessages.get().count;
  const weekly = stmts.weeklyMessages.get().count;

  // Pre-compute usage percentages server-side
  const dailyPct  = Math.min(100, Math.round(daily  / CLAUDE_MAX_LIMITS.daily  * 100));
  const weeklyPct = Math.min(100, Math.round(weekly / CLAUDE_MAX_LIMITS.weekly * 100));

  // Next reset timestamps (UTC-based ISO strings)
  const now = new Date();
  const dailyResetAt  = new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1
  ));
  const daysToMon = now.getUTCDay() === 0 ? 1 : 8 - now.getUTCDay();
  const weeklyResetAt = new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + daysToMon
  ));

  // Context size estimate: sum of all content lengths in session ÷ 4 chars/token
  let contextTokens = 0;
  if (sessionId) {
    const { total } = stmts.contextTokens.get(sessionId) || { total: 0 };
    contextTokens = Math.round(total / 4);
  }

  res.json({
    active_agents:    activeAgents,
    daily_pct:        dailyPct,
    weekly_pct:       weeklyPct,
    daily_reset_at:   dailyResetAt.toISOString(),
    weekly_reset_at:  weeklyResetAt.toISOString(),
    context_tokens:   contextTokens,
    limits:           CLAUDE_MAX_LIMITS,
  });
});
app.get('/api/auth/status', (req,res) => {
  if (process.env.CCS_DESKTOP === '1') return res.json({ setupDone:true, loggedIn:true, displayName:'Desktop' });
  const setupDone = auth.isSetupDone();
  const token = req.cookies?.token || req.headers['x-auth-token'];
  const loggedIn = setupDone && auth.validateToken(token);
  const ad = auth.loadAuth();
  // A remote first-run visitor has to prove console access; tell the page so it
  // can render the field instead of failing the POST with a bare 403.
  const setupCodeRequired = !setupDone && !setupCallerIsLocal(req);
  res.json({ setupDone, loggedIn, displayName:loggedIn?ad?.displayName:null, setupCodeRequired });
});

// `req.ip` follows X-Forwarded-For whenever TRUST_PROXY is on, and equals the
// socket address when it is off — behind a reverse proxy with TRUST_PROXY unset
// that address is the proxy's own 127.0.0.1, so every internet visitor looks like
// the console owner and can claim a fresh install. Read the socket directly and
// treat the mere PRESENCE of a forwarding header as proof a hop happened, whatever
// TRUST_PROXY says: a real console visit has neither.
function setupCallerIsLocal(req) {
  return auth.isDirectLoopbackRequest(req);
}

app.post('/api/auth/setup', authLimiter, async (req,res) => {
  try {
    const { password, displayName, setupCode } = req.body;
    // Claiming the account is the whole security boundary of a fresh install:
    // it hands out a shell. From loopback the caller is the owner. From the
    // network they must echo a code that only ever appeared on the console.
    if (!auth.isSetupDone() && !setupCallerIsLocal(req)) {
      const given = setupCode || req.headers['x-setup-code'];
      if (!auth.checkSetupCode(given)) {
        log.warn('remote setup attempt rejected', { ip: req.ip, hadCode: !!given });
        return res.status(403).json({ error: 'setup_code_required' });
      }
    }
    const token = await auth.setupUser(password, displayName);
    auth.clearSetupCode();
    res.cookie('token', token, { httpOnly:true, sameSite:'lax', secure:SECURE_COOKIES, maxAge:30*24*60*60*1000 });
    res.json({ ok:true, displayName:displayName||'Admin' });
  } catch(e) { res.status(400).json({ error:e.message }); }
});

app.post('/api/auth/login', authLimiter, async (req,res) => {
  try {
    const token = await auth.login(req.body.password);
    closeRevokedWebSockets();
    res.cookie('token', token, { httpOnly:true, sameSite:'lax', secure:SECURE_COOKIES, maxAge:30*24*60*60*1000 });
    res.json({ ok:true, displayName:auth.loadAuth()?.displayName });
  } catch(e) { res.status(401).json({ error:e.message }); }
});

app.post('/api/auth/logout', (req,res) => {
  if (req.authToken) auth.revokeToken(req.authToken);
  closeRevokedWebSockets();
  res.clearCookie('token');
  res.json({ ok:true });
});

app.post('/api/auth/change-password', async (req,res) => {
  try {
    const token = await auth.changePassword(req.body.oldPassword, req.body.newPassword);
    closeRevokedWebSockets();
    res.cookie('token', token, { httpOnly:true, sameSite:'lax', secure:SECURE_COOKIES, maxAge:30*24*60*60*1000 });
    res.json({ ok:true });
  } catch(e) { res.status(400).json({ error:e.message }); }
});

app.get('/setup', (_,res) => { if(auth.isSetupDone()) return res.redirect('/'); res.sendFile(path.join(__dirname,'public','auth.html')); });
app.get('/login', (_,res) => { if(!auth.isSetupDone()) return res.redirect('/setup'); res.sendFile(path.join(__dirname,'public','auth.html')); });
app.get('/kanban', (_,res) => res.sendFile(path.join(__dirname,'public','kanban.html')));
app.get('/schedule', (_,res) => res.sendFile(path.join(__dirname,'public','schedule.html')));
app.get('/dashboard', (_,res) => res.sendFile(path.join(__dirname,'public','dashboard.html')));

// ─── Dashboard Analytics ────────────────────────────────────────────────────
app.get('/api/dashboard', (req, res) => {
  try {
    const summary = stmts.dashSummary.get();
    const archived = stmts.archSummary.get();

    // Merge archived stats from deleted sessions into live totals
    if (archived) {
      summary.total_sessions += archived.total_sessions;
      summary.total_messages += archived.total_messages;
      summary.total_tool_calls += archived.total_tool_calls;
      summary.assistant_messages += archived.assistant_messages;
      summary.total_chars += archived.total_chars;
    }

    // Estimated time saved: tool calls ~30s manual work each, assistant messages ~2min research each
    summary.estimated_hours_saved = Math.round(((summary.total_tool_calls * 0.5) + (summary.assistant_messages * 2)) / 60 * 10) / 10;

    // Merge dimensional data: live + archived
    const tools = mergeDashRows(stmts.dashTools.all(), stmts.archTools.all(), 'name', ['count']);
    tools.sort((a, b) => b.count - a.count);
    const topTools = tools.slice(0, 15);

    const models = mergeDashRows(stmts.dashModels.all(), stmts.archModels.all(), 'model', ['count']);
    const agentModes = mergeDashRows(stmts.dashAgentModes.all(), stmts.archAgentModes.all(), 'agent_mode', ['count']);
    const modes = mergeDashRows(stmts.dashModes.all(), stmts.archModes.all(), 'mode', ['count']);

    const dailyActivity = mergeDashRows(stmts.dashDailyActivity.all(), stmts.archDailyActivity.all(), 'date', ['count']);
    dailyActivity.sort((a, b) => a.date.localeCompare(b.date));

    const hourlyDist = mergeDashRows(stmts.dashHourlyDist.all(), stmts.archHourlyDist.all(), 'hour', ['count']);
    hourlyDist.sort((a, b) => a.hour - b.hour);

    const weeklyTrend = mergeDashRows(stmts.dashWeeklyTrend.all(), stmts.archWeeklyTrend.all(), 'week', ['count', 'tool_count']);
    weeklyTrend.sort((a, b) => a.week.localeCompare(b.week));

    // Top sessions: only from live data (deleted sessions can't be navigated to)
    const topSessions = stmts.dashTopSessions.all();

    // Session stats: recalculate avg/max across live + archived
    const liveSessionStats = stmts.dashSessionStats.get();
    const sessionStats = {
      avg_messages_per_session: Math.round(summary.total_messages / Math.max(1, summary.total_sessions) * 10) / 10,
      max_messages_in_session: Math.max(liveSessionStats?.max_messages_in_session || 0, archived?.max_messages_in_session || 0)
    };

    // Multi-agent stats: merge live + archived
    const liveMulti = stmts.dashMultiAgentStats.get();
    const multiAgentStats = {
      unique_agents: liveMulti?.unique_agents || 0,
      agent_messages: (liveMulti?.agent_messages || 0) + (archived?.agent_messages || 0)
    };

    // Automation Index (0-100): weighted score of tool usage, multi-agent adoption, and activity
    // 60% = tool-to-message ratio (higher = more automated), 25% = multi-agent usage, 15% = session count (capped at 30)
    const toolRatio = summary.total_messages > 0 ? summary.total_tool_calls / summary.total_messages : 0;
    const multiRatio = agentModes.reduce((acc, m) => m.agent_mode === 'multi' ? acc + m.count : acc, 0) /
      Math.max(1, agentModes.reduce((acc, m) => acc + m.count, 0));
    const efficiencyScore = Math.min(100, Math.round(
      (toolRatio * 60) + (multiRatio * 25) + (Math.min(summary.total_sessions, 30) / 30 * 15)
    ));

    res.json({
      summary, tools: topTools, models, agentModes, modes,
      dailyActivity, hourlyDist, topSessions,
      sessionStats, multiAgentStats, weeklyTrend,
      efficiencyScore
    });
  } catch (e) {
    log.error('Dashboard analytics error', { err: e.message });
    res.status(500).json({ error: 'Failed to load analytics' });
  }
});

// ─── Tasks (Kanban) ───────────────────────────────────────────────────────
app.get('/api/tasks', (req, res) => {
  const workdir = req.query.workdir || null;
  const rows = stmts.getTasks.all({ w: workdir || null });
  const result = rows.map(t => ({
    ...t,
    is_active: t.session_id ? activeTasks.has(t.session_id) : false,
  }));
  res.json(result);
});
app.get('/api/tasks/etag', (req, res) => { res.json(stmts.getTasksEtag.get()); });
// Returns session IDs that are running right now — used by the client to restore
// spinners on EVERY tab after a reload, including tabs that are not the active one.
// In-memory part comes from liveSessionIds(), the same union isChatRunning reads via
// isSessionLive(), so the two endpoints can never disagree; the DB part adds task
// workers on top. A plain web chat never writes a `tasks` row, so a DB-only query
// reported [] while a chat was mid-turn and background tabs silently lost their busy
// dot on reload.
app.get('/api/tasks/running-sessions', (req, res) => {
  const ids = liveSessionIds();
  for (const r of stmts.inProgressTaskSessions.all()) ids.add(r.session_id);
  res.json([...ids]);
});
// ─── Activity panel aggregate (live + scheduled + recent, across ALL projects) ──
// live      = in-memory activeTasks (web/telegram chats) UNION db tasks.status='in_progress'
//             (scheduler/kanban runs). A task in_progress in the DB but absent from the
//             in-memory maps (e.g. right after a server restart) is flagged 'recovering'
//             instead of being shown as a healthy live run.
// scheduled = upcoming todo tasks that carry a scheduled_at.
// recent    = most-recently-touched sessions that are not currently live (<=20).
// Project {id,name} is resolved server-side from workdir so the client never parses paths.
// What a running chat is blocked on, if anything (release 9.0.0, track N): a question the agent put to the
// user (ask_user, held in `pendingAskUser`), or a prompt the subscription engine's pane is showing
// (`enginePrompts`). One answer from the two places the server already keeps this, so the Activity panel
// cannot say something the tab dots and the banner do not.
function chatWaitingKind(sid) {
  for (const e of pendingAskUser.values()) if (e && e.sessionId === sid) return 'question';
  try { if (enginePrompts.current(sid, isSessionLive(sid))) return 'prompt'; } catch {}
  return null;
}

app.get('/api/activity', (req, res) => {
  try {
    const projList = loadProjects();
    const projByWorkdir = new Map();
    for (const p of projList) {
      try { projByWorkdir.set(path.resolve(p.workdir), { id: p.id, name: p.name || path.basename(p.workdir) }); } catch {}
    }
    const resolveProj = (workdir) => {
      if (!workdir) return { project_id: null, project_name: null };
      let key; try { key = path.resolve(workdir); } catch { key = workdir; }
      const m = projByWorkdir.get(key);
      return m ? { project_id: m.id, project_name: m.name }
               : { project_id: null, project_name: path.basename(workdir) };
    };
    const sessMeta = db.prepare('SELECT id,title,workdir,git_root,model,updated_at FROM sessions WHERE id=?');

    // Who is taking part in a run, when bots are. The roadmap called for a separate
    // "Active now" presence strip; this panel already answers "what is running", across
    // every project, and a second widget rendering the same state from a second source
    // is one more thing to drift. So presence rides along here instead.
    //
    // A chat's participants come from the live dispatch map — the same structure the turn
    // strip is driven from, so the two cannot disagree. A task's bot comes from its row.
    const chatBots = (sid) => {
      const ctx = botDispatch.get(sid);
      if (!ctx || !ctx.queued?.size) return undefined;
      return [...ctx.queued].map(h => {
        const b = ctx.roster?.get(h);
        return { id: h, label: b?.label || h, avatar: b?.avatar || '' };
      });
    };
    const taskBotOf = (botId) => {
      if (!botId) return undefined;
      try {
        const b = stmts.getBotAny.get(botId);
        // getBotAny, not getBot: a task can outlive the bot it was assigned to, and
        // showing the handle it actually ran under beats showing nothing.
        return [{ id: botId, label: b?.label || botId, avatar: b?.avatar || '', deleted: !!b?.deleted_at }];
      } catch { return [{ id: botId, label: botId, avatar: '' }]; }
    };

    const live = [];
    const liveIds = new Set();

    // 1) In-memory active chats (web/telegram) — authoritative "running now".
    for (const [sid, info] of activeTasks) {
      const s = sessMeta.get(sid);
      const waiting = chatWaitingKind(sid);
      live.push({
        kind: 'chat',
        session_id: sid,
        title: s?.title || 'Untitled',
        source: info?.source || 'web',
        started_at: info?.startedAt || null,
        status: 'running',
        // additive: absent unless the chat is blocked on the user, so an older page sees the row it always did
        ...(waiting ? { waiting } : {}),
        bots: chatBots(sid),
        ...resolveProj(s?.git_root || s?.workdir || null),
      });
      liveIds.add(sid);
    }

    // 2) DB in_progress tasks (scheduler / kanban). Skip ones already represented by an
    //    in-memory chat (precedence activeTasks > task). No live worker => 'recovering'.
    const inProg = db.prepare(`SELECT id,title,session_id,workdir,git_root,bot_id FROM tasks WHERE status='in_progress'`).all();
    for (const tsk of inProg) {
      const sid = tsk.session_id;
      if (sid && liveIds.has(sid)) continue;
      const hasWorker = taskRunning.has(tsk.id) || independentRunning.has(tsk.id);
      const s = sid ? sessMeta.get(sid) : null;
      live.push({
        kind: 'task',
        session_id: sid || null,
        task_id: tsk.id,
        title: tsk.title || s?.title || 'Task',
        source: 'scheduler',
        started_at: null,
        status: hasWorker ? 'running' : 'recovering',
        bots: taskBotOf(tsk.bot_id),
        ...resolveProj(tsk.git_root || tsk.workdir || s?.git_root || s?.workdir || null),
      });
      if (sid) liveIds.add(sid);
    }

    // 2.5) Terminal (external-agent PTY) sessions currently busy. A raw terminal has
    //      no discrete "turn" to signal completion of, so tmux's own window_activity
    //      timestamp is the liveness proxy — same signal the terminal reaper already
    //      relies on (see its comment: session_activity does NOT move on pane output,
    //      measured; window_activity does, and is "the correct idle signal"). Recent
    //      activity (<= a few seconds ago) means the agent is actively writing to the
    //      pane right now, not that the user is mid-keystroke — human typing is far
    //      burstier than this window catches on a 12s client poll cadence.
    const TERM_BUSY_THRESHOLD_SEC = 5;
    if (termBridge.tmuxAvailable()) {
      try {
        for (const name of termBridge.listTerminalSessions()) {
          const info = termBridge.sessionInfo(name);
          if (!info.exists || info.paneDead || info.activityAgeSec > TERM_BUSY_THRESHOLD_SEC) continue;
          const sid = name.slice(TMUX_PREFIX.length);
          if (liveIds.has(sid)) continue;
          const s = sessMeta.get(sid);
          if (!s) continue; // tmux session outlived its DB row — reaper will clean it up
          live.push({
            kind: 'terminal',
            session_id: sid,
            title: s.title || 'Terminal',
            source: 'terminal',
            started_at: null,
            status: 'running',
            ...resolveProj(s.git_root || s.workdir || null),
          });
          liveIds.add(sid);
        }
      } catch (e) { log.warn('/api/activity terminal scan failed', { err: e.message }); }
    }

    // 3) Scheduled (upcoming) todo tasks.
    const sched = db.prepare(`SELECT id,title,session_id,workdir,git_root,scheduled_at,recurrence,failure_reason,bot_id FROM tasks WHERE status='todo' AND scheduled_at IS NOT NULL ORDER BY scheduled_at ASC LIMIT 50`).all();
    const scheduled = sched.map(tsk => ({
      task_id: tsk.id,
      session_id: tsk.session_id || null,
      title: tsk.title || 'Task',
      scheduled_at: tsk.scheduled_at, // unix seconds
      recurrence: tsk.recurrence || null,
      // A recurring job owned by a bot is the case this matters most for: the queue is
      // where you find out a routine exists before it runs, and whose routine it is.
      bots: taskBotOf(tsk.bot_id),
      // #27: a task waiting out an account usage limit is queued, not merely scheduled —
      // the client marks it so the wait does not read as a user-chosen start time.
      paused_reason: /^usage_limit\b/.test(tsk.failure_reason || '') ? 'usage_limit' : null,
      ...resolveProj(tsk.git_root || tsk.workdir),
    }));

    // 4) Recent finished sessions (exclude anything currently live).
    const recentRows = db.prepare('SELECT id,title,workdir,git_root,updated_at FROM sessions ORDER BY updated_at DESC LIMIT 40').all();
    const recent = [];
    for (const s of recentRows) {
      if (liveIds.has(s.id)) continue;
      recent.push({
        session_id: s.id,
        title: s.title || 'Untitled',
        updated_at: s.updated_at,
        ...resolveProj(s.git_root || s.workdir),
      });
      if (recent.length >= 10) break;
    }

    res.json({ live, scheduled, recent });
  } catch (e) {
    log.error('/api/activity failed', { err: e.message });
    res.status(500).json({ error: 'activity_failed' });
  }
});

// --- #25 Global workspace: cross-project task rollup, due buckets, search ----
// Projects live in data/projects.json, not in SQLite, so a project NAME cannot be
// joined in. The JSON is read once per request and turned into a workdir -> project
// map; the aggregation itself stays in SQL.
function globalProjectIndex() {
  const byWorkdir = new Map();
  const list = [];
  for (const p of loadProjects()) {
    if (!p || !p.workdir) continue;
    let key; try { key = path.resolve(p.workdir); } catch { key = p.workdir; }
    const entry = { id: p.id, name: p.name || path.basename(p.workdir), workdir: p.workdir, key };
    byWorkdir.set(key, entry);
    list.push(entry);
  }
  const resolve = (workdir) => {
    if (!workdir) return { project_id: null, project_name: null };
    let key; try { key = path.resolve(workdir); } catch { key = workdir; }
    const m = byWorkdir.get(key);
    // A task whose project was removed from projects.json still exists and still
    // needs a label - fall back to the last path segment, same as /api/activity.
    return m ? { project_id: m.id, project_name: m.name }
             : { project_id: null, project_name: path.basename(workdir) };
  };
  return { list, byWorkdir, resolve };
}

// The client sends a PROJECT ID, never a path. The workdir it maps to comes from
// projects.json server-side, so nothing here can widen a filesystem allowlist or
// reach isPathAllowed - these endpoints touch SQLite only, never the filesystem.
function resolveProjectFilter(req, idx) {
  const raw = String(req.query.project || '').trim();
  if (!raw) return { ok: true, workdir: null };
  const p = idx.list.find(x => x.id === raw);
  if (!p) return { ok: false };
  // `?? null`, not the bare value: a project row registered without a workdir hands
  // `undefined` to a prepared statement, and better-sqlite3 rejects that as an
  // unbindable parameter — a 500 where the honest answer is "no rows for it".
  return { ok: true, workdir: p.workdir ?? null };
}

// LIKE treats % and _ as wildcards. A user searching for "50%" means the character,
// so escape both (and the escape character itself) and declare ESCAPE in the SQL.
function likeEscape(s) { return String(s).replace(/[\\%_]/g, m => '\\' + m); }

const GLOBAL_TASK_STATUSES = ['backlog', 'todo', 'in_progress', 'done'];
// Tasks with a NULL workdir predate the column. They get their own bucket rather
// than being dropped; the NUL prefix cannot collide with a real absolute path.
const UNASSIGNED_WORKDIR_KEY = '\u0000unassigned';

// GET /api/global/overview - every project's task counts + what is due, in two queries.
app.get('/api/global/overview', (req, res) => {
  try {
    const idx = globalProjectIndex();

    // 1) Rollup. One GROUP BY over all tasks; the per-project rows are assembled from
    //    its output, so an extra project costs nothing.
    const perProject = new Map();   // resolve-key -> row
    const totals = Object.fromEntries(GLOBAL_TASK_STATUSES.map(st => [st, 0]));
    let totalTasks = 0;
    const rowFor = (workdir) => {
      let key = UNASSIGNED_WORKDIR_KEY;
      try { if (workdir) key = path.resolve(workdir); } catch { key = workdir; }
      let row = perProject.get(key);
      if (!row) {
        row = { workdir: workdir || null, ...idx.resolve(workdir), total: 0,
                ...Object.fromEntries(GLOBAL_TASK_STATUSES.map(st => [st, 0])) };
        perProject.set(key, row);
      }
      return row;
    };
    for (const p of idx.list) rowFor(p.workdir);       // projects with zero tasks still appear
    for (const r of stmts.globalTaskRollup.all()) {
      const st = GLOBAL_TASK_STATUSES.includes(r.status) ? r.status : 'backlog';
      const row = rowFor(r.wd);
      row[st] += r.n;
      row.total += r.n;
      totals[st] += r.n;
      totalTasks += r.n;
    }

    // 2) Due buckets. `now` and `dayEnd` are computed here (server local time, the
    //    same clock the scheduler compares scheduled_at against) and bound into the
    //    CASE, so the three lists come out of one ordered scan.
    const now = Math.floor(Date.now() / 1000);
    const d = new Date(); d.setHours(23, 59, 59, 999);
    const dayEnd = Math.floor(d.getTime() / 1000);
    const due = { overdue: [], today: [], upcoming: [] };
    for (const t of stmts.globalDueTasks.all(now, dayEnd)) {
      const bucket = due[t.bucket] ? t.bucket : 'upcoming';
      if (due[bucket].length >= 25) continue;
      due[bucket].push({
        task_id: t.id,
        session_id: t.session_id || null,
        title: t.title || 'Task',
        status: t.status,
        scheduled_at: t.scheduled_at,
        recurrence: t.recurrence || null,
        paused_reason: /^usage_limit/.test(t.failure_reason || '') ? 'usage_limit' : null,
        ...idx.resolve(t.workdir),
      });
    }

    const projects = [...perProject.values()]
      .sort((a, b) => (b.total - a.total) || String(a.project_name || '').localeCompare(String(b.project_name || '')));

    res.json({ totals, total: totalTasks, projects, due });
  } catch (e) {
    log.error('/api/global/overview failed', { err: e.message });
    res.status(500).json({ error: 'global_overview_failed' });
  }
});

// GET /api/global/search?q=&project=&limit= - one UNION over tasks + chat titles.
//
// Message BODIES are not searched HERE. A LIKE over `messages` is a full scan of the
// largest table in the database with no index that can help; that is answered instead
// by the FTS5 mirror in message-search.js and GET /api/search/messages (#190), which
// the global search panel calls alongside this one. Task text and chat titles are a
// few thousand short rows - bounded, and enough to answer "where was I working on X".
app.get('/api/global/search', (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ q, results: [], truncated: false });

    const idx = globalProjectIndex();
    const filter = resolveProjectFilter(req, idx);
    if (!filter.ok) return res.status(400).json({ error: 'unknown_project' });

    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 40));
    const pattern = '%' + likeEscape(q) + '%';
    const wd = filter.workdir;
    // One row more than asked for: if it comes back, the list was cut off.
    const rows = stmts.globalSearch.all(wd, wd, pattern, pattern, wd, wd, pattern, limit + 1);
    const truncated = rows.length > limit;

    res.json({
      q,
      truncated,
      results: rows.slice(0, limit).map(r => ({
        kind: r.kind,
        id: r.id,
        session_id: r.session_id || null,
        title: r.title || '',
        status: r.status || null,
        scheduled_at: r.scheduled_at || null,
        updated_at: r.updated_at || null,
        ...idx.resolve(r.workdir),
      })),
    });
  } catch (e) {
    log.error('/api/global/search failed', { err: e.message });
    res.status(500).json({ error: 'global_search_failed' });
  }
});

// GET /api/search/messages?q=&project=&limit= — full-text search over message BODIES
// (#190), the half /api/global/search deliberately leaves out. Backed by the FTS5
// mirror built in message-search.js.
//
// The user's text is never handed to FTS5 as written (see matchQuery there): every
// term is quoted as a phrase, so a query full of operators searches for those
// characters instead of becoming syntax. A genuine FTS5 refusal is answered as
// "nothing found" with badQuery:true rather than as a server error — a search box must
// not turn a typo into a red failure.
app.get('/api/search/messages', (req, res) => {
  const q = String(req.query.q || '').trim();
  try {
    const idx = globalProjectIndex();
    const filter = resolveProjectFilter(req, idx);
    if (!filter.ok) return res.status(400).json({ error: 'unknown_project' });
    if (!msgSearch.ready) return res.json({ q, results: [], truncated: false, enabled: false });
    if (q.length < 2) return res.json({ q, results: [], truncated: false, enabled: true });

    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    let rows;
    try {
      rows = messageSearch.search(db, { q, workdir: filter.workdir, limit: limit + 1 });
    } catch (e) {
      log.warn('/api/search/messages refused the query', { err: e.message });
      return res.json({ q, results: [], truncated: false, enabled: true, badQuery: true });
    }
    // One row more than asked for: if it comes back, the list was cut off.
    const truncated = rows.length > limit;
    res.json({
      q,
      truncated,
      enabled: true,
      results: rows.slice(0, limit).map(r => ({
        kind: 'message',
        message_id: r.message_id,
        session_id: r.session_id,
        role: r.role,
        created_at: r.created_at,
        title: r.title || '',
        snippet: r.snippet || '',
        ...idx.resolve(r.workdir),
      })),
    });
  } catch (e) {
    log.error('/api/search/messages failed', { err: e.message });
    res.status(500).json({ error: 'message_search_failed' });
  }
});
// A task's bot decides whose system prompt and model it runs under: processQueue looks
// the handle up with getBot and, when it misses, logs "task bot not found" and runs the
// task as a nameless agent. That is a whole run spent before anyone notices, so the
// handle is checked at the door — the same treatment session_id already gets below.
//
// getBot, not getBotAny: a soft-deleted bot's handle stays reserved forever, so the row
// would look valid while no bot can ever run it.
function badBotId(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !botsLogic.isValidHandle(value.trim().toLowerCase())) {
    return 'bot_id is not a valid handle';
  }
  try {
    if (!stmts.getBot.get(value.trim().toLowerCase())) return 'unknown bot_id';
  } catch { return 'unknown bot_id'; }
  return null;
}

app.post('/api/tasks', (req, res) => {

  const { title=i18nTask(), description='', notes='', status='backlog', sort_order=0, session_id=null, workdir=null,
          model='sonnet', mode='auto', agent_mode='single', max_turns=UNATTENDED_MAX_TURNS, attachments=null,
          depends_on=null, chain_id=null, source_session_id=null,
          scheduled_at=null, recurrence=null, recurrence_end_at=null, effort=null, run_engine=null,
          bot_id=null } = req.body;
  // The tasks table has a FOREIGN KEY on session_id; a stale id from a client that
  // kept a deleted session around used to surface as a 500 with a SQLite stack trace.
  if (session_id && !stmts.getSession.get(String(session_id))) {
    return res.status(400).json({ error: 'unknown session_id' });
  }
  { const bad = badBotId(bot_id); if (bad) return res.status(400).json({ error: bad }); }
  // Same guard as POST /api/sessions — a Kanban task's workdir becomes the cwd of
  // an unattended `claude` run, and (below) the project git worktree-isolation
  // is created against, so it needs the same containment check.
  if (workdir && !isWorkdirAllowed(workdir)) return res.status(400).json({ error: 'workdir is outside the allowed roots' });
  const id = genId();
  // Every task that names a project workdir gets its own worktree (design: no
  // on/off switch) — the actor that auto-merges on completion, unlike an
  // interactive session. A task with NO workdir is not tied to a project and
  // stays unisolated, same as before this feature (setupUnitWorktree returns
  // null for that case).
  let _wt = null;
  try { _wt = setupUnitWorktree('task', id, workdir); }
  catch (e) { if (e.code === 'GIT_UNAVAILABLE') return res.status(400).json({ error: e.message }); throw e; }
  stmts.createTask.run(id, String(title).substring(0,200), String(description).substring(0, MAX_TASK_TEXT), String(notes||'').substring(0, MAX_TASK_TEXT), sqlVal(status), sqlVal(sort_order), sqlVal(session_id)||null, sqlVal(_wt ? _wt.workdir : workdir)||null, sqlVal(model), sqlVal(mode), sqlVal(agent_mode), sqlVal(max_turns), sqlVal(attachments)||null, sqlVal(depends_on)||null, sqlVal(chain_id)||null, sqlVal(source_session_id)||null, sqlVal(scheduled_at)||null, sqlVal(recurrence)||null, sqlVal(recurrence_end_at)||null, sqlVal(effort)||null, sqlVal(run_engine)||null, sqlVal(bot_id)||null);
  if (_wt) stmts.setTaskGit.run(_wt.workdir, _wt.git_root, _wt.git_branch, id);
  const task = stmts.getTask.get(id);
  if (status === 'todo') setImmediate(processQueue);
  res.json(task);
});
app.put('/api/tasks/:id', (req, res) => {
  const task = stmts.getTask.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'Not found' });
  const { title=task.title, description=task.description, notes=task.notes,
          status=task.status, sort_order=task.sort_order,
          session_id=task.session_id, workdir=task.workdir,
          model=task.model||'sonnet', mode=task.mode||'auto', agent_mode=task.agent_mode||'single',
          max_turns=task.max_turns||UNATTENDED_MAX_TURNS, attachments=task.attachments,
          depends_on=task.depends_on, chain_id=task.chain_id, source_session_id=task.source_session_id,
          scheduled_at=task.scheduled_at, recurrence=task.recurrence, recurrence_end_at=task.recurrence_end_at,
          effort=task.effort, run_engine=task.run_engine,
          bot_id=task.bot_id } = req.body;
  // Same guard as create: the update path takes the same field, and locking the door
  // while leaving the window open would just move the bad value one endpoint over.
  // Defaulting to the task's CURRENT bot means a PUT that omits the field re-validates
  // what is already stored — harmless, since it was validated to get there.
  { const bad = badBotId(bot_id); if (bad) return res.status(400).json({ error: bad }); }
  // Stop running process when task is moved away from in_progress
  if (task.status === 'in_progress' && status !== 'in_progress') {
    const ctrl = runningTaskAborts.get(req.params.id);
    if (ctrl) {
      stoppingTasks.add(req.params.id);
      ctrl.abort();
      console.log(`[taskWorker] aborting task "${task.title}" (${req.params.id}) — moved to ${status}`);
    } else if (task.worker_pid) {
      stoppingTasks.add(req.params.id);
      killByPid(task.worker_pid);
    }
  }
  stmts.updateTask.run(
    String(title).substring(0,200), String(description).substring(0, MAX_TASK_TEXT),
    String(notes||'').substring(0, MAX_TASK_TEXT),
    sqlVal(status), sqlVal(sort_order), sqlVal(session_id) || null, sqlVal(workdir) || null,
    sqlVal(model), sqlVal(mode), sqlVal(agent_mode), sqlVal(max_turns), sqlVal(attachments) || null,
    sqlVal(depends_on) || null, sqlVal(chain_id) || null, sqlVal(source_session_id) || null,
    sqlVal(scheduled_at) || null, sqlVal(recurrence) || null, sqlVal(recurrence_end_at) || null,
    sqlVal(effort) || null,
    sqlVal(run_engine) || null,
    sqlVal(bot_id) || null,
    req.params.id
  );
  const updated = stmts.getTask.get(req.params.id);
  // Trigger queue whenever status is todo (covers "Run now" on scheduled tasks too)
  if (status === 'todo') setImmediate(processQueue);
  res.json(updated);
});
/** Does this task's own worktree still hold work a delete would destroy? The one
 *  gate both task delete doors ask before anything is removed.
 *
 *  `failSafe` is what an unreadable tree means. A user-confirmed delete reads it as
 *  "nothing to lose" (the tree is usually already gone, and the user can retry with
 *  force); the unattended bulk purge reads it as "keep it" — nobody is watching and
 *  a deleted tree cannot be brought back. */
function taskHasUnmergedWork(task, { failSafe = false } = {}) {
  if (!task?.git_root || !task?.workdir) return false;
  try {
    return WM.hasUnmergedWork({ worktreeDir: task.workdir, projectDir: task.git_root, defaultBranch: WM.getDefaultBranch(task.git_root), branch: task.git_branch });
  } catch { return failSafe; }
}

/** Remove a task row and everything hanging off it — the ONE task teardown.
 *
 *  Callers decide WHETHER a task may go (the unmerged-work guard, a running worker);
 *  this decides only what deleting one means. It is shared by DELETE /api/tasks/:id
 *  and the bulk purge so the two doors cannot drift apart — the session paths once
 *  carried three copies of this and the copies stopped agreeing. */
function deleteTaskRow(task) {
  const tid = task.id;
  // Abort running subprocess if this task is in progress
  const taskAbort = runningTaskAborts.get(tid);
  if (taskAbort) {
    stoppingTasks.add(tid);
    try { taskAbort.abort(); } catch {}
  }
  // Stop the worker process directly when its PID is known
  if (task?.worker_pid) killByPid(task.worker_pid);
  // Re-link depends_on for chain tasks so the next task doesn't get stuck
  if (task?.chain_id) {
    const siblings = stmts.getChainTasksList.all(task.chain_id);
    const idx = siblings.findIndex(t => t.id === tid);
    if (idx >= 0 && idx < siblings.length - 1) {
      const nextTask = siblings[idx + 1];
      const prevId = idx > 0 ? siblings[idx - 1].id : null;
      db.prepare(`UPDATE tasks SET depends_on=?, updated_at=datetime('now') WHERE id=?`)
        .run(prevId ? JSON.stringify([prevId]) : null, nextTask.id);
    }
  }
  stmts.deleteTask.run(tid);
  // Autonomous tasks auto-merge on success and clean up their own worktree there;
  // this path only still finds one for a task deleted while running, cancelled, or
  // stuck in a merge conflict. force:true because a conflicted branch's commits
  // are exactly what a task's own worktree holds and deleting it is what the
  // user asked for by deleting the task — mirrors the session delete guard's
  // ?force bypass, not a silent skip of it.
  if (task?.git_root && task?.workdir) {
    if (_worktreeStillInUse(task.workdir, { exceptTask: tid })) {
      log.info('worktree kept on task delete — still in use', { tid, workdir: task.workdir });
    } else {
      try { WM.removeWorktree({ projectDir: task.git_root, worktreeDir: task.workdir, branch: task.git_branch, force: true }); } catch (e) { log.warn('removeWorktree failed on task delete', { tid, err: e.message }); }
    }
  }
}

app.delete('/api/tasks/:id', (req, res) => {
  const tid = req.params.id;
  const task = stmts.getTask.get(tid);
  // Same guard as DELETE /api/sessions/:id: a task cancelled on merge conflict
  // (or deleted mid-run) can still hold uncommitted/unmerged work in its own
  // worktree — ?force / body.force bypasses it, same convention.
  const force = req.query.force === '1' || req.body?.force === true;
  if (task && !force && taskHasUnmergedWork(task)) {
    return res.status(409).json({ error: 'task has unmerged or uncommitted changes', code: 'UNMERGED_WORK' });
  }
  if (task) deleteTaskRow(task);
  res.json({ ok: true });
});

// ─── Finished-task cleanup (#160) ──────────────────────────────────────────
// Abandoned scheduled tasks pile up in data/worktrees with their ccs/* branch, and
// the only way out used to be manual git in the container. The purge below removes
// the cards that have nothing to lose and hands the rest BACK: a finished card
// whose worktree still holds work is never destroyed unseen — it comes back with
// its branch and path so it can be looked at, then merged (the change is wanted)
// or force-deleted (it is not). Those two are the same doors the board already has,
// so a reviewed card needs no third one.

app.get('/api/tasks/:id/git-status', (req, res) => {
  const task = stmts.getTask.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'not found' });
  res.json({ status: getUnitGitStatus(task), unmerged: taskHasUnmergedWork(task, { failSafe: true }) });
});

app.post('/api/tasks/:id/git-merge', async (req, res) => {
  const task = stmts.getTask.get(req.params.id);
  if (!task) return res.status(404).json({ error: 'not found' });
  if (!task.git_root || !task.git_branch) return res.status(400).json({ error: 'task is not worktree-isolated' });
  // A running task is still writing into that tree; merging half a change and then
  // letting the worker commit the rest onto a merged branch is worse than waiting.
  if (runningTaskAborts.has(task.id) || task.status === 'in_progress') {
    return res.status(409).json({ error: 'task is still running', code: 'TASK_RUNNING' });
  }
  try {
    const defaultBranch = WM.getDefaultBranch(task.git_root);
    // mergeBranch() merges committed history only. An abandoned task usually left
    // its edits uncommitted, so commit them first — but only while the tree is
    // still on the task's own branch, or a stray checkout would put real work on
    // the wrong ref. Same rule the worker's auto-merge follows.
    if (task.workdir) {
      const wtStatus = WM.getStatus({ worktreeDir: task.workdir, defaultBranch });
      if (wtStatus.branch === task.git_branch) {
        WM.commitAll({ worktreeDir: task.workdir, message: `Commit before merge: task ${task.id}` });
      } else {
        log.warn('[taskMerge] worktree not on expected branch, skipping commit', { taskId: task.id, expected: task.git_branch, actual: wtStatus.branch });
      }
    }
    const result = await WM.mergeBranch({ projectDir: task.git_root, defaultBranch, branch: task.git_branch });
    stmts.setTaskGitConflict.run(result.ok ? 0 : 1, task.id);
    res.json({ ...result, status: getUnitGitStatus(stmts.getTask.get(task.id)) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/tasks/purge', (req, res) => {
  const workdir = typeof req.body?.workdir === 'string' && req.body.workdir ? req.body.workdir : null;
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(x => typeof x === 'string' && x) : null;
  let candidates;
  if (ids) candidates = ids.map(id => stmts.getTask.get(id)).filter(Boolean);
  else if (workdir) candidates = stmts.getTasks.all({ w: workdir });
  else candidates = db.prepare(`SELECT * FROM tasks WHERE status IN ('done','cancelled') ORDER BY updated_at ASC LIMIT 5000`).all();
  const { remove, review } = planPurge({
    tasks: candidates,
    // The worker owns the card while it runs; the tree is being written to.
    isRunning: t => runningTaskAborts.has(t.id) || t.status === 'in_progress',
    inspect: t => (taskHasUnmergedWork(t, { failSafe: true }) ? 'unmerged' : 'clean'),
  });
  for (const task of remove) deleteTaskRow(task);
  res.json({
    deleted: remove.length,
    review: review.map(({ task, reason }) => ({
      id: task.id, title: task.title, status: task.status, reason,
      branch: task.git_branch || null, workdir: task.workdir || null,
      git_root: task.git_root || null,
    })),
  });
});


// ─── Task Chains (Groups) ────────────────────────────────────────────────
app.get('/api/task-chains', (req, res) => {
  const workdir = req.query.workdir || null;
  const rows = stmts.getChains.all({ w: workdir || null });
  res.json(rows.map(chainWithSummary));
});
app.get('/api/task-chains/etag', (req, res) => {
  // Combine chains etag with tasks etag for accurate change detection
  const ce = stmts.getChainsEtag.get();
  const te = stmts.getTasksEtag.get();
  res.json({ ts: [ce.ts, te.ts].join('|'), n: ce.n });
});
app.get('/api/task-chains/:id', (req, res) => {
  const chain = stmts.getChain.get(req.params.id);
  if (!chain) return res.status(404).json({ error: 'Not found' });
  res.json(chainWithSummary(chain));
});
app.post('/api/task-chains', (req, res) => {
  const { title = 'Task Group', workdir = null, model = 'sonnet', mode = 'auto',
          agent_mode = 'single', max_turns = UNATTENDED_MAX_TURNS, scheduled_at = null,
          recurrence = null, recurrence_end_at = null, effort = null } = req.body;
  const id = genId();
  // ONE worktree for the whole chain, minted here and inherited by every member:
  // POST /api/task-chains/:id/tasks copies `chain.workdir` onto each task, so members
  // share a tree and a branch and run in sequence inside it. The merge happens once,
  // when the last member finishes (see the allDone block in startTask). Members
  // deliberately do NOT get git_root/git_branch of their own — those two columns are
  // what ARM the per-task auto-merge, and a chain whose second member merged and
  // removed the tree would leave its third member starting in a directory that is gone.
  let _chain = null;
  try { _chain = setupChainWorktree(id, workdir); }
  catch (e) { if (e.code === 'GIT_UNAVAILABLE') return res.status(400).json({ error: e.message }); throw e; }
  const _chainWd = _chain.workdir;
  // Create shared session for the chain
  const sessionId = genId();
  stmts.createSession.run(sessionId, String(title).substring(0, 200), '[]', '[]',
    sqlVal(mode), sqlVal(agent_mode), sqlVal(model), _chainWd);
  _chain.applySession(sessionId);
  stmts.createChain.run(id, String(title).substring(0, 200), _chainWd,
    sqlVal(model), sqlVal(mode), sqlVal(agent_mode), sqlVal(max_turns),
    sessionId, sqlVal(scheduled_at) || null, sqlVal(recurrence) || null,
    sqlVal(recurrence_end_at) || null, null, 0, sqlVal(effort) || null);
  _chain.applyChain();
  res.json(chainWithSummary(stmts.getChain.get(id)));
});
app.put('/api/task-chains/:id', (req, res) => {
  const chain = stmts.getChain.get(req.params.id);
  if (!chain) return res.status(404).json({ error: 'Not found' });
  const { title = chain.title, workdir = chain.workdir, model = chain.model,
          mode = chain.mode, agent_mode = chain.agent_mode, max_turns = chain.max_turns,
          session_id = chain.session_id, scheduled_at = chain.scheduled_at,
          recurrence = chain.recurrence, recurrence_end_at = chain.recurrence_end_at,
          sort_order = chain.sort_order, effort = chain.effort } = req.body;
  stmts.updateChain.run(String(title).substring(0, 200), sqlVal(workdir) || null,
    sqlVal(model), sqlVal(mode), sqlVal(agent_mode), sqlVal(max_turns),
    sqlVal(session_id) || null, sqlVal(scheduled_at) || null, sqlVal(recurrence) || null,
    sqlVal(recurrence_end_at) || null, sqlVal(sort_order), sqlVal(effort) || null, req.params.id);
  // If scheduled_at changed, propagate to child tasks
  if (scheduled_at !== chain.scheduled_at) {
    const tasks = stmts.getChainTasksList.all(req.params.id);
    for (const t of tasks) {
      db.prepare(`UPDATE tasks SET scheduled_at=?, updated_at=datetime('now') WHERE id=?`)
        .run(sqlVal(scheduled_at) || null, t.id);
    }
  }
  res.json(chainWithSummary(stmts.getChain.get(req.params.id)));
});
app.delete('/api/task-chains/:id', (req, res) => {
  const chain = stmts.getChain.get(req.params.id);
  if (!chain) return res.status(404).json({ error: 'Not found' });
  // Abort any running tasks in this chain
  const tasks = stmts.getChainTasksList.all(req.params.id);
  for (const t of tasks) {
    if (t.status === 'in_progress') {
      const ctrl = runningTaskAborts.get(t.id);
      if (ctrl) { stoppingTasks.add(t.id); ctrl.abort(); }
      else if (t.worker_pid) { stoppingTasks.add(t.id); killByPid(t.worker_pid); }
    }
  }
  stmts.deleteChainTasks.run(req.params.id);
  stmts.deleteChain.run(req.params.id);
  res.json({ ok: true });
});
// Add task to chain — auto-sets depends_on to previous task
app.post('/api/task-chains/:id/tasks', (req, res) => {
  const chain = stmts.getChain.get(req.params.id);
  if (!chain) return res.status(404).json({ error: 'Chain not found' });
  const { title = 'Subtask', description = '', notes = '' } = req.body;
  const existing = stmts.getChainTasksList.all(req.params.id);
  const lastTask = existing[existing.length - 1];
  const sortOrder = existing.length ? (lastTask?.sort_order || 0) + 1000 : 0;
  const dependsOn = lastTask ? JSON.stringify([lastTask.id]) : null;
  // Inherit chain's derived status for new tasks
  const chainStatus = deriveChainStatus(req.params.id);
  const taskStatus = (chainStatus === 'in_progress' || chainStatus === 'todo') ? 'todo' : 'backlog';
  const taskId = genId();
  stmts.createTask.run(taskId, String(title).substring(0, 200), String(description).substring(0, MAX_TASK_TEXT),
    String(notes || '').substring(0, MAX_TASK_TEXT), taskStatus, sortOrder,
    chain.session_id || null, chain.workdir || null, chain.model || 'sonnet',
    chain.mode || 'auto', chain.agent_mode || 'single', chain.max_turns || UNATTENDED_MAX_TURNS,
    null, dependsOn, req.params.id, chain.source_session_id || null,
    chain.scheduled_at || null, null, null, chain.effort || null, chain.run_engine || null,
          null // bot_id — commit a38e2a4 added this column to the INSERT but updated only
                // one of the six call sites, so this path threw "Too few parameter values"
                // on better-sqlite3 (HTTP 500) and silently bound NULL on node:sqlite.
                // No bot id is in scope here; passing NULL preserves the intended behaviour.
        );
  // Members carry the chain's git columns so the project filter still finds them:
  // getTasks resolves a project with COALESCE(git_root, workdir), and `workdir` is now
  // the chain's WORKTREE — without git_root a member disappears from its own project's
  // Kanban board. Safe to set: the per-task auto-merge and the per-task worktree
  // removal are both gated on `!task.chain_id`, not on these columns being absent.
  if (chain.git_root) { try { stmts.setTaskGit.run(chain.workdir, chain.git_root, chain.git_branch, taskId); } catch {} }
  if (taskStatus === 'todo') setImmediate(processQueue);
  res.json(stmts.getTask.get(taskId));
});
// Reorder tasks within a chain — rebuilds depends_on chain
app.put('/api/task-chains/:id/tasks/reorder', (req, res) => {
  const chain = stmts.getChain.get(req.params.id);
  if (!chain) return res.status(404).json({ error: 'Chain not found' });
  const { task_ids } = req.body;
  if (!Array.isArray(task_ids)) return res.status(400).json({ error: 'task_ids must be an array' });
  db.transaction(() => {
    for (let i = 0; i < task_ids.length; i++) {
      const tid = task_ids[i];
      const prevId = i > 0 ? task_ids[i - 1] : null;
      const dependsOn = prevId ? JSON.stringify([prevId]) : null;
      db.prepare(`UPDATE tasks SET sort_order=?, depends_on=?, updated_at=datetime('now') WHERE id=? AND chain_id=?`)
        .run(i * 1000, dependsOn, tid, req.params.id);
    }
  })();
  db.prepare(`UPDATE task_chains SET updated_at=datetime('now') WHERE id=?`).run(req.params.id);
  res.json(chainWithSummary(stmts.getChain.get(req.params.id)));
});
// Activate chain — set all tasks to todo, first one has no depends_on
app.post('/api/task-chains/:id/activate', (req, res) => {
  const chain = stmts.getChain.get(req.params.id);
  if (!chain) return res.status(404).json({ error: 'Chain not found' });
  const tasks = stmts.getChainTasksList.all(req.params.id);
  if (!tasks.length) return res.status(400).json({ error: 'Chain has no tasks' });
  // Normal activation respects the saved slot. Schedule's explicit Run now
  // replaces it; recurring chains then re-arm one interval from completion.
  const scheduledAt = req.body?.run_now === true ? null : (chain.scheduled_at || null);
  db.transaction(() => {
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i];
      // Skip already completed/in-progress tasks
      if (t.status === 'done' || t.status === 'in_progress') continue;
      const prevId = i > 0 ? tasks[i - 1].id : null;
      const dependsOn = prevId ? JSON.stringify([prevId]) : null;
      db.prepare(`UPDATE tasks SET status='todo', depends_on=?, sort_order=?, scheduled_at=?, updated_at=datetime('now') WHERE id=?`)
        .run(dependsOn, i * 1000, scheduledAt, t.id);
    }
    db.prepare(`UPDATE task_chains SET scheduled_at=?, updated_at=datetime('now') WHERE id=?`).run(scheduledAt, req.params.id);
  })();
  setImmediate(processQueue);
  res.json(chainWithSummary(stmts.getChain.get(req.params.id)));
});
// Remove a single task from chain — re-links depends_on
app.delete('/api/task-chains/:chainId/tasks/:taskId', (req, res) => {
  const { chainId, taskId } = req.params;
  const chain = stmts.getChain.get(chainId);
  if (!chain) return res.status(404).json({ error: 'Chain not found' });
  const tasks = stmts.getChainTasksList.all(chainId);
  const idx = tasks.findIndex(t => t.id === taskId);
  if (idx < 0) return res.status(404).json({ error: 'Task not in chain' });
  // Abort if running
  const task = stmts.getTask.get(taskId);
  const ctrl = runningTaskAborts.get(taskId);
  if (ctrl) { stoppingTasks.add(taskId); ctrl.abort(); }
  else if (task?.worker_pid) { stoppingTasks.add(taskId); killByPid(task.worker_pid); }
  // Re-link: next task's depends_on points to previous task
  if (idx < tasks.length - 1) {
    const nextTask = tasks[idx + 1];
    const prevId = idx > 0 ? tasks[idx - 1].id : null;
    const newDeps = prevId ? JSON.stringify([prevId]) : null;
    db.prepare(`UPDATE tasks SET depends_on=?, updated_at=datetime('now') WHERE id=?`).run(newDeps, nextTask.id);
  }
  stmts.deleteTask.run(taskId);
  db.prepare(`UPDATE task_chains SET updated_at=datetime('now') WHERE id=?`).run(chainId);
  res.json(chainWithSummary(stmts.getChain.get(chainId)));
});

// ─── Task Dispatch (Chat → Kanban chain) ─────────────────────────────────
app.post('/api/tasks/dispatch', (req, res) => {
  const {
    plan_description,
    tasks: planTasks,
    workdir,
    model = 'sonnet',
    source_session_id,
    claude_session_id,
    effort = null,
    run_engine = null,
  } = req.body;

  // `.length` is truthy on a string too, which is how "abc" used to reach .map().
  if (!Array.isArray(planTasks) || !planTasks.length) return res.status(400).json({ error: 'No tasks provided' });
  if (planTasks.length > 10) return res.status(400).json({ error: 'Max 10 tasks per dispatch' });

  // Circular dependency detection (DFS)
  // Validate dependency references exist + detect cycles
  const validIds = new Set(planTasks.map(t => t.id));
  for (const t of planTasks) {
    for (const dep of (t.depends_on || [])) {
      if (!validIds.has(dep)) return res.status(400).json({ error: `Unknown dependency: ${dep}` });
    }
  }
  const adj = {};
  for (const t of planTasks) adj[t.id] = t.depends_on || [];
  const _visited = new Set(), _stack = new Set();
  function _hasCycle(node) {
    if (_stack.has(node)) return true;
    if (_visited.has(node)) return false;
    _visited.add(node); _stack.add(node);
    for (const dep of (adj[node] || [])) { if (_hasCycle(dep)) return true; }
    _stack.delete(node);
    return false;
  }
  if (planTasks.some(t => _hasCycle(t.id))) {
    return res.status(400).json({ error: 'Circular dependency detected in plan' });
  }

  const chainId = genId();

  // Inherit MCP + skills from source session
  const source = source_session_id ? stmts.getSession.get(source_session_id) : null;
  const chainSessionId = genId();
  // The dispatch doors create chains too, and were the two that stayed unisolated
  // while REST did not — the exact split this feature exists to remove.
  let _dchain = null;
  try { _dchain = setupChainWorktree(chainId, workdir); }
  catch (e) { if (e.code === 'GIT_UNAVAILABLE') return res.status(400).json({ error: e.message }); throw e; }
  const _dchainWd = _dchain.workdir;
  stmts.createSession.run(
    chainSessionId,
    (plan_description || 'Task chain').substring(0, 200),
    source?.active_mcp || '[]',
    source?.active_skills || '[]',
    'auto', 'single', sqlVal(model) || 'sonnet',
    _dchainWd
  );
  _dchain.applySession(chainSessionId);

  // Register chain in task_chains table (gives it a title, session, and metadata)
  stmts.createChain.run(chainId, (plan_description || 'Task chain').substring(0, 200),
    _dchainWd, sqlVal(model) || 'sonnet', 'auto', 'single', UNATTENDED_MAX_TURNS,
    chainSessionId, null, null, null, source_session_id || null, 0, sqlVal(effort) || null);
  _dchain.applyChain();

  // Chain gets its OWN Claude session — first task starts fresh,
  // subsequent tasks --resume from the chain's session (NOT the source chat's).

  // First pass: assign real IDs to all tasks (handles forward references in depends_on)
  const idMap = {};
  for (const t of planTasks) idMap[t.id] = genId();
  const createdTasks = [];

  db.transaction(() => {
    for (let i = 0; i < planTasks.length; i++) {
      const t = planTasks[i];
      const taskId = idMap[t.id];
      const realDeps = (t.depends_on || []).map(d => idMap[d]).filter(Boolean);

      stmts.createTask.run(
        taskId,
        (t.title || t.role || 'Subtask').substring(0, 200),
        (t.description || t.task || '').substring(0, MAX_TASK_TEXT),
        '',            // notes
        'todo',
        i,             // sort_order preserves plan ordering
        chainSessionId,
        _dchainWd,
        sqlVal(model) || 'sonnet',
        'auto', 'single', UNATTENDED_MAX_TURNS,
        null,          // attachments
        realDeps.length ? JSON.stringify(realDeps) : null,
        chainId,
        source_session_id || null,
        null, null, null, // scheduled_at, recurrence, recurrence_end_at
        sqlVal(t.effort || effort) || null,  // per-task override else dispatch-level effort
        sqlVal(t.run_engine || run_engine) || null  // per-task override else dispatch-level engine
      ,
          null // bot_id — commit a38e2a4 added this column to the INSERT but updated only
                // one of the six call sites, so this path threw "Too few parameter values"
                // on better-sqlite3 (HTTP 500) and silently bound NULL on node:sqlite.
                // No bot id is in scope here; passing NULL preserves the intended behaviour.
        );
    _dchain.applyTask(taskId);
      createdTasks.push(stmts.getTask.get(taskId));
    }
  })();

  setImmediate(processQueue);
  log.info('Tasks dispatched', { chainId, count: createdTasks.length, workdir });
  res.json({ chain_id: chainId, session_id: chainSessionId, tasks: createdTasks });
});

// Sessions
app.get('/api/sessions', (req,res) => {
  const { workdir } = req.query;
  res.json(workdir ? stmts.getSessionsByWorkdir.all(workdir) : stmts.getSessions.all());
});
app.post('/api/sessions', (req, res) => {
  // The other door to creating an interactive chat, so it resolves the same #58 chain
  // as the WS `chat` frame. The SPA sends its toolbar values; this fires for API
  // clients and older builds, which used to land on literals nobody had configured.
  const _cd = chatDefaultsForWorkdir((req.body || {}).workdir || null);
  const { title = i18nSession(), workdir = null, model = _cd.model, mode = _cd.mode, agentMode = _cd.agent, kind = 'chat', terminalAgent = null } = req.body || {};
  // This value ends up as the cwd of `claude --dangerously-skip-permissions`. Same
  // rule as every other endpoint that takes a path from the client.
  if (workdir && !isWorkdirAllowed(workdir)) return res.status(400).json({ error: 'workdir is outside the allowed roots' });
  const id = genId();
  let _wt = null;
  try { _wt = setupUnitWorktree('session', id, workdir); }
  catch (e) { if (e.code === 'GIT_UNAVAILABLE') return res.status(400).json({ error: e.message }); throw e; }
  if (kind === 'terminal') {
    // loadConfig(), not loadMergedConfig(): the merged view is a whitelist of
    // mcpServers/skills/slashCommands/lang/defaultEngine and does NOT carry
    // externalAgents — same reason /api/external-agents reads loadConfig().
    const agents = loadConfig().externalAgents || {};
    if (!terminalAgent || !supportsTerminal(agents[terminalAgent])) {
      return res.status(400).json({ error: 'terminalAgent must name an agent with an "interactive" command' });
    }
    // Get an exact conversation id up front so a later restore targets THIS
    // conversation instead of "the agent's most recent one". Two mechanisms:
    //   newIdFlag    — we mint the id and pass it at launch (claude, grok)
    //   newIdCommand — the CLI mints it and prints it (cursor-agent create-chat)
    // Agents with neither stay on the resumeLast fallback.
    const cmds = resolveAgentCommands(agents[terminalAgent]);
    let convId = null;
    if (cmds.newIdFlag) {
      convId = crypto.randomUUID();
    } else if (cmds.newIdCommand) {
      try {
        const r = spawnSync('/bin/sh', ['-c', cmds.newIdCommand], { encoding: 'utf8', timeout: 30000 });
        convId = r.status === 0 ? parseNewIdOutput(r.stdout) : null;
        if (!convId) log.warn('newIdCommand produced no usable id', { agent: terminalAgent, status: r.status });
      } catch (e) {
        log.warn('newIdCommand failed', { agent: terminalAgent, err: e.message });
      }
    }
    stmts.createTerminalSession.run(id, String(title).substring(0, 200), sqlVal(model), sqlVal(_wt ? _wt.workdir : workdir) || null, terminalAgent, convId);
    if (_wt) stmts.setSessionGit.run(_wt.workdir, _wt.git_root, _wt.git_branch, id);
    return res.json(stmts.getSession.get(id));
  }
  stmts.createSession.run(id, String(title).substring(0, 200), '[]', '[]', sqlVal(mode), sqlVal(agentMode), sqlVal(model), sqlVal(_wt ? _wt.workdir : workdir) || null);
  if (_wt) stmts.setSessionGit.run(_wt.workdir, _wt.git_root, _wt.git_branch, id);
  res.json(stmts.getSession.get(id));
});
// Fork session — create a branch from an existing conversation
app.post('/api/sessions/:id/fork', (req, res) => {
  const source = stmts.getSession.get(req.params.id);
  if (!source) return res.status(404).json({ error: 'session not found' });
  if (!source.claude_session_id) return res.status(400).json({ error: 'session has no Claude session to fork from' });
  const id = genId();
  const title = `Fork: ${(source.title || '').substring(0, 80)}`;
  // A fork gets its OWN worktree, branched from the source's PROJECT — not a copy of
  // the source's `workdir`. Copying it verbatim pointed two independent conversations
  // at one isolated directory, which is the exact state isolation exists to prevent:
  // each would commit over the other's tree on the same branch. `git_root` is the
  // project; falling back to `workdir` covers a source that was never isolated.
  let _wt = null;
  try { _wt = setupUnitWorktree('session', id, source.git_root || source.workdir || null); }
  catch (e) { if (e.code === 'GIT_UNAVAILABLE') return res.status(400).json({ error: e.message }); throw e; }
  stmts.createSession.run(id, title, source.active_mcp || '[]', source.active_skills || '[]',
    source.mode || 'auto', source.agent_mode || 'single', source.model || 'sonnet',
    (_wt ? _wt.workdir : source.workdir) || null);
  if (_wt) stmts.setSessionGit.run(_wt.workdir, _wt.git_root, _wt.git_branch, id);
  // A fork continues the same conversation, so it inherits its dials. createSession
  // copies only mode/agent/model, so without this a fork opened on the configured
  // default and the user's per-chat turns/effort were lost until the first message.
  if (source.max_turns != null || source.effort != null) {
    try { db.prepare(`UPDATE sessions SET max_turns=?, effort=? WHERE id=?`).run(source.max_turns ?? null, source.effort ?? null, id); } catch {}
  }
  // Set claude_session_id to source's so --resume picks it up, and fork_from_cid to trigger --fork-session
  db.prepare(`UPDATE sessions SET claude_session_id=?, fork_from_cid=? WHERE id=?`).run(source.claude_session_id, source.claude_session_id, id);
  res.json(stmts.getSession.get(id));
});
app.get('/api/sessions/interrupted', (req, res) => { res.json(stmts.getInterrupted.all()); });

// ─── CLI Session Import ───────────────────────────────────────────────────────
// Convert workdir path to Claude Code CLI project directory name
// e.g. /Users/admin/_Projects/foo  →  -Users-admin--Projects-foo
function cwdToCliProjectName(cwd) {
  if (cwd.startsWith('~')) cwd = os.homedir() + cwd.slice(1);
  if (/^[A-Za-z]:/.test(cwd)) {
    // Windows path: normalize backslash separator and replace drive-letter colon
    return cwd.replace(/\\/g, '/').replace(/[/_:]/g, '-');
  }
  return cwd.replace(/[/_]/g, '-');
}

// Extract thinking blocks from the last assistant turn in a Claude CLI JSONL session file.
// Reads only the tail of the file (last 200KB) for efficiency on large session files.
// Returns concatenated thinking text or null if none found.
function extractThinkingFromJsonl(claudeSessionId, workdir) {
  if (!claudeSessionId || !/^[a-f0-9-]+$/i.test(claudeSessionId)) return null;
  const projectDir = path.resolve(path.join(claudeProjectsDir(), cwdToCliProjectName(workdir)));
  const jsonlPath = path.resolve(path.join(projectDir, claudeSessionId + '.jsonl'));
  if (!jsonlPath.startsWith(projectDir)) return null;
  if (!fs.existsSync(jsonlPath)) return null;

  // Read only the tail — single JSONL lines can reach 600KB+ (large tool_use),
  // so we need enough to capture the last assistant turn + result line
  const stat = fs.statSync(jsonlPath);
  const TAIL_SIZE = 1024 * 1024; // 1MB
  let raw;
  if (stat.size > TAIL_SIZE) {
    const buf = Buffer.alloc(TAIL_SIZE);
    const fd = fs.openSync(jsonlPath, 'r');
    fs.readSync(fd, buf, 0, TAIL_SIZE, stat.size - TAIL_SIZE);
    fs.closeSync(fd);
    raw = buf.toString('utf8');
    // Drop the first partial line
    const nlIdx = raw.indexOf('\n');
    if (nlIdx >= 0) raw = raw.slice(nlIdx + 1);
  } else {
    raw = fs.readFileSync(jsonlPath, 'utf8');
  }

  const lines = raw.trim().split('\n');
  const thinkingParts = [];
  // Walk backwards to find the last assistant message
  for (let i = lines.length - 1; i >= 0; i--) {
    let d;
    try { d = JSON.parse(lines[i]); } catch { continue; }
    if (d.type === 'assistant' && Array.isArray(d.message?.content)) {
      for (const block of d.message.content) {
        if (block.type === 'thinking' && block.thinking) {
          thinkingParts.push(block.thinking);
        }
      }
      break;
    }
  }
  return thinkingParts.length > 0 ? thinkingParts.join('\n\n') : null;
}


// ─── Shared transcript handling (used by BOTH local and SSH-remote import) ────
// The only thing that differs between a local and a remote import is where the
// transcript bytes come from. Everything below — parsing, titling, the SQLite
// writes — is therefore written once and called from both endpoints.

// Row shown in the import picker. Same shape for local and remote listings.
function summarizeCliTranscript(raw, sessionId) {
  const lines = String(raw).trim().split('\n').filter(Boolean);
  let timestamp = '', title = '', titleFound = false, userCount = 0, assistantCount = 0;
  for (const line of lines) {
    let d; try { d = JSON.parse(line); } catch { continue; }
    if (!timestamp && d.timestamp) timestamp = d.timestamp;
    if (d.type === 'user') {
      userCount++;
      if (!titleFound) {
        const mc = d.message?.content;
        if (typeof mc === 'string' && mc.trim()) { title = mc.substring(0, 100); titleFound = true; }
        else if (Array.isArray(mc)) {
          const tb = mc.find(b => b.type === 'text' && b.text);
          if (tb) { title = tb.text.substring(0, 100); titleFound = true; }
        }
      }
    } else if (d.type === 'assistant') assistantCount++;
  }
  if (!title) title = sessionId.substring(0, 8) + '…';
  return { sessionId, title, timestamp, messageCount: userCount + assistantCount };
}

// Turn raw .jsonl text into the message rows this app stores.
function parseCliTranscript(raw, fallbackCwd) {
  const lines = String(raw).trim().split('\n').filter(Boolean);
  let title = '', titleFound = false, sessionTs = null, cwd = fallbackCwd;
  const msgs = [];
  for (const line of lines) {
    let d; try { d = JSON.parse(line); } catch { continue; }
    if (!sessionTs && d.timestamp) sessionTs = d.timestamp;
    if (d.cwd && !cwd) cwd = d.cwd;

    if (d.type === 'user') {
      const mc = d.message?.content;
      const ts = d.timestamp || sessionTs;
      if (Array.isArray(mc)) {
        const nonTool = mc.filter(b => b.type !== 'tool_result');
        if (nonTool.length === 0) continue; // skip pure tool_result entries
        const text = nonTool.filter(b => b.type === 'text').map(b => b.text).join('\n');
        if (text.trim()) {
          if (!titleFound) { title = text.substring(0, 100); titleFound = true; }
          msgs.push({ role: 'user', type: 'text', content: text, tool_name: null, ts });
        }
      } else if (typeof mc === 'string' && mc.trim()) {
        if (!titleFound) { title = mc.substring(0, 100); titleFound = true; }
        msgs.push({ role: 'user', type: 'text', content: mc, tool_name: null, ts });
      }
    } else if (d.type === 'assistant') {
      const mc = d.message?.content;
      const ts = d.timestamp || sessionTs;
      if (!Array.isArray(mc)) continue;
      for (const block of mc) {
        if (block.type === 'thinking' && block.thinking)
          msgs.push({ role: 'assistant', type: 'thinking', content: block.thinking, tool_name: null, ts });
        else if (block.type === 'text' && block.text)
          msgs.push({ role: 'assistant', type: 'text', content: block.text, tool_name: null, ts });
        else if (block.type === 'tool_use' && block.name)
          msgs.push({ role: 'assistant', type: 'tool', content: toolInput.toolRowContent(block.name, block.input || {}), tool_name: block.name, ts });
      }
    }
  }
  return { title, sessionTs, cwd, msgs };
}

// The one persistence path. `loadRaw(sessionId)` returns the transcript text, null to
// skip it, or throws to record an error against that single session — so the local
// endpoint hands it an fs read and the remote endpoint hands it an already-fetched
// buffer, and the rows they produce are byte-identical by construction.
function importCliTranscripts({ sessionIds, loadRaw, targetWorkdir }) {
  const imported = [], skipped = [], errors = [];
  const updateClaudeId   = db.prepare(`UPDATE sessions SET claude_session_id=? WHERE id=?`);
  const updateTimestamps = db.prepare(`UPDATE sessions SET created_at=?, updated_at=? WHERE id=?`);
  const insertMsg = db.prepare(`INSERT INTO messages (session_id,role,type,content,tool_name,agent_id,created_at) VALUES (?,?,?,?,?,?,?)`);

  const tx = db.transaction(() => {
    for (const sessionId of sessionIds) {
      if (!/^[a-f0-9-]{8,}$/i.test(sessionId)) { errors.push({ sessionId, error: 'invalid id' }); continue; }
      const existing = db.prepare(`SELECT id FROM sessions WHERE claude_session_id=?`).get(sessionId);
      if (existing) { skipped.push(sessionId); continue; }

      let raw;
      try { raw = loadRaw(sessionId); }
      catch (e) { errors.push({ sessionId, error: e.message }); continue; }
      if (raw == null) { skipped.push(sessionId); continue; }

      try {
        const parsed = parseCliTranscript(raw, targetWorkdir);
        if (parsed.msgs.length === 0) { skipped.push(sessionId); continue; }
        const title = parsed.title || ('CLI: ' + sessionId.substring(0, 8));

        const newId = genId();
        stmts.createSession.run(newId, title.substring(0, 200), '[]', '[]', 'auto', 'single', 'sonnet', parsed.cwd || null);
        updateClaudeId.run(sessionId, newId);
        if (parsed.sessionTs) updateTimestamps.run(parsed.sessionTs, parsed.sessionTs, newId);
        for (const m of parsed.msgs) insertMsg.run(newId, m.role, m.type, m.content, m.tool_name, null, m.ts || parsed.sessionTs);
        imported.push({ sessionId, newId, title, messageCount: parsed.msgs.length });
      } catch (e) { errors.push({ sessionId, error: e.message }); }
    }
  });
  tx();
  return { imported, skipped, errors };
}

app.get('/api/sessions/cli-list', (req, res) => {
  const workdir = String(req.query.workdir || WORKDIR || '');
  const safeBase = path.resolve(claudeProjectsDir());
  const projectPath = path.resolve(path.join(safeBase, cwdToCliProjectName(workdir)));
  if (!projectPath.startsWith(safeBase)) return res.status(400).json({ error: 'invalid workdir' });
  if (!fs.existsSync(projectPath)) return res.json({ sessions: [], projectPath });

  let filenames;
  try { filenames = fs.readdirSync(projectPath).filter(f => f.endsWith('.jsonl')); }
  catch (e) { return res.status(500).json({ error: e.message }); }

  const importedIds = new Set(
    db.prepare(`SELECT claude_session_id FROM sessions WHERE claude_session_id IS NOT NULL`).all()
      .map(r => r.claude_session_id)
  );

  const sessions = [];
  for (const fname of filenames) {
    const sessionId = fname.replace('.jsonl', '');
    // Basic UUID format check
    if (!/^[a-f0-9-]{8,}$/i.test(sessionId)) continue;
    const filePath = path.join(projectPath, fname);
    try {
      const summary = summarizeCliTranscript(fs.readFileSync(filePath, 'utf8'), sessionId);
      sessions.push({ ...summary, alreadyImported: importedIds.has(sessionId) });
    } catch { /* skip unreadable */ }
  }
  sessions.sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));
  res.json({ sessions, projectPath });
});

app.post('/api/sessions/cli-import', (req, res) => {
  const { sessionIds, workdir } = req.body || {};
  if (!Array.isArray(sessionIds) || sessionIds.length === 0) return res.status(400).json({ error: 'no sessionIds' });
  const targetWorkdir = String(workdir || WORKDIR || '');
  const safeBase = path.resolve(claudeProjectsDir());
  const projectPath = path.resolve(path.join(safeBase, cwdToCliProjectName(targetWorkdir)));
  if (!projectPath.startsWith(safeBase)) return res.status(400).json({ error: 'invalid workdir' });

  // Local byte source. The traversal guard stays here, next to the fs read it protects.
  const loadRaw = (sessionId) => {
    const filePath = path.resolve(path.join(projectPath, sessionId + '.jsonl'));
    if (!filePath.startsWith(projectPath)) throw new Error('path traversal');
    return fs.readFileSync(filePath, 'utf8');
  };

  try { res.json(importCliTranscripts({ sessionIds, loadRaw, targetWorkdir })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Remote (SSH) CLI Session Import — issue #23 ──────────────────────────────
// Same picker, same rows, same SQLite writes as the local import; only the byte
// source changes. Everything the remote shell sees is built with shellEscape(),
// and no credential is ever put on a command line, in a log line or in a response.
//
// Required locally (not at the top of the file) so this block stays additive.
const { runRemoteCommand: sshRunRemote, shellEscape: sshEsc } = require('./claude-ssh');

const REMOTE_CLI_BASE_REL = '.claude/projects';
// Ceiling on ONE transcript fetched for import. Checked on the remote (before any
// bytes move) and again by the transport's own maxBytes.
const REMOTE_IMPORT_MAX_BYTES = parseInt(process.env.CCS_REMOTE_IMPORT_MAX_BYTES || '', 10) || 32 * 1024 * 1024;
// Ceiling on one whole import request.
const REMOTE_IMPORT_MAX_TOTAL = parseInt(process.env.CCS_REMOTE_IMPORT_MAX_TOTAL || '', 10) || 128 * 1024 * 1024;
const REMOTE_IMPORT_MAX_FILES = 200;
// Listing only needs the head of each transcript (title + first timestamp live in the
// first lines), so "show me what's there" never drags gigabytes across the link.
// 64 * 4096 — must match the `dd` invocation in remoteListScript().
const REMOTE_LIST_HEAD_BYTES  = 64 * 4096;
const REMOTE_LIST_MAX_FILES   = 300;
const REMOTE_EXEC_TIMEOUT_MS  = parseInt(process.env.CCS_REMOTE_EXEC_TIMEOUT_MS || '', 10) || 30000;

// Resolve a Claude-CLI project slug (and optional file) to a path RELATIVE to the
// remote home, refusing anything that escapes ~/.claude/projects.
//
// This is the remote counterpart of the path.resolve()+startsWith() guard the local
// endpoints use. It resolves with POSIX semantics on purpose: the remote is Linux or
// macOS even when this server runs on Windows, where path.resolve() would mangle "/".
// Returns null when the input escapes the base — callers MUST treat null as a refusal.
function remoteCliRelPath(slug, file) {
  const s = String(slug == null ? '' : slug);
  const f = file == null ? null : String(file);
  if (s.includes('\0') || (f && f.includes('\0'))) return null;
  const base = '/__ccs__/' + REMOTE_CLI_BASE_REL;
  const abs = f ? path.posix.resolve(base, s, f) : path.posix.resolve(base, s);
  if (abs !== base && !abs.startsWith(base + '/')) return null;
  return abs.slice('/__ccs__/'.length);
}

// POSIX sh only — this has to run on Linux, macOS and BusyBox alike:
//   * `wc -c < f` instead of `stat -c%s` (GNU) or `stat -f%z` (BSD)
//   * `dd`        instead of `head -c`   (not in POSIX head)
//   * shell globs instead of `find -printf` / `-maxdepth` (GNU-only spellings)
//   * `${HOME}`   instead of `readlink -f ~` (no -f on BSD readlink)
// `nonce` frames the output so transcript content can never be mistaken for a
// control line; it is random per request, so a transcript cannot forge one.
function remoteListScript(nonce, relDir) {
  const N = sshEsc(nonce);
  const dirs = relDir === null ? '"$b"/*/' : `"$h"/${sshEsc(relDir)}`;
  return [
    'h=${HOME}',
    'b="$h"/.claude/projects',
    `if [ ! -d "$h"/.claude ]; then printf '%s NOCLAUDE\\n' ${N}; exit 0; fi`,
    `if [ ! -d "$b" ]; then printf '%s NOBASE\\n' ${N}; exit 0; fi`,
    `printf '%s BASE %s\\n' ${N} "$b"`,
    'n=0',
    `for d in ${dirs}; do`,
    '  [ -d "$d" ] || continue',
    '  case "$d" in "$b"/*) ;; *) continue ;; esac',
    '  for f in "$d"/*.jsonl; do',
    '    [ -f "$f" ] || continue',
    `    n=$((n+1)); if [ "$n" -gt ${REMOTE_LIST_MAX_FILES} ]; then break 2; fi`,
    '    sz=`wc -c < "$f" | tr -d " "`',
    `    printf '%s FILE %s %s\\n' ${N} "$sz" "$f"`,
    '    dd if="$f" bs=4096 count=64 2>/dev/null',
    `    printf '\\n%s ENDFILE\\n' ${N}`,
    '  done',
    'done',
    `printf '%s DONE %s\\n' ${N} "$n"`,
  ].join('\n');
}

// Fetch ONE transcript. The size check runs on the remote so an oversize file never
// crosses the link at all, and the base-prefix `case` is a second traversal guard
// evaluated where the path is finally expanded.
function remoteFetchScript(nonce, relFile, maxBytes) {
  const N = sshEsc(nonce);
  return [
    'h=${HOME}',
    'b="$h"/.claude/projects',
    `f="$h"/${sshEsc(relFile)}`,
    `case "$f" in "$b"/*) ;; *) printf '%s ESCAPE\\n' ${N}; exit 0 ;; esac`,
    `if [ ! -f "$f" ]; then printf '%s NOFILE\\n' ${N}; exit 0; fi`,
    'sz=`wc -c < "$f" | tr -d " "`',
    `if [ "$sz" -gt ${maxBytes} ]; then printf '%s TOOBIG %s\\n' ${N} "$sz"; exit 0; fi`,
    `printf '%s OK %s\\n' ${N} "$sz"`,
    'cat "$f"',
  ].join('\n');
}

function parseRemoteListOutput(stdout, nonce) {
  const marker = nonce + ' ';
  let base = null, status = null, count = 0, cur = null, buf = [];
  const files = [];
  for (const line of String(stdout).split('\n')) {
    if (line.startsWith(marker)) {
      const rest = line.slice(marker.length);
      const sp = rest.indexOf(' ');
      const kind = sp === -1 ? rest : rest.slice(0, sp);
      const arg  = sp === -1 ? ''   : rest.slice(sp + 1);
      if (kind === 'NOCLAUDE' || kind === 'NOBASE') { status = kind; break; }
      if (kind === 'BASE')  { base = arg; continue; }
      if (kind === 'FILE')  {
        const sp2 = arg.indexOf(' ');
        // A well-formed header is `FILE <size> <path>`. Without the space there is
        // no path at all, and slicing on -1 would invent one: arg.slice(0, -1) as
        // the size and arg.slice(0) as the path, i.e. the size digits shown to the
        // user as a filename. Drop the row instead, and drop any open one with it
        // so the lines that follow are not appended to the previous file's body.
        if (sp2 === -1) { cur = null; buf = []; continue; }
        cur = { size: parseInt(arg.slice(0, sp2), 10) || 0, path: arg.slice(sp2 + 1), raw: '' };
        buf = []; continue;
      }
      if (kind === 'ENDFILE') { if (cur) { cur.raw = buf.join('\n'); files.push(cur); } cur = null; buf = []; continue; }
      if (kind === 'DONE')  { status = 'DONE'; count = parseInt(arg, 10) || 0; continue; }
    }
    if (cur) buf.push(line);
  }
  return { base, status, files, count };
}

function parseRemoteFetchOutput(stdout, nonce) {
  const marker = nonce + ' ';
  const s = String(stdout);
  const nl = s.indexOf('\n');
  const head = nl === -1 ? s : s.slice(0, nl);
  if (!head.startsWith(marker)) return { status: 'BAD', size: 0, raw: '' };
  const parts = head.slice(marker.length).trim().split(' ');
  return { status: parts[0], size: parseInt(parts[1] || '0', 10) || 0, raw: nl === -1 ? '' : s.slice(nl + 1) };
}

// Look a saved host up and build the exec options. Returns null when the id is unknown.
// The decrypted password lives only inside the returned object and is never logged.
function remoteHostExecOpts(hostId) {
  const rh = loadRemoteHosts().find(h => h.id === hostId);
  if (!rh) return null;
  return {
    label: rh.label || rh.host,
    exec: {
      host: rh.host, port: rh.port || 22,
      sshKeyPath: rh.sshKeyPath || '',
      password: decryptPassword(rh.password) || '',
      timeoutMs: REMOTE_EXEC_TIMEOUT_MS,
    },
  };
}

// Distinct, translatable failure codes. The UI maps `code` to a localized sentence;
// `error` is an English fallback that names a host but never a credential.
function remoteExecFailure(res, e) {
  const code = e && e.ccsCode ? e.ccsCode : 'exec_failed';
  const status = code === 'auth_failed' ? 401 : 502;
  return res.status(status).json({ code, error: (e && e.message) || 'Remote command failed' });
}

// GET /api/sessions/cli-list-remote?hostId=…[&workdir=…|&project=…]
// Without workdir/project it AUTO-DISCOVERS every ~/.claude/projects/<slug> on the
// remote — the reporter's "automatically locate the session directories".
// Rows are the same shape the local /api/sessions/cli-list returns (plus `project`).
app.get('/api/sessions/cli-list-remote', async (req, res) => {
  const host = remoteHostExecOpts(String(req.query.hostId || ''));
  if (!host) return res.status(404).json({ code: 'host_not_found', error: 'Remote host not found' });

  let relDir = null; // null → auto-discover
  const projectSlug = String(req.query.project || '').trim();
  const workdir     = String(req.query.workdir || '').trim();
  if (projectSlug || workdir) {
    relDir = remoteCliRelPath(projectSlug || cwdToCliProjectName(workdir));
    if (!relDir) return res.status(400).json({ code: 'invalid_path', error: 'invalid project path' });
  }

  const nonce = 'CCS' + crypto.randomBytes(9).toString('hex');
  let r;
  try { r = await sshRunRemote({ ...host.exec, command: remoteListScript(nonce, relDir) }); }
  catch (e) { return remoteExecFailure(res, e); }

  const out = parseRemoteListOutput(r.stdout, nonce);
  if (out.status === 'NOCLAUDE') return res.json({ sessions: [], projectPath: '~/.claude', remote: true, code: 'no_claude_dir' });
  if (out.status === 'NOBASE')   return res.json({ sessions: [], projectPath: '~/.claude/projects', remote: true, code: 'no_projects_dir' });
  if (!out.base) return res.status(502).json({ code: 'bad_output', error: 'Unexpected reply from the remote shell' });

  const importedIds = new Set(
    db.prepare(`SELECT claude_session_id FROM sessions WHERE claude_session_id IS NOT NULL`).all()
      .map(x => x.claude_session_id)
  );

  const sessions = [];
  for (const f of out.files) {
    const sessionId = path.posix.basename(f.path).replace(/\.jsonl$/, '');
    if (!/^[a-f0-9-]{8,}$/i.test(sessionId)) continue;
    sessions.push({
      ...summarizeCliTranscript(f.raw, sessionId),
      alreadyImported: importedIds.has(sessionId),
      project: path.posix.basename(path.posix.dirname(f.path)),
      truncated: f.size > REMOTE_LIST_HEAD_BYTES,
    });
  }
  sessions.sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));

  res.json({
    sessions,
    projectPath: relDir ? out.base + '/' + path.posix.basename(relDir) : out.base,
    remote: true,
    host: host.label,
    listTruncated: out.count >= REMOTE_LIST_MAX_FILES,
    code: sessions.length ? 'ok' : 'empty',
  });
});

// POST /api/sessions/cli-import-remote
// { hostId, sessionIds:[…], projects?:{ [sessionId]: slug }, project?, workdir? }
// Fetches each selected transcript over SSH, then hands the bytes to the SAME
// importCliTranscripts() the local import uses.
app.post('/api/sessions/cli-import-remote', async (req, res) => {
  const { hostId, sessionIds, projects, project, workdir } = req.body || {};
  if (!Array.isArray(sessionIds) || sessionIds.length === 0) return res.status(400).json({ code: 'no_sessions', error: 'no sessionIds' });
  if (sessionIds.length > REMOTE_IMPORT_MAX_FILES) return res.status(400).json({ code: 'too_many', error: `Too many sessions (max ${REMOTE_IMPORT_MAX_FILES})` });

  const host = remoteHostExecOpts(String(hostId || ''));
  if (!host) return res.status(404).json({ code: 'host_not_found', error: 'Remote host not found' });

  const targetWorkdir = String(workdir || '');
  const defaultSlug = String(project || '').trim() || (targetWorkdir ? cwdToCliProjectName(targetWorkdir) : '');
  const slugFor = (sid) => (projects && typeof projects === 'object' && projects[sid]) || defaultSlug;

  const existingIds = new Set(
    db.prepare(`SELECT claude_session_id FROM sessions WHERE claude_session_id IS NOT NULL`).all()
      .map(x => x.claude_session_id)
  );

  const rawMap = new Map();   // sessionId → transcript text
  const failed = new Map();   // sessionId → per-session error message
  let total = 0;

  for (const sid of sessionIds) {
    if (typeof sid !== 'string' || !/^[a-f0-9-]{8,}$/i.test(sid)) continue; // reported as 'invalid id'
    if (existingIds.has(sid)) continue;                                     // reported as skipped

    const rel = remoteCliRelPath(slugFor(sid), sid + '.jsonl');
    if (!rel) { failed.set(sid, 'path traversal'); continue; }

    const nonce = 'CCS' + crypto.randomBytes(9).toString('hex');
    let r;
    try {
      r = await sshRunRemote({
        ...host.exec,
        command: remoteFetchScript(nonce, rel, REMOTE_IMPORT_MAX_BYTES),
        // Transport-level backstop in case the remote `wc -c` check is bypassed.
        maxBytes: REMOTE_IMPORT_MAX_BYTES + 4096,
      });
    } catch (e) { return remoteExecFailure(res, e); } // connection-level: abort the whole request

    const out = parseRemoteFetchOutput(r.stdout, nonce);
    if (out.status === 'TOOBIG')      { failed.set(sid, `transcript too large (${out.size} bytes, max ${REMOTE_IMPORT_MAX_BYTES})`); continue; }
    if (out.status === 'ESCAPE')      { failed.set(sid, 'path traversal'); continue; }
    if (out.status === 'NOFILE')      { failed.set(sid, 'not found on remote'); continue; }
    if (out.status !== 'OK' || r.truncated) { failed.set(sid, 'unreadable remote transcript'); continue; }

    // .length counts UTF-16 code units, so a non-ASCII transcript under-reported its
    // size by up to 3x and the 128 MB total cap let far more through.
    total += Buffer.byteLength(out.raw, 'utf8');
    if (total > REMOTE_IMPORT_MAX_TOTAL) return res.status(413).json({ code: 'too_large', error: `Import exceeds ${REMOTE_IMPORT_MAX_TOTAL} bytes` });
    rawMap.set(sid, out.raw);
  }

  const loadRaw = (sid) => {
    if (failed.has(sid)) throw new Error(failed.get(sid));
    return rawMap.has(sid) ? rawMap.get(sid) : null;
  };

  try { res.json({ ...importCliTranscripts({ sessionIds, loadRaw, targetWorkdir }), remote: true, host: host.label }); }
  catch (e) { res.status(500).json({ code: 'import_failed', error: e.message }); }
});

// Enrich existing sessions with thinking blocks from JSONL files.
// Finds sessions that have a claude_session_id but no thinking messages,
// reads thinking from the corresponding JSONL, and inserts them.
app.post('/api/sessions/enrich-thinking', (req, res) => {
  const workdir = String(req.body?.workdir || WORKDIR || '');
  const safeBase = path.resolve(claudeProjectsDir());
  const projectPath = path.resolve(path.join(safeBase, cwdToCliProjectName(workdir)));
  if (!projectPath.startsWith(safeBase)) return res.status(400).json({ error: 'invalid workdir' });

  // Find sessions with a claude_session_id matching the target workdir (or null workdir)
  const sessions = db.prepare(`SELECT id, claude_session_id FROM sessions WHERE claude_session_id IS NOT NULL AND (workdir = ? OR workdir IS NULL)`).all(workdir);
  // Find which sessions already have thinking messages
  const sessionsWithThinking = new Set(
    db.prepare(`SELECT DISTINCT session_id FROM messages WHERE type='thinking'`).all().map(r => r.session_id)
  );

  const insertThinking = db.prepare(`INSERT INTO messages (session_id, role, type, content, tool_name, agent_id, created_at) VALUES (?, 'assistant', 'thinking', ?, NULL, NULL, ?)`);

  let enriched = 0, skipped = 0, errored = 0;
  const tx = db.transaction(() => {
    for (const sess of sessions) {
      if (sessionsWithThinking.has(sess.id)) { skipped++; continue; }

      const jsonlPath = path.resolve(path.join(projectPath, sess.claude_session_id + '.jsonl'));
      if (!jsonlPath.startsWith(projectPath)) { skipped++; continue; }
      if (!fs.existsSync(jsonlPath)) { skipped++; continue; }

      try {
        const lines = fs.readFileSync(jsonlPath, 'utf8').trim().split('\n');
        let inserted = 0;

        for (const line of lines) {
          let d;
          try { d = JSON.parse(line); } catch { continue; }
          if (d.type !== 'assistant' || !Array.isArray(d.message?.content)) continue;

          const ts = d.timestamp || null;
          for (const block of d.message.content) {
            if (block.type === 'thinking' && block.thinking) {
              insertThinking.run(sess.id, block.thinking, ts);
              inserted++;
            }
          }
        }

        if (inserted > 0) enriched++;
        else skipped++;
      } catch (e) {
        log.error('[ENRICH-THINKING] failed for session', { sessionId: sess.id, error: e.message });
        errored++;
      }
    }
  });

  try {
    tx();
    res.json({ enriched, skipped, errored, total: sessions.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/sessions/reorder', (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'no ids' });
  const update = db.prepare(`UPDATE sessions SET sort_order=? WHERE id=?`);
  const tx = db.transaction(() => { ids.forEach((id, i) => update.run(i, String(id))); });
  tx();
  res.json({ ok: true });
});
// ─── Export session as JSON ───────────────────────────────────────────────
app.get('/api/sessions/:id/export', (req, res) => {
  const sess = stmts.getSession.get(req.params.id);
  if (!sess) return res.status(404).json({ error: 'Not found' });
  const messages = stmts.getMsgs.all(req.params.id);
  res.setHeader('Content-Disposition', `attachment; filename="session-${req.params.id}.json"`);
  res.setHeader('Content-Type', 'application/json');
  res.json({ version: 1, exported_at: new Date().toISOString(), session: sess, messages });
});

// ─── Import session from JSON export ──────────────────────────────────────
app.post('/api/sessions/import', (req, res) => {
  const { session, messages } = req.body || {};
  if (!session || typeof session !== 'object' || Array.isArray(session) || !Array.isArray(messages)) {
    return res.status(400).json({ error: 'Invalid import body: session object and messages array required' });
  }
  // A null entry reached `m.role` inside the transaction, and this handler's own catch
  // put the resulting V8 message in the response body — the one place in the app that
  // leaked one. Reject the shape up front instead.
  if (!messages.every(m => m && typeof m === 'object' && !Array.isArray(m))) {
    return res.status(400).json({ error: 'Invalid import body: every message must be an object' });
  }
  const newId = genId();
  const tx = db.transaction(() => {
    stmts.createSession.run(
      newId,
      String(session.title || 'Imported session').substring(0, 200),
      session.active_mcp || '[]',
      session.active_skills || '[]',
      session.mode || 'auto',
      session.agent_mode || 'single',
      session.model || 'sonnet',
      // git_root FIRST. An export taken from an isolated session carries the WORKTREE
      // in `workdir` — a path that exists only on the machine it came from, and only
      // until that worktree is removed. Importing it verbatim produced a session
      // pointing at a directory that is not there, and that no project owns. The
      // project root is the part that means something on the importing side; the
      // import deliberately does NOT mint a worktree, because nothing has run in it yet.
      session.git_root || session.workdir || null
    );
    // Same as fork and compact: an import carries the dials it was exported with.
    // createSession only knows mode/agent/model, so without this an imported chat
    // opens on the configured default and the exported values are lost.
    // Through sanitize(), never verbatim: this JSON is a FILE the user picked, so
    // `max_turns: 900` or `effort: "ludicrous"` arrives as easily as a real export.
    // The first is handed straight to the engine as a turn budget the UI's own 1-200
    // input would refuse to display; the second reaches the CLI as an --effort flag.
    // Lenient on purpose — a bad dial drops back to the configured default and the
    // rest of the import still lands, matching how a hand-edited config.json is read.
    const _impDials = chatDefaults.sanitize({ turns: session.max_turns, effort: session.effort }).value;
    if (_impDials.turns != null || _impDials.effort != null) {
      try { db.prepare(`UPDATE sessions SET max_turns=?, effort=? WHERE id=?`).run(_impDials.turns ?? null, _impDials.effort ?? null, newId); } catch {}
    }
    const importMsg = db.prepare('INSERT INTO messages (session_id,role,type,content,tool_name,agent_id,reply_to_id,attachments,created_at,text_at,tool_error,tool_brief) VALUES (?,?,?,?,?,?,?,?,COALESCE(?,CURRENT_TIMESTAMP),?,?,?)');
    const limit = Math.min(messages.length, 2000);
    // reply_to_id holds row ids from the SOURCE database. Inserting them verbatim
    // either violates the self-FK (foreign_keys=ON → whole import fails) or points
    // at unrelated messages. Pass 1 inserts with reply_to_id=NULL while recording
    // old→new id; pass 2 rewrites reply_to_id through that map (unknown refs stay NULL).
    const idMap = new Map();
    for (let i = 0; i < limit; i++) {
      const m = messages[i];
      const body = m.type === 'tool' ? toolInput.toolRowContent(m.tool_name, m.content || '') : (m.content || '');
      const textAt = Number.isSafeInteger(m.text_at) && m.text_at >= 0 ? m.text_at : null;
      // a file the user picks: the answer is 0 / 1 or nothing, and the preview only exists for a failure, as text, bounded
      const toolErr = m.type === 'tool' && (m.tool_error === 0 || m.tool_error === 1) ? m.tool_error : null;
      const toolBrief = toolErr === 1 && typeof m.tool_brief === 'string' ? (toolInput.toolResultBrief(m.tool_brief) || null) : null;
      const info = importMsg.run(newId, m.role, m.type, body, m.tool_name || null, m.agent_id || null, null, m.attachments || null, m.created_at || null, textAt, toolErr, toolBrief);
      if (m.id != null) idMap.set(String(m.id), Number(info.lastInsertRowid));
    }
    const updReply = db.prepare('UPDATE messages SET reply_to_id=? WHERE id=?');
    for (let i = 0; i < limit; i++) {
      const m = messages[i];
      if (m.reply_to_id == null || m.id == null) continue;
      const newSelf = idMap.get(String(m.id));
      const newTarget = idMap.get(String(m.reply_to_id));
      if (newSelf != null && newTarget != null) updReply.run(newTarget, newSelf);
    }
  });
  try {
    tx();
    res.status(201).json({ ok: true, session: stmts.getSession.get(newId) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// The stored input of a few tool calls of one chat, for the timeline's expanded groups (9.0.0, T2).
// The session load blanks `content` for tool rows (getMsgsLite) — a chat is 99% tool rows and each can
// now hold 32 KB — so a group that is opened asks for just its own rows. Bounded on purpose: at most
// 50 ids a request (50 x 32 KB = 1.6 MB worst case), integers only, scoped to this session and to
// type='tool' so the endpoint cannot be pointed at a user message or another chat. It sits below
// auth.authMiddleware like every other session route. The page builds the one-line brief from the raw
// content itself (_toolInputBrief), so there is one implementation of it.
const TOOL_INPUTS_MAX_IDS = 50;
app.get('/api/sessions/:id/tool-inputs', (req, res) => {
  if (!stmts.getSession.get(req.params.id)) return res.status(404).json({ error: 'Not found' });
  const parts = String(req.query.ids || '').split(',').filter(Boolean);
  if (!parts.length) return res.status(400).json({ error: 'ids is required' });
  if (parts.length > TOOL_INPUTS_MAX_IDS) return res.status(400).json({ error: `at most ${TOOL_INPUTS_MAX_IDS} ids per request` });
  const ids = [...new Set(parts.map(Number))];
  if (ids.some(n => !Number.isSafeInteger(n) || n <= 0)) return res.status(400).json({ error: 'ids must be positive integers' });
  const rows = db.prepare(`SELECT id, tool_name, content, tool_error, tool_brief FROM messages WHERE session_id=? AND type='tool' AND id IN (${ids.map(() => '?').join(',')})`).all(req.params.id, ...ids);
  res.json(rows);
});

app.get('/api/sessions/:id', (req,res) => {
  const s = stmts.getSession.get(req.params.id);
  if (!s) return res.status(404).json({ error: 'Not found' });

  s.messages = stmts.getMsgsLite.all(req.params.id);
  s.hasRunningTask = !!stmts.hasRunningTask.get(req.params.id);
  s.isChatRunning = isSessionLive(req.params.id);
  s.gitStatus = getUnitGitStatus(s);
  const chainTasks = stmts.getChainTasks.all(req.params.id);
  if (chainTasks.length) {
    const chains = {};
    for (const t of chainTasks) {
      if (!t.chain_id) continue;
      if (!chains[t.chain_id]) chains[t.chain_id] = [];
      chains[t.chain_id].push({ id: t.id, title: t.title, status: t.status, depends_on: t.depends_on });
    }
    s.chains = chains;
  }
  res.json(s);
});
app.put('/api/sessions/:id', (req, res) => {
  const { title, active_mcp, active_skills, notes } = req.body;
  if (title) stmts.updateTitle.run(title, req.params.id);
  if (notes !== undefined) db.prepare(`UPDATE sessions SET notes=?,updated_at=datetime('now') WHERE id=?`).run(notes, req.params.id);
  if (active_mcp !== undefined || active_skills !== undefined) {
    db.prepare(`UPDATE sessions SET active_mcp=COALESCE(?,active_mcp),active_skills=COALESCE(?,active_skills),updated_at=datetime('now') WHERE id=?`)
      .run(
        active_mcp !== undefined ? JSON.stringify(active_mcp) : null,
        active_skills !== undefined ? JSON.stringify(active_skills) : null,
        req.params.id
      );
  }
  res.json({ok:true});
});
// ─── Compact session → create new session with summary ───────────────────
app.post('/api/sessions/:id/compact', async (req, res) => {
  const sid = req.params.id;
  const sess = stmts.getSession.get(sid);
  if (!sess) return res.status(404).json({ error: 'Session not found' });

  // Fetch all text messages (skip tool messages — they're noise for summary)
  const msgs = stmts.getMsgs.all(sid).filter(m => m.type === 'text' && m.content);
  if (msgs.length === 0) return res.status(400).json({ error: 'No messages to compact' });

  // Build conversation transcript (cap at ~80K chars to stay within context)
  const MAX_TRANSCRIPT = 80000;
  let transcript = '';
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const prefix = m.role === 'user' ? '👤 User' : '🤖 Assistant';
    const chunk = `${prefix}:\n${m.content}\n\n`;
    if (transcript.length + chunk.length > MAX_TRANSCRIPT) {
      transcript += `\n[...${msgs.length - i} more messages truncated...]\n`;
      break;
    }
    transcript += chunk;
  }

  const compactPrompt = `Here is a conversation transcript from a coding session. Create a concise but comprehensive summary that captures:

1. **Context**: What project/codebase was being worked on
2. **Key decisions**: Important technical decisions made
3. **What was built/changed**: Files modified, features added, bugs fixed
4. **Current state**: Where things stand now
5. **Open items**: What still needs to be done or was discussed but not started

Be structured and actionable — this summary will be used as context to continue the work in a new chat session.

---
CONVERSATION TRANSCRIPT:
${transcript}`;

  // Use CLI (Haiku) for fast summarization — no tools needed
  const cli = new ClaudeCLI({ cwd: sess.workdir || WORKDIR });
  let summaryText = '';

  try {
    await new Promise((resolve, reject) => {
      const ac = new AbortController();
      const timeout = setTimeout(() => { ac.abort(); reject(new Error('Compact timed out')); }, 120000);

      cli.send({
        prompt: compactPrompt,
        model: 'haiku',
        maxTurns: 1,
        tools: '',
        mcpServers: {},
        abortController: ac,
      })
        .onText(t => { summaryText += t; })
        .onError(err => { log.error('compact onError', { sid, err }); })
        .onDone(() => { clearTimeout(timeout); resolve(); });
    });
  } catch (err) {
    log.error('compact failed', { sid, err: err.message });
    return res.status(500).json({ error: 'Failed to generate summary: ' + err.message });
  }

  if (!summaryText.trim()) {
    return res.status(500).json({ error: 'Empty summary generated' });
  }

  // Create new session inheriting settings from the original
  const newId = genId();
  const compactTitle = (sess.title || 'Chat').substring(0, 150) + ' (compact)';
  stmts.createSession.run(
    newId,
    compactTitle,
    sess.active_mcp || '[]',
    sess.active_skills || '[]',
    sess.mode || 'auto',
    sess.agent_mode || 'single',
    sess.model || 'sonnet',
    sess.workdir || null
  );
  // A compact continues the SAME conversation in the SAME tree — it must not mint a
  // second worktree, and it must not drop the metadata either. Copying `workdir`
  // alone (which is what this did) left the new session pointing at a directory it
  // did not know it shared: deleting the original ran removeWorktree and the compact
  // was left with a workdir that no longer exists.
  if (sess.git_root && sess.workdir) {
    try { stmts.setSessionGit.run(sess.workdir, sess.git_root, sess.git_branch, newId); } catch {}
  }
  // Same reason as fork: a compact IS the same conversation, so it keeps its dials.
  if (sess.max_turns != null || sess.effort != null) {
    try { db.prepare(`UPDATE sessions SET max_turns=?, effort=? WHERE id=?`).run(sess.max_turns ?? null, sess.effort ?? null, newId); } catch {}
  }

  // Insert the compact summary as the first user message so Claude gets context
  const contextMsg = `# 📋 Context from previous session\n\nThis is a continuation of a previous chat session. Here is the compact summary:\n\n${summaryText.trim()}`;
  stmts.addMsg.run(newId, 'user', 'text', contextMsg, null, null, null, null);

  log.info('session compacted', { originalId: sid, newId, msgCount: msgs.length, summaryLen: summaryText.length });
  res.json({ id: newId, title: compactTitle, originalId: sid });
});

app.get('/api/sessions/:id/tasks-count', (req,res) => { res.json(stmts.countTasksBySession.get(req.params.id)); });

/** Would deleting this session's worktree discard work? The one gate every delete
 *  door asks before teardownSessions().
 *
 *  `failSafe` is what an unreadable tree means. A user-confirmed delete reads it as
 *  "nothing to lose" (the tree is usually already gone, and the user can retry with
 *  force); unattended expiry reads it as "keep it" — nobody is there to retry, and a
 *  stale row costs nothing while a deleted tree cannot be brought back. */
function sessionHasUnmergedWork(row, { failSafe = false } = {}) {
  if (!row?.git_root || !row?.workdir) return false;
  try {
    return WM.hasUnmergedWork({ worktreeDir: row.workdir, projectDir: row.git_root, defaultBranch: WM.getDefaultBranch(row.git_root), branch: row.git_branch });
  } catch { return failSafe; }
}

/** Delete sessions and everything that hangs off them — the ONE teardown.
 *
 *  Three doors delete sessions: DELETE /api/sessions/:id, bulk delete and expiry
 *  (cleanOldSessions). Each used to carry its own copy, and the copies had drifted:
 *  the single delete never killed the terminal pane, and expiry did nothing but
 *  `DELETE FROM sessions` — every expired session's git worktree stayed on disk with
 *  no row left to own it, and its queued_messages (no FK) came back at boot.
 *
 *  Callers decide WHETHER a session may go (the unmerged-work guard, what is still
 *  running); this decides only what deleting one means. The one real difference is a
 *  policy, so it is a parameter: a user-confirmed delete removes the chat's one-off
 *  tasks (the UI asks with /tasks-count first), while expiry is unattended and must
 *  not empty Kanban columns because a chat went quiet — its tasks keep their cards and
 *  the FK sets session_id to NULL.
 *
 *  Worktree removal runs AFTER the row cascade: read before it, the in-use count still
 *  sees the task rows this delete is about to remove and keeps a tree nobody owns a
 *  moment later. The whole batch is excluded from that count, not one row at a time —
 *  delete an origin and its compact together and each would otherwise keep the other's
 *  tree alive, then both vanish. A tree is removed ONCE however many holders it had.
 *  Never a bare rm -rf: always through git, so .git/worktrees/<name> never goes stale.
 *  @param {object[]} rows  session rows (stmts.getSession shape)
 *  @param {{deleteTasks: boolean}} opts
 */
function teardownSessions(rows, { deleteTasks }) {
  const ids = rows.map(r => r.id);
  if (ids.length === 0) return;
  for (const id of ids) {
    const active = activeTasks.get(id);
    if (active) {
      try { active.abortController.abort(); } catch {}
      if (active.cleanupTimer) clearTimeout(active.cleanupTimer);
      activeTasks.delete(id);
    }
    chatBuffers.delete(id);
  }
  // Archive dashboard stats before deletion (ON DELETE CASCADE removes messages)
  archiveSessionStats(ids);
  for (const id of ids) {
    try { killInteractiveTmux(id); } catch {}
    // Terminal sessions live under their own tmux prefix and need their own cleanup,
    // plus the scrollback file the reaper may have left behind.
    try { termBridge.killSession(tmuxNameFor(id)); } catch {}
    try { fs.unlinkSync(path.join(os.tmpdir(), `ccsterm-sb-${id}.txt`)); } catch {}
  }
  db.transaction(() => {
    for (const id of ids) {
      if (deleteTasks) {
        // Unlink recurring tasks from session (preserve the schedule), delete the rest
        db.prepare(`UPDATE tasks SET session_id=NULL WHERE session_id=? AND recurrence IS NOT NULL`).run(id);
        stmts.deleteTasksBySession.run(id);
      }
      stmts.deleteSession.run(id);
      // queued_messages has no FK to sessions, so the cascade never reaches it.
      try { stmts.delQueuedBySession.run(id); } catch {}
      // chat_resumes has no FK to sessions either (#196).
      try { chatResumeStmts.del.run(id); } catch {}
    }
  })();
  for (const id of ids) sessionQueues.delete(id);
  const batch = new Set(ids);
  const done = new Set();
  for (const s of rows) {
    if (!s.git_root || !s.workdir || done.has(s.workdir)) continue;
    if (_worktreeStillInUseExcluding(s.workdir, batch)) {
      log.info('worktree kept — still in use by another unit', { sid: s.id, workdir: s.workdir });
      continue;
    }
    done.add(s.workdir);
    try { WM.removeWorktree({ projectDir: s.git_root, worktreeDir: s.workdir, branch: s.git_branch, force: true }); }
    catch (e) { log.warn('removeWorktree failed on session delete', { sid: s.id, err: e.message }); }
  }
}

app.delete('/api/sessions/:id', (req,res) => {
  const sid = req.params.id;
  const sessRow = stmts.getSession.get(sid);
  // Deleting a session whose worktree still has unmerged commits or uncommitted
  // changes silently discards real work — same guard as archiving in the design
  // (there is no separate archive state in this app; delete is the one action).
  // ?force=1 / body.force bypasses it, same convention as other confirm-to-proceed actions.
  const force = req.query.force === '1' || req.body?.force === true;
  if (sessRow && !force && sessionHasUnmergedWork(sessRow)) {
    return res.status(409).json({ error: 'session has unmerged or uncommitted changes', code: 'UNMERGED_WORK' });
  }
  if (sessRow) teardownSessions([sessRow], { deleteTasks: true });
  res.json({ok:true});
});
app.post('/api/sessions/bulk-delete', (req,res) => {
  // Array.isArray alone is not enough: better-sqlite3 treats a plain object bound as a
  // parameter as a NAMED-parameter set and throws "Unknown named parameter" — a 500.
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).filter(x => typeof x === 'string' && x);
  if (ids.length === 0) return res.status(400).json({ error: 'no ids' });
  const sessRows = ids.map(id => stmts.getSession.get(id)).filter(Boolean);
  const force = req.body?.force === true;
  if (!force) {
    const blocked = sessRows.filter(s => sessionHasUnmergedWork(s)).map(s => s.id);
    if (blocked.length > 0) return res.status(409).json({ error: 'some sessions have unmerged or uncommitted changes', code: 'UNMERGED_WORK', blocked });
  }
  teardownSessions(sessRows, { deleteTasks: true });
  res.json({ ok: true, deleted: ids.length });
});
app.get('/api/sessions/:id/git-status', (req, res) => {
  const session = stmts.getSession.get(req.params.id);
  if (!session) return res.status(404).json({ error: 'not found' });
  res.json({ status: getUnitGitStatus(session) });
});
// The merge review (release 9.0.0, track R): what the branch changes against the default branch, and whether
// merging it would conflict. Read-only. The directory, the branch and the base come from the session's own row —
// never from the request, so there is no path or ref for a caller to choose. A review the page cannot trust is
// not sent: a failed read is an error, and a conflict check that could not run says `unknown`, never `clean`.
app.get('/api/sessions/:id/git-review', (req, res) => {
  const session = stmts.getSession.get(req.params.id);
  if (!session) return res.status(404).json({ error: 'not found' });
  if (!session.git_root || !session.workdir || !session.git_branch) return res.status(400).json({ error: 'session is not worktree-isolated' });
  try {
    const defaultBranch = WM.getDefaultBranch(session.git_root);
    const diff = WM.reviewDiff({ projectDir: session.git_root, defaultBranch, branch: session.git_branch });
    const check = WM.mergeCheck({ projectDir: session.git_root, defaultBranch, branch: session.git_branch });
    res.json({ branch: session.git_branch, base: defaultBranch, ...diff, check, status: getUnitGitStatus(session) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post('/api/sessions/:id/git-commit', (req, res) => {
  const session = stmts.getSession.get(req.params.id);
  if (!session) return res.status(404).json({ error: 'not found' });
  if (!session.git_root || !session.workdir) return res.status(400).json({ error: 'session is not worktree-isolated' });
  const message = typeof req.body?.message === 'string' && req.body.message.trim() ? req.body.message.trim() : 'Manual commit (Claude Code Studio)';
  try {
    const result = WM.commitAll({ worktreeDir: session.workdir, message });
    res.json({ ...result, status: getUnitGitStatus(session) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post('/api/sessions/:id/git-merge', async (req, res) => {
  const session = stmts.getSession.get(req.params.id);
  if (!session) return res.status(404).json({ error: 'not found' });
  if (!session.git_root || !session.workdir || !session.git_branch) return res.status(400).json({ error: 'session is not worktree-isolated' });
  try {
    const defaultBranch = WM.getDefaultBranch(session.git_root);
    const result = await WM.mergeBranch({ projectDir: session.git_root, defaultBranch, branch: session.git_branch });
    stmts.setSessionGitConflict.run(result.ok ? 0 : 1, session.id);
    res.json({ ...result, status: getUnitGitStatus(stmts.getSession.get(session.id)) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.post('/api/sessions/:id/open-terminal', (req, res) => {
  const session = stmts.getSession.get(req.params.id);
  const _cleanSid = sanitizeSessionId(session?.claude_session_id);
  if (!_cleanSid) return res.status(400).json({ error: 'No Claude session ID' });
  const safeSid = _cleanSid.replace(/[^a-zA-Z0-9-]/g, '');
  if (!safeSid) return res.status(400).json({ error: 'Invalid session ID' });
  // Baseline the catch-up cursor on first terminal open (only when never set) so the
  // next "⤵ Дочитати" captures exactly this terminal session's work — first click, no
  // throwaway baseline. An existing cursor is left untouched (don't drop prior progress).
  if (session.transcript_offset == null) {
    try { const _tsz = transcriptSize(_cleanSid); db.prepare(`UPDATE sessions SET transcript_offset=? WHERE id=?`).run(_tsz == null ? 0 : _tsz, req.params.id); } catch {}
  }
  const workdir = session.workdir || WORKDIR;
  if (/[&|;<>%^\r\n`]/.test(workdir) || workdir.includes('$(')) {
    return res.status(400).json({ error: 'Invalid directory path: contains unsafe characters' });
  }
  const platform = process.platform;
  let fullCmd, ok = false;
  try {
    if (platform === 'win32') {
      fullCmd = `cd /d "${workdir}" && set CLAUDECODE= && claude --resume ${safeSid}`;
      // Empty title "" required: without it cmd.exe treats first quoted arg as window title.
      // The quotes around the workdir are passed through UNESCAPED on purpose: `\` is not
      // an escape character for cmd, it only counts quotes. `\"` made the inner `cmd /k`
      // hand `cd` the literal path `\C:\proj\` (invalid) → cd failed → `&&` short-circuited
      // and the window opened without claude. Left as-is the quotes stay balanced: the
      // `&&` sits inside a quoted region for the OUTER cmd (so it is not split there) and
      // outside one for the inner `cmd /k` (so it chains, as intended). workdir is already
      // rejected above if it contains & | ; < > % ^ ` or a newline, and Windows forbids `"`
      // in a path, so there is nothing left for the replace to escape.
      execSync(`start "" cmd /k "${fullCmd}"`, { shell: true });
      ok = true;
    } else if (platform === 'darwin') {
      const safeWorkdir = workdir.replace(/'/g, "'\\''");
      fullCmd = `cd '${safeWorkdir}' && unset CLAUDECODE; claude --resume ${safeSid}`;
      // do script BEFORE activate: on a cold Terminal launch, activate-first opens an
      // empty default window and then do script opens a SECOND one. Running do script
      // first makes it reuse the window Terminal auto-opens on launch (single window).
      execSync(`osascript -e 'tell application "Terminal" to do script "${fullCmd.replace(/"/g, '\\"')}"' -e 'tell application "Terminal" to activate'`);
      ok = true;
    } else {
      // Linux: try common terminal emulators using spawn+detach (non-blocking)
      // execSync would kill xterm after the timeout; spawnProc+unref lets it live.
      const safeWorkdir = workdir.replace(/'/g, "'\\''");
      fullCmd = `cd '${safeWorkdir}' && unset CLAUDECODE; claude --resume ${safeSid}`;
      if (!isHeadless()) {
        const termCandidates = [
          ['gnome-terminal', ['--', 'bash', '-c', `${fullCmd}; exec bash`]],
          ['xterm',          ['-e', 'bash', '-c', `${fullCmd}; exec bash`]],
          ['konsole',        ['-e', 'bash', '-c', fullCmd]],
        ];
        for (const [cmd, args] of termCandidates) {
          if (!hasCommand(cmd)) continue;
          try {
            const p = spawnProc(cmd, args, { detached: true, stdio: 'ignore' });
            p.on('error', () => {});
            p.unref();
            ok = true; break;
          } catch {}
        }
      }
    }
  } catch {}
  res.json({ ok, command: fullCmd });
});

// Catch up: pull conversation that happened directly in an opened
// `claude --resume <cid>` terminal (the "⚡ Claude Code" button) into the web chat.
// Reads <cid>.jsonl bytes appended since the stored cursor, persists them as
// messages, and advances the cursor. Pull-on-demand — no live watcher.
app.post('/api/sessions/:id/catch-up', (req, res) => {
  const r = catchUpSession(req.params.id);
  res.status(r.status).json(r.body);
});

// The endpoint's body, shared with the automatic catch-up below. Synchronous from the
// liveness check to the cursor update, so a web turn cannot start in between.
function catchUpSession(id) {
  const session = stmts.getSession.get(id);
  if (!session) return { status: 404, body: { error: 'Session not found' } };
  const cid = sanitizeSessionId(session.claude_session_id);
  if (!cid) return { status: 400, body: { error: 'No Claude session ID' } };
  // Don't race a live web turn — its own post-turn cursor sync would fight ours.
  if (isSessionLive(id)) {
    return { status: 409, body: { error: 'Session is busy — wait for the current reply to finish.' } };
  }
  // First catch-up ever (cursor never set): baseline at the current EOF and import
  // nothing, so prior history already in SQLite is never re-imported as duplicates.
  if (session.transcript_offset == null) {
    const sz = transcriptSize(cid);
    try { db.prepare(`UPDATE sessions SET transcript_offset=? WHERE id=?`).run(sz == null ? 0 : sz, id); } catch {}
    return { status: 200, body: { ok: true, count: 0, baseline: true } };
  }
  const r = catchUpFromTranscript({ cid, startOffset: Number(session.transcript_offset) || 0 });
  if (!r.found) return { status: 200, body: { ok: true, count: 0, note: 'no transcript on this host' } };
  // Persist with each message's REAL transcript timestamp as created_at (not
  // datetime('now')): caught-up turns slot into history at the time they actually
  // happened, and multi-turn imports keep correct order — datetime('now') has 1s
  // resolution, so same-second ties would let the getMsgsLite "thinking-first"
  // tiebreaker reorder across turns. Monotonic fallback covers a missing/bad ts.
  const insertAt = db.prepare(`INSERT INTO messages (session_id,role,type,content,tool_name,agent_id,reply_to_id,attachments,created_at) VALUES (?,?,?,?,?,?,?,?,?)`);
  const _tsBase = Date.now();
  const toSqliteTs = (iso, i) => {
    let d = iso ? new Date(iso) : null;
    if (!d || isNaN(d.getTime())) d = new Date(_tsBase + i);
    return d.toISOString().replace('T', ' ').replace('Z', '');
  };
  try {
    const persist = db.transaction((events, offset) => {
      events.forEach((e, i) => {
        insertAt.run(id, e.role, e.type, e.content, e.tool_name || null, null, null, null, toSqliteTs(e.ts, i));
      });
      db.prepare(`UPDATE sessions SET transcript_offset=?, updated_at=datetime('now') WHERE id=?`).run(offset, id);
    });
    persist(r.events, r.offset);
  } catch (e) {
    log.error('catch-up persist failed', { sessionId: id, err: e.message });
    return { status: 500, body: { error: 'Failed to persist caught-up messages' } };
  }
  return { status: 200, body: { ok: true, count: r.events.length } };
}

// An idle subscription pane can answer on its own: a background agent or shell that
// finishes after the turn ended makes the CLI start a NEW turn (`<task-notification>`),
// and anything typed in the live pane is a turn too. No web turn is reading the
// transcript then, so the pane showed an answer the chat never got until someone
// pressed Catch up. Pull it in automatically while no web turn runs, and tell the open
// pages to reload. Only sessions whose cursor is already set: a NULL cursor is the
// baseline case, which imports nothing.
// Every engine turn the server itself read must move the cursor past it, or the
// automatic catch-up imports that turn a second time. Only a cursor that is already
// set is moved; a NULL one stays the baseline case.
function syncTranscriptCursor(sessionId, cid) {
  try {
    const sz = transcriptSize(cid);
    if (sz != null) db.prepare(`UPDATE sessions SET transcript_offset=? WHERE id=? AND transcript_offset IS NOT NULL`).run(sz, sessionId);
  } catch {}
}

// #196 — the scheduled quota resume, for the UI: what is pending, and how to cancel it.
// A typed message cancels it too (processChat drops the row); this is the explicit path.
app.get('/api/sessions/:id/chat-resume', (req, res) => {
  try {
    const row = chatResumeStmts.get.get(req.params.id);
    res.json(row
      ? { scheduled: true, resumeAt: row.resume_at, reason: row.reason, prompt: row.prompt }
      : { scheduled: false });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/sessions/:id/chat-resume', (req, res) => {
  const info = chatResumeStmts.del.run(req.params.id);
  res.json({ ok: true, cancelled: info.changes });
});

const AUTO_CATCH_UP_MS = Number(process.env.CCS_AUTO_CATCH_UP_MS) > 0 ? Number(process.env.CCS_AUTO_CATCH_UP_MS) : 10000; // env: a test hook
function autoCatchUpEngineSessions() {
  for (const name of listEngineSessions()) {
    const id = engineSessionId(name);
    if (!id || isSessionLive(id)) continue;
    const session = stmts.getSession.get(id);
    const cid = session && sanitizeSessionId(session.claude_session_id);
    if (!cid || session.transcript_offset == null) continue;
    const size = transcriptSize(cid);
    if (size == null || size <= Number(session.transcript_offset)) continue;
    const r = catchUpSession(id);
    if (r.status === 200 && r.body.count > 0) {
      log.info('engine auto catch-up', { sessionId: id, count: r.body.count });
      broadcastToSession(id, { type: 'caught_up', sessionId: id, tabId: id, count: r.body.count });
    }
  }
}
setInterval(() => { try { autoCatchUpEngineSessions(); } catch (e) { log.warn('engine auto catch-up failed', { err: e.message }); } }, AUTO_CATCH_UP_MS).unref();

// Paginated messages — GET /api/sessions/:id/messages?limit=50&offset=0
app.get('/api/sessions/:id/messages', (req, res) => {
  const session = stmts.getSession.get(req.params.id);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  const MAX_LIMIT = 200;
  const DEFAULT_LIMIT = 50;

  const rawLimit  = parseInt(req.query.limit,  10);
  const rawOffset = parseInt(req.query.offset, 10);

  const limit  = Number.isFinite(rawLimit)  && rawLimit  > 0 ? Math.min(rawLimit, MAX_LIMIT) : DEFAULT_LIMIT;
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

  const { total } = stmts.countMsgs.get(req.params.id);
  const messages  = stmts.getMsgsPaginated.all(req.params.id, limit, offset);

  res.json({
    messages,
    total,
    limit,
    offset,
    hasMore: offset + messages.length < total,
  });
});

// Config
app.get('/api/config', (_,res) => {
  _mergedConfigCache = null; // always fresh for the config UI — disk may have changed externally
  const c = loadMergedConfig();
  res.json(c);
});
app.post('/api/mcp/add', (req,res) => {
  const{id,label,description,type,command,args,env,url,headers}=req.body;
  // Validate id server-side (same rule as /api/mcp/import) — it lands unescaped
  // in inline onclick handlers in the MCP list, so reject anything but a safe
  // identifier to prevent stored JS injection (audit MEDIUM).
  if(!id||!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return res.status(400).json({error:'invalid_id'});
  const c=loadConfig();
  const entry={label:label||id,description:description||'',enabled:true,custom:true};
  if(type==='sse'||type==='http'){
    entry.type=type; entry.url=url||''; entry.headers=headers||{}; entry.env=env||{};
  } else {
    entry.command=command; entry.args=args||[]; entry.env=env||{};
  }
  c.mcpServers[id]=entry; saveConfig(c); res.json({ok:true});
});
app.put('/api/mcp/:id', (req,res) => {
  const c=loadConfig(); const id=req.params.id;
  const{env,headers,url,args,label,description,type,command}=req.body;
  if(!c.mcpServers[id]){
    const merged=loadMergedConfig();
    if(!merged.mcpServers[id]) return res.status(404).json({error:'Not found'});
    c.mcpServers[id]={...merged.mcpServers[id]};
  }
  if(label!==undefined) c.mcpServers[id].label=label;
  if(description!==undefined) c.mcpServers[id].description=description;
  if(type!==undefined) c.mcpServers[id].type=type;
  if(command!==undefined) c.mcpServers[id].command=command;
  if(env !== undefined) c.mcpServers[id].env=env;
  if(headers!==undefined) c.mcpServers[id].headers=headers;
  if(url!==undefined) c.mcpServers[id].url=url;
  if(args!==undefined) c.mcpServers[id].args=args;
  saveConfig(c); res.json({ok:true});
});
app.delete('/api/mcp/:id', (req,res) => { const c=loadConfig(); if(c.mcpServers[req.params.id]?.custom){delete c.mcpServers[req.params.id]; saveConfig(c)} res.json({ok:true}); });

app.post('/api/mcp/import', (req, res) => {
  const { servers, replace } = req.body;
  if (!servers || typeof servers !== 'object') return res.status(400).json({ error: 'Invalid servers object' });
  const c = loadConfig();
  if (!c.mcpServers) c.mcpServers = {};
  if (replace) {
    for (const id of Object.keys(c.mcpServers)) {
      if (c.mcpServers[id]?.custom) delete c.mcpServers[id];
    }
  }
  const ID_VALID = /^[a-zA-Z0-9_-]{1,64}$/;
  let imported = 0;
  for (const [id, m] of Object.entries(servers)) {
    if (!id || !ID_VALID.test(id) || typeof m !== 'object') continue;
    const entry = { label: m.label || id, description: m.description || '', enabled: true, custom: true };
    if (m.type === 'sse' || m.type === 'http' || m.url) {
      entry.type = m.type || 'http'; entry.url = m.url || ''; entry.headers = m.headers || {}; entry.env = m.env || {};
    } else {
      entry.command = m.command || ''; entry.args = m.args || []; entry.env = m.env || {};
    }
    c.mcpServers[id] = entry;
    imported++;
  }
  saveConfig(c);
  res.json({ ok: true, imported });
});

app.get('/api/mcp/export', (req, res) => {
  const c = loadMergedConfig();
  const mcpServers = {};
  for (const [id, m] of Object.entries(c.mcpServers || {})) {
    const entry = {};
    if (m.label && m.label !== id) entry.label = m.label;
    if (m.description) entry.description = m.description;
    if (m.type === 'sse' || m.type === 'http' || m.url) {
      entry.type = m.type || 'http'; entry.url = m.url || '';
      if (m.headers && Object.keys(m.headers).length) entry.headers = m.headers;
      if (m.env && Object.keys(m.env).length) entry.env = m.env;
    } else {
      entry.command = m.command || ''; entry.args = m.args || [];
      if (m.env && Object.keys(m.env).length) entry.env = m.env;
    }
    mcpServers[id] = entry;
  }
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', 'attachment; filename="mcp-config.json"');
  res.json({ mcpServers });
});

// Skills are Markdown. Without limits multer streams an arbitrary body to /tmp and
// only then hands it over — a single request can fill the disk.
const upload = multer({
  dest: path.join(os.tmpdir(), 'skills-upload'),
  limits: { fileSize: 2 * 1024 * 1024, files: 1, fields: 10 },
});
app.post('/api/skills/upload', upload.single('file'), (req,res) => {
  if(!req.file) return res.status(400).json({error:'No file'});
  // `-F name=a -F name=b` makes req.body.name an ARRAY. The unlink also has to be in a
  // finally: anything thrown after this point left multer's temp file in /tmp forever.
  try {
    const name = qstr(req.body.name) || path.parse(req.file.originalname).name;
    const id = name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'');
    if (!id) return res.status(400).json({ error: 'invalid skill name' });
    const destFile=`skills/${id}.md`; fs.mkdirSync(SKILLS_DIR,{recursive:true});
    fs.copyFileSync(req.file.path, path.join(APP_DIR,destFile));
    const c=loadConfig();
    c.skills[id]={label:qstr(req.body.label)||`📄 ${name}`,description:qstr(req.body.description)||'Custom',file:destFile,custom:true};
    saveConfig(c); res.json({ok:true,id});
  } catch (e) {
    log.warn('skill upload failed', { msg: e?.message });
    res.status(500).json({ error: 'internal_error' });
  } finally {
    try { fs.unlinkSync(req.file.path); } catch {}
  }
});
app.delete('/api/skills/:id', (req,res) => { const c=loadConfig(); const s=c.skills[req.params.id]; if(s?.custom){try{fs.unlinkSync(path.join(APP_DIR,s.file))}catch{} delete c.skills[req.params.id]; saveConfig(c)} res.json({ok:true}); });
// Raw skill text for client-side actions that need it outside the chat system prompt
// (e.g. pasting a skill into a terminal tab) — reuses the same cached read as buildSystemPrompt.
app.get('/api/skills/:id/content', (req, res) => {
  const s = loadConfig().skills[req.params.id];
  if (!s) return res.status(404).json({ error: 'skill not found' });
  res.json({ content: getSkillContent(resolveSkillFile(s.file)) });
});

// ============================================
// SLASH COMMANDS CRUD
// ============================================
app.post('/api/commands', (req, res) => {
  const { name, text } = req.body;
  // Truthiness is not a type check — `[]` is truthy and `1` reaches .startsWith().
  if (typeof name !== 'string' || typeof text !== 'string' || !name || !text) {
    return res.status(400).json({ error: 'name and text required' });
  }
  const c = loadConfig();
  if (!c.slashCommands) c.slashCommands = [];
  const id = Date.now().toString();
  const safeName = name.startsWith('/') ? name : '/' + name;
  c.slashCommands.push({ id, name: safeName, text });
  saveConfig(c);
  res.json({ ok: true, id });
});

app.put('/api/commands/:id', (req, res) => {
  const { name, text } = req.body;
  // Truthiness is not a type check — `[]` is truthy and `1` reaches .startsWith().
  if (typeof name !== 'string' || typeof text !== 'string' || !name || !text) {
    return res.status(400).json({ error: 'name and text required' });
  }
  const c = loadConfig();
  if (!c.slashCommands) c.slashCommands = [];
  const cmd = c.slashCommands.find(cmd => cmd.id === req.params.id);
  if (!cmd) return res.status(404).json({ error: 'Not found' });
  cmd.name = name.startsWith('/') ? name : '/' + name;
  cmd.text = text;
  saveConfig(c);
  res.json({ ok: true });
});

app.delete('/api/commands/:id', (req, res) => {
  const c = loadConfig();
  if (!c.slashCommands) c.slashCommands = [];
  c.slashCommands = c.slashCommands.filter(cmd => cmd.id !== req.params.id);
  saveConfig(c);
  res.json({ ok: true });
});

// ============================================
// FILE UPLOAD  (images / text / PDF)
// ============================================
const ALLOWED_MIME_RE  = /^(image\/|text\/|application\/pdf$)/;
const UPLOAD_MAX_AGE   = 60 * 60 * 1000;          // 1 h — files older than this are deleted
const UPLOAD_MAX_SIZE  = 20 * 1024 * 1024;         // 20 MB per file

const fileUploadStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename:    (_req, file,  cb) => {
    const id  = genId();
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, id + ext);
  },
});

const fileUpload = multer({
  storage:    fileUploadStorage,
  limits:     { fileSize: UPLOAD_MAX_SIZE },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_MIME_RE.test(file.mimetype)) return cb(null, true);
    cb(Object.assign(new Error(`Unsupported MIME type: ${file.mimetype}`), { status: 415 }));
  },
});

/** Delete uploads older than UPLOAD_MAX_AGE */
function cleanOldUploads() {
  try {
    const cutoff = Date.now() - UPLOAD_MAX_AGE;
    for (const name of fs.readdirSync(UPLOADS_DIR)) {
      const fp = path.join(UPLOADS_DIR, name);
      try { if (fs.statSync(fp).mtimeMs < cutoff) fs.unlinkSync(fp); } catch {}
    }
  } catch {}
}
cleanOldUploads();                             // run once on startup
setInterval(cleanOldUploads, 30 * 60 * 1000); // then every 30 min

// Database maintenance: sessions cleanup + WAL checkpoint
runDatabaseMaintenance();                                            // run once on startup
setInterval(runDatabaseMaintenance, CLEANUP_INTERVAL_HOURS * 60 * 60 * 1000); // every N hours

// Idle engine reaper (GitHub #141): opt-in via CCS_ENGINE_IDLE_KILL_MS. It runs from
// here because this is the one place that knows which chats are live — a pane whose
// turn is running (activeTasks / activeChatSessions / an in_progress Kanban task) is
// never touched. Unset, this returns null and nothing is scheduled.
startEngineIdleReaper({ isLive: isSessionLive, log });

app.post('/api/upload', fileUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file provided' });
  try {
    const data   = fs.readFileSync(req.file.path);
    const base64 = data.toString('base64');
    const id     = path.parse(req.file.filename).name;
    res.json({
      id,
      name:   req.file.originalname,
      type:   req.file.mimetype,
      size:   req.file.size,
      base64,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Multer MIME-filter errors → 415
app.use((err, _req, res, next) => {
  if (err?.status === 415) return res.status(415).json({ error: err.message });
  if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: `File too large (max ${UPLOAD_MAX_SIZE / 1024 / 1024} MB)` });
  // Malformed multipart, an unexpected field name, too many files: all client errors.
  // Untouched they fell through to the generic handler as 500s.
  if (err instanceof multer.MulterError) return res.status(400).json({ error: err.code });
  next(err);
});

// Config files editor
app.get('/api/config-files', (_,res) => {
  const files={};
  try{files['config.json']=fs.readFileSync(CONFIG_PATH,'utf-8')}catch{files['config.json']='{}'}
  try{files['CLAUDE.md']=fs.readFileSync(path.join(WORKDIR,'CLAUDE.md'),'utf-8')}catch{files['CLAUDE.md']=''}
  try{files['.claude/settings.json']=fs.readFileSync(path.join(os.homedir(),'.claude','settings.json'),'utf-8')}catch{files['.claude/settings.json']='{}'}
  try{files['.env']=fs.readFileSync(DOTENV_PATH,'utf-8')}catch{files['.env']=''}
  res.json(files);
});
app.put('/api/config-files', (req,res) => {
  const{filename,content}=req.body;
  const allowed={'config.json':CONFIG_PATH,'CLAUDE.md':path.join(WORKDIR,'CLAUDE.md'),'.claude/settings.json':path.join(os.homedir(),'.claude','settings.json'),'.env':DOTENV_PATH};
  const target=allowed[filename]; if(!target) return res.status(400).json({error:'Unknown'});
  try{
    const dir=path.dirname(target); if(!fs.existsSync(dir)) fs.mkdirSync(dir,{recursive:true});
    if(filename==='config.json'){
      // Validate + atomic write, then invalidate the merged-config / skill / prompt
      // caches — otherwise edits made through the UI don't reach chats until a
      // GET /api/config happens to force a fresh read.
      let parsed; try{ parsed=JSON.parse(content); }catch{ return res.status(400).json({error:'Invalid JSON'}); }
      saveConfig(parsed);
    } else {
      const tmp=target+'.tmp'; fs.writeFileSync(tmp,content,'utf-8'); fs.renameSync(tmp,target);
      // .env holds SESSION_SECRET / API keys. Without this the editor silently undoes
      // hardenSecretFilePermissions() — the rename lands a fresh 0644 inode every save.
      if (filename === '.env') { try { fs.chmodSync(target, 0o600); } catch {} }
    }
    res.json({ok:true});
  }
  catch(e){res.status(500).json({error:e.message})}
});

// ─── Resolved settings (form view of the config editor, issue #40) ───────────
// Answers "where does this value come from, and which source wins" for every
// setting the server actually reads. Behind auth like every other /api route
// (app.use(auth.authMiddleware) above). Secret values are masked inside
// config-resolve.resolveSetting() — they never reach this function.
function collectConfigSources(workdirParam) {
  let project = null;
  if (workdirParam && isPathAllowed(workdirParam)) {
    try { project = loadProjects().find(p => p.workdir === workdirParam) || null; } catch {}
  }
  // Only the fields the resolver needs — a project entry also carries an
  // encrypted SSH password, and none of it belongs in this response.
  const projectView = project ? { id: project.id, name: project.name, workdir: project.workdir } : null;
  let dotenv = {};
  try { dotenv = cfgResolve.parseDotenv(fs.readFileSync(DOTENV_PATH, 'utf-8')); } catch {}
  return {
    processEnv: _ENV_AT_BOOT,
    dotenv,
    globalConfig: readJsonIfExists(GLOBAL_CONFIG_PATH) || {},
    localConfig:  readJsonIfExists(CONFIG_PATH) || {},
    project: projectView,
    runtimeDefaults: { WORKDIR: path.join(APP_DIR, 'workspace'), APP_DIR: __dirname },
  };
}

app.get('/api/config/resolved', (req, res) => {
  const workdir = req.query.workdir ? String(req.query.workdir) : '';
  const sources = collectConfigSources(workdir);
  res.json({
    sections: cfgResolve.SECTIONS,
    settings: cfgResolve.resolveAll(sources),
    files: {
      dotenv:       { path: DOTENV_PATH,          exists: fs.existsSync(DOTENV_PATH) },
      configLocal:  { path: CONFIG_PATH,          exists: fs.existsSync(CONFIG_PATH) },
      configGlobal: { path: GLOBAL_CONFIG_PATH,   exists: fs.existsSync(GLOBAL_CONFIG_PATH) },
    },
    project: sources.project,
  });
});

app.put('/api/config/setting', (req, res) => {
  const { key, value } = req.body || {};
  const def = cfgResolve.getSetting(String(key || ''));
  if (!def) return res.status(400).json({ error: 'unknown_setting' });
  const c = cfgResolve.coerceValue(def, value);
  if (!c.ok) return res.status(400).json({ error: c.error });

  try {
    if (def.backing === 'config') {
      const conf = loadConfig();
      const parts = def.path.split('.');
      let cur = conf;
      for (const p of parts.slice(0, -1)) {
        if (!cur[p] || typeof cur[p] !== 'object') cur[p] = {};
        cur = cur[p];
      }
      cur[parts[parts.length - 1]] = c.value;
      saveConfig(conf);
      if (def.key === 'lang' && telegramBot) telegramBot.lang = c.value;
    } else if (def.backing === 'env') {
      let body = '';
      try { body = fs.readFileSync(DOTENV_PATH, 'utf-8'); } catch {}
      const next = cfgResolve.setDotenvValue(body, def.key, c.value);
      // .env holds API keys and the session secret — same 0600 as every other
      // secret-bearing write path in this file.
      const tmp = DOTENV_PATH + '.tmp';
      fs.writeFileSync(tmp, next, { mode: 0o600 });
      try { fs.chmodSync(tmp, 0o600); } catch {}
      fs.renameSync(tmp, DOTENV_PATH);
      try { fs.chmodSync(DOTENV_PATH, 0o600); } catch {}
    } else {
      return res.status(400).json({ error: 'read_only' });
    }
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }

  const resolved = cfgResolve.resolveSetting(def, collectConfigSources(''));
  res.json({ ok: true, restart: !!def.restart, setting: resolved });
});

// Reset one setting back to its built-in default by REMOVING it from the file
// the form owns, rather than writing the default in as an explicit value. The
// difference matters: an explicit value keeps winning after the default changes,
// and it keeps reading as "configured" in this very view.
app.delete('/api/config/setting', (req, res) => {
  // The key travels in the query string, not a body: a DELETE body is not
  // reliably parsed (express.json skips it here) and proxies may drop it.
  const key = String(req.query.key || '');
  const def = cfgResolve.getSetting(key);
  if (!def) return res.status(400).json({ error: 'unknown_setting' });
  const gate = cfgResolve.formWritable(def);
  if (!gate.ok) return res.status(400).json({ error: gate.error });

  try {
    if (def.backing === 'config') {
      const conf = loadConfig();
      cfgResolve.deletePath(conf, def.path);
      saveConfig(conf);
    } else if (def.backing === 'env') {
      let body = '';
      try { body = fs.readFileSync(DOTENV_PATH, 'utf-8'); } catch {}
      const tmp = DOTENV_PATH + '.tmp';
      fs.writeFileSync(tmp, cfgResolve.unsetDotenvValue(body, def.key), { mode: 0o600 });
      try { fs.chmodSync(tmp, 0o600); } catch {}
      fs.renameSync(tmp, DOTENV_PATH);
      try { fs.chmodSync(DOTENV_PATH, 0o600); } catch {}
    } else {
      return res.status(400).json({ error: 'read_only' });
    }
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }

  const resolved = cfgResolve.resolveSetting(def, collectConfigSources(''));
  res.json({ ok: true, restart: !!def.restart, setting: resolved });
});

// Instruction-file editor — global (~/.claude/) + local (WORKDIR or a project dir).
//
// AGENTS.md is a first-class alternative to CLAUDE.md here (issue #54). Before, the
// editor opened <dir>/CLAUDE.md unconditionally: a project that keeps its conventions
// in AGENTS.md saw an EMPTY editor, and saving it created a second, duplicate
// instructions file next to the real one. Precedence is CLAUDE.md → AGENTS.md, from
// agents-md.js, so the editor always shows the file the run actually uses.
// `localPath` / `globalPath` in the response name the file that was loaded — that is
// what the UI prints under the tab.
const CLAUDE_HOME_DIR = path.join(os.homedir(), '.claude');

app.get('/api/claude-md', (req,res) => {
  const qDir = qstr(req.query.dir);
  if (qDir && !isPathAllowed(qDir)) return res.status(403).json({ error: 'path not allowed' });
  const globalMd = agentsMd.resolveInstructionFile(CLAUDE_HOME_DIR);
  const localMd  = agentsMd.resolveInstructionFile(qDir ? path.resolve(qDir) : WORKDIR);
  const result = { global: '', local: '', globalPath: globalMd, localPath: localMd,
                   globalName: path.basename(globalMd), localName: path.basename(localMd) };
  try { result.global = fs.readFileSync(globalMd, 'utf-8'); } catch {}
  try { result.local  = fs.readFileSync(localMd, 'utf-8'); } catch {}
  res.json(result);
});

app.post('/api/claude-md', (req,res) => {
  const { type, content, dir, file } = req.body;
  if (!['global','local'].includes(type))
    return res.status(400).json({ error: 'type must be "global" or "local"' });
  // `file` is an optional pin from a client that already knows which of the two it
  // loaded. Whitelisted against the literal names — never joined from free text, or
  // this endpoint becomes an arbitrary-write primitive rooted at any allowed dir.
  if (file !== undefined && !agentsMd.INSTRUCTION_FILES.includes(file))
    return res.status(400).json({ error: `file must be one of: ${agentsMd.INSTRUCTION_FILES.join(', ')}` });
  if (type === 'local' && dir && !isPathAllowed(dir)) return res.status(403).json({ error: 'path not allowed' });
  const baseDir = type === 'global' ? CLAUDE_HOME_DIR : (dir ? path.resolve(dir) : WORKDIR);
  const target  = file ? path.join(baseDir, file) : agentsMd.resolveInstructionFile(baseDir);
  try {
    const d = path.dirname(target);
    if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(target, content ?? '', 'utf-8');
    res.json({ ok: true, path: target });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// Files browser
// Resolve the effective workspace for /api/files and /api/files/download.
// Priority: ?workdir= query param (must match a registered project) → global WORKDIR.
// Returns null if workdir is unknown, or { workdir, isRemote } object.
// Express's qs parser turns ?path=a&path=b into an ARRAY and ?path[a]=1 into an
// OBJECT. Both then reach path.resolve(), which throws TypeError before any of the
// traversal checks below run — a 500 on every file endpoint from a bare query string.
// Anything that is not a string is not a path.
function qstr(v) { return typeof v === 'string' ? v : ''; }

function resolveFilesWorkdir(reqWorkdir) {
  if (reqWorkdir) {
    const projects = loadProjects();
    const match = projects.find(p => path.resolve(p.workdir) === path.resolve(reqWorkdir));
    // _realish, not path.resolve: the containment check below compares against this
    // value, and comparing a resolved-but-not-realpathed root against a realpathed
    // target would deny every project that itself lives behind a symlink (/tmp on macOS).
    // A REMOTE workdir is a path on another machine and is returned VERBATIM. Running it
    // through path.resolve() applies the LOCAL platform's rules to a foreign path: on a
    // Windows host `path.resolve('/home/user/project')` prepends the current drive and
    // yields 'C:\\home\\user\\project', which then reached the remote shell as
    // `cd C:/home/user/project` (issue #53). Nothing local ever opens this path —
    // every /api/files endpoint refuses a remote project before touching the disk.
    // `project` rides along for the remote branch, which needs remoteHostId to know
    // WHICH host to ask. Local callers ignore it.
    if (match) return { workdir: match.isRemote ? match.workdir : _realish(match.workdir), isRemote: !!match.isRemote, project: match };
    return null; // not a registered project — deny
  }
  return { workdir: _realish(WORKDIR), isRemote: false, project: null };
}

// Containment for the /api/files family. Lexical startsWith() is not enough on its
// own: a symlink sitting inside the workdir (node_modules/x -> /etc, or one committed
// to a repo the user cloned) passes it while the read lands outside. Resolve first,
// compare second — the same rule isPathAllowed() already applies everywhere else.
// Returns null when the path escapes; the caller answers 403.
function resolveInsideWorkdir(workdirReal, rel) {
  const fp = _realish(path.resolve(workdirReal, rel));
  if (fp !== workdirReal && !fp.startsWith(workdirReal + path.sep)) return null;
  return fp;
}

// Remote half of /api/files (issue #57). Read-only: one SSH round trip that either
// lists a directory or returns a file, mirroring what the local branch does in one
// request. Download and raw serving stay refused — see the top of remote-files.js.
async function serveRemoteFiles(res, resolved, rel) {
  const proj = resolved.project;
  const host = remoteHostExecOpts(proj && proj.remoteHostId ? proj.remoteHostId : '');
  // The host can be deleted while a project still points at it. Saying so beats an
  // "exec failed" from a connection that was never attempted.
  if (!host) return res.status(400).json({ error: 'The SSH host for this project no longer exists' });

  const plan = remoteFiles.resolveRemotePath(resolved.workdir, rel);
  if (!plan.ok) return res.status(403).json({ error: plan.error });

  const nonce = 'CCS' + crypto.randomBytes(9).toString('hex');
  let r;
  try {
    r = await sshRunRemote({
      ...host.exec,
      command: remoteFiles.remoteBrowseScript(nonce, plan),
      // Headroom over the file cap for the control lines and a login banner. The
      // remote refuses an oversized file before `cat`, so this is not the real limit.
      maxBytes: remoteFiles.MAX_FILE_BYTES + 65536,
    });
  } catch (e) { return remoteExecFailure(res, e); }

  const out = remoteFiles.parseRemoteBrowse(r.stdout, nonce);
  if (out.status === 'ESCAPE') return res.status(403).json({ error: 'Denied' });
  if (out.status === 'NOENT')  return res.status(404).json({ error: 'Not found' });
  // A symlinked FILE is refused by the remote script rather than followed — see the
  // module header for why resolving one portably is not on the table.
  if (out.status === 'SYMLINK') return res.status(403).json({ error: 'Symlinked files are not previewable on remote projects' });
  if (out.status === 'BAD')    return res.status(502).json({ code: 'exec_failed', error: 'Unreadable response from the remote host' });

  if (out.status === 'TOOBIG') {
    return res.json({ type: 'file', name: path.posix.basename(plan.target), remote: true,
      content: '[File too large to preview (>2 MB)]', ext: path.posix.extname(plan.target).toLowerCase(), workdir: resolved.workdir });
  }

  if (out.status === 'DIR') {
    return res.json({
      type: 'dir', remote: true, truncated: !!out.truncated, workdir: resolved.workdir,
      // path.posix.join, never path.join: on a Windows host path.join would hand the
      // browser 'src\\index.js', and the next request would resolve it as ONE filename.
      items: out.items.map(it => ({ name: it.name, type: it.type, size: it.size, path: rel ? path.posix.join(rel, it.name) : it.name })),
    });
  }

  // A file. Binary detection is by content, not extension: the local branch can stat
  // and guess, this one already holds the bytes, and a NUL is the honest test.
  const ext = path.posix.extname(plan.target).toLowerCase();
  const content = out.raw.includes('\0') ? '[Binary]' : out.raw;
  return res.json({ type: 'file', remote: true, name: path.posix.basename(plan.target), content, ext, workdir: resolved.workdir });
}

app.get('/api/files', async (req,res) => {
  const dir=qstr(req.query.path);
  const resolved = resolveFilesWorkdir(qstr(req.query.workdir));
  if (!resolved) return res.status(403).json({error:'Workdir not in registered projects'});
  if (resolved.isRemote) return serveRemoteFiles(res, resolved, dir);
  const workdirReal = resolved.workdir;
  const fp=resolveInsideWorkdir(workdirReal,dir);
  if(!fp) return res.status(403).json({error:'Denied'});
  try{
    const stat=fs.statSync(fp);
    if(stat.isDirectory()){
      const items=fs.readdirSync(fp,{withFileTypes:true}).filter(d=>!d.name.startsWith('.'))
        .map(d=>({name:d.name,type:d.isDirectory()?'dir':'file',path:path.join(dir,d.name),size:d.isFile()?fs.statSync(path.join(fp,d.name)).size:null}));
      res.json({type:'dir',items,workdir:workdirReal});
    } else {
      const ext=path.extname(fp).toLowerCase();
      const te=['.js','.ts','.py','.html','.css','.json','.md','.txt','.yaml','.yml','.sh','.env','.toml','.sql','.jsx','.tsx','.pine','.cfg','.log','.mjs','.go','.rs','.rb','.php'];
      // Hard size cap regardless of extension: a multi-GB .log/.json would otherwise be
      // read fully into memory and ERR_STRING_TOO_LONG surfaces as a misleading 404.
      const MAX_PREVIEW = 2 * 1024 * 1024; // 2 MB
      const content = stat.size > MAX_PREVIEW ? '[File too large to preview (>2 MB)]'
        : (te.includes(ext)||stat.size<512*1024) ? fs.readFileSync(fp,'utf-8') : '[Binary]';
      res.json({type:'file',name:path.basename(fp),content,ext,workdir:workdirReal});
    }
  }catch{res.status(404).json({error:'Not found'})}
});

app.get('/api/files/download', (req,res) => {
  const fp_rel = qstr(req.query.path);
  const resolved = resolveFilesWorkdir(qstr(req.query.workdir));
  if (!resolved) return res.status(403).json({error:'Workdir not in registered projects'});
  if (resolved.isRemote) return res.status(400).json({error:'File download not available for remote projects'});
  const workdirReal = resolved.workdir;
  const fp = resolveInsideWorkdir(workdirReal, fp_rel);
  if (!fp) return res.status(403).json({error:'Denied'});
  try {
    const stat = fs.statSync(fp);
    if (stat.isDirectory()) return res.status(400).json({error:'Cannot download a directory'});
    const _dlFilename = path.basename(fp).replace(/[^\w.\-]/g, '_');
    res.setHeader('Content-Disposition', `attachment; filename="${_dlFilename}"`);
    res.setHeader('Content-Length', stat.size);
    fs.createReadStream(fp).pipe(res);
  } catch { res.status(404).json({error:'Not found'}); }
});

app.get('/api/files/raw', (req, res) => {
  const fp_rel = qstr(req.query.path);
  const resolved = resolveFilesWorkdir(qstr(req.query.workdir));
  if (!resolved) return res.status(403).json({error:'Workdir not in registered projects'});
  if (resolved.isRemote) return res.status(400).json({error:'Raw file access not available for remote projects'});
  const workdirReal = resolved.workdir;
  const fp = resolveInsideWorkdir(workdirReal, fp_rel);
  if (!fp) return res.status(403).json({error:'Denied'});
  try {
    const stat = fs.statSync(fp);
    if (stat.isDirectory()) return res.status(400).json({error:'Cannot serve directory'});
    const ext = path.extname(fp).toLowerCase();
    const mimeMap = {
      '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg',
      '.gif':'image/gif', '.webp':'image/webp', '.svg':'image/svg+xml',
      '.pdf':'application/pdf',
      '.mp4':'video/mp4', '.webm':'video/webm', '.ogg':'video/ogg',
    };
    const mime = mimeMap[ext] || 'application/octet-stream';
    res.setHeader('Content-Type', mime);
    // An .svg served inline is a document, not a picture: navigate to this URL and any
    // <script> inside it runs in THIS origin, with the session cookie. helmet's CSP is
    // off (the SPA is one file of inline scripts) and the global header carries
    // frame-ancestors alone, so nothing else stops it. `sandbox` puts the response in an
    // opaque origin — it still renders through <img>, the script no longer runs on direct
    // navigation. Scoped to SVG on purpose: nothing else in mimeMap can execute, and a
    // blanket sandbox would also land on the PDF this same endpoint feeds to an iframe.
    // frame-ancestors is repeated because setHeader REPLACES the global header set above.
    if (ext === '.svg') res.setHeader('Content-Security-Policy', "sandbox; frame-ancestors 'none'");
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Content-Disposition', 'inline');
    fs.createReadStream(fp).pipe(res);
  } catch { res.status(404).json({error:'Not found'}); }
});

// ─── Project file search (for @ mention) ────────────────────────────────────
const TEXT_EXTS = new Set(['.js','.ts','.jsx','.tsx','.mjs','.cjs','.py','.rb','.go','.rs','.php','.java','.kt','.swift','.cs','.cpp','.c','.h','.html','.css','.scss','.less','.json','.yaml','.yml','.toml','.ini','.cfg','.env','.md','.txt','.sh','.bash','.zsh','.sql','.graphql','.xml','.vue','.svelte','.lock','.log','.pine','.r','.jl']);
const SKIP_DIRS  = new Set(['node_modules','.git','.next','.nuxt','__pycache__','dist','build','.cache','vendor','venv','.venv','.svn','.hg']);
const MAX_FILE_SIZE = 512 * 1024; // 512 KB

function searchProjectFiles(rootDir, query, maxResults = 80) {
  const results = [];
  const qLow = (query || '').toLowerCase();
  function walk(dir, depth) {
    if (depth > 6 || results.length >= maxResults) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (results.length >= maxResults) break;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name), depth + 1);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (!TEXT_EXTS.has(ext)) continue;
        const relPath = path.relative(rootDir, path.join(dir, e.name));
        if (!qLow || relPath.toLowerCase().includes(qLow) || e.name.toLowerCase().includes(qLow)) {
          results.push({ name: e.name, relPath, absPath: path.join(dir, e.name) });
        }
      }
    }
  }
  walk(rootDir, 0);
  // Sort: exact name matches first, then by path length
  if (qLow) results.sort((a, b) => {
    const aName = a.name.toLowerCase().startsWith(qLow) ? 0 : 1;
    const bName = b.name.toLowerCase().startsWith(qLow) ? 0 : 1;
    return aName - bName || a.relPath.length - b.relPath.length;
  });
  return results;
}

app.get('/api/project-files', (req, res) => {
  const dir = qstr(req.query.dir), q = qstr(req.query.q);
  if (!dir) return res.status(400).json({ error: 'dir required' });
  const absDir = _realish(path.resolve(dir));
  // Security: dir must be one of the registered LOCAL project workdirs. A remote
  // project's workdir names a path on another machine — honouring it here would let
  // a project registered as remote:/etc read the LOCAL /etc. isPathAllowed() already
  // filters the same way (see its !p.isRemote), these two endpoints did not.
  // _realish on both sides: without it a symlink inside the project passes the
  // containment check lexically and searchProjectFiles() then walks wherever it points.
  const projects = loadProjects().filter(p => !p.isRemote);
  const allowed = projects.some(p => {
    const pd = _realish(p.workdir);
    return absDir === pd || absDir.startsWith(pd + path.sep);
  });
  if (!allowed) return res.status(403).json({ error: 'Dir not in any registered project' });
  if (!fs.existsSync(absDir)) return res.status(404).json({ error: 'Not found' });
  const files = searchProjectFiles(absDir, q || '');
  res.json({ files });
});

app.get('/api/project-files/read', (req, res) => {
  const filePath = qstr(req.query.path), dir = qstr(req.query.dir);
  if (!filePath || !dir) return res.status(400).json({ error: 'path and dir required' });
  const absFile = _realish(path.resolve(filePath));
  const absDir  = _realish(path.resolve(dir));
  // Security: file must be inside the project dir. Both sides go through _realish
  // first — a lexical startsWith() lets a symlink sitting in the project (node_modules
  // /x -> /etc, or one committed to a cloned repo) pass while the read lands outside.
  // This is the rule resolveInsideWorkdir() already applies to the /api/files family.
  if (!absFile.startsWith(absDir + path.sep) && absFile !== absDir) {
    return res.status(403).json({ error: 'Path outside project dir' });
  }
  // Local projects only — see the note on /api/project-files above.
  const projects = loadProjects().filter(p => !p.isRemote);
  const allowed = projects.some(p => {
    const pd = _realish(p.workdir);
    return absDir === pd || absDir.startsWith(pd + path.sep);
  });
  if (!allowed) return res.status(403).json({ error: 'Dir not in any registered project' });
  try {
    const stat = fs.statSync(absFile);
    if (stat.size > MAX_FILE_SIZE) return res.status(413).json({ error: 'File too large (max 512 KB)' });
    const content = fs.readFileSync(absFile, 'utf-8');
    res.json({ content, name: path.basename(absFile), path: absFile });
  } catch (e) { res.status(404).json({ error: 'Not found' }); }
});

// Projects CRUD
// The stored SSH password is used only server-side (claude-ssh.js). The UI edits
// credentials through /api/remote-hosts, which masks them as '***' — so this list
// has no reason to carry the secret at all, encrypted or not.
app.get('/api/projects', (_,res) => res.json(loadProjects().map(({ password, ...rest }) => rest)));

app.post('/api/projects', (req,res) => {
  const { name, workdir, gitInit, isRemote=false, remoteHostId='', remoteWorkdir='', sshKeyPath='', port=22 } = req.body;
  if (!name || !workdir) return res.status(400).json({ error:'name and workdir required' });
  try {
    const actions = [];
    if (isRemote) {
      // Remote project: workdir is the path on the remote server — don't create locally
      const hosts = loadRemoteHosts();
      const rh = hosts.find(h => h.id === remoteHostId);
      if (!rh) return res.status(400).json({ error:'Remote host not found. Add a host first.' });
      const projects = loadProjects();
      const existing = projects.find(p => p.workdir === workdir && p.remoteHostId === remoteHostId);
      if (existing) { existing.name = name; saveProjects(projects); return res.json({ ok:true, id:existing.id, actions, updated:true }); }
      const id = 'proj-' + genId();
      projects.push({ id, name, workdir, isRemote:true, remoteHostId, remoteHost: rh.host, sshKeyPath: rh.sshKeyPath||'', password: rh.password||'', port: rh.port||Number(port)||22, createdAt:new Date().toISOString() });
      saveProjects(projects);
      if (telegramBot) telegramBot.notifyProjectAdded(workdir, name).catch(() => {});
      return res.json({ ok:true, id, actions });
    }
    // Local project (existing behavior)
    // Checked here too, and not only in /api/project/init: a registered workdir
    // becomes an allowed root for isPathAllowed, so an unchecked create would let
    // one request widen the allowlist to anywhere and disable every other check.
    if (!isPathAllowed(workdir)) return res.status(403).json({ error: 'path not allowed' });
    if (!fs.existsSync(workdir)) fs.mkdirSync(workdir, { recursive:true });
    if (gitInit && !fs.existsSync(path.join(workdir,'.git'))) {
      try { execSync('git init', { cwd:workdir, stdio:'pipe' }); actions.push('git init'); }
      catch(e) { return res.json({ ok:true, id:null, actions, gitError:(e.stderr?.toString()||e.message).trim() }); }
    }
    const { id, updated } = registerLocalProject(name, workdir);
    res.json({ ok:true, id, actions, ...(updated ? { updated:true } : {}) });
  } catch(e) { res.status(500).json({ error:e.message }); }
});

// Register (or rename) a LOCAL project row. Shared by the plain create above and
// the clone below so the two cannot disagree about what a project record is.
function registerLocalProject(name, workdir) {
  const projects = loadProjects();
  const existing = projects.find(p => p.workdir === workdir);
  if (existing) { existing.name = name; saveProjects(projects); return { id: existing.id, updated: true }; }
  const id = 'proj-' + genId();
  projects.push({ id, name, workdir, createdAt: new Date().toISOString() });
  saveProjects(projects);
  if (telegramBot) telegramBot.notifyProjectAdded(workdir, name).catch(() => {});
  return { id, updated: false };
}

// ─── Add project from a Git URL (issue #94) ──────────────────────────────────
// Clones <url> into <parentDir>/<dirName || repo name> and registers it as a local
// project. The parent is a directory the user browsed to in the same modal, so it
// goes through the same isPathAllowed() gate as a plain create — a registered
// workdir widens that allowlist, which is why the check cannot be skipped here.
// Validation of the URL, the branch and the directory name lives in git-clone.js.
// Local projects only: a clone on a remote host would need to run over SSH, and
// the remote project flow already takes an existing path.
const GIT_CLONE_TIMEOUT_MS = parseInt(process.env.CCS_GIT_CLONE_TIMEOUT_MS || '600000', 10) || 600000;
// A clone holds its request open for as long as it runs, writes into the filesystem
// and costs a network fetch. Two at a time is generous for a tool one person drives;
// without a cap, a page that fires the button in a loop fills the disk.
const MAX_CONCURRENT_CLONES = 2;
let clonesInFlight = 0;
app.post('/api/projects/clone', (req, res) => {
  const { url, branch = '', parentDir, name = '', dirName = '', shallow = false } = req.body || {};
  const parsed = gitClone.parseCloneUrl(url);
  if (!parsed) return res.status(400).json({ error: 'unsupported git url (http(s), ssh, git or user@host:path)' });
  if (branch && !gitClone.isValidBranch(branch)) return res.status(400).json({ error: 'invalid branch name' });
  if (dirName && !gitClone.isValidDirName(dirName)) return res.status(400).json({ error: 'invalid directory name' });
  if (!parentDir || typeof parentDir !== 'string') return res.status(400).json({ error: 'parentDir required' });
  if (!isPathAllowed(parentDir)) return res.status(403).json({ error: 'path not allowed' });
  // The parent is resolved to its PHYSICAL path and re-checked: isPathAllowed() reads
  // a string, so a symlink inside an allowed root otherwise points the clone anywhere
  // on disk. Same rule the remote browser's layer 2 applies with `pwd -P`.
  let parent;
  try { parent = fs.realpathSync(path.resolve(parentDir)); } catch { return res.status(400).json({ error: 'parent directory does not exist' }); }
  if (!isPathAllowed(parent)) return res.status(403).json({ error: 'path not allowed' });
  let parentIsDir = false;
  try { parentIsDir = fs.statSync(parent).isDirectory(); } catch {}
  if (!parentIsDir) return res.status(400).json({ error: 'parent directory does not exist' });
  const dir = dirName || parsed.repoName;
  const target = path.join(parent, dir);
  // lstat, not existsSync: a DANGLING symlink at the target does not "exist", and git
  // would follow it and populate whatever it names.
  let targetTaken = true;
  try { fs.lstatSync(target); } catch { targetTaken = false; }
  if (targetTaken) return res.status(409).json({ error: `already exists: ${target}` });
  if (clonesInFlight >= MAX_CONCURRENT_CLONES) return res.status(429).json({ error: 'another clone is already running' });

  const args = gitClone.cloneArgs({ url: parsed.url, target, branch, shallow: !!shallow });
  let stderr = '';
  let child;
  // `git clone` is a parent to git-remote-https / ssh / index-pack, and killing it
  // alone leaves those writing into the tree the timeout handler is about to remove.
  // A detached child is its own process GROUP, so one kill reaches all of them.
  const ownGroup = process.platform !== 'win32';
  try {
    // stdin is closed, GIT_TERMINAL_PROMPT=0 and no TTY: a credential or host-key
    // question fails at once instead of holding the request until the timeout.
    child = spawnProc('git', args, { cwd: parent, env: gitClone.cloneEnv(), stdio: ['ignore', 'ignore', 'pipe'], detached: ownGroup });
  } catch (e) { return res.status(500).json({ error: e.message }); }
  clonesInFlight++;
  child.stderr.on('data', d => { if (stderr.length < 8192) stderr += String(d); });
  const timer = setTimeout(() => {
    try { if (ownGroup) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); }
    catch { try { child.kill('SIGKILL'); } catch {} }
  }, GIT_CLONE_TIMEOUT_MS);
  let settled = false;
  const finish = (code, err) => {
    if (settled) return;
    settled = true;
    clonesInFlight--;
    clearTimeout(timer);
    if (err || code !== 0) {
      // git removes its own half-clone on failure; a SIGKILL from the timer does not.
      try { fs.rmSync(target, { recursive: true, force: true }); } catch {}
      const detail = (stderr.trim().split('\n').filter(Boolean).pop() || (err && err.message) || `git exited ${code}`).slice(0, 400);
      log.warn('project-clone-failed', { url: parsed.url, target, code, detail });
      return res.status(502).json({ error: detail });
    }
    const { id, updated } = registerLocalProject(String(name || '').trim() || dir, target);
    log.info('project-cloned', { url: parsed.url, target, id });
    res.json({ ok: true, id, workdir: target, actions: ['git clone'], ...(updated ? { updated: true } : {}) });
  };
  child.on('error', e => finish(null, e));
  child.on('exit', code => finish(code, null));
});

app.post('/api/projects/reorder', (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'no ids' });
  const all = loadProjects();
  const byId = Object.fromEntries(all.map(p => [p.id, p]));
  const ordered = ids.map(id => byId[id]).filter(Boolean);
  const inSet = new Set(ids);
  all.filter(p => !inSet.has(p.id)).forEach(p => ordered.push(p));
  saveProjects(ordered);
  res.json({ ok: true });
});
app.patch('/api/projects/:id', (req,res) => {
  const { name } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error:'name required' });
  const projects = loadProjects();
  const p = projects.find(p => p.id === req.params.id);
  if (!p) return res.status(404).json({ error:'not found' });
  p.name = name.trim();
  saveProjects(projects);
  res.json({ ok:true });
});

app.delete('/api/projects/:id', (req,res) => {
  saveProjects(loadProjects().filter(p => p.id !== req.params.id));
  res.json({ ok:true });
});

// ─── Chat defaults: global, with a sparse per-project override (issue #58) ────
// The global half is edited through the ordinary settings form (chatDefaults.* in
// config-resolve.js). This endpoint answers the question the SPA actually has:
// "which five values should the toolbar open on for THIS project, and which of
// them did the project pin?"
app.get('/api/chat-defaults', (req, res) => {
  const id = String(req.query.projectId || '');
  // No id at all = "just the global row" (the global workspace asks for exactly
  // that). A WRONG id is 404, matching PUT/DELETE below: answering 200 with an
  // empty `overridden` would render a stale project as one that pinned nothing.
  const proj = id ? loadProjects().find(p => p.id === id) : null;
  if (id && !proj) return res.status(404).json({ error: 'not found' });
  res.json(chatDefaults.resolveChatDefaults(loadMergedConfig().chatDefaults, proj && proj.defaults));
});

// Pin some of the five for one project. The body carries ONLY the keys being
// pinned; a key sent as null/'' stops being pinned. The stored object stays
// sparse on purpose — see the header of chat-defaults.js.
app.put('/api/projects/:id/defaults', (req, res) => {
  const projects = loadProjects();
  const proj = projects.find(p => p.id === req.params.id);
  if (!proj) return res.status(404).json({ error: 'not found' });

  const body = req.body && typeof req.body === 'object' && req.body.defaults !== undefined
    ? req.body.defaults : req.body;
  // `{defaults:null}` and a bare string both used to land here as a 200 no-op,
  // which reads exactly like a reset that worked. Reset is the DELETE below.
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: 'invalid_body' });
  }
  const { value, invalid } = chatDefaults.sanitize(body);
  // Refused, not trimmed: dropping a key the user just clicked would look
  // exactly like a save that worked.
  if (invalid.length) return res.status(400).json({ error: 'invalid_defaults', keys: invalid });

  // Only the keys named in the request are touched; the rest keep their state,
  // so pinning `model` does not silently unpin `turns`.
  const next = { ...(chatDefaults.sanitize(proj.defaults).value) };
  for (const k of chatDefaults.KEYS) {
    if (!(k in Object(body))) continue;
    if (k in value) next[k] = value[k]; else delete next[k];
  }
  if (Object.keys(next).length) proj.defaults = next; else delete proj.defaults;
  saveProjects(projects);
  res.json({ ok: true, ...chatDefaults.resolveChatDefaults(loadMergedConfig().chatDefaults, proj.defaults) });
});

// "Reset to Defaults" at project level: drop every pin, fall back to global.
app.delete('/api/projects/:id/defaults', (req, res) => {
  const projects = loadProjects();
  const proj = projects.find(p => p.id === req.params.id);
  if (!proj) return res.status(404).json({ error: 'not found' });
  delete proj.defaults;
  saveProjects(projects);
  res.json({ ok: true, ...chatDefaults.resolveChatDefaults(loadMergedConfig().chatDefaults, null) });
});

// ─── Remote SSH Hosts CRUD ────────────────────────────────────────────────────
app.get('/api/remote-hosts', (_,res) => res.json(
  loadRemoteHosts().map(h => ({ ...h, password: h.password ? '***' : '' }))
));

app.post('/api/remote-hosts', (req,res) => {
  const { label, host, port=22, sshKeyPath='', password='' } = req.body;
  if (!label || !host) return res.status(400).json({ error:'label and host required' });
  const hosts = loadRemoteHosts();
  const id = 'rh-' + genId();
  const entry = { id, label, host, port: Number(port)||22, sshKeyPath: sshKeyPath||'', password: encryptPassword(password||''), createdAt: new Date().toISOString() };
  hosts.push(entry);
  saveRemoteHosts(hosts);
  // Don't expose password in response
  res.json({ ok:true, id, host: { ...entry, password: entry.password ? '***' : '' } });
});

app.put('/api/remote-hosts/:id', (req,res) => {
  const { label, host, port=22, sshKeyPath='', password } = req.body;
  const hosts = loadRemoteHosts();
  const idx = hosts.findIndex(h => h.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error:'Not found' });
  // If password not sent (undefined), keep existing encrypted value; if sent, encrypt the new value
  const newPassword = password === undefined ? (hosts[idx].password || '') : encryptPassword(password || '');
  hosts[idx] = { ...hosts[idx], label, host, port: Number(port)||22, sshKeyPath: sshKeyPath||'', password: newPassword };
  saveRemoteHosts(hosts);
  res.json({ ok:true, host: { ...hosts[idx], password: hosts[idx].password ? '***' : '' } });
});

app.delete('/api/remote-hosts/:id', (req,res) => {
  saveRemoteHosts(loadRemoteHosts().filter(h => h.id !== req.params.id));
  res.json({ ok:true });
});

// The connection test now also probes the remote interpreters (issue #59). Reporting
// "Connection successful" while `node` is missing from the non-interactive PATH is
// exactly how that bug stayed invisible until a SessionEnd hook failed mid-turn with
// `node: not found` — on a host where `which node` answers instantly. The absence is
// reported HERE, where the user is already looking at this host.
// The probe runs from the login directory, not a project, so a directory-scoped
// mise/asdf pin can still differ. It answers "is anything resolvable at all", which
// is the question that had no answer before.
function sshTestMessage(result) {
  const env = result && result.env;
  if (!env) return 'Connection successful';
  const bits = [env.node ? `node ${env.nodeVersion || 'found'}` : 'node NOT FOUND on the remote PATH'];
  if (!env.claude) bits.push('claude CLI not found');
  return `Connection successful — ${bits.join(', ')}`;
}

// Test SSH connection — for new (unsaved) host (must be before /:id/test)
app.post('/api/remote-hosts/test-new', async (req,res) => {
  const { host, port=22, sshKeyPath='', password='' } = req.body;
  if (!host) return res.status(400).json({ error:'host required' });
  try {
    const result = await testSshConnection({ host, port: Number(port)||22, sshKeyPath, password });
    res.json({ ok:true, message: sshTestMessage(result), latencyMs: result.latencyMs, env: result.env || null });
  } catch(e) { res.status(400).json({ error: e.message||'Connection failed' }); }
});

// Test SSH connection — for saved host
app.post('/api/remote-hosts/:id/test', async (req,res) => {
  const hosts = loadRemoteHosts();
  const rh = hosts.find(h => h.id === req.params.id);
  if (!rh) return res.status(404).json({ error:'Host not found' });
  try {
    const result = await testSshConnection({ host: rh.host, port: rh.port||22, sshKeyPath: rh.sshKeyPath||'', password: decryptPassword(rh.password)||'' });
    res.json({ ok:true, message: sshTestMessage(result), latencyMs: result.latencyMs, env: result.env || null });
  } catch(e) { res.status(400).json({ error: e.message||'Connection failed' }); }
});

// Directory browser — lists directories under an allowed root (see isPathAllowed)
app.get('/api/browse-dirs', (req, res) => {
  // Windows: show drive list when explicitly requested OR when no path given (initial open)
  if (process.platform === 'win32' && (!qstr(req.query.path) || req.query.path === '__drives__')) {
    const drives = [];
    for (let i = 65; i <= 90; i++) { // A–Z
      const drive = String.fromCharCode(i) + ':\\';
      try { fs.accessSync(drive); drives.push({ name: String.fromCharCode(i) + ':', path: drive, hidden: false }); } catch {}
    }
    return res.json({ path: '__drives__', parent: null, items: drives });
  }
  const dir = path.resolve(qstr(req.query.path) || os.homedir());
  if (!isPathAllowed(dir)) return res.status(403).json({ error: 'path not allowed' });
  try {
    if (!fs.statSync(dir).isDirectory()) return res.status(400).json({ error: 'Not a directory' });
    const raw = fs.readdirSync(dir, { withFileTypes: true });
    const items = raw
      .filter(d => d.isDirectory())
      .sort((a, b) => {
        const ah = a.name.startsWith('.'), bh = b.name.startsWith('.');
        if (ah !== bh) return ah ? 1 : -1; // hidden dirs last
        return a.name.localeCompare(b.name);
      })
      .map(d => ({ name: d.name, path: path.join(dir, d.name), hidden: d.name.startsWith('.') }));
    // On Windows, drive roots have dirname === self; use '__drives__' as virtual parent
    let parent = path.dirname(dir) !== dir ? path.dirname(dir) : null;
    if (process.platform === 'win32' && parent === null) parent = '__drives__';
    res.json({ path: dir, parent, items });
  } catch(e) { res.status(400).json({ error: e.message }); }
});

// Initialize project directory (create dir + optional git init)
app.post('/api/project/init', (req, res) => {
  const { workdir, gitInit } = req.body;
  if (!workdir) return res.status(400).json({ error: 'workdir required' });
  if (!isPathAllowed(workdir)) return res.status(403).json({ error: 'path not allowed' });
  try {
    if (!fs.existsSync(workdir)) fs.mkdirSync(workdir, { recursive: true });
    const actions = [];
    if (gitInit && !fs.existsSync(path.join(workdir, '.git'))) {
      try {
        execSync('git init', { cwd: workdir, stdio: 'pipe' });
        actions.push('git init');
      } catch(e) { return res.json({ ok: true, actions, gitError: (e.stderr?.toString()||e.message).trim() }); }
    }
    res.json({ ok: true, actions });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ============================================
// TUNNEL MANAGER
// ============================================
let tunnelManager = null;

function initTunnelManager() {
  if (process.env.CCS_DESKTOP === '1') { log.info('[desktop] tunnel disabled'); return; }
  tunnelManager = new TunnelManager({ log, port: PORT });

  tunnelManager.on('url', (url) => {
    // The tunnel now fronts us: X-Forwarded-For is real, req.ip must follow it.
    _tunnelIsProxying = true;
    applyProxyTrust();
    // A published tunnel plus a browser terminal is a public shell. wssTerm refuses
    // NEW connections while the tunnel runs — but sockets opened a second earlier
    // stayed live and became reachable from the internet the moment the URL existed.
    wssTerm.clients.forEach(ws => {
      try { ws.send(JSON.stringify({ type: 'error', error: 'blocked while a public tunnel is active' })); } catch {}
      try { ws.close(); } catch {}
    });
    // Notify all WebSocket clients
    wss.clients.forEach(ws => {
      try { ws.send(JSON.stringify({ type: 'tunnel_url', url })); } catch {}
    });
    // Notify all paired Telegram devices
    if (telegramBot?.isRunning()) {
      telegramBot.notifyTunnelUrl(url).catch(e => log.error('[tunnel] notifyTunnelUrl failed:', e.message));
    }
  });

  tunnelManager.on('close', (reason) => {
    _tunnelIsProxying = false;
    applyProxyTrust();
    wss.clients.forEach(ws => {
      try { ws.send(JSON.stringify({ type: 'tunnel_closed', reason })); } catch {}
    });
    if (telegramBot?.isRunning()) {
      telegramBot.notifyTunnelClosed().catch(e => log.error('[tunnel] notifyTunnelClosed failed:', e.message));
    }
  });
}

// ============================================
// TELEGRAM BOT
// ============================================
let telegramBot = null;

// Helper: clean up Telegram ask_user state when answered from elsewhere (web UI)
function _clearTelegramAskState(sessionId) {
  if (!telegramBot) return;
  const task = activeTasks.get(sessionId);
  if (task?.userId) {
    const ctx = telegramBot.getContext(task.userId);
    if (ctx.state === 'AWAITING_ASK_RESPONSE') {
      ctx.state = 'IDLE';
      ctx.stateData = null;
    }
  }
}

// ─── Process a chat message from Telegram ────────────────────────────────────
// Reuses the same core logic as processChat but without WebSocket dependency.
async function processTelegramChat({ sessionId, text, userId, chatId, threadId, attachments }) {
  if (!telegramBot) return;

  // Check if session is busy — queue as interrupt instead of dropping the message.
  // isSessionLive() covers both web and Telegram chat workers (activeTasks) AND the
  // early phase of web processChat before activeTasks.set() is called.
  // This check must fire for EVERY engine, remote included: skipping it for remote
  // sessions used to let a second message dispatch a fully parallel run against the
  // SAME sessionId — two overlapping `activeTasks.set()`/`chatBuffers.set()` calls
  // stomping on each other, and two `claude --resume` processes racing to write the
  // same claude_session_id. A remote (SSH) session still cannot receive an interrupt
  // MID-run — the hook script's callback URL is 127.0.0.1, unreachable from the
  // remote host — so a queued message there is not delivered until the run in
  // progress finishes, at which point the `finally` block below runs it as the next
  // message rather than discarding it.
  if (isSessionLive(sessionId)) {
    // Queue as interrupt (same mechanism as web UI mid-task clarifications)
    if (!pendingInterrupts.has(sessionId)) pendingInterrupts.set(sessionId, []);
    const queue = pendingInterrupts.get(sessionId);
    if (queue.length >= 10) {
      const opts = threadId ? { message_thread_id: threadId } : {};
      await telegramBot.sendMessage(chatId, '⚠️ Interrupt queue full (max 10). Wait for completion or use /stop.', opts);
      return;
    }
    const interruptId = ++_interruptIdCounter;
    const savedAttachments = saveInterruptAttachments(attachments, sessionId, interruptId);

    let dbId = null;
    const attJson = attachments?.length ? JSON.stringify(serializeMessageAttachments(attachments)) : null;
    try { const info = stmts.addMsg.run(sessionId, 'user', 'interrupt', text, null, null, null, attJson); dbId = Number(info.lastInsertRowid); } catch {}

    queue.push({
      id: interruptId,
      content: text,
      attachments: savedAttachments.length ? savedAttachments : undefined,
      createdAt: new Date().toISOString(),
      dbId,
    });

    // Notify all watchers about the queued interrupt
    const task = activeTasks.get(sessionId);
    if (task?.proxy) {
      try { task.proxy.send(JSON.stringify({ type: 'interrupt_queued', interruptId, tabId: sessionId, text })); } catch {}
    }
    broadcastToSession(sessionId, { type: 'interrupt_queued', interruptId, tabId: sessionId, text });

    const attachNote = savedAttachments.length > 0 ? ` (+${savedAttachments.length} file${savedAttachments.length > 1 ? 's' : ''})` : '';
    const confirmMsg = `✉️ Clarification queued${attachNote}. Claude will see it at the next checkpoint.`;
    const opts = threadId ? { message_thread_id: threadId } : {};
    await telegramBot.sendMessage(chatId, confirmMsg, opts);

    log.info('[interrupt] queued from telegram', { sessionId, interruptId, textLen: text.length, attachments: savedAttachments.length });
    return;
  }

  // Load session from DB
  const session = stmts.getSession.get(sessionId);
  if (!session) {
    // Explicit threadId, not the bot's mutable `_currentThreadId` — this runs after
    // an await, by which point a concurrently-processed update from a DIFFERENT
    // topic may already have overwritten that field, misdelivering this notice.
    await telegramBot.sendMessage(chatId, '❌ Session not found.', threadId ? { message_thread_id: threadId } : {});
    return;
  }

  const proxy = telegramBot.createResponseHandler({ userId, chatId, sessionId, threadId, broadcastToSession });
  const abortController = new AbortController();

  activeTasks.set(sessionId, {
    proxy,
    abortController,
    source: 'telegram',
    userId,
    chatId,
    startedAt: Date.now()
  });
  markActivityDirty();
  chatBuffers.set(sessionId, '');

  try {
    // Build user content (with attachments if any)
    const userContent = buildUserContent(text, attachments || []);
    const attJson = attachments?.length ? JSON.stringify(serializeMessageAttachments(attachments)) : null;

    // Store user message in DB (marked as telegram source)
    stmts.addTelegramMsg.run(sessionId, 'user', 'text', typeof userContent === 'string' ? userContent : text, null, null, null, attJson);

    // Broadcast user message to web UI watchers (so web chat updates in real-time)
    broadcastToSession(sessionId, {
      type: 'task_started',
      prompt: typeof userContent === 'string' ? userContent : text,
      source: 'telegram',
      tabId: sessionId,
    });

    // Load session config
    const model = session.model || 'sonnet';
    const mode = session.mode || 'auto';
    const workdir = session.workdir || WORKDIR;

    // The web UI branches on agent_mode === 'multi' (routes to runMultiAgent, warns
    // on the subscription engine); Telegram did neither — a session left in multi
    // mode from the web UI just silently ran as a single agent here with no signal
    // that the orchestrator/subtask plan it would normally get was skipped.
    if (session.agent_mode === 'multi' || session.agent_mode === 'conversation') {
      const _mode = session.agent_mode === 'multi' ? 'multi-agent' : 'conversation';
      try {
        await telegramBot.sendMessage(chatId,
          `ℹ️ This chat is set to ${_mode} mode, which Telegram cannot run yet — answering as a single agent instead.`,
          threadId ? { message_thread_id: threadId } : {});
      } catch {}
    }

    // Parse active MCP and skills
    let mcpIds = [];
    let skillIds = [];
    try { mcpIds = JSON.parse(session.active_mcp || '[]'); } catch(e) {}
    try { skillIds = JSON.parse(session.active_skills || '[]'); } catch(e) {}

    // Build system prompt from skills (same logic as processChat)
    const config = loadMergedConfig();
    const systemPrompt = buildSystemPrompt(skillIds, config);

    // Build MCP servers map
    const mcpServers = {};
    for (const mid of mcpIds) {
      const m = config.mcpServers[mid];
      if (!m) continue;
      if (m.type === 'http' || m.type === 'sse' || m.url) {
        mcpServers[mid] = { type: m.type || 'http', url: m.url, ...(m.headers ? { headers: m.headers } : {}), ...(m.env ? { env: expandTildeInObj(m.env) } : {}) };
      } else {
        mcpServers[mid] = { command: m.command, args: m.args || [], env: expandTildeInObj(m.env || {}) };
      }
    }

    // Internal MCPs (always injected)
    mcpServers['_ccs_ask_user'] = {
      command: NODE_CMD,
      args: [helperPath('mcp-ask-user.js')],
      env: {
        ASK_USER_SERVER_URL: `http://127.0.0.1:${PORT}`,
        ASK_USER_SESSION_ID: sessionId,
        ASK_USER_SECRET: ASK_USER_SECRET,
      },
    };
    mcpServers['_ccs_notify'] = {
      command: NODE_CMD,
      args: [helperPath('mcp-notify.js')],
      env: {
        NOTIFY_SERVER_URL: `http://127.0.0.1:${PORT}`,
        NOTIFY_SESSION_ID: sessionId,
        NOTIFY_SECRET: NOTIFY_SECRET,
      },
    };
    mcpServers['_ccs_set_ui_state'] = {
      command: NODE_CMD,
      args: [helperPath('mcp-set-ui-state.js')],
      env: {
        SET_UI_STATE_SERVER_URL: `http://127.0.0.1:${PORT}`,
        SET_UI_STATE_SESSION_ID: sessionId,
        SET_UI_STATE_SECRET: SET_UI_STATE_SECRET,
      },
    };
    mcpServers['_ccs_user_interrupt'] = {
      command: NODE_CMD,
      args: [helperPath('mcp-user-interrupt.js')],
      env: {
        INTERRUPT_SERVER_URL: `http://127.0.0.1:${PORT}`,
        INTERRUPT_SESSION_ID: sessionId,
        INTERRUPT_SECRET: INTERRUPT_SECRET,
      },
    };

    // Save last user msg for reconnect recovery
    stmts.setLastUserMsg.run(text, sessionId);

    // Send visible "Processing..." indicator (deleted when first content arrives or on finalize)
    await proxy.startThinking();

    // ── Bot mentions from Telegram ──────────────────────────────────────────
    // Resolved against every handle so a bot that exists in another project gets a
    // useful answer instead of silence, same as the web path.
    let tgBots = [], tgProjectBots = [], tgPrompt = text;
    try {
      const allBots = stmts.listBots.all();
      if (allBots.length) {
        const wd = session?.git_root || session?.workdir || WORKDIR;
        const proj = loadProjects().find(pr => pr.workdir === wd);
        tgProjectBots = proj ? stmts.listProjectBots.all(proj.id) : [];
        const available = new Set(tgProjectBots.map(b => b.id));
        const parsed = botsLogic.parseMentions(text || '', allBots.map(b => b.id));
        if (parsed.handles.length || parsed.unknown.length) {
          tgPrompt = parsed.cleaned || BARE_MENTION_PROMPT;
          const byId = new Map(allBots.map(b => [b.id, b]));
          tgBots = parsed.handles.filter(h => available.has(h)).map(h => byId.get(h));
          const notes = [
            ...parsed.handles.filter(h => !available.has(h))
              .map(h => `ℹ️ @@${h} (${byId.get(h)?.label || h}) is not in this project.`),
            ...parsed.unknown.map(h => `ℹ️ There is no bot @@${h}.`),
          ];
          for (const n of notes) {
            try { await telegramBot.sendMessage(chatId, n, threadId ? { message_thread_id: threadId } : {}); } catch {}
          }
        }
      }
    } catch (e) { log.warn('telegram bot mention resolution failed', { err: e.message }); }

    // A SEPARATE content-blocks build from `tgPrompt` (mention-stripped), not the
    // `userContent` built above from raw `text` — that one is for DB/broadcast
    // display, where showing the mention verbatim is correct. Dispatching it to the
    // CLI as well used to duplicate the message: claude-cli.js only drops an
    // attachment's trailing text block when it exactly equals the top-level
    // `prompt`, and raw-with-mention never equals cleaned, so the mention text came
    // back as a "prefix" ahead of the cleaned prompt.
    const dispatchUserContent = buildUserContent(tgPrompt, attachments || []);

    const params = {
      // Defaults to `text` unchanged when there was no mention; becomes the
      // mention-stripped/bare-mention-fallback text otherwise. Using raw `text` here
      // unconditionally used to leave a leftover "@@unknownbot" token in the prompt
      // whenever every mentioned handle turned out unknown/unavailable and the run
      // fell through to the plain single-agent path below instead of a bot.
      prompt: tgPrompt,
      userContent: dispatchUserContent,
      systemPrompt,
      mcpServers,
      model,
      maxTurns: UNATTENDED_MAX_TURNS,
      ws: proxy,
      sessionId,
      abortController,
      claudeSessionId: sanitizeSessionId(session.claude_session_id) || undefined,
      mode,
      workdir,
      tabId: sessionId,
    };

    // Check if the active project is a remote SSH project
    const _activeProj = findRemoteProject(workdir);
    const _isSubscriptionEngine = (session.run_engine || 'api') === 'subscription';
    const _botsAvail = botsLogic.botsAvailability({ remote: !!_activeProj, runEngine: session.run_engine });
    if (tgBots.length && !_botsAvail.available) {
      // Bots run through the headless `api` engine only (runBotTurns spawns its own
      // ClaudeCLI per bot) — SSH and subscription/tmux sessions silently ran the
      // mention as a normal single-agent turn with no bot involved and no word to
      // the user about why. Say so explicitly instead.
      try {
        await telegramBot.sendMessage(chatId,
          `ℹ️ Bots aren't available on this chat's engine (${_botsAvail.reason === 'ssh' ? 'SSH' : 'subscription'}) — answering as the regular assistant instead. Switch this chat to the API engine to use @@mentions.`,
          threadId ? { message_thread_id: threadId } : {});
      } catch {}
    }
    if (_activeProj) {
      await runSshSingle({
        ...params,
        remoteHost:    _activeProj.remoteHost,
        remoteWorkdir: _activeProj.workdir,
        sshKeyPath:    _activeProj.sshKeyPath || '',
        password:      decryptPassword(_activeProj.password) || '',
        port:          _activeProj.port || 22,
      });
    } else if (_isSubscriptionEngine) {
      // Respect the chat's billing engine choice from Telegram too — interactive
      // module collects output without touching SQLite, so persist it here
      // (mirrors the WS chat handler's subscription branch).
      const r = await runInteractiveSingle({
        ...params,
        onPromptState: (f, m) => enginePrompts.track(params.sessionId, f, m),
        // Matches the web WS handler's subscription branch: without a drain function,
        // a clarification typed into a busy Telegram chat on this engine sat in
        // pendingInterrupts and was NEVER delivered — this engine has no hook to pull
        // it mid-run, only this explicit drain call. Draining is not delivery: the
        // engine still has to type the text into the tmux pane and that can fail, so
        // marking the row delivered inside the drain (as this used to) retired the
        // clarification the instant it was PICKED UP. A failed paste comes back
        // through requeueInterrupts, and the finally block below re-runs it as one
        // more Telegram turn — the "next turn" a one-shot path lacks on its own.
        drainInterrupts: () => {
          const msgs = pendingInterrupts.get(sessionId) || [];
          if (msgs.length) pendingInterrupts.delete(sessionId);
          return msgs;
        },
        markInterruptsDelivered: (msgs) => {
          // broadcastToSession only, unlike the WS path: `proxy` here is the Telegram
          // proxy, whose send() writes to a chat rather than a socket, and this path's
          // done frame never reads _deliveredInterruptCount. The broadcast is what a
          // browser window watching the same chat needs to clear its pending badge.
          for (const m of (msgs || [])) {
            if (m.dbId) { try { stmts.markInterruptDelivered.run(m.dbId); } catch {} }
            try { broadcastToSession(sessionId, { type: 'interrupt_delivered', interruptId: m.id, tabId: sessionId }); } catch {}
          }
        },
        requeueInterrupts: (msgs) => {
          if (!msgs?.length) return;
          if (!pendingInterrupts.has(sessionId)) pendingInterrupts.set(sessionId, []);
          // unshift, not push: these were queued before anything that arrived while
          // the failed paste was in flight, and they keep that place in line.
          pendingInterrupts.get(sessionId).unshift(...msgs);
        },
      });
      for (const ev of r.toolEvents) {
        addToolRow(sessionId, ev.name, ev.input, null, ev.textAt, ev);
      }
      if (r.fullThinking) { try { stmts.addMsg.run(sessionId,'assistant','thinking',r.fullThinking,null,null,null,null); } catch {} }
      if (r.fullText) {
        try { stmts.addMsg.run(sessionId,'assistant','text',r.fullText,null,null,null,null); } catch {}
        const _cb = (chatBuffers.get(sessionId) || '') + r.fullText;
        chatBuffers.set(sessionId, _cb.length > MAX_CHAT_BUFFER ? _cb.slice(-MAX_CHAT_BUFFER) : _cb);
      }
      if (r.cid) { try { stmts.updateClaudeId.run(r.cid, sessionId); } catch {} syncTranscriptCursor(sessionId, r.cid); }
    } else if (tgBots.length) {
      // Mentions work from Telegram exactly as they do in the chat: same parser, same
      // sequential dispatch, same per-bot session. The reply carries a header per bot
      // so a phone screen still shows who said what. `params` already carries the
      // mention-stripped prompt/content built above.
      proxy._botsById = Object.fromEntries(tgProjectBots.map(b => [b.id, b]));
      await runBotTurns(params, { bots: tgBots, prompt: tgPrompt, rosterBots: tgProjectBots });
    } else {
      await runCliSingle(params);
    }

    const _taskStart = activeTasks.get(sessionId)?.startedAt;
    proxy.send(JSON.stringify({ type: 'done', tabId: sessionId, duration: _taskStart ? Date.now() - _taskStart : 0 }));
  } catch (err) {
    log.error('[processTelegramChat] Error', { message: err.message, name: err.name, stack: err.stack });
    proxy.send(JSON.stringify({ type: 'error', error: err.message, tabId: sessionId }));
  } finally {
    activeTasks.delete(sessionId);
    markActivityDirty();
    chatBuffers.delete(sessionId);
    // Clean up pending ask_user questions for this session
    for (const [rid, entry] of pendingAskUser) {
      if (entry.sessionId === sessionId) {
        clearTimeout(entry.timer);
        pendingAskUser.delete(rid);
        entry.resolve({ answer: '[Session ended]' });
      }
    }
    // Clean up pending ask_user state on Telegram bot context
    if (userId && telegramBot) {
      const ctx = telegramBot.getContext(userId);
      if (ctx.state === 'AWAITING_ASK_RESPONSE') {
        ctx.state = 'IDLE';
        ctx.stateData = null;
      }
    }
    try { stmts.clearLastUserMsg.run(sessionId); } catch {}

    // A message that arrived while this run was busy is queued in pendingInterrupts
    // (see the busy check above). The local `api` engine's PreToolUse/Stop hook
    // usually drains it mid-run via /api/internal/user-interrupt, which deletes the
    // queue entry — so by the time we get here it is normally already empty. What's
    // still here is exactly what could NOT be delivered mid-run (subscription/tmux
    // without a drain call, SSH, or a race that finished before the hook polled).
    // Run it now as the next message instead of leaving it to rot until cleanup.
    const _queued = pendingInterrupts.get(sessionId);
    if (_queued?.length) {
      pendingInterrupts.delete(sessionId);
      for (const m of _queued) { if (m.dbId) { try { stmts.markInterruptDelivered.run(m.dbId); } catch {} } }
      const _followText = _queued.map(m => m.content).filter(Boolean).join('\n\n');
      // Same rehydration the WS finally does (~server.js:10644), and for the same
      // reason: saveInterruptAttachments only keeps `base64` for IMAGES, so a text or
      // binary attachment reaches this point as {type,name,path}. buildAttachmentContentBlocks
      // reads att.base64 and never att.path, so without this the follow-up turn built a
      // file block with `data: undefined` and the attachment was lost in silence.
      // SSH entries carry a credential and never get a body.
      const _followAttachments = _queued.flatMap(m => m.attachments || []).map(att => {
        if (!att || att.base64 || att.type === 'ssh' || !att.path) return att;
        try { return { ...att, base64: fs.readFileSync(att.path).toString('base64') }; } catch { return att; }
      });
      setImmediate(() => {
        processTelegramChat({ sessionId, text: _followText, userId, chatId, threadId, attachments: _followAttachments })
          .catch(e => log.error('[processTelegramChat] follow-up run failed', { sessionId, err: e.message }));
      });
      cleanupInterruptAttachments(_queued, INTERRUPT_FILE_TTL_MS);
    }
  }
}

function _attachTelegramListeners(bot) {
  bot.on('device_paired', (device) => {
    wss.clients.forEach(ws => {
      try { ws.send(JSON.stringify({ type: 'telegram_device_paired', device })); } catch {}
    });
  });
  bot.on('device_removed', (data) => {
    wss.clients.forEach(ws => {
      try { ws.send(JSON.stringify({ type: 'telegram_device_removed', ...data })); } catch {}
    });
  });

  // ask_user responses from Telegram
  bot.on('ask_user_response', ({ requestId, answer }) => {
    const entry = pendingAskUser.get(requestId);
    if (entry) {
      clearTimeout(entry.timer);
      pendingAskUser.delete(requestId);
      entry.resolve({ answer: answer || '[Empty response]' });
    }
  });

  // Phase 2: Process messages sent from Telegram to Claude
  bot.on('send_message', async ({ sessionId, text, userId, chatId, threadId, attachments, callback }) => {
    try {
      if (callback) callback({ ok: true });
      await processTelegramChat({ sessionId, text, userId, chatId, threadId, attachments });
    } catch (err) {
      console.error('[Telegram] send_message error:', err.message);
      // Note: callback already called before processTelegramChat — errors are
      // reported via TelegramProxy._sendError, not via callback
    }
  });

  // Active chats query from Telegram status screen
  bot.on('get_active_chats', (callback) => {
    const chats = [];
    for (const [sessionId, task] of activeTasks) {
      const session = stmts.getSession.get(sessionId);
      chats.push({
        sessionId,
        title: session?.title || 'Untitled',
        source: task.source || 'web',
        startedAt: task.startedAt,
      });
    }
    callback(chats);
  });

  // Tunnel: status query from Telegram
  bot.on('tunnel_get_status', (callback) => {
    const status = tunnelManager?.getStatus() || { running: false };
    callback(status);
  });

  // Tunnel control from Telegram
  bot.on('tunnel_start', async ({ chatId }) => {
    try {
      if (!tunnelManager) initTunnelManager();
      if (tunnelManager.isRunning()) {
        const s = tunnelManager.getStatus();
        await bot.sendMessage(chatId, `🟢 Already running:\n${bot.escHtml(s.publicUrl)}`);
        return;
      }
      const c = loadConfig();
      const provider = c.tunnel?.provider || 'cloudflared';
      const config = { ngrokAuthtoken: c.tunnel?.ngrokAuthtoken };
      await bot.sendMessage(chatId, `⏳ Starting ${bot.escHtml(provider)}...`);
      _tmWeakRevokedByTunnel = true;
      const { publicUrl } = await tunnelManager.start(provider, config);
      await bot.sendMessage(chatId, `🟢 Remote Access active!\n\n🔗 ${bot.escHtml(publicUrl)}`);
    } catch (err) {
      await bot.sendMessage(chatId, `❌ Error: ${bot.escHtml(err.message)}`);
    }
  });

  bot.on('tunnel_stop', async ({ chatId }) => {
    try {
      if (!tunnelManager?.isRunning()) {
        await bot.sendMessage(chatId, bot.t('tn_not_running'));
        return;
      }
      tunnelManager.stop();
      await bot.sendMessage(chatId, bot.t('tn_notify_stopped'));
    } catch (err) {
      try { await bot.sendMessage(chatId, `❌ ${bot.escHtml(err.message)}`); } catch {}
    }
  });

  bot.on('tunnel_status', async ({ chatId }) => {
    try {
      const s = tunnelManager?.getStatus();
      if (s?.running) {
        await bot.sendMessage(chatId, `🟢 Remote Access active\n\n🔗 ${bot.escHtml(s.publicUrl)}\n⏱ Since: ${bot.escHtml(String(s.startedAt))}`);
      } else {
        await bot.sendMessage(chatId, bot.t('tn_not_running'));
      }
    } catch (err) {
      try { await bot.sendMessage(chatId, `❌ ${bot.escHtml(err.message)}`); } catch {}
    }
  });

  // Phase 2: Stop running task from Telegram
  bot.on('stop_task', async ({ sessionId, chatId, threadId }) => {
    const opts = threadId ? { message_thread_id: threadId } : {};
    const task = activeTasks.get(sessionId);
    if (task && task.abortController) {
      task.abortController.abort();
      // Mirror the web /stop handler (server.js ~8268): drop anything queued as an
      // interrupt for this session too — otherwise a stopped run still leaves
      // clarifications and saved attachment files behind that would silently feed
      // into whatever the NEXT run of this session happens to be.
      const _stoppedInterrupts = pendingInterrupts.get(sessionId);
      pendingInterrupts.delete(sessionId);
      cleanupInterruptAttachments(_stoppedInterrupts);
      await bot.sendMessage(chatId, '🛑 Task stopped.', opts);
    } else if (stmts.hasRunningTask.get(sessionId)) {
      // A Kanban/Schedule task worker runs this session without an activeTasks
      // entry (that map covers web + Telegram chat workers only) — "No active
      // task" would be a flat lie here, telling the user nothing is running when
      // a task genuinely is, just not one Telegram's /stop can reach.
      await bot.sendMessage(chatId, 'ℹ️ A Kanban/Schedule task is running on this session — stop it from the Kanban board, not /stop.', opts);
    } else {
      await bot.sendMessage(chatId, 'No active task in this session.', opts);
    }
  });
}

// The roster Telegram shows for /bots. Projects live in a JSON file, not in SQLite, so
// telegram-bot.js cannot resolve a workdir to a project id on its own — it gets this
// callback instead, the same composition the Forum module already uses.
//
// Availability travels with the roster on purpose: a bot listed without a word about the
// engine is worse than no listing, because the user then mentions it and gets an ordinary
// assistant answer with no bot in it.
function telegramRoster(workdir, sessionId) {
  const empty = { bots: [], available: true, reason: null, projectName: null };
  try {
    const wd = workdir || WORKDIR;
    const proj = loadProjects().find(pr => pr.workdir === wd);
    const session = sessionId ? stmts.getSession.get(sessionId) : null;
    const avail = botsLogic.botsAvailability({
      remote: !!findRemoteProject(wd),
      runEngine: session?.run_engine,
    });
    return {
      bots: proj ? stmts.listProjectBots.all(proj.id) : [],
      projectName: proj?.name || null,
      ...avail,
    };
  } catch (e) {
    log.warn('telegram roster lookup failed', { err: e.message });
    return empty;
  }
}

function initTelegramBot() {
  // The bot polls Telegram outbound (no tunnel required), and /api/telegram/start
  // already starts it in desktop mode — so resume it on boot too when the user
  // enabled it. Previously CCS_DESKTOP returned here, so a saved+enabled bot
  // silently stopped working after every restart. (Caveat: if you ALSO run the
  // web-server build with the same token, only one instance may poll — Telegram
  // permits a single getUpdates consumer per token.)
  const c = loadConfig();
  const tg = c.telegram;
  if (!tg || !tg.enabled || !tg.botToken) return;

  telegramBot = new TelegramBot(db, { log, lang: c.lang || 'en', getRoster: telegramRoster, isolateUnit: _isolateTelegramUnit });
  telegramBot.acceptNewConnections = tg.acceptNewConnections !== false;
  _attachTelegramListeners(telegramBot);

  telegramBot.start(tg.botToken).catch(err => {
    log.error('[telegram] Failed to start bot', { error: err.message });
    telegramBot = null;
  });
}

// ─── Telegram API Endpoints ─────────────────────────────────────────────────

app.get('/api/telegram/status', (_, res) => {
  const c = loadConfig();
  const tg = c.telegram || {};
  res.json({
    enabled: !!tg.enabled,
    running: telegramBot?.isRunning() || false,
    botInfo: telegramBot?.getBotInfo() || null,
    acceptNewConnections: telegramBot?.acceptNewConnections ?? tg.acceptNewConnections ?? true,
    hasToken: !!tg.botToken,
    devices: telegramBot?.getDevices() || [],
  });
});

app.post('/api/telegram/start', (req, res) => {
  const { botToken } = req.body;
  if (!botToken) return res.status(400).json({ error: 'botToken required' });

  // Save to config
  const c = loadConfig();
  if (!c.telegram) c.telegram = {};
  c.telegram.botToken = botToken;
  c.telegram.enabled = true;
  if (c.telegram.acceptNewConnections === undefined) c.telegram.acceptNewConnections = true;
  saveConfig(c);

  // Stop existing bot if running
  if (telegramBot) {
    telegramBot.stop();
    telegramBot = null;
  }

  // Start new bot
  telegramBot = new TelegramBot(db, { log, lang: c.lang || 'en', getRoster: telegramRoster, isolateUnit: _isolateTelegramUnit });
  telegramBot.acceptNewConnections = c.telegram.acceptNewConnections !== false;
  _attachTelegramListeners(telegramBot);

  telegramBot.start(botToken)
    .then(botInfo => {
      res.json({ ok: true, botInfo });
    })
    .catch(err => {
      telegramBot = null;
      // Don't disable in config — let user fix the token
      res.status(400).json({ error: err.message });
    });
});

app.post('/api/telegram/stop', (_, res) => {
  if (telegramBot) {
    telegramBot.stop();
    telegramBot = null;
  }
  const c = loadConfig();
  if (c.telegram) c.telegram.enabled = false;
  saveConfig(c);
  res.json({ ok: true });
});

app.post('/api/telegram/pairing-code', (_, res) => {
  if (!telegramBot || !telegramBot.isRunning()) {
    return res.status(400).json({ error: 'Bot is not running' });
  }
  const result = telegramBot.generatePairingCode();
  if (result.error) return res.status(400).json({ error: result.error });
  res.json(result);
});

app.delete('/api/telegram/devices/:id', (req, res) => {
  if (!telegramBot) return res.status(400).json({ error: 'Bot is not running' });
  const id = parseInt(req.params.id, 10);
  const removed = telegramBot.removeDevice(id);
  res.json({ ok: removed });
});

app.put('/api/telegram/accept-connections', (req, res) => {
  const { accept } = req.body;
  if (typeof accept !== 'boolean') return res.status(400).json({ error: 'accept (boolean) required' });

  // Save to config
  const c = loadConfig();
  if (!c.telegram) c.telegram = {};
  c.telegram.acceptNewConnections = accept;
  saveConfig(c);

  // Apply to running bot
  if (telegramBot) {
    telegramBot.acceptNewConnections = accept;
  }

  res.json({ ok: true, acceptNewConnections: accept });
});

// ============================================
// TUNNEL API
// ============================================

app.get('/api/tunnel/status', (_, res) => {
  const s = tunnelManager?.getStatus() || { running: false };
  const c = loadConfig();
  res.json({
    running: s.running,
    provider: s.provider || c.tunnel?.provider || 'cloudflared',
    publicUrl: s.publicUrl || null,
    startedAt: s.startedAt || null,
    pid: s.pid || null,
    error: s.error || null,
    savedProvider: c.tunnel?.provider || 'cloudflared',
    hasNgrokToken: !!c.tunnel?.ngrokAuthtoken,
  });
});

let _tunnelStartLock = false;
app.post('/api/tunnel/start', async (req, res) => {
  if (tunnelManager?.isRunning()) {
    return res.json({ ok: true, publicUrl: tunnelManager.getStatus().publicUrl, already: true });
  }
  if (_tunnelStartLock) {
    return res.status(409).json({ error: 'Tunnel start already in progress' });
  }

  const { provider, ngrokAuthtoken } = req.body;
  const prov = provider || 'cloudflared';
  if (!['cloudflared', 'ngrok'].includes(prov)) {
    return res.status(400).json({ error: `Unknown provider: ${prov}` });
  }

  // Save preferences to config
  const c = loadConfig();
  if (!c.tunnel) c.tunnel = {};
  c.tunnel.provider = prov;
  if (ngrokAuthtoken) c.tunnel.ngrokAuthtoken = ngrokAuthtoken;
  saveConfig(c);

  // Initialize manager if not done
  if (!tunnelManager) initTunnelManager();

  _tunnelStartLock = true;
  _tmWeakRevokedByTunnel = true;
  try {
    const { publicUrl } = await tunnelManager.start(prov, {
      ngrokAuthtoken: ngrokAuthtoken || c.tunnel.ngrokAuthtoken,
    });
    res.json({ ok: true, publicUrl });
  } catch (err) {
    const resp = { error: err.message };
    if (err.installUrl) {
      resp.installUrl = err.installUrl;
      resp.installCmd = err.installCmd;
    }
    res.status(400).json(resp);
  } finally {
    _tunnelStartLock = false;
  }
});

app.post('/api/tunnel/notify-telegram', async (_, res) => {
  if (!tunnelManager?.isRunning()) {
    return res.status(400).json({ error: 'Remote access is not running' });
  }
  if (!telegramBot?.isRunning()) {
    return res.status(400).json({ error: 'Telegram bot is not running' });
  }
  const url = tunnelManager.getStatus().publicUrl;
  try {
    await telegramBot.notifyTunnelUrl(url);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to notify Telegram devices' });
  }
});

app.post('/api/tunnel/stop', (_, res) => {
  if (tunnelManager?.isRunning()) {
    tunnelManager.stop();
  }
  res.json({ ok: true });
});

// ============================================
// CROSS-AGENT DELEGATION
// ============================================

const CROSSWORK_DIR = '.crosswork';

function getDelegationDir(workdir, delegationId) {
  return path.join(workdir, CROSSWORK_DIR, delegationId);
}

function saveDelegationState(delegation) {
  const statePath = path.join(delegation.delegationDir, 'state.json');
  const state = {
    id: delegation.id,
    agentId: delegation.agentId,
    agentLabel: delegation.agentLabel,
    mode: delegation.mode,
    workdir: delegation.workdir,
    delegationDir: delegation.delegationDir,
    sessionId: delegation.sessionId,
    taskId: delegation.taskId || null,
    task: delegation.task,
    startedAt: delegation.startedAt,
  };
  try { fs.writeFileSync(statePath, JSON.stringify(state, null, 2)); } catch {}
}

function restoreDelegations() {
  // Scan all known workdirs for .crosswork/*/state.json
  const workdirs = new Set();
  try {
    const rows = db.prepare('SELECT DISTINCT workdir FROM sessions WHERE workdir IS NOT NULL').all();
    for (const r of rows) workdirs.add(r.workdir);
  } catch {}
  workdirs.add(path.resolve(WORKDIR));

  for (const wd of workdirs) {
    const crossworkDir = path.join(wd, CROSSWORK_DIR);
    if (!fs.existsSync(crossworkDir)) continue;
    try {
      const entries = fs.readdirSync(crossworkDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const statePath = path.join(crossworkDir, entry.name, 'state.json');
        if (!fs.existsSync(statePath)) continue;
        try {
          const state = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
          if (activeDelegations.has(state.id)) continue;
          const watcher = state.mode === 'sync'
            ? startDelegationWatcher(state.id, state.delegationDir)
            : null;
          activeDelegations.set(state.id, {
            ...state,
            lastUpdate: Date.now(),
            lastDialog: '',
            watcher,
          });
          log.info('Restored delegation', { delegationId: state.id, agentId: state.agentId });
        } catch {}
      }
    } catch {}
  }
}

function ensureDelegationDir(workdir, delegationId) {
  const dir = getDelegationDir(workdir, delegationId);
  fs.mkdirSync(dir, { recursive: true });
  // Auto-add .crosswork/ to .gitignore if not already there
  const gitignorePath = path.join(workdir, '.gitignore');
  try {
    const existing = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf-8') : '';
    if (!existing.includes(CROSSWORK_DIR)) {
      fs.appendFileSync(gitignorePath, `\n# Cross-agent delegation workspace\n${CROSSWORK_DIR}/\n`);
    }
  } catch { /* non-critical */ }
  return dir;
}

function buildContextMd(session, messages, task, relPath, mode) {
  const now = new Date().toISOString();
  const textMsgs = messages.filter(m => m.type !== 'tool' && m.content);
  const recent = textMsgs.slice(-40);
  let conversation = '';
  for (const m of recent) {
    const role = m.role === 'user' ? 'User' : 'Assistant';
    const content = m.content.length > 1000 ? m.content.slice(0, 1000) + '...' : m.content;
    conversation += `### ${role}\n${content}\n\n`;
  }

  let md = `# Cross-Agent Context Handoff
- Generated: ${now}
- Source: Claude Code Studio, session "${session.title || 'Untitled'}"
- Project: ${session.workdir || 'unknown'}

## Task
${task}

## Recent Conversation
${conversation}`;

  if (mode === 'sync') {
    md += `## Communication Protocol
You are continuing work delegated from another AI agent (Claude Code Studio).
Both agents work in parallel and communicate through a shared dialog file.

1. Read this file first for full context of prior work
2. Before EVERY write to ${relPath}/DIALOG.md — re-read it first (another agent may have added messages)
3. Write progress updates to ${relPath}/DIALOG.md using this format:
   ## [YYYY-MM-DD HH:MM:SS] {your-agent-name}
   Your progress note here.
4. When you have a FINAL ANSWER for the human user, use this format instead:
   ## [YYYY-MM-DD HH:MM:SS] {your-agent-name} | answer
   Your clear, well-formatted answer here. This will be shown directly to the user.
5. After each completed work step — append your update to ${relPath}/DIALOG.md
6. Never overwrite or delete content in DIALOG.md — only APPEND
7. The other agent may send follow-up instructions at any time via DIALOG.md
8. If you finish all work, write a final answer (with | answer tag) in DIALOG.md
`;
  }

  return md;
}

function appendDialog(delegationDir, agentName, message) {
  const dialogPath = path.join(delegationDir, 'DIALOG.md');
  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const entry = `\n## [${timestamp}] ${agentName}\n${message}\n`;
  if (!fs.existsSync(dialogPath)) {
    fs.writeFileSync(dialogPath, `# Agent Dialog\n${entry}`);
  } else {
    fs.appendFileSync(dialogPath, entry);
  }
}

function readDialog(delegationDir) {
  const dialogPath = path.join(delegationDir, 'DIALOG.md');
  try { return fs.readFileSync(dialogPath, 'utf-8'); } catch { return ''; }
}

function buildTerminalCommand(agentConfig, workdir, prompt, opts = {}) {
  return buildDelegateCommand(agentConfig, workdir, prompt, os.platform(), opts);
}

function openTerminal(shellCommand) {
  const platform = os.platform();
  if (platform === 'darwin') {
    // macOS — open Terminal.app via osascript
    // Write command to a temp script file to avoid shell/AppleScript escaping issues
    // Date.now() is guessable and 0755 in a shared /tmp let any local user read the
    // command (it can carry a host, a path, a project name) — and on a system without
    // the sticky bit, replace the file between write and execute.
    const tmpScript = path.join(os.tmpdir(), `ccs-delegate-${crypto.randomBytes(9).toString('hex')}.sh`);
    fs.writeFileSync(tmpScript, `#!/bin/bash\n${shellCommand}\n`, { mode: 0o700 });
    // do script BEFORE activate so a cold launch reuses Terminal's auto-opened window
    // instead of leaving an empty default window plus the command window (two windows).
    const script = `tell application "Terminal"\n  do script "${tmpScript}"\n  activate\nend tell`;
    try {
      spawnProc('osascript', ['-e', script], { detached: true, stdio: 'ignore' }).unref();
      setTimeout(() => { try { fs.unlinkSync(tmpScript); } catch {} }, 10000);
      return { ok: true };
    } catch (err) {
      try { fs.unlinkSync(tmpScript); } catch {}
      return { ok: false, error: err.message };
    }
  } else if (platform === 'win32') {
    // Windows — write a .bat script and open it in a new cmd window
    const tmpBat = path.join(os.tmpdir(), `ccs-delegate-${crypto.randomBytes(9).toString('hex')}.bat`);
    fs.writeFileSync(tmpBat, `@echo off\n${shellCommand}\n`, { mode: 0o600 });
    try {
      // winTerminalArgs quotes the window title (bare `start Delegate ...` made Windows
      // look for a program called "Delegate" — issue #22); windowsVerbatimArguments keeps
      // Node from re-quoting those already-quoted arguments.
      spawnProc('cmd.exe', winTerminalArgs(tmpBat), { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();
      setTimeout(() => { try { fs.unlinkSync(tmpBat); } catch {} }, 10000);
      return { ok: true };
    } catch (err) {
      try { fs.unlinkSync(tmpBat); } catch {}
      return { ok: false, error: err.message };
    }
  } else {
    // Linux — try common terminal emulators
    if (isHeadless()) {
      return { ok: false, error: 'Cannot open graphical terminal: running in headless/Docker environment with no display ($DISPLAY or $WAYLAND_DISPLAY).' };
    }
    const candidates = getLinuxTerminalCandidates(shellCommand);
    for (const { name: term, args } of candidates) {
      if (!hasCommand(term)) continue;
      try {
        const p = spawnProc(term, args, { detached: true, stdio: 'ignore' });
        p.on('error', () => {});
        p.unref();
        return { ok: true };
      } catch { continue; }
    }
    return { ok: false, error: 'No supported graphical terminal emulator found (tried gnome-terminal, xterm, konsole)' };
  }
}

function startDelegationWatcher(delegationId, delegationDir) {
  let debounceTimer = null;
  try {
    const watcher = fs.watch(delegationDir, { persistent: false }, (eventType, filename) => {
      if (filename === 'DIALOG.md') {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          const delegation = activeDelegations.get(delegationId);
          if (!delegation) return;
          delegation.lastUpdate = Date.now();
          const dialog = readDialog(delegationDir);
          for (const client of wss.clients) {
            if (client.readyState === 1) {
              client.send(JSON.stringify({
                type: 'delegate_update',
                delegationId,
                dialog,
                lastUpdate: delegation.lastUpdate,
              }));
            }
          }
        }, 300);
      }
    });
    return watcher;
  } catch {
    return null;
  }
}

// --- Bots API ---
// A bot is a named chat participant: handle (= id), label, description, engine,
// model and system prompt. Mirrors the external-agents API in shape.

// Without ?project= this is the whole library (the bot management screen). With it,
// only the bots available in that project — which is what the @ palette offers.
app.get('/api/bots', (req, res) => {
  // Either identifier works: the chat knows the project id, the Kanban board only
  // knows the working directory. Making the caller resolve that mapping is how the
  // board silently ended up showing an empty roster.
  let projectId = req.query.project ? String(req.query.project) : null;
  if (!projectId && req.query.workdir) {
    const proj = loadProjects().find(pr => pr.workdir === String(req.query.workdir));
    if (proj) projectId = proj.id;
    else return res.json([]);   // a directory with no project has no roster
  }
  const rows = projectId ? stmts.listProjectBots.all(projectId) : stmts.listBots.all();
  res.json(withProjects(rows));
});

// A bot row carries the projects it is available in. The UI needs this to say
// "also in Alpha, Beta" before an edit and to warn that a delete is global —
// without it every bot list would cost one extra request per bot.
function withProjects(rows) {
  if (!rows.length) return rows;
  const names = new Map(loadProjects().map(p => [String(p.id), p.name]));
  const byBot = new Map();
  for (const r of stmts.allProjectBots.all()) {
    if (!byBot.has(r.bot_id)) byBot.set(r.bot_id, []);
    // A membership whose project was deleted from projects.json is skipped rather
    // than shown as an unnamed id — the row is harmless, it just has nothing to name.
    const name = names.get(String(r.project_id));
    if (name !== undefined) byBot.get(r.bot_id).push({ id: String(r.project_id), name });
  }
  return rows.map(b => ({ ...b, projects: byBot.get(b.id) || [] }));
}

app.post('/api/projects/:projectId/bots/:botId', (req, res) => {
  if (!stmts.getBot.get(req.params.botId)) return res.status(404).json({ error: 'bot not found' });
  stmts.addBotToProject.run(String(req.params.projectId), req.params.botId);
  res.json({ ok: true });
});

app.delete('/api/projects/:projectId/bots/:botId', (req, res) => {
  // Removing a bot from a project never deletes the bot or its past messages — it
  // only stops offering it here.
  stmts.removeBotFromProject.run(String(req.params.projectId), req.params.botId);
  res.json({ ok: true });
});

// Length caps. A system prompt is re-sent on every turn, so it is a running cost,
// not a one-off — an unbounded one would be paid for forever.
const BOT_PROMPT_MAX = 8192;
const BOT_DESC_MAX = 500;
const BOT_LABEL_MAX = 100;

// Shared writer for create and update. `mode` decides what an existing handle means:
// creating over one is a conflict, updating a missing one is a 404.
function saveBot(req, res, mode) {
  const body = req.body || {};
  const cleanLabel = String(body.label || '').trim();
  if (!cleanLabel) return res.status(400).json({ error: 'label required' });
  const engine = body.engine || 'claude';
  if (engine !== 'claude') {
    // The column exists so adding an engine later is not a migration, but only the
    // Claude path is wired into a chat turn today.
    return res.status(400).json({ error: `engine "${engine}" is not supported yet` });
  }

  let handle;
  if (mode === 'update') {
    handle = String(req.params.id || '').toLowerCase();
    if (!stmts.getBot.get(handle)) return res.status(404).json({ error: 'bot not found' });
  } else {
    const asked = String(body.id || '').trim().toLowerCase();
    if (asked) {
      if (!botsLogic.isValidHandle(asked)) {
        return res.status(400).json({ error: 'handle must be 2-32 chars of a-z, 0-9, - or _, and may not end in - or _' });
      }
      // getBotAny, not getBot: a soft-deleted handle stays reserved so a new bot can
      // never inherit authorship of the old one's messages.
      if (stmts.getBotAny.get(asked)) return res.status(409).json({ error: `handle "${asked}" is taken` });
      handle = asked;
    } else {
      const base = botsLogic.handleFromLabel(cleanLabel);
      if (!base) return res.status(400).json({ error: 'could not derive a handle from that label' });
      handle = botsLogic.uniqueHandle(base, stmts.allBotHandles.all().map(b => b.id));
      if (!handle) return res.status(400).json({ error: 'could not allocate a free handle' });
    }
  }

  const prompt = String(body.systemPrompt ?? '');
  if (prompt.length > BOT_PROMPT_MAX) {
    return res.status(400).json({ error: `system prompt is too long (${prompt.length} > ${BOT_PROMPT_MAX} characters)` });
  }

  try {
    // A field absent from the request keeps its stored value; a field present but
    // empty clears it. A partial edit must never wipe what it did not mention.
    const prev = stmts.getBot.get(handle) || {};
    const keep = (key, fallback) => (body[key] === undefined ? fallback : body[key]);
    const jsonList = (v) => JSON.stringify(Array.isArray(v) ? v : []);
    stmts.upsertBot.run(
      handle,
      cleanLabel.substring(0, BOT_LABEL_MAX),
      String(keep('description', prev.description || '')).substring(0, BOT_DESC_MAX),
      engine,
      keep('model', prev.model) ? String(keep('model', prev.model)) : null,
      body.systemPrompt === undefined ? (prev.system_prompt || '') : prompt,
      body.activeSkills === undefined ? (prev.active_skills || '[]') : jsonList(body.activeSkills),
      body.activeMcp === undefined ? (prev.active_mcp || '[]') : jsonList(body.activeMcp),
      // Array.from, not substring: an emoji is several UTF-16 units and a family/ZWJ
      // sequence is many, so slicing by unit can cut a surrogate pair in half.
      Array.from(String(keep('avatar', prev.avatar || ''))).slice(0, 8).join(''),
      (body.isGlobal === undefined ? (prev.is_global ? 1 : 0) : (body.isGlobal ? 1 : 0)),
    );
  } catch (e) {
    log.error('bot save failed', { handle, err: e.message });
    return res.status(500).json({ error: 'could not save the bot' });
  }
  // A bot created while a project is open belongs to that project immediately —
  // otherwise every creation would be followed by a separate "add it here" step.
  if (mode === 'create' && body.projectId && !body.isGlobal) {
    try { stmts.addBotToProject.run(String(body.projectId), handle); } catch {}
  }
  res.json(withProjects([stmts.getBot.get(handle)])[0]);
}

app.post('/api/bots', express.json(), (req, res) => saveBot(req, res, 'create'));

// ─── Export bots as JSON ──────────────────────────────────────────────────
// Registered before the ':id' routes: a literal path must win over a parameter, or
// /api/bots/import would read as a bot whose handle is "import".
app.get('/api/bots/export', (req, res) => {
  // Scoped to a project by default is wrong here: the point of an export is to move
  // bots, and the caller says which set it means. No project → the whole roster.
  const projectId = req.query.project ? String(req.query.project) : null;
  const rows = projectId ? stmts.listProjectBots.all(projectId) : stmts.listBots.all();
  // Only what describes a bot. Timestamps and project membership are this install's
  // bookkeeping — carrying them across would import ids that mean nothing there.
  const bots = rows.map(b => ({
    id: b.id,
    label: b.label,
    description: b.description || '',
    model: b.model || null,
    system_prompt: b.system_prompt || '',
    active_skills: b.active_skills || '[]',
    active_mcp: b.active_mcp || '[]',
    avatar: b.avatar || '',
    is_global: b.is_global ? 1 : 0,
  }));
  res.setHeader('Content-Disposition', 'attachment; filename="bots.json"');
  res.setHeader('Content-Type', 'application/json');
  res.json({ version: 1, exported_at: new Date().toISOString(), bots });
});

// ─── Import bots from a JSON export ───────────────────────────────────────
app.post('/api/bots/import', express.json({ limit: '4mb' }), (req, res) => {
  const body = req.body || {};
  const incoming = Array.isArray(body) ? body : (Array.isArray(body.bots) ? body.bots : null);
  if (!incoming) return res.status(400).json({ error: 'Invalid import body: a "bots" array is required' });

  const plan = botsLogic.planBotImport({
    incoming,
    live: stmts.listBots.all().map(b => b.id),
    reserved: stmts.allBotHandles.all().map(b => b.id),
    overwrite: !!body.overwrite,
  });

  const writes = [...plan.create, ...plan.overwrite];
  // One transaction: a partial roster is worse than none, because the half that landed
  // looks like a complete import and the user has no way to tell which half is missing.
  try {
    db.transaction(() => {
      for (const b of writes) {
        stmts.upsertBot.run(
          b.id,
          b.label.substring(0, BOT_LABEL_MAX),
          b.description.substring(0, BOT_DESC_MAX),
          'claude',
          b.model,
          b.system_prompt.substring(0, BOT_PROMPT_MAX),
          b.active_skills,
          b.active_mcp,
          Array.from(b.avatar).slice(0, 8).join(''),
          b.is_global,
        );
        // A non-global bot imported while a project is open joins it, exactly as a bot
        // created there would. Without this an import lands nowhere the user can see.
        if (body.projectId && !b.is_global) {
          try { stmts.addBotToProject.run(String(body.projectId), b.id); } catch {}
        }
      }
    })();
  } catch (e) {
    log.error('bot import failed', { err: e.message });
    return res.status(500).json({ error: 'could not import the bots' });
  }

  res.json({
    ok: true,
    created: plan.create.length,
    updated: plan.overwrite.length,
    skipped: plan.skipped,
    // Reported separately because it is the one refusal `overwrite` will NOT resolve —
    // the UI offers a retry with overwrite, and must not offer it for these.
    conflicts: plan.skipped.filter(s => s.reason === 'exists').length,
  });
});

app.put('/api/bots/:id', express.json(), (req, res) => saveBot(req, res, 'update'));

app.delete('/api/bots/:id', (req, res) => {
  const bot = stmts.getBot.get(req.params.id);
  if (!bot) return res.status(404).json({ error: 'bot not found' });
  // Soft: past messages keep their agent_id, and the handle can never be reused by a
  // different bot that would then look like their author.
  stmts.softDeleteBot.run(req.params.id);
  res.json({ ok: true });
});

// --- External agents config API ---

app.get('/api/external-agents', (_, res) => {
  const config = loadConfig();
  res.json(config.externalAgents || {});
});

app.post('/api/external-agents', express.json(), (req, res) => {
  const { id, label, template, interactive, newIdFlag, resume, resumeLast, models, efforts } = req.body;
  if (!id || !label) return res.status(400).json({ error: 'id and label required' });
  // An agent is useful for delegation (template), for terminal sessions
  // (interactive), or both — but at least one, or it can do nothing.
  const hasTemplate = String(template || '').trim();
  const hasInteractive = String(interactive || '').trim();
  if (!hasTemplate && !hasInteractive) {
    return res.status(400).json({ error: 'either a delegation template or an interactive command is required' });
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return res.status(400).json({ error: 'id must be alphanumeric (a-z, 0-9, -, _)' });
  const config = loadConfig();
  // Preserve fields this request does not carry, so editing one half of an agent
  // never wipes the other half.
  const prev = config.externalAgents[id] || {};
  const next = { ...prev, label };
  for (const [k, v] of Object.entries({ template, interactive, newIdFlag, resume, resumeLast })) {
    if (v === undefined) continue;              // not submitted — keep whatever is stored
    const s = String(v).trim();
    if (s) next[k] = s; else delete next[k];    // submitted empty — clear it
  }
  // The catalogs back a real form field, so they are handled separately: `undefined`
  // means the client did not send them (keep what is stored), an array is sanitised,
  // and an EMPTY array is a deliberate clear — that is how the user removes a catalog
  // and the delegate modal stops offering the choice. A non-array (a typo) is refused
  // rather than coerced, so a bad edit cannot silently become the string "opus".
  // A clear is STORED as [] rather than deleting the key: mergeAgentDefaults()
  // backfills every `undefined` field on each loadConfig(), so a deleted catalog on
  // the built-in `claude` agent would be re-seeded by the very next read.
  for (const [k, v] of [['models', models], ['efforts', efforts]]) {
    if (v === undefined) continue;
    if (!Array.isArray(v)) return res.status(400).json({ error: `${k} must be an array of strings` });
    next[k] = sanitizeAgentCatalog(v);
  }
  config.externalAgents[id] = next;
  // If re-adding a previously removed default, clear the removal marker
  if (config._removedAgents) {
    config._removedAgents = config._removedAgents.filter(r => r !== id);
  }
  saveConfig(config);
  res.json({ ok: true });
});

app.post('/api/external-agents/:id/test', (req, res) => {
  const config = loadConfig();
  const agentConfig = config.externalAgents[req.params.id];
  if (!agentConfig) return res.status(404).json({ error: 'Agent not found' });
  // Extract base command from template (first word before space). A terminal-only
  // agent has no template — fall back to its interactive command, otherwise a
  // perfectly working agent is reported as "Empty template".
  const baseSource = agentConfig.template || resolveAgentCommands(agentConfig).interactive || '';
  const baseCmd = baseSource.split(/\s+/)[0];
  if (!baseCmd) return res.json({ ok: false, error: 'Empty template' });
  // Validate command name to prevent injection (only allow safe chars)
  if (!/^[a-zA-Z0-9._-]+$/.test(baseCmd)) return res.json({ ok: false, error: 'Invalid command name' });
  const whichCmd = os.platform() === 'win32' ? 'where' : 'which';
  try {
    const result = execSync(`${whichCmd} ${baseCmd}`, { stdio: 'pipe', timeout: 5000 }).toString().trim();
    res.json({ ok: true, path: result.split('\n')[0] });
  } catch {
    res.json({ ok: false, error: `"${baseCmd}" not found in PATH` });
  }
});

app.delete('/api/external-agents/:id', (req, res) => {
  const config = loadConfig();
  const id = req.params.id;
  delete config.externalAgents[id];
  // Remember explicitly removed defaults so loadConfig() won't re-add them
  if (DEFAULT_EXTERNAL_AGENTS[id]) {
    if (!config._removedAgents) config._removedAgents = [];
    if (!config._removedAgents.includes(id)) config._removedAgents.push(id);
  }
  saveConfig(config);
  res.json({ ok: true });
});

// --- Delegation API ---

app.post('/api/delegate', express.json(), (req, res) => {
  const { agentId, mode, task, sessionId, model, effort, taskId, workdir: customWorkdir } = req.body;
  if (!agentId || !task) return res.status(400).json({ error: 'agentId and task required' });
  if (!/^[a-zA-Z0-9_-]+$/.test(agentId)) return res.status(400).json({ error: 'Invalid agentId' });
  // Deliberately an ALLOW-LIST against the agent's own catalog, not a charset.
  //
  // A charset check is not enough here and the reason is not shell quoting: with a
  // bare `{model}` in the template the value becomes its own argv entry, so
  // "--dangerously-skip-permissions" passes any sane character rule and arrives as a
  // FLAG. shellEscape cannot help — the string is a perfectly valid single argument.
  // Only "is this one of the values this agent declared" closes that.
  //
  // The catalog is per-agent because these are different CLIs: what Claude calls
  // "opus" means nothing to codex.

  const config = loadConfig();
  const agentConfig = config.externalAgents[agentId];
  if (!agentConfig) return res.status(404).json({ error: `Agent "${agentId}" not configured` });
  for (const [name, val, catalog] of [['model', model, agentConfig.models], ['effort', effort, agentConfig.efforts]]) {
    if (val === undefined || val === null || val === '') continue;   // "" is "let the agent decide"
    const allowed = Array.isArray(catalog) ? catalog.map(String) : [];
    if (!allowed.includes(String(val))) {
      return res.status(400).json({ error: `Unknown ${name} for agent "${agentId}"` });
    }
  }
  // Delegation needs a one-shot `template`. Terminal-only agents (interactive but
  // no template, e.g. the built-in `claude` entry) would otherwise sail through:
  // buildTerminalCommand yields a bare `cd <workdir> && `, a terminal window opens
  // and exits, the API answers {ok:true}, and sync mode waits forever on a
  // DIALOG.md that no agent will ever write. Fail loudly instead.
  if (!String(agentConfig.template || '').trim()) {
    return res.status(400).json({ error: `Agent "${agentId}" does not support delegation (no template configured)` });
  }

  let session = sessionId ? stmts.getSession.get(sessionId) : null;
  const taskRow = taskId ? stmts.getTask.get(taskId) : null;
  if (taskId && !taskRow) {
    return res.status(404).json({ error: 'Task not found' });
  }
  if (taskRow && (taskRow.status === 'done' || taskRow.status === 'cancelled')) {
    return res.status(409).json({ error: `Cannot delegate a task that is already ${taskRow.status}` });
  }
  if (taskId) {
    for (const d of activeDelegations.values()) {
      if (d.taskId === taskId) {
        return res.status(409).json({ error: `Task is already being delegated to ${d.agentLabel || d.agentId}` });
      }
    }
  }
  if (!session && taskRow?.session_id) {
    session = stmts.getSession.get(taskRow.session_id);
  }
  const workdir = customWorkdir || taskRow?.workdir || session?.workdir || WORKDIR;

  // Delegation is LOCAL-ONLY, and on a remote project every step below silently
  // targets the wrong machine (issue #55). `workdir` is then a path on the SSH host,
  // e.g. /home/user/project, and nothing here goes over the wire:
  //   - ensureDelegationDir() fs.mkdirSync's it on the LOCAL disk. On Windows Node
  //     resolves a POSIX-absolute path against the current drive, so the delegation
  //     lands in C:\home\user\project\.crosswork\<id> — and .gitignore is appended
  //     in a tree that has nothing to do with the user's project;
  //   - CONTEXT.md / DIALOG.md are written there, where the remote agent cannot see
  //     them, and the sync watcher polls that same local path forever;
  //   - openTerminal() opens a LOCAL terminal and cd's into the remote path, which
  //     is what the reporter saw: "Delegate opens a local folder".
  // Refusing is the right outcome while there is no remote path: an external AI
  // agent started in the wrong tree, with a prompt telling it to work, is a much
  // worse failure than a message saying no. Remote delegation is a real feature —
  // the protocol is filesystem-based (CONTEXT.md/DIALOG.md polling), so it needs
  // remote writes and a remote poll loop, not just a different terminal command.
  const _delegateRemote = findRemoteProject(workdir);
  if (_delegateRemote) {
    return res.status(400).json({
      error: `Delegate does not support remote SSH projects yet. "${_delegateRemote.name || workdir}" runs on ${_delegateRemote.remoteHost || 'a remote host'}, `
        + `and delegation writes its .crosswork files and opens its terminal on THIS machine — the agent would run against a local path, not your project. `
        + `Use chat or a task on this project instead; both run over SSH.`,
    });
  }

  // 1. Generate delegation ID and create its subdirectory
  const delegationId = genId();
  const delegationMode = mode || 'handoff';
  const delegationDir = ensureDelegationDir(workdir, delegationId);
  const relPath = `.crosswork/${delegationId}`;

  // 2. Build context from session messages
  const messages = session ? stmts.getMsgs.all(session.id) : [];
  const contextTitle = taskRow ? `Task: ${taskRow.title}` : (session?.title || 'New delegation');
  const contextMd = buildContextMd({ title: contextTitle, workdir }, messages, task, relPath, delegationMode);
  fs.writeFileSync(path.join(delegationDir, 'CONTEXT.md'), contextMd);

  // 3. Initialize DIALOG.md with delegation message
  appendDialog(delegationDir, 'claude-code-studio', `Delegated task to ${agentConfig.label}.\nTask: ${task}\nMode: ${delegationMode}\nFull context in CONTEXT.md.`);

  // 4. Build prompt for the external agent
  let agentPrompt;
  if (delegationMode === 'sync') {
    agentPrompt = `Read ${relPath}/CONTEXT.md for full context of the delegated task, then start working. Follow the protocol described in that file for communicating through ${relPath}/DIALOG.md. After each completed step, write a summary to DIALOG.md. Check DIALOG.md before and after each step for new instructions. IMPORTANT: When you have a final answer for the user, write it to DIALOG.md using the tag "| answer" after your agent name, like: ## [timestamp] your-name | answer. This answer will be shown directly to the human user, so write it in a clear, well-formatted way.`;
  } else {
    agentPrompt = `Read ${relPath}/CONTEXT.md for full context of the delegated task, then start working. IMPORTANT: When you have a final result, write it to ${relPath}/DIALOG.md using this format: ## [YYYY-MM-DD HH:MM:SS] your-agent-name | answer — followed by a clear, well-formatted answer for the user. This will be shown directly to the human.`;
  }

  // 5. Open terminal with the agent
  const shellCommand = buildTerminalCommand(agentConfig, workdir, agentPrompt, { model, effort });
  const termResult = openTerminal(shellCommand);

  if (!termResult.ok) {
    return res.status(500).json({ error: `Failed to open terminal: ${termResult.error}` });
  }

  // 6. Track delegation — watch for dialog changes in sync mode
  const watcher = delegationMode === 'sync' ? startDelegationWatcher(delegationId, delegationDir) : null;

  activeDelegations.set(delegationId, {
    id: delegationId,
    agentId,
    agentLabel: agentConfig.label,
    mode: delegationMode,
    workdir,
    delegationDir,
    sessionId: session?.id || null,
    taskId: taskId || null,
    task,
    startedAt: Date.now(),
    lastUpdate: Date.now(),
    lastDialog: '',
    watcher,
  });

  saveDelegationState(activeDelegations.get(delegationId));
  if (taskId && taskRow && (taskRow.status === 'backlog' || taskRow.status === 'todo')) {
    try { stmts.setTaskInProgress.run(taskId); } catch {}
  }
  log.info('Delegation created', { delegationId, agentId, mode: delegationMode, workdir, taskId: taskId || undefined });

  res.json({
    ok: true,
    delegationId,
    mode: delegationMode,
    agent: agentConfig.label,
    crossworkPath: delegationDir,
    taskId: taskId || null,
  });
});

app.get('/api/delegate/status', (_, res) => {
  const delegations = [];
  for (const [, d] of activeDelegations) {
    delegations.push({
      id: d.id,
      agentId: d.agentId,
      agentLabel: d.agentLabel,
      mode: d.mode,
      workdir: d.workdir,
      sessionId: d.sessionId,
      taskId: d.taskId || null,
      task: d.task,
      startedAt: d.startedAt,
      lastUpdate: d.lastUpdate,
    });
  }
  res.json({ delegations });
});

app.get('/api/delegate/:id/dialog', (req, res) => {
  const delegation = activeDelegations.get(req.params.id);
  if (!delegation) return res.status(404).json({ error: 'Delegation not found' });
  const dialog = readDialog(delegation.delegationDir);
  res.json({ dialog, lastUpdate: delegation.lastUpdate });
});

app.post('/api/delegate/:id/message', express.json(), (req, res) => {
  const delegation = activeDelegations.get(req.params.id);
  if (!delegation) return res.status(404).json({ error: 'Delegation not found' });
  const { message } = req.body;
  if (!message) return res.status(400).json({ error: 'message required' });
  appendDialog(delegation.delegationDir, 'claude-code-studio', message);
  delegation.lastUpdate = Date.now();
  res.json({ ok: true });
});

app.post('/api/delegate/:id/check', (req, res) => {
  const delegation = activeDelegations.get(req.params.id);
  if (!delegation) return res.status(404).json({ error: 'Delegation not found' });
  const dialog = readDialog(delegation.delegationDir);
  const changed = dialog !== (delegation.lastDialog || '');
  if (changed) {
    delegation.lastUpdate = Date.now();
    delegation.lastDialog = dialog;
  }
  res.json({ dialog, lastUpdate: delegation.lastUpdate });
});

// Save delegate agent message to session history (so it survives page reload)
app.post('/api/delegate/:id/save-msg', express.json(), (req, res) => {
  const delegation = activeDelegations.get(req.params.id);
  if (!delegation) return res.status(404).json({ error: 'Delegation not found' });
  if (!delegation.sessionId) return res.status(400).json({ error: 'No session linked' });
  const { content, agentLabel } = req.body;
  if (!content) return res.status(400).json({ error: 'content required' });
  const toolName = `delegate:${delegation.agentId}`;
  try {
    stmts.addMsg.run(delegation.sessionId, 'assistant', 'delegate', content, toolName, null, null, null);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/delegate/:id', (req, res) => {
  const delegation = activeDelegations.get(req.params.id);
  if (!delegation) return res.status(404).json({ error: 'Delegation not found' });
  if (delegation.watcher) { try { delegation.watcher.close(); } catch {} }
  // Remove state file so it won't be restored on next restart
  try { fs.unlinkSync(path.join(delegation.delegationDir, 'state.json')); } catch {}
  if (delegation.taskId) {
    try {
      const task = stmts.getTask.get(delegation.taskId);
      if (task && task.status === 'in_progress') {
        db.prepare(`UPDATE tasks SET status='todo', updated_at=datetime('now') WHERE id=?`).run(delegation.taskId);
      }
    } catch {}
  }
  activeDelegations.delete(req.params.id);
  log.info('Delegation stopped', { delegationId: req.params.id });
  res.json({ ok: true });
});

// ============================================
// WEBSOCKET
// ============================================
server.on('upgrade', (req, socket, head) => {
  if (process.env.CCS_DESKTOP === '1' && !auth.isDirectLoopbackRequest(req)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return;
  }
  // BEFORE the token check, because validateWsToken() short-circuits to true in
  // desktop mode. This origin check and the direct-loopback check above jointly
  // protect that bypass against cross-site requests and DNS rebinding.
  if (isCrossOrigin(req)) {
    log.warn('ws upgrade refused: cross-origin', { origin: req.headers.origin, host: req.headers.host, url: req.url });
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return;
  }
  const cookies = {};
  (req.headers.cookie||'').split(';').forEach(c => { const[k,v]=c.trim().split('='); if(k&&v) cookies[k]=v; });
  const bearerToken = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null;
  const token = cookies.token || req.headers['x-auth-token'] || bearerToken;
  if (!auth.validateWsToken(token)) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
  req.authToken = token;
  // Route AFTER the auth check — the terminal endpoint reuses it verbatim and must
  // never grow an auth path of its own.
  let pathname = req.url;
  try { pathname = new URL(req.url, 'http://x').pathname; } catch {}
  if (pathname === '/ws/terminal') {
    wssTerm.handleUpgrade(req, socket, head, ws => wssTerm.emit('connection', ws, req));
    return;
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

// ─── Terminal sessions WebSocket ─────────────────────────────────────────────
// Protocol:
//   server → client: binary frames = raw terminal bytes; JSON text = control
//   client → server: {type:'input',data} | {type:'paste',data} | {type:'resize',cols,rows} | {type:'kill'}
wssTerm.on('connection', (ws, req) => {
  ws.on('error', (e) => { try { log.warn('terminal ws error', { msg: e?.message }); } catch {} });
  const send = (obj) => { try { ws.send(JSON.stringify(obj)); } catch {} };
  const fail = (error) => { send({ type: 'error', error }); try { ws.close(); } catch {} };

  // The tunnel and tmux gates are global. `terminal.enabled` is NOT — it governs
  // "the browser may spawn a shell", and it is seeded false (loadConfig, ~line 2415).
  // Checking it here closed the only route to answer a blocked subscription turn
  // (view=engine, GitHub #20) on every default install: the card offered "Open pane"
  // and the pane refused with a message about terminals. view=engine spawns nothing —
  // it attaches to a pane the engine itself created — so it is gated below instead.
  if (tunnelManager?.isRunning?.()) return fail('blocked while a public tunnel is active');
  if (!termBridge.tmuxAvailable()) return fail('tmux unavailable on this host');

  let sessionId = null;
  // The client's real terminal size travels WITH the connect, not in a resize message
  // that arrives a beat later. Attaching at a hardcoded 80x24 first made tmux reflow a
  // running TUI down to 80 columns and back on every re-attach — the agent's screen
  // visibly scrambled, and the capture-pane bootstrap could snapshot the mangled frame.
  // Missing/garbage params fall back to 80x24; attach() clamps.
  let termCols = 80, termRows = 24;
  // `view=engine` switches this socket from "drive a terminal session" to "watch the
  // pane a CHAT session's subscription engine already owns" — see the block below.
  let termView = null;
  // #152: the tmux scrollback this viewer asks to have replayed in its first paint. A
  // page load builds a NEW xterm and needs the history; a reconnect of a live one sends
  // nothing, because its buffer already holds it and a second replay would duplicate
  // every line. Client input, so clamped — an unbounded value would ship an unbounded
  // payload straight into the browser.
  let termHistory = 0;
  try {
    const q = new URL(req.url, 'http://x').searchParams;
    sessionId = q.get('session');
    termCols = parseInt(q.get('cols'), 10) || 80;
    termRows = parseInt(q.get('rows'), 10) || 24;
    termView = q.get('view');
    termHistory = Math.max(0, Math.min(10000, parseInt(q.get('hist'), 10) || 0));
  } catch {}
  const session = sessionId ? stmts.getSession.get(sessionId) : null;

  // ─── Live engine pane (GitHub #20) ──────────────────────────────────────────
  // A chat running on the `subscription` engine already has a real interactive
  // Claude TUI in a detached tmux session (`ccs-<id>`, claude-interactive.js).
  // `view=engine` attaches a viewer to THAT pane, so a turn blocked on an
  // interactive prompt can be answered in the actual TUI instead of dying on the
  // idle watchdog. On the default `api` engine there is no PTY at all
  // (claude-cli.js spawns headless `claude -p` with stdin closed), so there is
  // nothing to attach and the branch below says so rather than inventing one.
  //
  // Which invariant this relaxes, and why it is still safe: the guard one line
  // down ("chat sessions are not driven by this socket") exists because two
  // DRIVERS on one conversation id means two `claude --resume` processes writing
  // the same transcript. This path spawns no claude process — it attaches a tmux
  // control client to the pane the engine itself created and still owns. There is
  // still exactly one claude process and one writer. The ordinary path keeps the
  // guard verbatim; nothing here weakens it. (Contrast the ⚡ Claude Code button,
  // which really does start a SECOND `claude --resume`.)
  //
  // Deliberately NOT gated on session.run_engine: the pane's existence is the real
  // precondition, and a chat toggled back to `api` with its TUI still alive should
  // still be viewable. The UI gates the entry point on run_engine for discovery.
  if (termView === 'engine') {
    if (!session) return fail('session not found');
    // The inverse of the ordinary guard: an actual terminal session has its own
    // tmux session on the ordinary path and must not be reached through this one.
    if (session.kind === 'terminal') return fail('this is a terminal session — open it directly');

    const engName = interactiveTmuxName(session.id);
    // MUST NOT create the session. An api-engine chat, or a subscription chat that
    // has never run a turn, has no pane — creating one here would spawn a second
    // claude against this conversation, which is exactly what the design forbids.
    if (!termBridge.hasSession(engName)) {
      send({ type: 'no_pane', code: 'no_live_pane', engine: session.run_engine || 'api' });
      try { ws.close(); } catch {}
      return;
    }

    // Freeze the geometry BEFORE attaching: tmux's default window-size policy lets
    // an attaching client resize the window, which would reflow the running TUI.
    termBridge.setWindowSizeManual(engName);
    const geo = termBridge.paneSize(engName);
    send({ type: 'ready', state: 'attach', view: 'engine', cols: geo.cols, rows: geo.rows });

    let engHandle = null;
    // A browser that falls behind is repainted when it catches up, not just skipped (ws-backpressure.js).
    const engSink = createBackpressureSink({
      ws, getHandle: () => engHandle,
      onResync: (i) => log.warn('engine pane output was dropped for a slow client and the screen was repainted', { sessionId: session.id, chunks: i.chunks, bytes: i.bytes }),
    });
    try {
      engHandle = termBridge.attach({
        name: engName, cols: geo.cols, rows: geo.rows, resizeOnAttach: false,
        historyLines: termHistory,
        onData: engSink.onData,
        // The engine's own window gets split by agent-teams exactly like a terminal
        // session's does, and this path used to pass no onGeometry at all — so the
        // live pane had no way to tell the browser the window had changed shape.
        onGeometry: (g) => { send({ type: 'geometry', cols: g.cols, rows: g.rows, panes: g.panes, composited: g.composited }); },
        onExit: () => { send({ type: 'exit' }); try { ws.close(); } catch {} },
      });
    } catch (e) {
      return fail(`could not attach: ${e.message}`);
    }
    log.info('engine pane attached', { sessionId: session.id, tmux: engName });

    ws.on('message', (raw, isBinary) => {
      if (!wsHasValidAuth(ws)) return;
      if (!engHandle) return;
      if (isBinary) { engHandle.write(raw); return; }
      let msg = null;
      try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
      if (msg.type === 'input') engHandle.write(msg.data);
      else if (msg.type === 'paste') engHandle.paste(msg.data);
      // 'resize' and 'kill' are deliberately unhandled here. The pane belongs to the
      // engine: resizing reflows a live turn, and killing it would destroy the
      // conversation's TUI from a window that is only supposed to be a viewer.
    });
    // Closing the viewer detaches the control client only — the engine keeps working.
    ws.on('close', () => { engSink.dispose(); try { engHandle?.close(); } catch {} });
    return;
  }

  // ── Ordinary terminal sessions: this socket DOES spawn a shell ──────────────
  if (loadConfig().terminal?.enabled !== true) return fail('terminal sessions are disabled');
  if (!session || session.kind !== 'terminal') return fail('not a terminal session');

  const agents = loadConfig().externalAgents || {};
  const commands = resolveAgentCommands(agents[session.terminal_agent]);
  if (!commands.interactive) return fail(`agent "${session.terminal_agent}" has no interactive command`);

  const name = tmuxNameFor(session.id);
  const sbFile = path.join(os.tmpdir(), `ccsterm-sb-${session.id}.txt`);
  let handle = null;
  let attempts = 0;
  const termSink = createBackpressureSink({
    ws, getHandle: () => handle,
    onResync: (i) => log.warn('terminal output was dropped for a slow client and the screen was repainted', { sessionId: session.id, chunks: i.chunks, bytes: i.bytes }),
  });

  // Start the agent and attach a client. `asRestore` picks the resume command over
  // the fresh-start one.
  //
  // Self-healing: an exact conversation id can exist on OUR side and not on the
  // agent's — we mint it at session creation, but an agent only persists the
  // conversation once it has actually been used (verified: `claude --resume <unused
  // uuid>` answers "No conversation found with session ID"). A restore that dies
  // within seconds therefore means "nothing to resume", not "broken", so we start
  // fresh once instead of leaving the user with a dead terminal.
  function startAndAttach(asRestore) {
    attempts++;
    const launch = buildLaunchCommand({ commands, convId: session.agent_conv_id, isRestore: asRestore });
    let state;
    try {
      state = termBridge.ensureSession({ name, workdir: session.workdir || WORKDIR, launchCommand: launch });
    } catch (e) {
      log.warn('terminal session start failed', { sessionId: session.id, err: e.message });
      fail(`could not start the agent: ${e.message}`);
      return;
    }

    send({
      type: 'ready',
      state,
      agent: session.terminal_agent,
      restored: asRestore,
      restoredExact: asRestore && !!(session.agent_conv_id && commands.resume),
    });

    // Replay the scrollback the reaper saved before killing this session, so a
    // reaped terminal returns with the picture the user last saw.
    if (attempts === 1 && state !== 'attach') {
      try {
        if (fs.existsSync(sbFile)) ws.send(Buffer.from(fs.readFileSync(sbFile, 'utf8').replace(/\n/g, '\r\n') + '\r\n'));
      } catch {}
    }

    const startedAt = Date.now();
    try {
      handle = termBridge.attach({
        name, cols: termCols, rows: termRows,
        historyLines: termHistory,
        // Output is dropped rather than let a slow browser grow an unbounded send queue — and the
        // screen is repainted when it catches up, because a gap in a terminal stream is not harmless.
        onData: termSink.onData,
        // Additive frame — the existing shapes are untouched. Sent whenever the window
        // layout moves (agent-teams splitting it, a pane closing). `cols`/`rows` are the
        // WINDOW's, because a split window is composited server-side and the composed
        // frame is addressed in window coordinates; they used to be the mirrored PANE's,
        // which is what rendered a five-pane window as a 46-column strip.
        onGeometry: (g) => { send({ type: 'geometry', cols: g.cols, rows: g.rows, panes: g.panes, composited: g.composited }); },

        onExit: () => {
          // Self-heal ONLY a session we just cold-started, alone in its window. A fast exit
          // after a restore means "that conversation id does not exist on the agent's side"
          // only when nothing else was in the window; it ALSO happens when the agent REFUSES
          // because that conversation is already open in another process — and the response
          // below (killSession) destroys every pane in the window, including the user's live
          // agent and every Claude Code teammate splitting it. Two working sessions were lost
          // to exactly that. `state === 'cold'` means this socket created the session
          // milliseconds ago, so killing it can only throw away something that never started.
          const soloColdStart = state === 'cold' && termBridge.paneCount(name) <= 1;
          if (asRestore && attempts === 1 && soloColdStart && Date.now() - startedAt < 10000) {
            log.info('terminal restore found nothing to resume — starting fresh', { sessionId: session.id });
            try { handle?.close(); } catch {}
            termBridge.killSession(name);
            send({ type: 'restore_failed' });
            startAndAttach(false);
            return;
          }
          send({ type: 'exit' });
          try { ws.close(); } catch {}
        },
      });
    } catch (e) {
      fail(`could not attach: ${e.message}`);
    }
  }

  if (!session.terminal_started) { try { stmts.markTerminalStarted.run(session.id); } catch {} }
  startAndAttach(session.terminal_started === 1);

  ws.on('message', (raw, isBinary) => {
    if (!wsHasValidAuth(ws)) return;
    if (!handle) return;
    if (isBinary) { handle.write(raw); return; }
    let msg = null;
    try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
    if (msg.type === 'input') handle.write(msg.data);
    else if (msg.type === 'paste') handle.paste(msg.data);
    else if (msg.type === 'resize') handle.resize(msg.cols, msg.rows);
    else if (msg.type === 'kill') {
      termBridge.killSession(name);
      try { fs.unlinkSync(sbFile); } catch {}
      try { ws.close(); } catch {}
    }
  });

  // Closing the browser tab detaches the CLIENT only — the agent keeps working.
  ws.on('close', () => { termSink.dispose(); try { handle?.close(); } catch {} });
});

wss.on('connection', (ws) => {
  log.info('ws connected', { clients: wss.clients.size });
  // A socket-level 'error' event with no listener is thrown by EventEmitter →
  // uncaughtException → whole-process crash. Swallow+log it instead (audit H5).
  ws.on('error', (e) => { try { log.warn('ws socket error', { msg: e?.message }); } catch {} });
  // Per-tab concurrency tracking
  ws._tabBusy  = {};  // tabId → bool
  ws._tabQueue = {};  // tabId → msg[]
  ws._tabAbort = {};  // tabId → AbortController
  // Legacy single-connection state (kept for backward compat with start_session)
  let legacySessionId = null, legacyClaudeId = undefined;
  // Legacy queue (for messages without tabId)
  ws._queue = []; ws._busy = false; ws._queueIdCounter = 0;

  function queuePayload(tabId) {
    const queue = tabId ? (ws._tabQueue[tabId] || []) : ws._queue;
    return JSON.stringify({
      type: 'queue_update',
      tabId,
      pending: queue.length,
      items: queue.map(m => ({ id: m._queueId, queueId: m.queueId || null, text: m.text || '', attachments: m.attachments || [] })),
    });
  }

  async function processChat(msg) {
    const tabId = msg.tabId || null;
    const proxy = new WsProxy(ws); // buffers output when browser disconnects

    // Mark this tab as busy (per-connection + cross-connection)
    if (tabId) { ws._tabBusy[tabId] = true; activeChatSessions.add(tabId); }
    else ws._busy = true;

    // Track OUR abort controller so finally can detect if a stop+new processChat
    // happened while we were running (stale finally must not reset _tabBusy).
    let myAbortController = null;

    // Pre-declared so catch/finally always have scope for busy-state cleanup.
    // effectiveTabId starts as tabId: if an error is thrown before the real
    // effectiveTabId (= localSessionId) is computed, finally still resets the
    // correct _tabBusy key and avoids leaving the tab permanently stuck.
    let localSessionId = null, localClaudeId = undefined, effectiveTabId = tabId;
    const _chatStartedAt = Date.now();

    try {
      ws.send(queuePayload(tabId));

      // Resolve session: use sessionId from message, or legacy, or create new
      localSessionId = msg.sessionId || (tabId ? null : legacySessionId);

      // Single DB lookup — reused for workdir check, existence check, claude_session_id, and auto-title
      let existSess = localSessionId ? stmts.getSession.get(localSessionId) : null;

      // A terminal session is driven by a human through the terminal WebSocket and
      // must never be driven by the chat engine as well. Two drivers on one tmux
      // session is the exact failure the typed-session design exists to prevent:
      // the engine's paste-buffer lands in the same input box the human is typing
      // in, and paneBusy() reads the human's keystrokes as "agent still working"
      // until the 10-minute idle watchdog fires. Refuse instead of silently racing.
      if (existSess && existSess.kind === 'terminal') {
        proxy.send(JSON.stringify({ type: 'error', error: 'This is a terminal session — open it in the terminal view instead of sending chat messages.', ...(tabId ? { tabId } : {}) }));
        return;
      }

      // ── Bot mentions ────────────────────────────────────────────────────────
      // '@@handle' calls a bot; a single '@' remains the file-attachment trigger.
      // Resolution runs against EVERY handle, not just this project's, so a bot
      // that exists elsewhere gets a useful answer rather than silence.
      let mentionedBots = [], projectBots = [], botPrompt = msg.text || '';
      try {
        const allBots = stmts.listBots.all();
        if (allBots.length) {
          const wd = existSess?.git_root || existSess?.workdir || msg.workdir || WORKDIR;
          const proj = loadProjects().find(pr => pr.workdir === wd);
          projectBots = proj ? stmts.listProjectBots.all(proj.id) : [];
          const available = new Set(projectBots.map(b => b.id));
          const parsed = botsLogic.parseMentions(msg.text || '', allBots.map(b => b.id));
          if (parsed.handles.length || (parsed.unknown || []).length) {
            botPrompt = parsed.cleaned || BARE_MENTION_PROMPT;
            const byId = new Map(allBots.map(b => [b.id, b]));
            mentionedBots = parsed.handles.filter(h => available.has(h)).map(h => byId.get(h));
            for (const h of parsed.handles.filter(x => !available.has(x))) {
              const label = byId.get(h)?.label || h;
              proxy.send(JSON.stringify({ type: 'text',
                text: `ℹ️ **@@${h}** (${label}) exists but is not in this project.\n`
                    + `Open the Bots panel and add it here, or mention a bot from this project.\n\n`,
                ...(tabId ? { tabId } : {}) }));
            }
            // '@@' states the intent outright, so an unknown handle is answered
            // rather than passed through as prose the assistant has to guess at.
            for (const h of (parsed.unknown || [])) {
              proxy.send(JSON.stringify({ type: 'text',
                text: `ℹ️ There is no bot **@@${h}**. Create one in the Bots panel.\n\n`,
                ...(tabId ? { tabId } : {}) }));
            }
          }
        }
      } catch (e) { log.warn('bot mention resolution failed', { err: e.message }); }

      // Same guard as POST /api/sessions — the chat socket can set a workdir too.
      if (msg.workdir && !isWorkdirAllowed(msg.workdir)) {
        log.warn('chat refused: workdir outside allowed roots', { sessionId: localSessionId, workdir: msg.workdir });
        try { ws.send(JSON.stringify({ type: 'error', error: 'workdir is outside the allowed roots' })); } catch {}
        return;
      }
      // Validate workdir: if the session belongs to a different project, don't reuse it.
      //
      // Compare against git_root, NOT workdir. Once a session is worktree-isolated its
      // `workdir` is the WORKTREE path while the browser keeps sending the project root
      // it was opened from — so a literal comparison declared every isolated session
      // foreign to its own project on the SECOND message, silently started a new one,
      // and took the history and the --resume with it. `git_root` is the project the
      // worktree branched from, which is exactly what the client is naming.
      const _sessProject = existSess?.git_root || existSess?.workdir;
      if (existSess && msg.workdir && _sessProject && _sessProject !== msg.workdir) {
        log.warn('workdir mismatch — refusing to reuse session from different project', { sessionId: localSessionId, sessionWorkdir: existSess.workdir, sessionProject: _sessProject, msgWorkdir: msg.workdir });
        localSessionId = null;
        existSess = null;
      }

      // Fallbacks for a dial the client omitted come from the #58 chain, not from a
      // private literal set: an older cached SPA, an API client or a hand-built frame
      // must land on the same defaults the toolbar would have seeded. Resolved from
      // `msg.workdir` because the chain's first link is the per-project override, and
      // hoisted above the INSERT so the stored ROW and the RUN cannot disagree.
      const _cd = chatDefaultsForWorkdir(msg.workdir || null);

      let isNewSession = false;
      if (!localSessionId || !existSess) {
        localSessionId = genId();
        let _wt = null;
        try { _wt = setupUnitWorktree('session', localSessionId, msg.workdir || null); }
        catch (e) {
          if (e.code === 'GIT_UNAVAILABLE') {
            log.warn('chat refused: git unavailable for worktree isolation', { sessionId: localSessionId });
            try { ws.send(JSON.stringify({ type: 'error', error: e.message, ...(tabId ? { tabId } : {}) })); } catch {}
            return;
          }
          throw e;
        }
        stmts.createSession.run(localSessionId,i18nSession(),'[]','[]',sqlVal(msg.mode)||_cd.mode,sqlVal(msg.agentMode)||_cd.agent,sqlVal(msg.model)||_cd.model,sqlVal(_wt ? _wt.workdir : msg.workdir)||null);
        if (_wt) stmts.setSessionGit.run(_wt.workdir, _wt.git_root, _wt.git_branch, localSessionId);
        isNewSession = true;
      } else {
        localClaudeId = sanitizeSessionId(existSess.claude_session_id) || undefined;
      }

      // #196 — a message the user types takes over from a scheduled quota resume: the
      // row must not fire a second turn behind this one, and the pause budget starts
      // fresh now that a human is driving again. A resume dispatched by the tick carries
      // resumeReason and is exempt, or it would clear its own accounting on the way in.
      if (localSessionId && !msg.resumeReason) {
        try { chatResumeStmts.del.run(localSessionId); chatResumeStmts.clearPauses.run(localSessionId); } catch {}
      }

      // For legacy (no tabId) mode, keep WS-level state in sync
      if (!tabId) { legacySessionId = localSessionId; }

      // Tell client which real session this tab is using (converts temp tab id → real session id)
      ws.send(JSON.stringify({ type:'session_started', sessionId:localSessionId, tabId }));

      // After session_started, use localSessionId as the effective tabId for all subsequent events.
      // The client renames the tab from tempId → localSessionId upon receiving session_started,
      // so further events must carry localSessionId (not the original temp tabId) to be routed correctly.
      effectiveTabId = tabId ? localSessionId : null;
      // Migrate _tabBusy/_tabAbort keys from tempId to real session id
      if (tabId && tabId !== localSessionId) {
        ws._tabBusy[localSessionId] = true; delete ws._tabBusy[tabId];
        activeChatSessions.add(localSessionId); activeChatSessions.delete(tabId);
        if (ws._tabQueue[tabId]) {
          const q = ws._tabQueue[tabId];
          // Fix: update tabId + sessionId in queued messages so they continue in the same session,
          // not create new ones. Without this, msgs queued before session_started (on a new tab)
          // had tabId:'new-abc'/sessionId:null and each created a fresh phantom session on dequeue.
          for (const m of q) { m.tabId = localSessionId; m.sessionId = localSessionId; }
          ws._tabQueue[localSessionId] = q; delete ws._tabQueue[tabId]; sessionQueues.set(localSessionId, q); sessionQueues.delete(tabId);
        }
      }

      const { text:userMessage, attachments=[], skills:sIds=[], mcpServers:mIds=[], mode=_cd.mode, agentMode=_cd.agent, model=_cd.model, maxTurns=_cd.turns, workdir=null, reply_to=null, retry=false, autoSkill=false, effort=_cd.effort, engine='api' } = msg;
      // Two different things, deliberately kept apart: `effort` is what the chat is
      // SET to (may be the spelled-out 'auto'), `_effortFlag` is what the CLI gets
      // (no flag at all for auto). Storing the flag would erase the difference
      // between "chosen Auto" and "never chose", which is what the default fallback
      // in loadSess() keys off.
      const _effortFlag = chatDefaults.effortToFlag(effort) || null;

      let replyQuote = '';
      if (reply_to && reply_to.content) {
        const snippet = String(reply_to.content).slice(0, 200);
        replyQuote = `[Replying to: ${reply_to.role || 'user'}: ${snippet}]\n\n`;
      }
      const replyToId = sqlVal(reply_to?.id ?? null);
      const engineMessage = replyQuote + userMessage;
      // Enrich SSH attachments with stored auth credentials (key path or decrypted password)
      const enrichedAttachments = attachments.map(att => {
        if (att.type !== 'ssh' || !att.hostId) return att;
        const hosts = loadRemoteHosts();
        const rh = hosts.find(h => h.id === att.hostId);
        if (!rh) return att;
        return { ...att, sshKeyPath: rh.sshKeyPath || '', password: decryptPassword(rh.password) || '' };
      });
      let userContent = buildUserContent(engineMessage, enrichedAttachments);
      const shouldReplaySessionHistory = !!existSess && !localClaudeId;
      let enginePrompt = engineMessage;

      if (!retry) {
        const attJson = attachments.length
          ? JSON.stringify(serializeMessageAttachments(attachments))
          : null;
        try { stmts.addMsg.run(localSessionId,'user','text',userMessage,null,null,replyToId,attJson); }
        catch (e) { log.error('addMsg(user) failed', { sessionId: localSessionId, replyToId, attJsonLen: attJson?.length, err: e.message, stack: e.stack }); throw e; }
      } else {
        try { stmts.incrementRetry.run(localSessionId); }
        catch (e) { log.error('incrementRetry failed', { sessionId: localSessionId, err: e.message, stack: e.stack }); }
      }

      // Load config early — needed for skill classification
      const config = loadMergedConfig();

      // Create AbortController EARLY — before classification — so that pressing
      // Stop during the 10-15s classification phase actually aborts this processChat.
      // Previously it was created AFTER classification, causing a race: Stop reset
      // _tabBusy but couldn't abort, allowing a second processChat to start in parallel.
      const abortController = new AbortController();
      myAbortController = abortController;
      if (effectiveTabId) ws._tabAbort[effectiveTabId] = abortController;
      else ws._abort = abortController;

      // ─── LLM-based task classification ──────────────────────────────
      // When autoSkill=true, classify the user message with haiku (~10-15s via CLI).
      // Returns both specialist skills AND a short chat title in one call.
      // Skip on resumed sessions (localClaudeId set) — skills already baked into session
      // context, no need to pay for a Haiku call on every subsequent message.
      let effectiveSkills = sIds;
      let classifiedTitle = '';
      const shouldClassify = autoSkill && !localClaudeId;
      log.info('[classify] start', { autoSkill, shouldClassify, sIds, msgLen: userMessage.length });
      if (shouldClassify) {
        try {
          proxy.send(JSON.stringify({ type:'agent_status', status:'⚡ Classifying task...', statusKey:'status.classifying', tabId: effectiveTabId }));
          const classification = await classifyTask(userMessage, sIds, config, workdir || WORKDIR);
          classifiedTitle = classification.title;
          // Merge classified skills into existing (not replace)
          const merged = new Set(sIds);
          for (const s of classification.skills) merged.add(s);
          effectiveSkills = [...merged];
          log.info('[classify] done', { newSkills: classification.skills, merged: effectiveSkills, title: classifiedTitle, msgPreview: userMessage.substring(0, 120) });
          if (effectiveSkills.length > 0) {
            proxy.send(JSON.stringify({ type:'skills_auto', skills: effectiveSkills, tabId: effectiveTabId }));
          }
        } catch (err) {
          log.error('[classify] Failed', { err: err.message });
          if (!effectiveSkills.length) effectiveSkills = config.skills['auto-mode'] ? ['auto-mode'] : [];
        }
      }

      // Bail out early if user pressed Stop during classification
      if (abortController.signal.aborted) throw new DOMException('Aborted', 'AbortError');

      try { stmts.updateConfig.run(JSON.stringify(mIds),JSON.stringify(effectiveSkills),sqlVal(mode),sqlVal(agentMode),sqlVal(model),sqlVal(workdir)||null,sqlVal(maxTurns)||null,
        // 'auto' is stored as the spelled-out sentinel, never as NULL. NULL means
        // "this chat never stored an effort" and loadSess() then falls back to the
        // configured default — so a chat deliberately run on Auto would silently
        // switch the day someone changes that default. chat-defaults.js spells the
        // no-flag state 'auto' for exactly this reason.
        (effort === '' || effort == null) ? 'auto' : sqlVal(effort),   // '' only from an older client
        localSessionId); }
      catch (e) { log.error('updateConfig failed', { sessionId: localSessionId, mode, agentMode, model, mIdsLen: mIds.length, skillsLen: effectiveSkills.length, err: e.message, stack: e.stack }); throw e; }
      // Persist engine choice (coerce anything other than 'subscription' to 'api')
      try { db.prepare(`UPDATE sessions SET run_engine=? WHERE id=?`).run(engine === 'subscription' ? 'subscription' : 'api', localSessionId); } catch {}

      // Auto-title: use LLM-generated title if available, otherwise smart-truncate message
      if (isNewSession || DEFAULT_SESSION_TITLES.has(existSess?.title)) {
        let title = classifiedTitle;
        if (!title) {
          // Smart truncation: break at word boundary, max 40 chars
          const raw = userMessage.replace(/\s+/g, ' ').trim();
          if (!raw) {
            title = i18nSession();
          } else if (raw.length <= 40) {
            title = raw;
          } else {
            const cut = raw.lastIndexOf(' ', 40);
            title = raw.substring(0, cut > 15 ? cut : 40) + '…';
          }
        }
        try { stmts.updateTitle.run(title, localSessionId); } catch (e) { log.error('updateTitle failed', { err: e.message }); }
        ws.send(JSON.stringify({ type:'session_title', sessionId:localSessionId, title, tabId: effectiveTabId }));
      }

      // Build system prompt — cached by skill combination, skill files cached in memory.
      // Skipped on resumed sessions (localClaudeId set): claude-cli.js blocks --system-prompt
      // when --resume is used (cryptographic signatures on thinking blocks), so building
      // it would be pure waste. System prompt was already set on the first turn of this session.
      const systemPrompt = localClaudeId ? undefined : buildSystemPrompt(effectiveSkills, config);

      if (shouldReplaySessionHistory) {
        const replayContent = buildSessionReplayContent(localSessionId);
        if (replayContent?.length) {
          userContent = replayContent;
          enginePrompt = 'Continue this chat from the replayed history above. The latest user turn is included last. Respond to that latest user request.';
        }
      }

      const mcpServers = {};
      for (const mid of mIds) {
        const m = config.mcpServers[mid];
        if (!m) continue;
        if (m.type === 'http' || m.type === 'sse' || m.url) {
          mcpServers[mid] = { type: m.type || 'http', url: m.url, ...(m.headers ? { headers: m.headers } : {}), ...(m.env ? { env: expandTildeInObj(m.env) } : {}) };
        } else {
          mcpServers[mid] = { command: m.command, args: m.args || [], env: expandTildeInObj(m.env || {}) };
        }
      }

      // --- Internal MCPs (always injected, invisible to user) ---
      mcpServers['_ccs_ask_user'] = {
        command: NODE_CMD,
        args: [helperPath('mcp-ask-user.js')],
        env: {
          ASK_USER_SERVER_URL: `http://127.0.0.1:${PORT}`,
          ASK_USER_SESSION_ID: localSessionId,
          ASK_USER_SECRET: ASK_USER_SECRET,
        },
      };

      mcpServers['_ccs_notify'] = {
        command: NODE_CMD,
        args: [helperPath('mcp-notify.js')],
        env: {
          NOTIFY_SERVER_URL: `http://127.0.0.1:${PORT}`,
          NOTIFY_SESSION_ID: localSessionId,
          NOTIFY_SECRET: NOTIFY_SECRET,
        },
      };
      mcpServers['_ccs_set_ui_state'] = {
        command: NODE_CMD,
        args: [helperPath('mcp-set-ui-state.js')],
        env: {
          SET_UI_STATE_SERVER_URL: `http://127.0.0.1:${PORT}`,
          SET_UI_STATE_SESSION_ID: localSessionId,
          SET_UI_STATE_SECRET: SET_UI_STATE_SECRET,
        },
      };
      mcpServers['_ccs_user_interrupt'] = {
        command: NODE_CMD,
        args: [helperPath('mcp-user-interrupt.js')],
        env: {
          INTERRUPT_SERVER_URL: `http://127.0.0.1:${PORT}`,
          INTERRUPT_SESSION_ID: localSessionId,
          INTERRUPT_SECRET: INTERRUPT_SECRET,
        },
      };

      proxy.send(JSON.stringify({ type:'status', status:'thinking', mode, agentMode, model, tabId: effectiveTabId }));

      // Register task in activeTasks so it survives client disconnect/reload.
      // ORDER MATTERS: claim ownership in activeTasks BEFORE arming last_user_msg. The finally
      // block now clears the flag only for the owner of the activeTasks entry, so a flag armed
      // while the entry still belonged to the PREVIOUS turn could be wiped by that turn's
      // finally. There is no `await` between these lines today, which is what keeps the window
      // unreachable — do not introduce one.
      chatBuffers.set(localSessionId, ''); // reset buffer for this session
      activeTasks.set(localSessionId, { proxy, abortController, cleanupTimer: null, source: 'web', startedAt: Date.now() });
      try { stmts.setLastUserMsg.run(userMessage, localSessionId); } catch (e) { log.error('setLastUserMsg failed', { err: e.message }); }
      markActivityDirty();

      // Detect fork: if fork_from_cid is set, this is the first message in a forked session
      const _forkCid = existSess?.fork_from_cid || null;

      const _sessName = (existSess?.title && !DEFAULT_SESSION_TITLES.has(existSess.title)) ? existSess.title : null;
      const params = {
        prompt: enginePrompt,
        userContent,
        systemPrompt,
        mcpServers,
        model,
        maxTurns,
        ws: proxy,
        sessionId: localSessionId,
        abortController,
        claudeSessionId: localClaudeId,
        forkSession: !!_forkCid,
        mode,
        workdir: workdir || WORKDIR,
        tabId: effectiveTabId,
        name: _sessName,
        effort: _effortFlag,   // the CLI flag, not the stored 'auto' sentinel
      };

      let newCid;
      let resultMeta = null;
      // Check if the active project is a remote SSH project
      const _activeProj = findRemoteProject(workdir || WORKDIR);
      if (_activeProj) {
        // Route to SSH engine — runs claude on remote server
        const sshResult = await runSshSingle({
          ...params,
          remoteHost:   _activeProj.remoteHost,
          remoteWorkdir: _activeProj.workdir,
          sshKeyPath:   _activeProj.sshKeyPath || '',
          password:     decryptPassword(_activeProj.password) || '',
          port:         _activeProj.port || 22,
        });
        newCid = sshResult.cid;
        resultMeta = sshResult.resultMeta;
        // Track remote host on session for UI indicators
        try { db.prepare(`UPDATE sessions SET remote_host=? WHERE id=?`).run(_activeProj.remoteHost, localSessionId); } catch {}
      } else if (engine === 'subscription') {
        // Interactive tmux engine (Claude Max subscription billing) — module collects
        // output without touching SQLite; persistence mirrors runCliSingle's save phase.
        // Checked BEFORE multi-agent: multi runs through API-billed headless calls and
        // would silently override the user's explicit billing choice.
        if (agentMode === 'multi' || agentMode === 'conversation') {
          // Both spawn headless API-billed runs, which would silently override the
          // user's explicit subscription billing choice.
          const _modeName = agentMode === 'multi' ? 'Multi-agent mode' : 'Conversation mode';
          try { proxy.send(JSON.stringify({ type: 'text', text: `ℹ️ ${_modeName} uses the API engine — running in single-agent interactive mode instead.\n\n`, tabId: effectiveTabId })); } catch {}
        }
        // Arm the catch-up cursor BEFORE the turn, not only after it.
        // The subscription engine keeps its output in memory and writes SQLite only once
        // runInteractiveSingle returns, so a crash mid-turn leaves nothing in `messages`.
        // The tmux transcript still has every word — catch-up can import it — but only if
        // transcript_offset already points at the pre-turn EOF. When it is NULL (the first
        // subscription turn of a session) catch-up takes its baseline branch instead and
        // silently discards the whole lost turn. Setting it here costs one UPDATE and turns
        // the only hard-loss case into a recoverable one.
        if (localClaudeId) {
          try {
            const _pre = transcriptSize(localClaudeId);
            if (_pre != null) db.prepare(`UPDATE sessions SET transcript_offset=? WHERE id=? AND transcript_offset IS NULL`).run(_pre, localSessionId);
          } catch {}
        }
        // The interactive engine has no hooks to inject, so it is handed a drain
        // function and types clarifications into the live pane itself.
        const r = await runInteractiveSingle({
          ...params,
          // A second window open on the same chat has its own socket in
          // sessionWatchers and would otherwise sit on a spinner while the engine
          // waits for someone to answer a permission prompt. Only the blocked/unblocked
          // frames are fanned out; `ws` is excluded because it is served above.
          fanout: (obj) => { try { broadcastToSessionExcept(localSessionId, ws, obj); } catch {} },
          onPromptState: (f, m) => enginePrompts.track(localSessionId, f, m),
          // Draining no longer implies delivery: the engine still has to type the text
          // into the tmux pane, and that can fail. It reports back through the two
          // callbacks below, so a paste that never landed is re-queued instead of
          // being marked delivered and lost.
          drainInterrupts: () => {
            const msgs = pendingInterrupts.get(localSessionId) || [];
            if (msgs.length) pendingInterrupts.delete(localSessionId);
            return msgs;
          },
          markInterruptsDelivered: (msgs) => {
            // Mirrors the MCP delivery path (~server.js:5206). The DB row is only half of
            // it: without the socket frame the badge stays "pending", and without the
            // proxy counter the done handler sees deliveredInterruptCount === 0 and ages
            // every successfully delivered badge into "expired" until loadHist() redraws.
            for (const m of (msgs || [])) {
              if (m.dbId) { try { stmts.markInterruptDelivered.run(m.dbId); } catch {} }
              const payload = { type: 'interrupt_delivered', interruptId: m.id, tabId: localSessionId };
              try { proxy.send(JSON.stringify(payload)); } catch {}
              proxy._deliveredInterruptCount = (proxy._deliveredInterruptCount || 0) + 1;
              // Except proxy._ws — it is served by the line above; the rest are other
              // windows watching the same chat.
              try { broadcastToSessionExcept(localSessionId, proxy._ws, payload); } catch {}
            }
          },
          requeueInterrupts: (msgs) => {
            if (!msgs?.length) return;
            if (!pendingInterrupts.has(localSessionId)) pendingInterrupts.set(localSessionId, []);
            // unshift, not push: these were queued before anything that arrived while
            // the failed paste was in flight, and they keep that place in line.
            pendingInterrupts.get(localSessionId).unshift(...msgs);
          },
        });
        // #196 — the subscription engine has no structured result either: its quota banner
        // arrives as transcript text. Scan the turn here, before it is persisted, so the
        // status line lands in the same message the user is reading.
        {
          const _interactiveLimit = detectChatUsageStop({ texts: [String(r.fullText || '').slice(-USAGE_LIMIT_TAIL_CHARS)] });
          if (_interactiveLimit) {
            const _planned = scheduleChatResume({ sessionId: localSessionId, tabId: effectiveTabId, limit: _interactiveLimit });
            r.fullText = String(r.fullText || '') + _planned.notice;
          }
        }
        for (const ev of r.toolEvents) {
          addToolRow(localSessionId, ev.name, ev.input, null, ev.textAt, ev);
        }
        if (r.fullThinking) { try { stmts.addMsg.run(localSessionId,'assistant','thinking',r.fullThinking,null,null,null,null); } catch {} }
        if (r.fullText) {
          try { stmts.addMsg.run(localSessionId,'assistant','text',r.fullText,null,null,null,null); } catch {}
          { const _cb = (chatBuffers.get(localSessionId) || '') + r.fullText; chatBuffers.set(localSessionId, _cb.length > MAX_CHAT_BUFFER ? _cb.slice(-MAX_CHAT_BUFFER) : _cb); }
        }
        newCid = r.cid;
        resultMeta = r.resultMeta;
      } else if (mentionedBots.length) {
        // @mentions take precedence over the agent-mode setting: naming a bot is an
        // explicit instruction about who answers, and it would be wrong to hand the
        // turn to the planner instead.
        // params.userContent was built from the RAW message (mention still in it, if
        // one was attached alongside a file) — claude-cli.js only drops an
        // attachment's trailing text block when it exactly equals the prompt text, so
        // passing the raw block next to the cleaned `botPrompt` would duplicate the
        // message (same class of bug fixed for the Telegram bot path).
        const botUserContent = buildUserContent(botPrompt, enrichedAttachments);
        newCid = await runBotTurns({ ...params, userContent: botUserContent }, { bots: mentionedBots, prompt: botPrompt, rosterBots: projectBots });
      } else if (agentMode === 'conversation') {
        // A room seats the PROJECT's bots — a conversation mode is a property of the
        // chat, not something the user re-picks per message. Mentions are handled above,
        // so reaching here means no one bot was named and the whole room speaks.
        // `botPrompt`, not `enginePrompt`. When a chat is replayed with history the engine
        // prompt is a PREAMBLE — "Continue this chat from the replayed history above" —
        // and the real question lives in the content blocks. Handing that preamble to the
        // room made every bot answer "I don't see a user request", correctly: there was
        // none. runBotTurns has always used the raw text for the same reason.
        newCid = await runConversationRoom(params, { bots: projectBots, prompt: botPrompt, rosterBots: projectBots });
      } else if (agentMode==='multi') {
        newCid = await runMultiAgent(params);
      } else {
        const result = await runCliSingle(params);
        newCid = result.cid;
        resultMeta = result.resultMeta;
      }
      if (newCid) { try { stmts.updateClaudeId.run(newCid, localSessionId); } catch (e) { log.error('updateClaudeId failed', { cid: String(newCid).substring(0,50), sessionId: localSessionId, err: e.message, stack: e.stack }); } }
      // Catch-up cursor sync: everything in the transcript up to its current EOF is now
      // reflected in SQLite by this web turn (API via stdout, subscription via transcript
      // read). A later /catch-up therefore surfaces only bytes appended afterwards — i.e.
      // work done directly in an opened `claude --resume` terminal.
      if (newCid) { try { const _tsz = transcriptSize(newCid); if (_tsz != null) db.prepare(`UPDATE sessions SET transcript_offset=? WHERE id=?`).run(_tsz, localSessionId); } catch {} }
      // Clear fork flag after first successful CLI call — session now has its own claude_session_id
      if (_forkCid) { try { db.prepare(`UPDATE sessions SET fork_from_cid=NULL WHERE id=?`).run(localSessionId); } catch {} }

      const _dic = proxy._deliveredInterruptCount || 0;
      // Branch-status chip reads this off every `done` frame rather than polling
      // GET /api/sessions/:id/git-status — a session not worktree-isolated (git
      // unavailable when it was created, or a remote project) gets null and the
      // UI simply doesn't render the chip.
      const _gitStatus = getUnitGitStatus(stmts.getSession.get(localSessionId));
      const _donePayload = { type:'done', tabId: effectiveTabId, duration: Date.now() - _chatStartedAt, ...(resultMeta ? { resultMeta } : {}), ...(_dic ? { deliveredInterruptCount: _dic } : {}), ...(_gitStatus ? { gitStatus: _gitStatus } : {}) };
      proxy.send(JSON.stringify(_donePayload));
      // `done` is what clears a tab's busy dot. Other sockets watching this session
      // (a second window, or a background tab subscribed with noCatchUp:true — which
      // deliberately skips proxy.attach) are not behind this proxy, so without the
      // fan-out their spinner runs until the page is reloaded. Skip proxy._ws: it
      // already got the frame above.
      if (effectiveTabId) broadcastToSessionExcept(effectiveTabId, proxy._ws, _donePayload);
      proxy.send(JSON.stringify({ type:'files_changed' }));
      // Notify Telegram (if task was NOT started from Telegram — those get notified via TelegramProxy)
      if (telegramBot && telegramBot.isRunning()) {
        const _tgTask = activeTasks.get(localSessionId);
        if (!_tgTask || _tgTask.source !== 'telegram') {
          const _tgSess = stmts.getSession.get(localSessionId);
          telegramBot.notifyTaskComplete({
            sessionId: localSessionId,
            title: _tgSess?.title || 'Chat',
            status: 'done',
            duration: Date.now() - _chatStartedAt
          });
        }
      }
    } catch(err) {
      if(err.name==='AbortError') proxy.send(JSON.stringify({ type:'agent_status', status:'Stopped', statusKey:'status.stopped', tabId: effectiveTabId }));
      else { log.error('chat error', { message: err.message, name: err.name, stack: err.stack }); proxy.send(JSON.stringify({ type:'error', error:err.message, tabId: effectiveTabId })); }
      { const _dic = proxy._deliveredInterruptCount || 0;
        const _gitStatus = getUnitGitStatus(stmts.getSession.get(localSessionId));
        const _donePayload = { type:'done', tabId: effectiveTabId, duration: Date.now() - _chatStartedAt, ...(_dic ? { deliveredInterruptCount: _dic } : {}), ...(_gitStatus ? { gitStatus: _gitStatus } : {}) };
        proxy.send(JSON.stringify(_donePayload));
        // Same fan-out as the success path — an aborted or failed turn must clear
        // every watcher's spinner, not just the originating socket's.
        if (effectiveTabId) broadcastToSessionExcept(effectiveTabId, proxy._ws, _donePayload); }
      // Notify Telegram about error (if task was NOT started from Telegram)
      if (telegramBot && telegramBot.isRunning() && err.name !== 'AbortError') {
        const _tgTask = activeTasks.get(localSessionId);
        if (!_tgTask || _tgTask.source !== 'telegram') {
          telegramBot.notifyTaskComplete({
            sessionId: localSessionId,
            title: stmts.getSession.get(localSessionId)?.title || 'Chat',
            status: 'error',
            error: err.message
          });
        }
      }
    } finally {
      // Guard: only delete activeTasks/chatBuffers if WE are the owner. In stop+new-chat
      // scenario, a newer processChat may have already called activeTasks.set() with its own
      // entry — blindly deleting would remove the new owner's task tracking.
      // Ownership of the SESSION. activeTasks is module-level, so it still answers correctly
      // when the socket that started the turn is already gone.
      // Permissive (`!_ownTask ||`) on purpose: ws.on('close') arms a cleanupTimer that calls
      // abort() AND activeTasks.delete(), so a turn killed by that timer reaches this finally
      // with no entry at all. A strict `_ownTask &&` would skip cleanup on exactly the
      // disconnect path this fix exists for. No entry means nobody else claimed the session.
      const _ownTask = activeTasks.get(localSessionId);
      const _ownsSession = !_ownTask || _ownTask.abortController === myAbortController;
      if (_ownsSession) {
        activeTasks.delete(localSessionId);
        chatBuffers.delete(localSessionId); // cleanup in-memory buffer — only if we own the session
        markActivityDirty();
      }
      // last_user_msg is SESSION state, so it hangs off session ownership — NOT off isStale
      // below. isStale is socket-scoped (ws._tabAbort), and ws.on('close') wipes ws._tabAbort
      // wholesale, so after the user closes the tab mid-turn it reports "stale" for a turn
      // that owns the session and then completes normally. The flag survived a SUCCESSFUL
      // turn and armed the session to silently re-run its prompt on next open — reachable by
      // closing a tab, with no crash involved.
      if (_ownsSession) {
        try { stmts.clearLastUserMsg.run(localSessionId); } catch {}
      }
      // Detect stale finally early: if a stop happened, ws._tabAbort was deleted or replaced
      // by a new processChat. In that case, another processChat now owns this tab — our
      // cleanup would stomp on its state. Skip session-specific cleanup and let the new owner handle it.
      const isStale = myAbortController !== null && (effectiveTabId
        ? ws._tabAbort?.[effectiveTabId] !== myAbortController
        : ws._abort !== myAbortController);
      if (!isStale) {
        const _drainedInterrupts = pendingInterrupts.get(localSessionId);
        pendingInterrupts.delete(localSessionId);
        if (_drainedInterrupts?.length) {
          for (const m of _drainedInterrupts) { if (m.dbId) { try { stmts.markInterruptDelivered.run(m.dbId); } catch {} } }
          // Mirrors processTelegramChat's finally (server.js ~8318): whatever is still
          // queued here could not be delivered mid-run (subscription/tmux missed every
          // idle window, SSH, or a race that finished before the api engine's hook
          // polled). Run it as the next turn instead of discarding it — and its
          // attachments — silently.
          const _followText = _drainedInterrupts.map(m => m.content).filter(Boolean).join('\n\n');
          // saveInterruptAttachments only keeps `base64` for images; a text/file
          // attachment arrives here as {type,name,path}. The content-block builder
          // needs base64 for BOTH kinds, so read it back now — synchronously, before
          // cleanupInterruptAttachments below removes the temp dir out from under the
          // queued follow-up. SSH entries carry a credential and never get a body.
          const _followAttachments = _drainedInterrupts.flatMap(m => m.attachments || []).map(att => {
            if (!att || att.base64 || att.type === 'ssh' || !att.path) return att;
            try { return { ...att, base64: fs.readFileSync(att.path).toString('base64') }; } catch { return att; }
          });
          if (_followText || _followAttachments.length) {
            // Spread, then strip: a clarification is its own turn. Inheriting reply_to
            // would re-quote the original message, autoSkill/retry would re-run
            // classification, and _dbQueueId points at a queue row that is already gone.
          const _followMsg = { ...msg, text: _followText, attachments: _followAttachments, sessionId: localSessionId, tabId: effectiveTabId };
          delete _followMsg.reply_to; delete _followMsg.autoSkill; delete _followMsg.retry; delete _followMsg._dbQueueId;
            // Put it at the head of this tab's queue rather than calling processChat
            // directly: the drain a few lines below is the single serialised entry
            // point for this session, and a parallel call would race it into two
            // concurrent turns on one chat.
            if (effectiveTabId) {
              if (!ws._tabQueue[effectiveTabId]) {
                ws._tabQueue[effectiveTabId] = sessionQueues.get(effectiveTabId) || [];
                sessionQueues.set(effectiveTabId, ws._tabQueue[effectiveTabId]);
              }
              ws._tabQueue[effectiveTabId].unshift(_followMsg);
            } else {
              ws._queue.unshift(_followMsg);
            }
          }
        }
        cleanupInterruptAttachments(_drainedInterrupts);
        for (const [rid, entry] of pendingAskUser) {
          if (entry.sessionId === localSessionId) {
            clearTimeout(entry.timer);
            pendingAskUser.delete(rid);
            entry.resolve({ answer: '[Session ended]' });
          }
        }
      }
      if (!isStale && effectiveTabId) {
        ws._tabBusy[effectiveTabId] = false;
        activeChatSessions.delete(effectiveTabId);
        delete ws._tabAbort[effectiveTabId];
        const tabQ = ws._tabQueue[effectiveTabId] || [];
        if (tabQ.length > 0) {
          const next = tabQ.shift();
          // Delete before running: see the table comment — losing one message on a
          // crash beats running the same turn twice.
          if (next?._dbQueueId) { try { stmts.delQueuedMsg.run(next._dbQueueId); } catch {} }
          if (tabQ.length === 0) { delete ws._tabQueue[effectiveTabId]; sessionQueues.delete(effectiveTabId); }
          try { ws.send(queuePayload(effectiveTabId)); } catch {}
          processChat(next).catch(err => log.error('processChat tab-queue error', { message: err.message }));
        } else {
          delete ws._tabQueue[effectiveTabId];
          sessionQueues.delete(effectiveTabId);
          try { ws.send(JSON.stringify({ type: 'queue_update', tabId: effectiveTabId, pending: 0, items: [] })); } catch {}
          // Fix: WS-reconnect scenario — old WS had empty queue but a newer WS (page refresh / network blip)
          // may have restored queue items from sessionQueues into its own _tabQueue (shared-ref).
          // Since the shared-ref persists after sessionQueues.delete, check sessionWatchers for a live
          // WS with pending items and fire _dequeue_next on it so the queue isn't stuck.
          setImmediate(() => {
            const watchers = sessionWatchers.get(effectiveTabId);
            if (!watchers) return;
            for (const liveWs of watchers) {
              if (liveWs !== ws && liveWs.readyState === 1 &&
                  liveWs._tabQueue?.[effectiveTabId]?.length > 0 &&
                  !liveWs._tabBusy?.[effectiveTabId] &&
                  !activeChatSessions.has(effectiveTabId) &&
                  !activeTasks.has(effectiveTabId)) {
                liveWs.emit('message', JSON.stringify({ type: '_dequeue_next', tabId: effectiveTabId }));
                break;
              }
            }
          });
        }
      } else if (!isStale) {
        ws._busy = false;
        ws._abort = null;
        if (ws._queue.length > 0) {
          const next = ws._queue.shift();
          try { ws.send(queuePayload(null)); } catch {}
          try { await processChat(next); } catch (err) { log.error('processChat legacy-queue error', { message: err.message }); }
        } else {
          try { ws.send(JSON.stringify({ type: 'queue_update', pending: 0, items: [] })); } catch {}
        }
      } else if (isStale && effectiveTabId) {
        // Fix: clean up activeChatSessions in stale path to prevent permanent session lock.
        // When WS disconnects during processChat, isStale becomes true because ws._tabAbort
        // was cleared by ws.on('close'). Without this cleanup, activeChatSessions retains the
        // session ID forever — all new messages get queued but never dequeued (stuck queue bug).
        // Only skip cleanup if a NEW processChat has taken over on this same WS (stop+new-chat
        // scenario where ws._tabAbort[effectiveTabId] holds the new controller).
        if (!ws._tabAbort?.[effectiveTabId]) {
          activeChatSessions.delete(effectiveTabId);
        }
        // Page refresh scenario: task finished on old (closed) WS but queue items
        // persist in sessionQueues. Trigger dequeue on the live WS that now owns this session.
        const pendingQueue = sessionQueues.get(effectiveTabId);
        if (pendingQueue?.length > 0) {
          setImmediate(() => {
            const watchers = sessionWatchers.get(effectiveTabId);
            if (!watchers) return;
            for (const liveWs of watchers) {
              if (liveWs.readyState === 1 &&
                  !activeChatSessions.has(effectiveTabId)) {
                liveWs.emit('message', JSON.stringify({ type: '_dequeue_next', tabId: effectiveTabId }));
                break;
              }
            }
          });
        }
      }
    }
  }

  ws.on('message', async (raw) => {
    if (!wsHasValidAuth(ws)) return;
    // JSON.parse('null') SUCCEEDS, and `msg.type` on the next line then threw inside an
    // async listener — an unhandledRejection per frame, spammable at line rate by any
    // authenticated client. Same for '123', '"str"' and '[1,2]'.
    let msg; try{msg=JSON.parse(raw)}catch{return}
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;

    if (msg.type==='start_session') {
      legacySessionId = msg.sessionId || genId();
      const existing = stmts.getSession.get(legacySessionId);
      if (existing) {
        legacyClaudeId = sanitizeSessionId(existing.claude_session_id) || undefined;
        // Don't send session_started for existing sessions — the client's session_started
        // handler resets streaming.el which destroys the just-restored _bgTxt bubble on tab switch.
        // session_started is only needed for NEW sessions (to map temp tab ID → real session ID).
      } else {
        stmts.createSession.run(legacySessionId,i18nSession(),'[]','[]',sqlVal(msg.mode)||'auto',sqlVal(msg.agentMode)||'single',sqlVal(msg.model)||'sonnet',null);
        ws.send(JSON.stringify({ type:'session_started', sessionId:legacySessionId }));
      }
      return;
    }

    // Internal: dequeue next item after page refresh (triggered by stale finally block via setImmediate)
    // Internal: dequeue next queued message after page refresh or task completion on stale WS.
    // Triggered via setImmediate + emit('message') because processChat is scoped to each WS connection.
    if (msg.type === '_dequeue_next') {
      const tabId = msg.tabId;
      if (!tabId) return;
      // Guard: session may have been deleted while dequeue was pending
      if (!stmts.getSession.get(tabId)) { sessionQueues.delete(tabId); return; }
      // isSessionLive(), NOT the two in-memory sets: those are blind to Kanban workers,
      // so a message queued BECAUSE a task held the session was dequeued and run straight
      // back into that task — the exact double-`claude --resume` race the gate prevents.
      if (ws._tabQueue[tabId]?.length > 0 && !ws._tabBusy[tabId] && !isSessionLive(tabId)) {
        const next = ws._tabQueue[tabId].shift();
        // Delete before running — the same invariant the schema states (see queued_messages)
        // and the finally-drain at the other dequeue site already honours. Leaving the row
        // here made boot-restore re-run this message on EVERY later restart, forever.
        if (next?._dbQueueId) { try { stmts.delQueuedMsg.run(next._dbQueueId); } catch {} }
        if (ws._tabQueue[tabId].length === 0) { delete ws._tabQueue[tabId]; sessionQueues.delete(tabId); }
        ws.send(queuePayload(tabId));
        processChat(next).catch(err => log.error('processChat dequeue error', { message: err.message }));
      }
      return;
    }

    if (msg.type==='chat') {
      const tabId = msg.tabId || null;
      if (tabId) {
        // Per-tab concurrency: queue if this specific tab is busy (same WS connection),
        // another WS connection is processing this session (activeChatSessions), or
        // a Telegram/task worker is processing this session (activeTasks).
        if (ws._tabBusy[tabId] || isSessionLive(tabId)) {
          if (!ws._tabQueue[tabId]) {
            ws._tabQueue[tabId] = sessionQueues.get(tabId) || [];
            sessionQueues.set(tabId, ws._tabQueue[tabId]);
          }
          // Prevent unbounded queue growth
          if (ws._tabQueue[tabId].length >= 20) {
            // Hand the text back: the composer cleared it before sending, so a bare
            // error left the user with their message gone and no way to recover it.
            ws.send(JSON.stringify({ type: 'error', error: 'Queue full (max 20). Wait for current task to finish.', tabId,
              restoreText: msg.text || '', queueRejected: true }));
            return;
          }
          msg._queueId = ++ws._queueIdCounter;
          // Persist before enqueuing, so a crash between the two cannot leave a
          // message the user believes is waiting but which exists nowhere.
          try {
            const info = stmts.addQueuedMsg.run(tabId, JSON.stringify(msg));
            msg._dbQueueId = Number(info.lastInsertRowid);
          } catch (e) { log.warn('queue persist failed', { err: e.message }); }
          ws._tabQueue[tabId].push(msg);
          ws.send(queuePayload(tabId));
          return;
        }
      } else {
        // Legacy single-tab mode
        if (ws._busy) {
          msg._queueId = ++ws._queueIdCounter;
          ws._queue.push(msg);
          ws.send(queuePayload(null));
          return;
        }
      }
      processChat(msg).catch(err => log.error('processChat error', { message: err.message })); // don't await — allows parallel tabs
      return;
    }

    // ─── Mid-task interrupt: user sends clarification to running Claude process ───
    if (msg.type === 'interrupt') {
      const tabId = msg.tabId;
      const text = (msg.text || '').trim();
      const hasAttachments = Array.isArray(msg.attachments) && msg.attachments.length > 0;
      if (!tabId || (!text && !hasAttachments)) return;

      // Nothing is running: this is not a clarification, it is a new message. Storing
      // it anyway meant it survived in memory and was injected into the NEXT,
      // unrelated run — the agent would suddenly react to a remark from a finished
      // task. The SPA sends `interrupt` while it still believes the tab is
      // generating, and the server may already have finished, so this window is
      // reached in normal use, not only under load.
      // hasRunningTask is essential here, not belt-and-braces: a Kanban task worker is
      // NOT registered in activeTasks (that map holds web and Telegram chat runs), so
      // without this check a clarification sent to a running task would be dispatched
      // as a fresh chat turn on the same session — two `claude --resume` processes on
      // one session id, which is the write race the rest of this file works to avoid.
      const _taskRunning = (() => { try { return !!stmts.hasRunningTask.get(tabId); } catch { return false; } })();
      if (!ws._tabBusy[tabId] && !activeTasks.has(tabId) && !activeChatSessions.has(tabId) && !_taskRunning) {
        log.info('[interrupt] session is idle — handling as a normal message', { tabId });
        // The client's interrupt frame carries only text/tabId/attachments (index.html:11140)
        // — no model, mode, skills, MCP or workdir. Handing that straight to processChat let
        // its destructure defaults win (skills=[] mcpServers=[] mode='auto' model='sonnet'
        // workdir=null → the global WORKDIR), and updateConfig then wrote those defaults BACK
        // onto the session row: one message sent in this window ran in the wrong directory
        // without the chat's skills and permanently destroyed its saved configuration.
        // Rebuild the turn from the session's own row instead.
        const _isess = stmts.getSession.get(tabId);
        let _isessSkills = [], _isessMcp = [];
        try { _isessSkills = JSON.parse(_isess?.active_skills || '[]'); } catch {}
        try { _isessMcp    = JSON.parse(_isess?.active_mcp    || '[]'); } catch {}
        processChat({
          type: 'chat',
          text,
          // Carry the chat's OWN dials. Omitting them makes processChat fall back to
          // the configured defaults, and updateConfig then writes those over what
          // this chat was set to — a replay would silently re-dial the chat.
          ...( _isess?.max_turns != null ? { maxTurns: _isess.max_turns } : {} ),
          ...( _isess?.effort != null ? { effort: _isess.effort } : {} ),
          tabId,
          sessionId: tabId,
          attachments: Array.isArray(msg.attachments) ? msg.attachments : undefined,
          // undefined deliberately falls through to processChat's own defaults, so a session
          // row that never stored a value behaves exactly as it did before this fix.
          model:      msg.model   || _isess?.model       || undefined,
          workdir:    msg.workdir || _isess?.workdir     || undefined,
          mode:       _isess?.mode       || undefined,
          agentMode:  _isess?.agent_mode || undefined,
          // Engine deliberately omitted — see the note on resume_interrupted. The client's
          // interrupt frame is api-only by construction; a stored 'subscription' must not
          // reroute it through the tmux engine behind the user's back.
          skills:     _isessSkills,
          mcpServers: _isessMcp,
        }).catch(err => log.error('processChat error', { message: err.message }));
        return;
      }

      // Store pending interrupt
      if (!pendingInterrupts.has(tabId)) pendingInterrupts.set(tabId, []);
      const queue = pendingInterrupts.get(tabId);
      if (queue.length >= 10) {
        ws.send(JSON.stringify({ type: 'error', error: 'Interrupt queue full (max 10).', tabId,
          restoreText: text || '', queueRejected: true }));
        return;
      }
      const interruptId = ++_interruptIdCounter;

      // Save to DB as a user message with special type, capture row ID for later delivery tracking
      let dbId = null;
      const rawAttachments = Array.isArray(msg.attachments) ? msg.attachments : [];
      const attJson = rawAttachments.length ? JSON.stringify(serializeMessageAttachments(rawAttachments)) : null;
      try { const info = stmts.addMsg.run(tabId, 'user', 'interrupt', text, null, null, null, attJson); dbId = Number(info.lastInsertRowid); } catch {}

      const savedAttachments = saveInterruptAttachments(rawAttachments, tabId, interruptId, { enrichSsh: true });

      const interruptContent = text || (savedAttachments.length ? '[See attached files]' : '');
      queue.push({
        id: interruptId,
        content: interruptContent,
        attachments: savedAttachments.length ? savedAttachments : undefined,
        createdAt: new Date().toISOString(),
        dbId,
      });

      // Confirm to client
      ws.send(JSON.stringify({ type: 'interrupt_queued', interruptId, tabId, text: interruptContent }));

      log.info('[interrupt] queued', { sessionId: tabId, interruptId, textLen: text.length, attachments: savedAttachments.length });
      return;
    }

    if (msg.type==='stop') {
      const tabId = msg.tabId;
      if (tabId && ws._tabAbort && ws._tabAbort[tabId]) {
        // Stop specific tab — immediately mark as not busy so the next chat
        // message is processed directly instead of being queued (race condition fix).
        // The stale finally guard in processChat prevents the old finally from
        // resetting _tabBusy after a new processChat has already started.
        ws._tabBusy[tabId] = false;
        activeChatSessions.delete(tabId);
        if (ws._tabQueue) ws._tabQueue[tabId] = [];
        sessionQueues.delete(tabId);
        // ...and the persisted copies, or every queued message the user just cancelled
        // comes back and runs after the next restart.
        try { stmts.delQueuedBySession.run(tabId); } catch {}
        const _stoppedInterrupts = pendingInterrupts.get(tabId);
        pendingInterrupts.delete(tabId);
        cleanupInterruptAttachments(_stoppedInterrupts);
        ws._tabAbort[tabId].abort();
        delete ws._tabAbort[tabId];
      } else if (!tabId) {
        // Legacy (no-tab) stop — only abort the legacy controller, leave tab-mode untouched
        ws._queue = [];
        if (ws._abort) ws._abort.abort();
      }
      // Clear last_user_msg so reconnect doesn't auto-retry a user-stopped task
      if (tabId) { try { stmts.clearLastUserMsg.run(tabId); } catch {} }
      // tabId present but no active controller → tab is idle, nothing to abort
      // Also stop any Kanban task running under this session
      if (tabId) {
        const runningTask = db.prepare(`SELECT id, worker_pid FROM tasks WHERE session_id=? AND status='in_progress' LIMIT 1`).get(tabId);
        if (runningTask) {
          stoppingTasks.add(runningTask.id);
          db.prepare(`UPDATE tasks SET status='cancelled', updated_at=datetime('now') WHERE id=?`).run(runningTask.id);
          const ctrl = runningTaskAborts.get(runningTask.id);
          if (ctrl) { ctrl.abort(); }
          else if (runningTask.worker_pid) { killByPid(runningTask.worker_pid); }
          log.info('ws stop aborted kanban task', { taskId: runningTask.id, sessionId: tabId });
        }
      }
      // Resolve any pending ask_user questions for this session with "[Cancelled]"
      if (tabId) {
        for (const [rid, entry] of pendingAskUser) {
          if (entry.sessionId === tabId) {
            clearTimeout(entry.timer);
            pendingAskUser.delete(rid);
            entry.resolve({ answer: '[Cancelled]' });
          }
        }
      }
    }

    // ─── Queue management: remove / edit ────────────────────────────────────
    if (msg.type === 'queue_remove') {
      const { queueId, tabId: rmTabId } = msg;
      if (queueId) {
        // Remove from per-tab queue
        for (const [tid, queue] of Object.entries(ws._tabQueue || {})) {
          const idx = queue.findIndex(m => m.queueId === queueId);
          if (idx !== -1) {
            // Drop the persisted row as well. Without this the client got a `queue_removed`
            // confirmation while the row survived, and the message the user explicitly
            // deleted executed after the next restart.
            const _rm = queue[idx];
            if (_rm?._dbQueueId) { try { stmts.delQueuedMsg.run(_rm._dbQueueId); } catch {} }
            queue.splice(idx, 1);
            if (queue.length === 0) sessionQueues.delete(tid);
            ws.send(JSON.stringify({ type: 'queue_removed', queueId, tabId: tid }));
            ws.send(queuePayload(tid));
            break;
          }
        }
        // Also check legacy queue
        const li = ws._queue.findIndex(m => m.queueId === queueId);
        if (li !== -1) {
          ws._queue.splice(li, 1);
          ws.send(JSON.stringify({ type: 'queue_removed', queueId }));
          ws.send(queuePayload(null));
        }
      }
      return;
    }

    // ─── "Send now": a queued message becomes a clarification of the turn that is running ──────
    // The user queued it to wait for the end of the turn, then decided it cannot wait. Taking it out
    // of the queue and handing it to the `interrupt` path is ONE step here, on purpose: done from the
    // browser as `queue_remove` + `interrupt` it is two frames, and a socket that drops between them
    // loses the message — gone from the queue, never delivered. Re-dispatching through the existing
    // `interrupt` handler (the way `_dequeue_next` does) keeps every rule that handler already has:
    // an idle session runs it as a normal message, the 10-item cap hands the text back, attachments
    // are saved, and the DB row is written.
    if (msg.type === 'queue_send_now') {
      const { queueId, tabId: nowTabId } = msg;
      const answer = (ok, reason) => { try { ws.send(JSON.stringify({ type: 'queue_send_now_result', queueId, tabId: nowTabId, ok, ...(reason ? { reason } : {}) })); } catch {} };
      if (typeof queueId !== 'string' || !queueId || !nowTabId) { answer(false, 'bad_request'); return; }
      // The shared per-session array is the source of truth; this socket's own reference is the same
      // array once it has queued or subscribed, but a socket that has done neither has none yet.
      const nowQueue = ws._tabQueue[nowTabId] || sessionQueues.get(nowTabId);
      const nowIdx = nowQueue ? nowQueue.findIndex(m => m.queueId === queueId) : -1;
      // Not there any more: it was dequeued into a normal turn (the running one just ended), deleted,
      // or the chat was stopped. Nothing to deliver and nothing to repair.
      if (nowIdx === -1) { answer(false, 'gone'); return; }
      // A remote (SSH) run cannot take a mid-turn clarification — the composer hides its Clarify pill
      // for the same reason. Refuse BEFORE touching the queue: the message stays where it was.
      let _nowRemote = false;
      try { _nowRemote = !!stmts.getSession.get(nowTabId)?.remote_host; } catch {}
      if (_nowRemote) { answer(false, 'unsupported'); return; }
      const [nowItem] = nowQueue.splice(nowIdx, 1);
      // The persisted copy goes with it, or the message the user just sent is run a second time
      // after the next restart (the same rule as queue_remove).
      if (nowItem?._dbQueueId) { try { stmts.delQueuedMsg.run(nowItem._dbQueueId); } catch {} }
      if (nowQueue.length === 0) sessionQueues.delete(nowTabId);
      try { ws.send(JSON.stringify({ type: 'queue_removed', queueId, tabId: nowTabId })); } catch {}
      try { ws.send(queuePayload(nowTabId)); } catch {}
      answer(true);
      ws.emit('message', JSON.stringify({ type: 'interrupt', tabId: nowTabId, text: nowItem.text || '', attachments: nowItem.attachments }));
      return;
    }

    if (msg.type === 'queue_edit') {
      const { queueId, text } = msg;
      if (queueId && text != null) {
        // Update in per-tab queues
        for (const queue of Object.values(ws._tabQueue || {})) {
          const item = queue.find(m => m.queueId === queueId);
          // Rewrite the stored payload too — _dbQueueId is stripped because it is assigned
          // after the original INSERT and boot-restore re-derives it from the row id.
          if (item) {
            item.text = text;
            if (item._dbQueueId) { try { stmts.updQueuedMsg.run(JSON.stringify({ ...item, _dbQueueId: undefined }), item._dbQueueId); } catch {} }
            break;
          }
        }
        // Also check legacy queue
        const legacyItem = ws._queue.find(m => m.queueId === queueId);
        if (legacyItem) legacyItem.text = text;
        ws.send(JSON.stringify({ type: 'queue_edited', queueId }));
      }
      return;
    }

    // ─── Session restart (manual recovery from broken sessions) ───────────
    if (msg.type === 'restart_session') {
      const sessionId = msg.sessionId || msg.tabId;
      if (!sessionId) return;

      const session = stmts.getSession.get(sessionId);
      if (!session) {
        ws.send(JSON.stringify({ type: 'error', error: 'Session not found', tabId: sessionId }));
        return;
      }

      // Recovery IS this button's job, so a live turn is aborted rather than used as
      // a reason to refuse (issue #67). The turn this is clicked on is by definition
      // one the user has given up on: a remote run whose SSH link died leaves an
      // activeTasks entry that nothing reaps — the 15s orphan sweeper explicitly skips
      // any session that has one — so refusing here left the chat locked until the
      // server was restarted, which is exactly what "Restart Session does not recover"
      // meant. Aborting is safe for a healthy turn too: it is the same signal Stop sends.
      const task = activeTasks.get(sessionId);
      if (task && !task.abortController?.signal?.aborted) {
        log.warn('session restart aborting live turn', { sessionId, source: task.source, ageMs: Date.now() - (task.startedAt || 0) });
        try { task.abortController.abort(); } catch {}
      }
      if (task) {
        // Give the aborted turn its own finally block a moment to release the session —
        // that path also flushes partial output to SQLite, which a forced delete skips.
        for (let i = 0; i < 50 && activeTasks.get(sessionId) === task; i++) await _sleepAbortable(100);
        // Backstop: a run wedged below the abort signal never returns. Identity-compare
        // so a NEW turn's entry is never the one removed.
        if (activeTasks.get(sessionId) === task) {
          activeTasks.delete(sessionId);
          log.warn('session restart reaped an unresponsive turn', { sessionId });
        }
      }
      // The cross-connection lock is released with it — otherwise the next message is
      // queued instead of run and the chat still looks dead after a "successful" restart.
      activeChatSessions.delete(sessionId);
      for (const client of wss.clients) { try { if (client._tabBusy) delete client._tabBusy[sessionId]; } catch {} }
      markActivityDirty();

      // Get user messages from the session to transfer context
      const userMessages = stmts.getMsgsLite.all(sessionId).filter(m => m.role === 'user');

      // Clear broken Claude session state so the next user turn starts truly fresh.
      try { stmts.updateClaudeId.run(null, sessionId); } catch {}
      try { stmts.clearLastUserMsg.run(sessionId); } catch {}
      try { stmts.setPartialText.run(null, sessionId); } catch {}

      // Notify client that session was successfully reset and ready for a fresh Claude session
      log.info('session restart cleared claude_session_id', { sessionId, userMessages: userMessages.length });
      ws.send(JSON.stringify({
        type: 'session_restart_done',
        sessionId,
        tabId: sessionId,
        userMessages: userMessages.length > 0
      }));
      return;
    }

    // ─── Ask User responses ──────────────────────────────────────────────────
    if (msg.type === 'ask_user_response') {
      const entry = pendingAskUser.get(msg.requestId);
      if (entry) {
        clearTimeout(entry.timer);
        pendingAskUser.delete(msg.requestId);
        entry.resolve({ answer: msg.answer || '[Empty response]' });
        // Clean up Telegram pending ask state (prevents stale intercept swallowing next message)
        _clearTelegramAskState(entry.sessionId);
      }
      return;
    }

    if (msg.type === 'ask_user_cancel') {
      const entry = pendingAskUser.get(msg.requestId);
      if (entry) {
        clearTimeout(entry.timer);
        pendingAskUser.delete(msg.requestId);
        entry.resolve({ answer: '[Skipped by user]' });
        _clearTelegramAskState(entry.sessionId);
      }
      return;
    }

    if (msg.type==='new_session') {
      ws._queue = [];
      if (ws._abort) ws._abort.abort();
      legacySessionId=null; legacyClaudeId=undefined;
      ws.send(JSON.stringify({ type:'session_reset' }));
    }

    if (msg.type==='new_session_silent') {
      // Reset server state for a specific tab without sending session_reset back
      // (used when client auto-creates a tab and sends first message)
      // Nothing to do here since processChat now uses per-message sessionId
      // Just clear legacy state if no tabId involved
    }

    // An answer button on the "Claude is waiting" banner (GitHub #131, proposal 8).
    // What may reach the pane is decided here and in answerPrompt, never by the frame:
    //   - the session must have an OPEN prompt (enginePrompts) on a LIVE turn, and the
    //     browser's promptKey must be that prompt's — a button from a withdrawn or
    //     superseded question is refused before tmux is touched;
    //   - answerPrompt re-captures the pane and re-parses it, and types one digit it
    //     computed itself only if the widget on screen is still that question.
    // Not behind the public-tunnel rule the terminal socket has: that rule stops a
    // browser getting a SHELL. This sends one digit to a widget the chat's own agent
    // drew, which this authenticated socket could already steer with a chat message.
    if (msg.type === 'engine_prompt_answer') {
      const sid = typeof msg.sessionId === 'string' ? msg.sessionId : '';
      const reply = (o) => { try { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'engine_prompt_answer_result', sessionId: sid, tabId: sid, ...o })); } catch {} };
      const open = sid ? enginePrompts.current(sid, isSessionLive(sid)) : null;
      if (!open || !open.promptKey || open.promptKey !== msg.promptKey) return reply({ ok: false, error: 'stale', promptKey: typeof msg.promptKey === 'string' ? msg.promptKey : null });
      if (_promptAnswering.has(sid)) return reply({ ok: false, error: 'busy', promptKey: open.promptKey });
      _promptAnswering.add(sid);
      try {
        const key = open.promptKey;
        // The moment a digit went in, this question is spent: every window watching the
        // chat drops its buttons for it — not only this one — and a reload replays none.
        const onSent = () => { if (enginePrompts.consume(sid, key)) broadcastToSession(sid, { type: 'engine_prompt_consumed', sessionId: sid, tabId: sid, promptKey: key }); };
        const r = await answerEnginePrompt(sid, { key, choice: msg.choice, onSent });
        log.info('engine prompt answered', { sessionId: sid, choice: Number(msg.choice), ok: r.ok, error: r.error, advanced: r.advanced });
        reply({ ...r, promptKey: key });
      } catch (e) {
        reply({ ok: false, error: 'send_failed', promptKey: open.promptKey });
      } finally { _promptAnswering.delete(sid); }
      return;
    }

    if (msg.type === 'subscribe_session') {
      const { sessionId, noCatchUp } = msg;
      if (sessionId) {
        // Allow multi-session watching: do NOT remove from other sessions.
        // Cleanup happens on WS disconnect (ws.on('close') handler).
        if (!sessionWatchers.has(sessionId)) sessionWatchers.set(sessionId, new Set());
        sessionWatchers.get(sessionId).add(ws);
        // Re-claiming a live turn is about THIS socket being a watcher — NOT about
        // replaying buffered output. `noCatchUp` only says "don't replay the buffer",
        // so both recovery actions live here, outside the branch below.
        // Before, a background tab (public/index.html subscribeAllTabs sends
        // noCatchUp:true) reconnecting mid-turn left the disconnect timer armed and
        // never re-attached the proxy: nothing streamed to the new socket and
        // TASK_DISCONNECT_TIMEOUT_MS later the server aborted a turn whose spinner the
        // user still saw as live.
        const _liveTask = activeTasks.get(sessionId);
        if (_liveTask && !_liveTask.abortController.signal.aborted) {
          if (_liveTask.cleanupTimer) { clearTimeout(_liveTask.cleanupTimer); _liveTask.cleanupTimer = null; }
          // Only take the stream over when no live socket holds it. A second window with
          // this tab in the FOREGROUND must not lose its stream to a background tab's
          // subscribe. The !noCatchUp path below re-attaches unconditionally on purpose:
          // there the user switched to the tab, so claiming the stream is the intent.
          if (noCatchUp && (!_liveTask.proxy._ws || _liveTask.proxy._ws.readyState !== 1)) {
            _liveTask.proxy.attach(ws);
            ws._tabAbort[sessionId] = _liveTask.abortController;
          }
        }
        // Catch up new subscriber with any already-running task (unless suppressed)
        if (!noCatchUp) {
          const runningTask = db.prepare(
            `SELECT * FROM tasks WHERE session_id=? AND status='in_progress' LIMIT 1`
          ).get(sessionId);
          if (runningTask && ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'task_started', taskId: runningTask.id, title: runningTask.title, tabId: sessionId }));
            const buf = taskBuffers.get(runningTask.id);
            if (buf) ws.send(JSON.stringify({ type: 'text', text: buf, tabId: sessionId }));
          } else if (!activeTasks.has(sessionId)) {
            // Check for interrupted chat session (server crash recovery).
            // Only when no live task exists in memory — prevents false interrupts on WS hiccup.
            // isSessionLive() (not activeTasks alone) because a turn that is still in the
            // pre-activeTasks phase of processChat is live, not interrupted: announcing a
            // retry there would offer to re-run a turn that is already running.
            const sess = isSessionLive(sessionId) ? null : stmts.getSession.get(sessionId);
            if (sess) offerInterruptedRecovery(ws, sessionId, sessionId, sess);
          } else {
            const activeTask = activeTasks.get(sessionId);
            // Guard: abort() may have been called (timer fired or user stopped) but the
            // subprocess hasn't exited yet so the entry is still in activeTasks.
            // Reattaching the proxy to a dying stream would leave the client waiting
            // forever for output that will never arrive.
            if (activeTask.abortController.signal.aborted) {
              // Stream is being killed — offer the turn back instead of losing it silently.
              offerInterruptedRecovery(ws, sessionId, sessionId);
            } else {
              // Chat task is running normally. The cleanup timer was already cancelled
              // above (hoisted out of this branch — it must also run for noCatchUp).
              // Replay ALL accumulated text from the start so the client never has a gap.
              // chatBuffers holds everything from onText since the session started.
              const chatBuf = chatBuffers.get(sessionId);
              if (chatBuf && ws.readyState === 1) {
                ws.send(JSON.stringify({ type: 'text', text: chatBuf, tabId: sessionId, catchUp: true }));
              }
              // Keep non-text events from proxy buffer (tool activity, done, error, status).
              // Text is already replayed via chatBuf above — discard text/thinking to avoid duplication.
              if (Array.isArray(activeTask.proxy._buffer)) {
                activeTask.proxy._buffer = activeTask.proxy._buffer.filter(raw => {
                  try { const d = JSON.parse(raw); return d.type !== 'text' && d.type !== 'thinking'; } catch { return false; }
                });
              }
              activeTask.proxy.attach(ws);
              ws._tabAbort[sessionId] = activeTask.abortController;
              if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'task_resumed', sessionId, tabId: sessionId }));
              // Re-send any pending ask_user questions for this session
              for (const [rid, entry] of pendingAskUser) {
                if (entry.sessionId === sessionId && ws.readyState === 1) {
                  ws.send(JSON.stringify({ type: 'ask_user', requestId: rid, question: entry.question, questions: entry.questions, tabId: sessionId }));
                }
              }
            }
          }
        }
        // A subscription turn blocked on a TUI prompt announced it once; a page reloaded
        // since then saw neither that frame nor kept the tab state that redraws the
        // banner (#130). Not for noCatchUp: a background tab that never reloaded still
        // holds the prompt and would only get the notification a second time.
        if (!noCatchUp && ws.readyState === 1) {
          const _openPrompt = enginePrompts.replay(sessionId, isSessionLive(sessionId));
          if (_openPrompt) { try { ws.send(JSON.stringify(_openPrompt)); } catch {} }
        }
        // Cancel any pending delayed cleanup — a live WS is reclaiming this session
        const _cleanupTimer = sessionQueueCleanupTimers.get(sessionId);
        if (_cleanupTimer) { clearTimeout(_cleanupTimer); sessionQueueCleanupTimers.delete(sessionId); }
        // Fix: clean up orphaned activeChatSessions entry on subscribe.
        // A previous WS disconnect during processChat can leave activeChatSessions with a stale
        // entry that permanently blocks queue dequeue. Detect: session is in activeChatSessions
        // but no live WS has _tabBusy=true and no activeTasks entry exists → orphaned lock.
        if (activeChatSessions.has(sessionId) && !activeTasks.has(sessionId)) {
          let _anyBusy = false;
          for (const client of wss.clients) {
            if (client._tabBusy?.[sessionId]) { _anyBusy = true; break; }
          }
          if (!_anyBusy) {
            activeChatSessions.delete(sessionId);
            log.warn('subscribe: cleaned orphaned activeChatSessions', { sessionId });
          }
        }
        // Restore queue from persistent storage (survives page refresh / WS reconnect)
        if (!ws._tabQueue[sessionId]?.length && sessionQueues.has(sessionId) && sessionQueues.get(sessionId).length > 0) {
          ws._tabQueue[sessionId] = sessionQueues.get(sessionId); // shared ref
        }
        // Re-send queue state so client can restore queued message badges after tab switch
        if (ws._tabQueue?.[sessionId]?.length > 0 && ws.readyState === 1) {
          ws.send(queuePayload(sessionId));
          // If the session is idle (task already finished while WS was disconnected),
          // immediately start processing the first queued item.
          if (!ws._tabBusy[sessionId] && !activeTasks.has(sessionId) && !activeChatSessions.has(sessionId)) {
            setImmediate(() => {
              if (ws.readyState === 1) {
                ws.emit('message', JSON.stringify({ type: '_dequeue_next', tabId: sessionId }));
              }
            });
          }
        }
      }
      return;
    }

    // ─── Task Dispatch: decompose + dispatch to Kanban ─────────────────────
    if (msg.type === 'dispatch_plan') {
      (async () => {
        try {
          const { text, plan, agents, sessionId, workdir, model, tabId, effort = null } = msg;
          let finalPlan, finalAgents;

          // Save user's dispatch text to DB (so it survives page refresh)
          if (text && sessionId) {
            try { stmts.addMsg.run(sessionId, 'user', 'text', text, null, null, null, null); } catch {}
          }

          if (plan && agents?.length) {
            // Mode 1: Plan already provided (from agent_plan card "📋 Kanban" button)
            finalPlan = plan;
            finalAgents = agents;
          } else if (text) {
            // Mode 2: Decompose first (from "Plan" agent mode)
            ws.send(JSON.stringify({ type: 'agent_status', agent: 'orchestrator', status: 'Planning...', statusKey: 'agent.planning', ...(tabId ? { tabId } : {}) }));

            const effectiveWorkdir = workdir || WORKDIR;
            const cli = new ClaudeCLI({ cwd: effectiveWorkdir });
            const planPrompt = `You are a lead architect. Break this into 2-5 subtasks. Respond ONLY in JSON:\n{"plan":"...","agents":[{"id":"agent-1","role":"...","task":"...","depends_on":[]}]}\n\nTASK: ${text}`;

            // Mirror runMultiAgent's plan schema so the Kanban dispatcher gets the
            // same structured-output guarantee — no regex extraction, no fallback.
            const planSchema = {
              type: 'object',
              properties: {
                plan: { type: 'string' },
                agents: {
                  type: 'array',
                  minItems: 1,
                  maxItems: MULTI_AGENT_MAX_PLAN,
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      role: { type: 'string' },
                      task: { type: 'string' },
                      depends_on: { type: 'array', items: { type: 'string' } },
                    },
                    required: ['id', 'role', 'task'],
                  },
                },
              },
              required: ['plan', 'agents'],
            };

            const session = sessionId ? stmts.getSession.get(sessionId) : null;
            let planText = '';

            await new Promise(resolve => {
              let done = false;
              // Same hardening as runMultiAgent's plan call: tools='' disables built-in tools,
              // settingSources='' skips CLAUDE.md + skills, --json-schema makes the model emit
              // via the synthetic StructuredOutput tool — captured in .onTool below.
              cli.send({ prompt: planPrompt, sessionId: sanitizeSessionId(session?.claude_session_id), model: model || 'sonnet', maxTurns: 1, allowedTools: [], tools: '', settingSources: '', jsonSchema: planSchema })
                .onText(t => { planText += t; })
                .onTool((name, input) => { if (name === 'StructuredOutput' && input) planText = typeof input === 'string' ? input : JSON.stringify(input); })
                .onError(() => { if (!done) { done = true; resolve(); } })
                .onDone(() => { if (!done) { done = true; resolve(); } });
            });

            try {
              const m = planText.match(/\{[\s\S]*\}/);
              const parsed = m ? JSON.parse(m[0]) : null;
              finalPlan = parsed?.plan;
              finalAgents = parsed?.agents;
            } catch {}

            if (!finalAgents?.length) {
              ws.send(JSON.stringify({ type: 'error', error: 'Failed to decompose task into subtasks', ...(tabId ? { tabId } : {}) }));
              return;
            }

            // Show plan in chat & save as agent_plan message (restorable on refresh)
            ws.send(JSON.stringify({ type: 'agent_plan', plan: finalPlan, agents: finalAgents.map(a => ({ id: a.id, role: a.role, task: a.task, depends_on: a.depends_on || [] })), dispatched: true, ...(tabId ? { tabId } : {}) }));
            try {
              if (sessionId) {
                const agentPlanJson = JSON.stringify({ plan: finalPlan, agents: finalAgents.map(a => ({ id: a.id, role: a.role, task: a.task, depends_on: a.depends_on || [] })), dispatched: true });
                stmts.addMsg.run(sessionId, 'assistant', 'agent_plan', agentPlanJson, null, 'orchestrator', null, null);
              }
            } catch {}
          } else {
            ws.send(JSON.stringify({ type: 'error', error: 'No plan or text provided for dispatch', ...(tabId ? { tabId } : {}) }));
            return;
          }

          // Save agent_plan to DB for Mode 1 (plan from 📋 Kanban button — wasn't saved above)
          if (plan && agents?.length && sessionId) {
            try {
              const agentPlanJson = JSON.stringify({ plan: finalPlan, agents: finalAgents.map(a => ({ id: a.id, role: a.role, task: a.task, depends_on: a.depends_on || [] })), dispatched: true });
              stmts.addMsg.run(sessionId, 'assistant', 'agent_plan', agentPlanJson, null, 'orchestrator', null, null);
            } catch {}
          }

          // Sanitise before ANY of this. Mode 1 takes `agents` verbatim off the WebSocket
          // frame — no schema touches it — and Mode 2's schema is advisory the same way the
          // chat planner's is. A duplicate id is the sharp one here: it survives
          // computeWaves, but `idMap` keeps only the last genuine task id for it, so the
          // earlier duplicate's row is created against an id that another agent now owns.
          finalAgents = sanitizePlan(finalAgents, MULTI_AGENT_MAX_PLAN);
          if (!finalAgents.length) {
            ws.send(JSON.stringify({ type: 'error', error: 'Plan has no usable agents', ...(tabId ? { tabId } : {}) }));
            return;
          }

          // Unrunnable-plan check, through the SAME scheduler the chat path uses.
          // This was a private DFS, and it disagreed with computeWaves on exactly one
          // input: a depends_on naming an id that is not in the plan. DFS read
          // `adj[ghost] || []`, saw no cycle and let the plan through — and `realDeps`
          // below then dropped the edge with .filter(Boolean), so the task ran as if it
          // had never had a dependency. The chat path calls the same plan "Circular deps"
          // and refuses to start it. One plan, two opposite behaviours; now one.
          const { stuck } = computeWaves(finalAgents);
          if (stuck.length) {
            ws.send(JSON.stringify({ type: 'error', error: `Plan cannot run: ${stuck.join(', ')} — circular or unresolvable dependency`, ...(tabId ? { tabId } : {}) }));
            return;
          }

          // Create chain session + tasks
          const chainId = genId();
          const source = sessionId ? stmts.getSession.get(sessionId) : null;
          const chainSessionId = genId();
          // Byte-for-byte the same shape as the HTTP dispatch door; splitting the two
          // is how they drift apart. This frame has no `res`, so GIT_UNAVAILABLE — and
          // only that — degrades to the project root; every other failure is reported
          // on the error channel and the dispatch stops.
          let _wdchain;
          try { _wdchain = setupChainWorktree(chainId, workdir); }
          catch (e) {
            // Degrade ONLY for the one condition that means "this deployment has no
            // git" — the same condition the other three doors answer 400 for. Any
            // other failure (a lock, a read-only mount, a broken identity) would
            // silently create the chain in the project root and report success, and
            // this frame has an error channel of its own.
            if (e?.code !== 'GIT_UNAVAILABLE') {
              log.error('dispatch chain worktree failed', { chainId, err: e?.message });
              try { ws.send(JSON.stringify({ type: 'error', error: `Could not prepare an isolated worktree: ${e?.message || 'git failed'}`, tabId })); } catch {}
              return;
            }
            log.warn('dispatch chain not isolated — git unavailable', { chainId });
            _wdchain = { workdir: sqlVal(workdir) || null, applyChain() {}, applySession() {}, applyTask() {} };
          }
          const _wdchainWd = _wdchain.workdir;
          stmts.createSession.run(
            chainSessionId,
            (finalPlan || 'Task chain').substring(0, 200),
            source?.active_mcp || '[]',
            source?.active_skills || '[]',
            'auto', 'single', sqlVal(model) || 'sonnet',
            _wdchainWd
          );
          _wdchain.applySession(chainSessionId);
          // Register chain in task_chains table
          stmts.createChain.run(chainId, (finalPlan || 'Task chain').substring(0, 200),
            _wdchainWd, sqlVal(model) || 'sonnet', 'auto', 'single', UNATTENDED_MAX_TURNS,
            chainSessionId, null, null, null, sessionId || null, 0, sqlVal(effort) || null);
          _wdchain.applyChain();
          // Chain gets its OWN Claude session — first task starts fresh,
          // subsequent tasks --resume from the chain's session (NOT the source chat's).
          // Sharing claude_session_id with source chat causes context mixing chaos.

          // First pass: assign real IDs (handles forward references in depends_on)
          const idMap = {};
          for (const a of finalAgents) idMap[a.id] = genId();
          const created = [];

          db.transaction(() => {
            for (let i = 0; i < finalAgents.length; i++) {
              const a = finalAgents[i];
              const taskId = idMap[a.id];
              const realDeps = (a.depends_on || []).map(d => idMap[d]).filter(Boolean);
              stmts.createTask.run(
                taskId,
                (a.role || 'Subtask').substring(0, 200),
                (a.task || '').substring(0, MAX_TASK_TEXT),
                '', 'todo', i, chainSessionId, _wdchainWd,
                sqlVal(model) || 'sonnet', 'auto', 'single', UNATTENDED_MAX_TURNS, null,
                realDeps.length ? JSON.stringify(realDeps) : null,
                chainId, sessionId || null,
                null, null, null,  // scheduled_at, recurrence, recurrence_end_at
                // `a.effort` / `a.run_engine` are per-agent overrides that no current plan
                // source actually produces — neither planSchema asks for them. Kept as the
                // hook they were written to be: adding the fields to the schema is all it
                // takes to make them live. Until then both fall through to the chain value.
                sqlVal(a.effort || effort) || null,
                sqlVal(a.run_engine || source?.run_engine) || null  // run_engine: per-agent override else inherit source session
              ,
          null // bot_id — commit a38e2a4 added this column to the INSERT but updated only
                // one of the six call sites, so this path threw "Too few parameter values"
                // on better-sqlite3 (HTTP 500) and silently bound NULL on node:sqlite.
                // No bot id is in scope here; passing NULL preserves the intended behaviour.
        );
              _wdchain.applyTask(taskId);
              created.push(stmts.getTask.get(taskId));
            }
          })();

          setImmediate(processQueue);

          // Notify client
          const _kanbanCtx = tabId ? getNotificationContext(tabId) : { sessionTitle: null, projectName: null };
          ws.send(JSON.stringify({
            type: 'notification', level: 'success',
            title: 'Dispatched to Kanban',
            detail: `${created.length} tasks created`,
            ...(tabId ? { tabId } : {}),
            sessionTitle: _kanbanCtx.sessionTitle, projectName: _kanbanCtx.projectName,
          }));

          // Send chain info so frontend can render progress widget
          ws.send(JSON.stringify({
            type: 'chain_dispatched',
            chain_id: chainId,
            session_id: chainSessionId,
            tasks: created.map(t => ({ id: t.id, title: t.title, status: t.status, depends_on: t.depends_on })),
            ...(tabId ? { tabId } : {}),
          }));

          // Auto-watch the chain session to stream results back to source chat
          if (!sessionWatchers.has(chainSessionId)) sessionWatchers.set(chainSessionId, new Set());
          sessionWatchers.get(chainSessionId).add(ws);

          log.info('Plan dispatched via WS', { chainId, count: created.length });
        } catch (e) {
          log.error('dispatch_plan error', { error: e.message });
          ws.send(JSON.stringify({ type: 'error', error: `Dispatch failed: ${e.message}`, ...(msg.tabId ? { tabId: msg.tabId } : {}) }));
        }
      })();
      return;
    }

    // The ONLY path that re-runs an interrupted turn. Explicit by construction — the client
    // sends it from a button, never on its own. The turn is rebuilt from the SESSION's stored
    // config, not from whatever the browser currently has selected: the old auto-retry re-sent
    // with the live toolbar's model/mode/skills, so a turn started on opus in planning mode
    // came back as haiku in auto.
    if (msg.type === 'resume_interrupted') {
      const sessionId = msg.sessionId || msg.tabId;
      if (!sessionId) return;
      // A plain `chat` in this position gets QUEUED (see the busy check on the chat path);
      // resume used to go straight to processChat, so pressing Resume while the session had
      // become live again started a SECOND `claude --resume` on the same session and workdir.
      // That is the very dual-run this whole fix exists to prevent — the atomic claim only
      // guards against a second Resume, not against a turn that started by another route.
      if (isSessionLive(sessionId) || ws._tabBusy?.[sessionId]) {
        ws.send(JSON.stringify({ type: 'task_interrupted', sessionId, tabId: sessionId }));
        return;
      }
      const sess = stmts.getSession.get(sessionId);
      // Already claimed by another tab/device, or reaped meanwhile: a promptless
      // task_interrupted makes the other card disappear instead of leaving it armed.
      if (!sess?.last_user_msg) {
        ws.send(JSON.stringify({ type: 'task_interrupted', sessionId, tabId: sessionId }));
        return;
      }
      // Server-side ceiling. The client-side cap was per-WS-connection only (a page reload
      // reset it), so it never bounded anything; this does.
      if ((sess.retry_count || 0) >= INTERRUPT_MAX_RETRIES) {
        try { stmts.clearLastUserMsg.run(sessionId); } catch {}
        ws.send(JSON.stringify({ type: 'error', error: `Recovery cancelled — this turn already failed ${INTERRUPT_MAX_RETRIES} times.`, tabId: sessionId }));
        ws.send(JSON.stringify({ type: 'task_interrupted', sessionId, tabId: sessionId }));
        return;
      }
      // Claim BEFORE spawning anything: two devices racing on the same offer must produce
      // exactly one run, not one run plus one queued duplicate.
      let _claimed = false;
      try { _claimed = stmts.claimLastUserMsg.run(sessionId).changes === 1; }
      catch (e) { log.error('claimLastUserMsg failed', { sessionId, err: e.message }); }
      if (!_claimed) {
        ws.send(JSON.stringify({ type: 'task_interrupted', sessionId, tabId: sessionId }));
        return;
      }
      let _rmcp = [], _rskills = [];
      try { _rmcp    = JSON.parse(sess.active_mcp    || '[]'); } catch {}
      try { _rskills = JSON.parse(sess.active_skills || '[]'); } catch {}
      log.info('resume_interrupted', { sessionId, attempt: (sess.retry_count || 0) + 1 });
      // retry:true — the user bubble is already in `messages` from the original turn, so
      // processChat's retry branch skips addMsg and does the incrementRetry for us.
      processChat({
        type: 'chat', text: sess.last_user_msg,
        // Same reason as the idle-interrupt replay: without these the recovery run
        // uses the configured defaults AND persists them over this chat's values.
        ...( sess.max_turns != null ? { maxTurns: sess.max_turns } : {} ),
        ...( sess.effort != null ? { effort: sess.effort } : {} ),
        tabId: sessionId, sessionId, retry: true,
        skills: _rskills, mcpServers: _rmcp,
        mode: sess.mode || 'auto', agentMode: sess.agent_mode || 'single',
        model: sess.model || 'sonnet',
        workdir: sess.workdir || undefined,
        // Engine is deliberately NOT taken from the session row. The client sends
        // `engine: 'api'` on every chat (Subscription is paused per-turn in the UI), so
        // replaying a stored 'subscription' here would silently route the turn through the
        // tmux engine for a message the UI considers API-only — and updateConfig would then
        // write that engine back onto the row.
      }).catch(err => log.error('resume_interrupted processChat error', { message: err.message }));
      return;
    }

    // User declined the offer. Drop the flag for good — reopening the chat must not ask
    // again, otherwise "no" would only ever mean "not right now".
    if (msg.type === 'dismiss_interrupted') {
      const sessionId = msg.sessionId || msg.tabId;
      if (sessionId) { try { stmts.clearLastUserMsg.run(sessionId); } catch {} }
      return;
    }

    if (msg.type === 'resume_task') {
      const { sessionId, tabId } = msg;
      const task = activeTasks.get(sessionId);
      if (task) {
        // Guard: abort() may have been called (user stopped, or idle timer fired) but the
        // subprocess hasn't exited yet so the entry is still in activeTasks.
        if (task.abortController.signal.aborted) {
          if (!offerInterruptedRecovery(ws, sessionId, tabId)) {
            ws.send(JSON.stringify({ type: 'task_lost', sessionId, tabId }));
          }
        } else {
          // Task is still running — cancel cleanup timer and re-attach to new WS
          if (task.cleanupTimer) { clearTimeout(task.cleanupTimer); task.cleanupTimer = null; }
          // Replay all accumulated text before re-attaching so the client has no gap
          const chatBuf = chatBuffers.get(sessionId);
          if (chatBuf && ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'text', text: chatBuf, tabId: tabId || sessionId, catchUp: true }));
          }
          // Keep non-text events (tool, done, error, status) — discard text/thinking
          // to avoid duplication with chatBuf replay above
          if (Array.isArray(task.proxy._buffer)) {
            task.proxy._buffer = task.proxy._buffer.filter(raw => {
              try { const d = JSON.parse(raw); return d.type !== 'text' && d.type !== 'thinking'; } catch { return false; }
            });
          }
          task.proxy.attach(ws);
          if (tabId) ws._tabAbort[tabId] = task.abortController;
          ws.send(JSON.stringify({ type: 'task_resumed', sessionId, tabId }));
        }
      } else {
        // Task not in memory — check if it was interrupted (server crash)
        if (!offerInterruptedRecovery(ws, sessionId, tabId)) {
          ws.send(JSON.stringify({ type: 'task_lost', sessionId, tabId }));
        }
      }
      return;
    }
  });

  ws.on('close', () => {
    log.info('ws disconnected', { clients: wss.clients.size });
    ws._queue = [];
    // Clean up session watchers
    for (const [sid, set] of sessionWatchers) { set.delete(ws); if (!set.size) sessionWatchers.delete(sid); }
    // Detach from active task proxies — tasks keep running in background
    for (const [sid, task] of activeTasks) {
      if (task.proxy._ws === ws) {
        task.proxy.detach();
        if (TASK_DISCONNECT_TIMEOUT_MS > 0 && !task.cleanupTimer) {
          task.cleanupTimer = setTimeout(() => {
            log.info('task disconnect timeout, aborting', { sessionId: sid });
            try { task.abortController.abort(); } catch {}
            activeTasks.delete(sid);
          }, TASK_DISCONNECT_TIMEOUT_MS);
        }
      }
    }
    // Abort legacy (no-tab) session tasks only
    if (ws._abort) { ws._abort.abort(); ws._abort = null; }
    // WS-1: clean up per-tab state — abort CLI runs that are NOT tracked in activeTasks.
    // Sessions in activeTasks have a disconnect timeout (TASK_DISCONNECT_TIMEOUT_MS,
    // default 30 min, 0 = never) and can be reattached on reconnect. A run is only
    // registered there after prompt classification, so this loop also covers the first
    // seconds of a run — TASK_DISCONNECT_TIMEOUT_MS=0 must be honoured here too, or
    // "never abort on disconnect" would silently not hold for a run that just started.
    if (TASK_DISCONNECT_TIMEOUT_MS > 0) {
      for (const [tid, ac] of Object.entries(ws._tabAbort || {})) {
        if (!activeTasks.has(tid)) { try { ac.abort(); } catch {} }
      }
    }
    // Clean up orphaned sessionQueues entries: if no other watcher and no active task,
    // the queue will never be processed — schedule delayed removal to prevent memory leak.
    // Delay is needed because on page refresh the new WS hasn't subscribed yet when the
    // old WS close fires, creating a race where the queue is deleted before reconnect.
    for (const tid of Object.keys(ws._tabQueue || {})) {
      const watchers = sessionWatchers.get(tid);
      const hasOtherWatcher = watchers && [...watchers].some(w => w !== ws && w.readyState === 1);
      if (!hasOtherWatcher && !activeTasks.has(tid)) {
        const q = sessionQueues.get(tid);
        if (!q || q.length === 0) {
          // Empty queue — delete immediately, no data to preserve
          sessionQueues.delete(tid);
        } else {
          // Non-empty queue — delay cleanup to give reconnecting WS time to reclaim it
          if (!sessionQueueCleanupTimers.has(tid)) {
            const timer = setTimeout(() => {
              sessionQueueCleanupTimers.delete(tid);
              const currentWatchers = sessionWatchers.get(tid);
              const hasLiveWatcher = currentWatchers && [...currentWatchers].some(w => w.readyState === 1);
              if (!hasLiveWatcher && !activeTasks.has(tid)) {
                sessionQueues.delete(tid);
              }
            }, 30_000);
            sessionQueueCleanupTimers.set(tid, timer);
          }
        }
      }
    }
    ws._tabAbort = {};
    ws._tabBusy  = {};
    ws._tabQueue = {};
  });
});

// Seed default slash commands on startup so they are available immediately
// (not deferred until the first config-write operation).
loadConfig();

// Initialize tunnel manager
initTunnelManager();

// Start Telegram bot if configured
initTelegramBot();

// Restore delegations from .crosswork/*/state.json (survives server restarts)
restoreDelegations();

// Terminal error handler — MUST be last (after every route). Returns JSON
// instead of leaking an HTML stack trace with filesystem paths on e.g. a
// malformed JSON body (audit H7).
app.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err?.status || err?.statusCode || 500;
  const body = err?.type === 'entity.parse.failed' ? { error: 'invalid_json' }
             : err?.type === 'entity.too.large' ? { error: 'payload_too_large' }
             : { error: 'internal_error' };
  try { log.warn('request error', { status, msg: err?.message }); } catch {}
  res.status(status).json(body);
});

// ─── Terminal reaper ─────────────────────────────────────────────────────────
// Agents are expensive and tmux is not — measured RSS: opencode ~1.8 GB, claude
// ~1 GB, tmux server 3.7 MB. So the target is the agent process.
//
// Every check short-circuits to "keep", cheapest first:
//   1. attached          — somebody is watching
//   2. session age       — never reap something just created
//   3. window_activity   — cheap idle filter. NOT session_activity: that one does
//                          not move when the pane produces output (measured), so a
//                          reaper built on it would kill working agents.
//   4. pane hash x2      — the decisive busy check. A redrawing pane means the
//                          agent is working, and killing it mid-edit can leave a
//                          half-written file on disk. Resume restores the
//                          conversation; it does not restore that file.
function startTerminalReaper({ intervalMs = 60000 } = {}) {
  if (!termBridge.tmuxAvailable()) return null;
  const tick = async () => {
    try {
      const cfg = loadConfig();
      if (cfg.terminal?.enabled !== true) return;
      const idleThresholdSec = Math.max(60, (cfg.terminal?.idleTimeoutMin ?? 30) * 60);
      const maxLive = cfg.terminal?.maxLive ?? 3;

      const live = termBridge.listTerminalSessions()
        .map(name => ({ name, ...termBridge.sessionInfo(name) }))
        .filter(s => s.exists);
      if (!live.length) return;

      // Over-cap sessions are closed because of the cap, not because they are idle
      // long enough — so they skip the idle threshold but still face the busy check.
      const overflow = new Set(pickOverflow(live, maxLive));
      const candidates = live.filter(s => overflow.has(s.name)
        || isReapCandidate({ attached: s.attached, idleSec: s.activityAgeSec, sessionAgeSec: s.ageSec, idleThresholdSec }));
      if (!candidates.length) return;

      const first = new Map();
      for (const s of candidates) first.set(s.name, termBridge.paneHash(s.name));
      await new Promise(r => setTimeout(r, 3000));

      for (const s of candidates) {
        const info = termBridge.sessionInfo(s.name);
        if (!info.exists || info.attached > 0) continue;   // someone connected meanwhile
        const decided = shouldReap({
          attached: info.attached,
          idleSec: info.activityAgeSec,
          sessionAgeSec: info.ageSec,
          paneHashA: first.get(s.name),
          paneHashB: termBridge.paneHash(s.name),
          idleThresholdSec: overflow.has(s.name) ? 0 : idleThresholdSec,
          minAgeSec: overflow.has(s.name) ? 0 : undefined,
        });
        if (!decided) continue;
        const sid = s.name.slice('ccsterm-'.length);
        // Keep the picture the user last saw: it is replayed on the next open.
        termBridge.saveScrollback(s.name, path.join(os.tmpdir(), `ccsterm-sb-${sid}.txt`));
        termBridge.killSession(s.name);
        log.info('terminal session reaped', { name: s.name, idleSec: info.activityAgeSec, overCap: overflow.has(s.name) });
      }
    } catch (e) {
      log.warn('terminal reaper failed', { msg: e?.message });
    }
  };
  return setInterval(tick, intervalMs);
}

// Restore queued chat messages left by a previous process. They never started —
// dequeue deletes the row before the run begins — so re-queuing them cannot
// duplicate work. They land in sessionQueues and the next WebSocket that owns the
// session drains them, exactly as a live queue would.
try {
  const rows = stmts.allQueuedMsgs.all();
  if (rows.length) {
    let restored = 0;
    for (const row of rows) {
      let msg = null;
      try { msg = JSON.parse(row.payload); } catch { }
      if (!msg || !row.session_id) { try { stmts.delQueuedMsg.run(row.id); } catch {} ; continue; }
      msg._dbQueueId = row.id;
      if (!sessionQueues.has(row.session_id)) sessionQueues.set(row.session_id, []);
      sessionQueues.get(row.session_id).push(msg);
      restored++;
    }
    if (restored) log.info('restored queued messages from a previous run', { count: restored });
  }
} catch (e) { log.warn('queue restore failed', { err: e.message }); }

// The `tmux -C` clients are children of this process and SURVIVE a studio restart,
// staying attached and pinning session_attached above zero — which would stop the
// reaper from ever firing. Drop them before anything else can attach.
try {
  if (termBridge.tmuxAvailable()) {
    for (const name of termBridge.listTerminalSessions()) termBridge.detachClients(name);
  }
} catch {}

// Upgrade aid for the socket move (subscription engine: default socket → `ccstudio`).
// Sessions started by an older build are still alive on the default tmux server and
// are now invisible to the engine, which simply respawns them with `--resume <cid>` —
// correct for the conversation, but the old TUI keeps the same transcript open. Warn
// once so the user can close them; deliberately never killed from here, since the
// default socket belongs to the user, not to this project.
try {
  const orphans = listOrphanedDefaultSocketSessions();
  if (orphans.length) {
    log.warn('subscription-engine tmux sessions found on the DEFAULT tmux socket — they are left over from a build before the socket move and are no longer used. Close them with: tmux kill-session -t <name>', { sessions: orphans });
  }
} catch {}

startTerminalReaper({ intervalMs: 60000 });

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`\n❌ Port ${PORT} is already in use — another process is listening on ${HOST}:${PORT}.`);
    console.error('   Stop it, or start this server with a different PORT.\n');
  } else {
    console.error('❌ Server failed to start:', err && err.message ? err.message : err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  if (!HOST_IS_LOOPBACK) {
    console.warn(`\n\u26a0\ufe0f  Listening on ${HOST}:${PORT} — reachable from the network.`);
    console.warn('   Everyone who can reach this port is one password away from a shell on this machine.');
  }
  // Printed for a LAN bind and also behind a reverse proxy on loopback — in both
  // cases a first-run request can arrive with a non-loopback req.ip and be asked
  // for the code, so the code has to exist somewhere the owner can read it.
  if (!auth.isSetupDone() && (!HOST_IS_LOOPBACK || TRUST_PROXY_ENV)) {
    console.warn(`\n\ud83d\udd11 Setup is not done yet. From this machine open http://localhost:${PORT}/setup`);
    console.warn(`   From any other device you also need this one-time code: ${auth.getSetupCode()}`);
    console.warn('   It is printed here only, and stops working once the account exists.\n');
  }
  log.info('server started', {
    host:      HOST,
    port:      PORT,
    url:       `http://localhost:${PORT}`,
    workdir:   WORKDIR,
    // Resolved, not raw: MAX_TASK_WORKERS goes through Math.max(1, parseInt(…)), so a
    // typo ("one", "1 ") silently becomes the default and the operator had no way to
    // see it. Asked for in issue #90.
    taskWorkers: MAX_TASK_WORKERS,
    setup:     auth.isSetupDone() ? 'done' : 'required',
    nodeEnv:   process.env.NODE_ENV || 'development',
    logLevel:  process.env.LOG_LEVEL || 'info',
    telegram:  telegramBot?.isRunning() ? 'running' : 'off',
    tunnel:    tunnelManager?.isRunning() ? tunnelManager.getStatus().publicUrl : 'off',
  });
});

// Safety net: log unhandled rejections instead of crashing the process.
// All known async paths have explicit .catch() — this catches any that slipped through.
process.on('unhandledRejection', (reason) => {
  log.error('unhandledRejection', { message: reason?.message || String(reason), stack: reason?.stack });
});

// Same net for synchronous throws that reach the top: a setInterval callback
// (cleanOldUploads, runDatabaseMaintenance, the terminal reaper), an EventEmitter 'error'
// with no listener, an fs.watch callback. Node's default is print + exit(1), and exiting is
// the wrong default HERE: of the three ways this ships, only Docker has a supervisor
// (`restart: unless-stopped`). Electron merely logs the exit code and `npx
// claude-code-studio` has nothing at all — there, exit(1) takes every live chat, tmux
// viewer, SSH session and the Telegram poll with it, and nothing brings them back.
//
// The usual objection (continuing leaves undefined state) is narrow in this codebase:
// every DB write is synchronous and both transaction paths roll back on throw, and there
// are no .iterate() cursors to strand. Same trade the ws 'error' listener already makes.
//
// Installed HERE, after server.listen(), deliberately — a throw during module init still
// crashes, which is correct for a server that cannot come up at all.
//
// CCS_EXIT_ON_UNCAUGHT=1 restores exit(1) for anyone running under a supervisor that
// restarts faster than a wedged process degrades.
process.on('uncaughtException', (err, origin) => {
  log.error('uncaughtException', { origin, message: err?.message || String(err), stack: err?.stack });
  if (process.env.CCS_EXIT_ON_UNCAUGHT === '1') {
    try { db.pragma('optimize'); db.close(); } catch {}
    process.exit(1);
  }
});

// ─── Graceful shutdown ────────────────────────────────────────────────────
function gracefulShutdown(signal) {
  console.log(`\n⚠️  ${signal} received — shutting down gracefully…`);

  // 0. Stop tunnel first (close external access immediately)
  if (tunnelManager?.isRunning()) { tunnelManager.stop(); }

  // 0b. Stop Telegram bot
  if (telegramBot) { telegramBot.stop(); telegramBot = null; }

  // 0c. Close delegation watchers
  for (const [, d] of activeDelegations) {
    if (d.watcher) { try { d.watcher.close(); } catch {} }
  }
  activeDelegations.clear();

  // 1. Abort all running Claude subprocesses
  // Kanban task workers first — they hold their own AbortControllers and are NOT
  // reachable through wss.clients (a scheduled task has no browser socket behind it).
  // Without this they were left to be reaped by the worker_pid sweep on the NEXT boot.
  for (const ac of runningTaskAborts.values()) { try { ac.abort(); } catch {} }
  wss.clients.forEach(ws => {
    ws._queue = [];
    if (ws._abort) { try { ws._abort.abort(); } catch {} }
    if (ws._tabAbort) { Object.values(ws._tabAbort).forEach(ac => { try { ac.abort(); } catch {} }); }
    // Close WebSocket with "server going down" code so clients reconnect
    try { ws.close(1001, 'Server shutting down'); } catch {}
  });

  // 2. Force-exit after 10 s if server.close() hangs (long-lived WS connections)
  const forceExit = setTimeout(() => {
    console.error('⚠️  Force exit after 10 s timeout');
    try { db.pragma('optimize'); db.close(); } catch {}
    process.exit(1);
  }, 10000);
  forceExit.unref(); // don't keep the event loop alive just for this timer

  // 3. Stop accepting new HTTP connections; wait for in-flight requests.
  // The exit is deliberately delayed past claude-cli.js's SIGTERM→SIGKILL escalation
  // (3 s): exiting the instant server.close() fires used to orphan subprocesses that
  // had been signalled but not yet reaped, and cut off the save phase of a turn that
  // was one tick away from writing its text.
  server.close(() => {
    // NOT unref'd on purpose: this timer is the only thing holding the loop open, and
    // its whole job is to make the process wait out the escalation instead of exiting.
    setTimeout(() => {
      clearTimeout(forceExit);
      // Both calls are guarded: a throw from db.close() used to skip the exit(0) below
      // and leave the process alive until the 10 s force-exit fired.
      try { db.pragma('optimize'); db.close(); } catch {} // update query planner stats
      console.log('✅ Shutdown complete');
      process.exit(0);
    }, 3500);
  });
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));
