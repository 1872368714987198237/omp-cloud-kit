#!/usr/bin/env node
/**
 * omp-swarm v2: Persistent, steerable, RAM-aware, guardrail-enforced multi-worker controller
 * for Oh My Pi (omp --mode rpc). Unified Windows + Linux implementation.
 *
 * Hard provider quotas:
 *   - openkodo (DeepSeek V4.1 Flash): max 6 concurrent workers (default thinking: high)
 *   - zai-coding-cn (GLM-5.4):        max 2 concurrent workers (default thinking: high; low BLOCKED)
 * Programmatic worker guardrails (via trusted worker-guard.mjs extension):
 *   - Hard file-ownership whitelist (--allow-write / --forbid-write)
 *   - Worktree read/write jail (enabled by default for builder/game-reverse)
 *   - Anti-paralysis read-loop detector & hard cap (--read-warn 10 --read-block 16)
 *   - Role-trimmed toolsets (--role builder|scout|reviewer|game-reverse)
 *   - Auto-detected local no-cargo guard
 *   - Active patrol command (`omp-swarm patrol`)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HOME = os.homedir();
const SWARM_ROOT = path.join(HOME, '.omp', 'swarm');
const WORKERS_DIR = path.join(SWARM_ROOT, 'workers');
const LOGS_DIR = path.join(SWARM_ROOT, 'logs');
const WORKER_GUARD_PATH = path.join(__dirname, 'worker-guard.mjs');
const OMP_EXE =
  process.env.OMP_EXE ||
  (process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'), 'omp', 'omp.exe')
    : 'omp');

const MODELS = {
  ds: {
    alias: 'ds',
    provider: 'openkodo',
    modelId: 'deepseek-v4.1-flash-1214',
    defaultThinking: 'high',
  },
  deepseek: {
    alias: 'ds',
    provider: 'openkodo',
    modelId: 'deepseek-v4.1-flash-1214',
    defaultThinking: 'high',
  },
  glm: {
    alias: 'glm',
    provider: 'zai-coding-cn',
    modelId: 'glm-5.4',
    defaultThinking: 'high',
  },
  'glm-5.4': {
    alias: 'glm',
    provider: 'zai-coding-cn',
    modelId: 'glm-5.4',
    defaultThinking: 'high',
  },
};

const ROLE_PRESETS = {
  builder: {
    tools: 'read,edit,write,bash,grep,glob,ast_edit',
    readOnly: false,
    jail: true,
    readWarn: 10,
    readBlock: 16,
  },
  scout: {
    tools: 'read,grep,glob,bash',
    readOnly: true,
    jail: false,
    readWarn: 0,
    readBlock: 0,
    defaultThinkingByProvider: { openkodo: 'low', 'zai-coding-cn': 'high' },
  },
  reviewer: {
    tools: 'read,grep,glob,bash',
    readOnly: true,
    jail: false,
    readWarn: 0,
    readBlock: 0,
    defaultThinkingByProvider: { openkodo: 'max', 'zai-coding-cn': 'max' },
  },
  'game-reverse': {
    tools: 'read,edit,write,bash,grep,glob,eval',
    readOnly: false,
    jail: true,
    readWarn: 12,
    readBlock: 20,
  },
};

const PROVIDER_QUOTAS = {
  openkodo: 6,
  'zai-coding-cn': 2,
};

const EST_WORKER_MB = 350;
const DEFAULT_MIN_FREE_MB = 900;
const READ_TOOL_NAMES = new Set(['read', 'grep', 'glob', 'find']);
const WRITE_TOOL_NAMES = new Set(['write', 'edit', 'ast_edit']);

function ensureDirs() {
  fs.mkdirSync(WORKERS_DIR, { recursive: true });
  fs.mkdirSync(LOGS_DIR, { recursive: true });
}

function nowIso() {
  return new Date().toISOString();
}

function hhmmss() {
  const d = new Date();
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

function hasLocalCargo() {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', ['cargo'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function resolveModelSpec(input) {
  const key = String(input || 'ds').trim().toLowerCase();
  if (MODELS[key]) return MODELS[key];
  if (key.includes('/')) {
    const [provider, ...rest] = key.split('/');
    const modelId = rest.join('/');
    return {
      alias: provider === 'openkodo' ? 'ds' : provider === 'zai-coding-cn' ? 'glm' : provider,
      provider,
      modelId,
      defaultThinking: 'high',
    };
  }
  throw new Error(
    `Unknown model "${input}". Use "ds" (openkodo/deepseek-v4.1-flash-1214) or "glm" (zai-coding-cn/glm-5.4).`
  );
}

function enforceThinkingPolicy(provider, thinking, flags = {}) {
  if (provider === 'zai-coding-cn' && String(thinking).toLowerCase() === 'low' && !flags['force-glm-low']) {
    throw new Error(
      'Policy blocked GLM-5.4 with --thinking low (verified severe logic degradation in coding/UI tasks). Use --thinking high (standard visual/UI) or --thinking max (visual craft / deep-review / escalation).'
    );
  }
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
      return;
    } catch {
      // fall through
    }
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // ignore
  }
}

function getProcessRamMbMap(pids) {
  const map = new Map();
  if (!pids.length) return map;
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
      });
      const wanted = new Set(pids.map(String));
      for (const line of out.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const m = line.match(/^"[^"]*","(\d+)","[^"]*","[^"]*","([^"]*)"$/);
        if (!m) continue;
        if (!wanted.has(m[1])) continue;
        const kb = parseInt(m[2].replace(/[^0-9]/g, ''), 10);
        if (!Number.isNaN(kb)) map.set(Number(m[1]), Math.round(kb / 1024));
      }
    } catch {
      // ignore
    }
    return map;
  }
  // Linux /proc/<pid>/status VmRSS reader
  for (const pid of pids) {
    try {
      const txt = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const m = txt.match(/^VmRSS:\s+(\d+)\s+kB$/m);
      if (m) map.set(Number(pid), Math.round(parseInt(m[1], 10) / 1024));
    } catch {
      // ignore
    }
  }
  return map;
}

function getRamInfo() {
  const totalMb = Math.round(os.totalmem() / (1024 * 1024));
  let freeMb = Math.round(os.freemem() / (1024 * 1024));
  if (process.platform === 'linux') {
    try {
      const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
      const m = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
      if (m) freeMb = Math.round(parseInt(m[1], 10) / 1024);
    } catch {
      // fallback to os.freemem()
    }
  }
  const safeExtraSlots = Math.max(0, Math.floor((freeMb - DEFAULT_MIN_FREE_MB) / EST_WORKER_MB));
  return {
    totalGb: Number((totalMb / 1024).toFixed(2)),
    freeGb: Number((freeMb / 1024).toFixed(2)),
    totalMb,
    freeMb,
    safeExtraSlots,
  };
}

function workerMetaPath(name) {
  return path.join(WORKERS_DIR, `${name}.json`);
}

function validateName(name) {
  if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(name)) {
    throw new Error(`Invalid worker name "${name}". Use 1-48 chars of [a-zA-Z0-9_-].`);
  }
}

function listWorkerRecords({ pruneDead = true } = {}) {
  ensureDirs();
  const files = fs.readdirSync(WORKERS_DIR).filter((f) => f.endsWith('.json') && !f.startsWith('.spawn-'));
  const alive = [];
  const pruned = [];
  for (const f of files) {
    const p = path.join(WORKERS_DIR, f);
    try {
      const rec = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (isPidAlive(rec.pid)) {
        alive.push(rec);
      } else if (pruneDead) {
        fs.rmSync(p, { force: true });
        pruned.push(rec.name || f);
      }
    } catch {
      if (pruneDead) fs.rmSync(p, { force: true });
    }
  }
  return { alive, pruned };
}

function httpJson(port, token, method, reqPath, body = null, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        timeout: timeoutMs,
        headers: {
          'X-Swarm-Token': token,
          ...(payload !== null
            ? {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': Buffer.byteLength(payload),
              }
            : {}),
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            const parsed = data ? JSON.parse(data) : {};
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve(parsed);
            } else {
              reject(new Error(parsed.error || `HTTP ${res.statusCode}: ${data.slice(0, 300)}`));
            }
          } catch {
            reject(new Error(`Invalid JSON from worker (HTTP ${res.statusCode}): ${data.slice(0, 300)}`));
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`Request to worker timed out after ${timeoutMs}ms`)));
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

const BOOL_FLAGS = new Set([
  'json',
  'lsp',
  'no-lsp',
  'force-low-ram',
  'force-glm-low',
  'all',
  'remove-worktree',
  'delete-branch',
  'raw',
  'follow',
  'jail',
  'no-jail',
  'no-guard',
  'no-cargo',
  'allow-cargo',
]);

function parseFlags(args) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = args[i + 1];
        if (next !== undefined && !next.startsWith('--') && !BOOL_FLAGS.has(key)) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (a === '-n' && args[i + 1]) {
      flags.lines = args[++i];
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ============================================================================
// DAEMON MODE: holds persistent `omp --mode rpc` child + local control API
// ============================================================================
async function runDaemon(configPath) {
  ensureDirs();
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.rmSync(configPath, { force: true });

  const {
    name,
    role,
    provider,
    modelId,
    thinking,
    cwd,
    worktree,
    enableLsp,
    resume,
    sessionId,
    appendSystemPrompt,
    tools,
    allowWrite,
    forbidWrite,
    jail,
    readOnly,
    noCargo,
    readWarn,
    readBlock,
    useGuard,
  } = cfg;

  const token = crypto.randomBytes(24).toString('hex');
  const jsonlPath = path.join(LOGS_DIR, `${name}.jsonl`);
  const logPath = path.join(LOGS_DIR, `${name}.log`);

  const jsonlStream = fs.createWriteStream(jsonlPath, { flags: 'a' });
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });

  const recentLogs = [];
  function appendLog(line) {
    const formatted = `[${hhmmss()}] ${line}`;
    recentLogs.push(formatted);
    if (recentLogs.length > 80) recentLogs.shift();
    logStream.write(formatted + '\n');
  }

  const ompArgs = [
    '--mode',
    'rpc',
    '--cwd',
    cwd,
    '--model',
    `${provider}/${modelId}`,
    '--thinking',
    thinking,
    '--no-title',
    '--no-extensions',
  ];
  if (!enableLsp) ompArgs.push('--no-lsp');
  if (useGuard && fs.existsSync(WORKER_GUARD_PATH)) {
    ompArgs.push('--trusted-extension', WORKER_GUARD_PATH);
  }
  if (resume) {
    ompArgs.push('--resume', resume);
  } else if (sessionId) {
    ompArgs.push('--session-id', sessionId);
  }
  if (appendSystemPrompt) {
    ompArgs.push('--append-system-prompt', appendSystemPrompt);
  }
  if (tools) {
    ompArgs.push('--tools', tools);
  }

  const guardEnv = {
    ...process.env,
    PI_NO_TITLE: '1',
    SWARM_WORKER_NAME: name,
    SWARM_ROLE: role,
    SWARM_CWD: cwd,
    SWARM_JAIL: jail ? '1' : '0',
    SWARM_READ_ONLY: readOnly ? '1' : '0',
    SWARM_NO_CARGO: noCargo ? '1' : '0',
    SWARM_ALLOW_WRITE: allowWrite || '',
    SWARM_FORBID_WRITE: forbidWrite || '',
    SWARM_READ_WARN: String(readWarn ?? 10),
    SWARM_READ_BLOCK: String(readBlock ?? 16),
  };

  appendLog(
    `SPAWN role=${role} model=${provider}/${modelId}:${thinking} cwd=${cwd} lsp=${enableLsp ? 'on' : 'off'} jail=${jail ? 'on' : 'off'} noCargo=${noCargo ? 'on' : 'off'} allow=[${allowWrite || '*'}]`
  );

  const child = spawn(OMP_EXE, ompArgs, {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: guardEnv,
  });

  const state = {
    name,
    role,
    pid: process.pid,
    ompPid: child.pid,
    provider,
    modelId,
    thinking,
    cwd,
    worktree: worktree || null,
    allowWrite: allowWrite || null,
    forbidWrite: forbidWrite || null,
    jail: Boolean(jail),
    readOnly: Boolean(readOnly),
    readWarn: readWarn ?? 10,
    readBlock: readBlock ?? 16,
    status: 'starting',
    ready: false,
    turns: 0,
    activeTool: null,
    lastEventType: 'spawn',
    lastActivityAt: nowIso(),
    turnStartedAt: null,
    startedAt: nowIso(),
    sessionId: sessionId || null,
    sessionFile: null,
    lastError: null,
    lastAssistantText: '',
    lastStopReason: null,
    telemetry: {
      readsSinceWrite: 0,
      totalReads: 0,
      writesCount: 0,
      boundaryBlocks: 0,
      lastWriteAt: null,
      lastBlockReason: null,
    },
    usage: { input: 0, output: 0, cacheRead: 0, reasoningTokens: 0, cost: 0 },
    exitCode: null,
  };

  let rpcSeq = 0;
  const pendingRpc = new Map();

  function sendRpc(cmdObj, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      if (state.status === 'exited' || !child.stdin.writable) {
        return reject(new Error('omp child process is not running'));
      }
      const id = `r${++rpcSeq}`;
      const frame = { ...cmdObj, id };
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        reject(new Error(`RPC command "${cmdObj.type}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pendingRpc.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify(frame) + '\n');
    });
  }

  let stdoutBuf = '';
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      jsonlStream.write(line + '\n');
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        appendLog(`RAW ${line.slice(0, 200)}`);
        continue;
      }
      state.lastActivityAt = nowIso();
      state.lastEventType = obj.type || 'unknown';

      if (obj.type === 'ready') {
        state.ready = true;
        if (state.status === 'starting') state.status = 'idle';
        appendLog('READY omp rpc ready');
        sendRpc({ type: 'get_state' }, 10000)
          .then((res) => {
            if (res?.data?.sessionId) state.sessionId = res.data.sessionId;
            if (res?.data?.sessionFile) state.sessionFile = res.data.sessionFile;
            if (res?.data?.thinkingLevel) state.thinking = res.data.thinkingLevel;
            persistMeta();
          })
          .catch(() => {});
        continue;
      }

      if (obj.type === 'response' && obj.id && pendingRpc.has(obj.id)) {
        const entry = pendingRpc.get(obj.id);
        pendingRpc.delete(obj.id);
        clearTimeout(entry.timer);
        if (obj.success === false) {
          entry.reject(new Error(obj.error || `RPC command ${obj.command} failed`));
        } else {
          entry.resolve(obj);
        }
        continue;
      }

      if (obj.type === 'agent_start') {
        state.status = 'running';
        state.turnStartedAt = nowIso();
        state.activeTool = null;
        state.lastError = null;
        appendLog(`TURN_START #${state.turns + 1}`);
      } else if (obj.type === 'tool_execution_start') {
        const tName = String(obj.toolName || obj.name || 'tool').toLowerCase();
        let argHint = '';
        if (obj.args && typeof obj.args === 'object') {
          argHint = obj.args.path || obj.args.command || obj.args.pattern || obj.args.query || '';
          if (typeof argHint !== 'string') argHint = JSON.stringify(argHint);
          argHint = argHint.replace(/\s+/g, ' ').slice(0, 120);
        }
        state.activeTool = argHint ? `${tName}: ${argHint}` : tName;
        if (READ_TOOL_NAMES.has(tName)) {
          state.telemetry.totalReads += 1;
          state.telemetry.readsSinceWrite += 1;
        }
        appendLog(`TOOL_START ${state.activeTool}`);
      } else if (obj.type === 'tool_execution_end') {
        const tName = String(obj.toolName || obj.name || 'tool').toLowerCase();
        const resultText =
          typeof obj.result === 'string'
            ? obj.result
            : Array.isArray(obj.result?.content)
              ? obj.result.content.map((c) => c.text || '').join(' ')
              : JSON.stringify(obj.result || '');
        if (resultText.includes('[worker-guard:')) {
          state.telemetry.boundaryBlocks += 1;
          state.telemetry.lastBlockReason = resultText.slice(0, 220);
          appendLog(`GUARD_BLOCK ${tName}: ${state.telemetry.lastBlockReason}`);
        } else if (WRITE_TOOL_NAMES.has(tName) && !obj.isError) {
          state.telemetry.writesCount += 1;
          state.telemetry.readsSinceWrite = 0;
          state.telemetry.lastWriteAt = nowIso();
        }
        appendLog(`TOOL_END ${tName}${obj.isError ? ' (ERROR)' : ''}`);
        state.activeTool = null;
      } else if (obj.type === 'message_end' && obj.message?.role === 'assistant') {
        const m = obj.message;
        const text = (m.content || [])
          .filter((c) => c.type === 'text')
          .map((c) => c.text || '')
          .join('');
        if (text) state.lastAssistantText = text.slice(-32768);
        state.lastStopReason = m.stopReason || null;
        if (m.errorMessage) {
          state.lastError = m.errorMessage;
          appendLog(`ERROR ${m.errorMessage}`);
        }
        if (m.usage) {
          state.usage.input += m.usage.input || 0;
          state.usage.output += m.usage.output || 0;
          state.usage.cacheRead += m.usage.cacheRead || 0;
          state.usage.reasoningTokens += m.usage.reasoningTokens || 0;
          state.usage.cost += m.usage.cost?.total || 0;
        }
      } else if (obj.type === 'agent_end') {
        state.turns += 1;
        state.status = 'idle';
        state.activeTool = null;
        const dur = state.turnStartedAt
          ? ((Date.now() - Date.parse(state.turnStartedAt)) / 1000).toFixed(1)
          : '?';
        state.turnStartedAt = null;
        appendLog(
          `TURN_END #${state.turns} (${dur}s, writes=${state.telemetry.writesCount} reads=${state.telemetry.totalReads} blocks=${state.telemetry.boundaryBlocks} in=${state.usage.input} out=${state.usage.output} reason=${state.usage.reasoningTokens} stop=${state.lastStopReason || 'ok'})`
        );
      } else if (obj.type === 'error') {
        state.lastError = obj.error || obj.message || JSON.stringify(obj);
        appendLog(`ERROR ${state.lastError}`);
      }
    }
  });

  child.stderr.on('data', (d) => {
    const s = d.toString('utf8').trim();
    if (s) appendLog(`STDERR ${s.slice(0, 400)}`);
  });

  child.on('exit', (code, signal) => {
    state.status = 'exited';
    state.exitCode = code;
    state.activeTool = null;
    appendLog(`EXIT code=${code} signal=${signal || 'none'}`);
    for (const [, p] of pendingRpc) {
      clearTimeout(p.timer);
      p.reject(new Error(`omp exited (code=${code})`));
    }
    pendingRpc.clear();
  });

  let serverPort = 0;
  function persistMeta() {
    const meta = {
      name,
      role,
      pid: process.pid,
      ompPid: child.pid,
      port: serverPort,
      token,
      provider: state.provider,
      modelId: state.modelId,
      thinking: state.thinking,
      cwd,
      worktree: worktree || null,
      allowWrite: state.allowWrite,
      forbidWrite: state.forbidWrite,
      sessionId: state.sessionId,
      sessionFile: state.sessionFile,
      startedAt: state.startedAt,
      logPath,
      jsonlPath,
    };
    fs.writeFileSync(workerMetaPath(name), JSON.stringify(meta, null, 2));
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let data = '';
      req.setEncoding('utf8');
      req.on('data', (c) => (data += c));
      req.on('end', () => {
        try {
          resolve(data ? JSON.parse(data) : {});
        } catch {
          reject(new Error('Invalid JSON body'));
        }
      });
      req.on('error', reject);
    });
  }

  function sendJson(res, status, obj) {
    const s = JSON.stringify(obj);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(s),
    });
    res.end(s);
  }

  const server = http.createServer(async (req, res) => {
    if (req.headers['x-swarm-token'] !== token) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    try {
      if (req.method === 'GET' && req.url === '/state') {
        return sendJson(res, 200, { ...state, recentLogs: recentLogs.slice(-25) });
      }
      if (req.method === 'POST' && req.url === '/prompt') {
        const body = await readBody(req);
        if (!body.message) return sendJson(res, 400, { error: 'Missing message' });
        const cmd = { type: 'prompt', message: body.message };
        if (body.streamingBehavior) cmd.streamingBehavior = body.streamingBehavior;
        appendLog(`PROMPT (${body.streamingBehavior || 'normal'}) ${String(body.message).replace(/\s+/g, ' ').slice(0, 140)}`);
        const r = await sendRpc(cmd, 20000);
        return sendJson(res, 200, { ok: true, rpc: r });
      }
      if (req.method === 'POST' && req.url === '/steer') {
        const body = await readBody(req);
        if (!body.message) return sendJson(res, 400, { error: 'Missing message' });
        const cmd =
          state.status === 'running'
            ? { type: 'prompt', message: body.message, streamingBehavior: 'steer' }
            : { type: 'prompt', message: body.message };
        appendLog(`STEER ${String(body.message).replace(/\s+/g, ' ').slice(0, 140)}`);
        const r = await sendRpc(cmd, 20000);
        return sendJson(res, 200, { ok: true, mode: state.status === 'running' ? 'steer' : 'prompt', rpc: r });
      }
      if (req.method === 'POST' && req.url === '/followup') {
        const body = await readBody(req);
        if (!body.message) return sendJson(res, 400, { error: 'Missing message' });
        const cmd =
          state.status === 'running'
            ? { type: 'prompt', message: body.message, streamingBehavior: 'followUp' }
            : { type: 'prompt', message: body.message };
        appendLog(`FOLLOWUP ${String(body.message).replace(/\s+/g, ' ').slice(0, 140)}`);
        const r = await sendRpc(cmd, 20000);
        return sendJson(res, 200, { ok: true, mode: state.status === 'running' ? 'followUp' : 'prompt', rpc: r });
      }
      if (req.method === 'POST' && req.url === '/abort') {
        appendLog('ABORT requested');
        const r = await sendRpc({ type: 'abort' }, 15000);
        return sendJson(res, 200, { ok: true, rpc: r });
      }
      if (req.method === 'POST' && req.url === '/model') {
        const body = await readBody(req);
        const r1 = await sendRpc({ type: 'set_model', provider: body.provider, modelId: body.modelId }, 15000);
        state.provider = body.provider;
        state.modelId = body.modelId;
        let r2 = null;
        if (body.thinking) {
          r2 = await sendRpc({ type: 'set_thinking_level', level: body.thinking }, 15000);
          state.thinking = body.thinking;
        }
        persistMeta();
        appendLog(`MODEL_SWITCH ${state.provider}/${state.modelId}:${state.thinking}`);
        return sendJson(res, 200, { ok: true, model: `${state.provider}/${state.modelId}`, thinking: state.thinking, r1, r2 });
      }
      if (req.method === 'POST' && req.url === '/stop') {
        appendLog('STOP requested');
        sendJson(res, 200, { ok: true });
        setTimeout(() => {
          killTree(child.pid);
          fs.rmSync(workerMetaPath(name), { force: true });
          server.close();
          jsonlStream.end();
          logStream.end();
          process.exit(0);
        }, 100);
        return;
      }
      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  serverPort = server.address().port;
  persistMeta();

  const cleanup = () => {
    killTree(child.pid);
    fs.rmSync(workerMetaPath(name), { force: true });
    process.exit(0);
  };
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
}

// ============================================================================
// CLI COMMANDS
// ============================================================================
async function cmdSpawn(positional, flags) {
  const name = positional[0];
  validateName(name);
  ensureDirs();

  const { alive } = listWorkerRecords({ pruneDead: true });
  if (alive.some((w) => w.name === name)) {
    throw new Error(`Worker "${name}" is already running. Use "omp-swarm send/steer/stop ${name}".`);
  }

  const role = String(flags.role || 'builder').toLowerCase();
  const preset = ROLE_PRESETS[role];
  if (!preset) {
    throw new Error(`Unknown role "${role}". Valid roles: ${Object.keys(ROLE_PRESETS).join(', ')}`);
  }

  const spec = resolveModelSpec(flags.model || 'ds');
  const roleDefaultThinking = preset.defaultThinkingByProvider?.[spec.provider] || spec.defaultThinking;
  const thinking = flags.thinking || roleDefaultThinking;
  enforceThinkingPolicy(spec.provider, thinking, flags);

  // Enforce hard provider concurrency quotas (DeepSeek <= 6, GLM <= 2)
  const providerCount = alive.filter((w) => w.provider === spec.provider).length;
  const quota = PROVIDER_QUOTAS[spec.provider] ?? 4;
  if (providerCount >= quota) {
    throw new Error(
      `Concurrency quota reached for ${spec.provider}: ${providerCount}/${quota} active workers. Stop an idle worker first.`
    );
  }

  // Enforce low-RAM safety floor
  const ram = getRamInfo();
  const minFreeMb = Number(flags['min-free-mb'] || DEFAULT_MIN_FREE_MB);
  if (!flags['force-low-ram'] && ram.freeMb < minFreeMb) {
    throw new Error(
      `Low RAM guardrail blocked spawn: Free RAM is ${ram.freeMb} MB (${ram.freeGb}/${ram.totalGb} GB), below safety floor ${minFreeMb} MB. Active workers: ${alive.length}. Stop idle workers or pass --force-low-ram only if certain.`
    );
  }

  let cwd = path.resolve(flags.cwd || process.cwd());
  let worktree = null;
  if (flags.worktree) {
    const repo = path.resolve(flags.worktree);
    const branch = flags.branch || `swarm/${name}`;
    const wtPath = path.resolve(flags['wt-dir'] || path.join(path.dirname(repo), `${path.basename(repo)}-wt-${name}`));
    const gitArgs = ['worktree', 'add', '-b', branch, wtPath];
    if (flags.base) gitArgs.push(flags.base);
    execFileSync('git', ['-C', repo, ...gitArgs], { stdio: 'inherit' });
    cwd = wtPath;
    worktree = { repo, path: wtPath, branch };
  }

  if (!fs.existsSync(cwd)) {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }

  let appendSystemPrompt = flags['system-append'] || null;
  if (flags['agent-prompt']) {
    appendSystemPrompt = fs.readFileSync(path.resolve(flags['agent-prompt']), 'utf8');
  }

  const enableLsp = Boolean(flags.lsp && !flags['no-lsp']);
  let tools = flags.tools || preset.tools;
  if (enableLsp && tools && !tools.split(',').includes('lsp')) {
    tools = `${tools},lsp`;
  }

  const jail = flags['no-jail'] ? false : flags.jail ? true : Boolean(preset.jail || worktree);
  const noCargo = flags['allow-cargo'] ? false : flags['no-cargo'] ? true : !hasLocalCargo();
  const readWarn = flags['read-warn'] !== undefined ? Number(flags['read-warn']) : preset.readWarn;
  const readBlock = flags['read-block'] !== undefined ? Number(flags['read-block']) : preset.readBlock;

  const cfgPath = path.join(WORKERS_DIR, `.spawn-${name}-${Date.now()}.tmp.json`);
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      name,
      role,
      provider: spec.provider,
      modelId: spec.modelId,
      thinking,
      cwd,
      worktree,
      enableLsp,
      resume: flags.resume || null,
      sessionId: flags['session-id'] || crypto.randomUUID(),
      appendSystemPrompt,
      tools,
      allowWrite: flags['allow-write'] || '',
      forbidWrite: flags['forbid-write'] || '',
      jail,
      readOnly: preset.readOnly,
      noCargo,
      readWarn,
      readBlock,
      useGuard: !flags['no-guard'],
    })
  );

  const daemon = spawn(process.execPath, [process.argv[1], '__daemon', cfgPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd,
  });
  daemon.unref();

  const metaFile = workerMetaPath(name);
  let meta = null;
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    if (fs.existsSync(metaFile)) {
      try {
        meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
        const st = await httpJson(meta.port, meta.token, 'GET', '/state', null, 3000);
        if (st.ready) {
          meta.sessionId = st.sessionId || meta.sessionId;
          break;
        }
      } catch {
        // retry
      }
    }
  }
  if (!meta) {
    throw new Error(`Worker "${name}" failed to become ready within 15s. Check ${path.join(LOGS_DIR, `${name}.log`)}`);
  }

  let initialPrompt = flags.prompt || null;
  if (flags['prompt-file']) {
    initialPrompt = fs.readFileSync(path.resolve(flags['prompt-file']), 'utf8');
  }
  if (initialPrompt) {
    await httpJson(meta.port, meta.token, 'POST', '/prompt', { message: initialPrompt });
  }

  const finalState = await httpJson(meta.port, meta.token, 'GET', '/state', null, 5000);
  if (flags.json) {
    console.log(JSON.stringify({ ok: true, worker: finalState, ram: getRamInfo() }, null, 2));
  } else {
    console.log(
      `[omp-swarm] SPAWNED ${name} [${role}] (${spec.provider}/${spec.modelId}:${thinking}) pid=${meta.pid} ompPid=${meta.ompPid} status=${finalState.status} cwd=${cwd}`
    );
    console.log(
      `  guard: allow=[${flags['allow-write'] || '*'}] jail=${jail ? 'on' : 'off'} noCargo=${noCargo ? 'on' : 'off'} readLimit=${readWarn}/${readBlock}`
    );
    console.log(`  log: ${meta.logPath}`);
    if (finalState.sessionId) console.log(`  session: ${finalState.sessionId}`);
  }
}

function getWorkerMeta(name) {
  validateName(name);
  const p = workerMetaPath(name);
  if (!fs.existsSync(p)) throw new Error(`Worker "${name}" not found.`);
  const meta = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!isPidAlive(meta.pid)) {
    fs.rmSync(p, { force: true });
    throw new Error(`Worker "${name}" is no longer running (stale record pruned).`);
  }
  return meta;
}

function readMessageArg(positional, flags) {
  if (flags.file) return fs.readFileSync(path.resolve(flags.file), 'utf8');
  const msg = positional.slice(1).join(' ').trim();
  if (!msg) throw new Error('Missing prompt/instruction text (pass positional text or --file <path>).');
  return msg;
}

async function cmdSendLike(endpoint, positional, flags) {
  const name = positional[0];
  const meta = getWorkerMeta(name);
  const message = readMessageArg(positional, flags);
  const res = await httpJson(meta.port, meta.token, 'POST', endpoint, { message });
  if (flags.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`[omp-swarm] ${endpoint.slice(1).toUpperCase()} -> ${name}: ok`);
  }
}

async function cmdAbort(positional, flags) {
  const name = positional[0];
  const meta = getWorkerMeta(name);
  const res = await httpJson(meta.port, meta.token, 'POST', '/abort', {});
  console.log(flags.json ? JSON.stringify(res, null, 2) : `[omp-swarm] ABORT -> ${name}: ok`);
}

async function cmdModel(positional, flags) {
  const name = positional[0];
  const modelArg = positional[1];
  if (!modelArg) throw new Error('Usage: omp-swarm model <name> ds|glm [--thinking low|high|max]');
  const meta = getWorkerMeta(name);
  const spec = resolveModelSpec(modelArg);
  const thinking = flags.thinking || spec.defaultThinking;
  enforceThinkingPolicy(spec.provider, thinking, flags);

  if (spec.provider !== meta.provider) {
    const { alive } = listWorkerRecords({ pruneDead: true });
    const count = alive.filter((w) => w.provider === spec.provider && w.name !== name).length;
    const quota = PROVIDER_QUOTAS[spec.provider] ?? 4;
    if (count >= quota) {
      throw new Error(`Cannot switch "${name}" to ${spec.provider}: quota ${count}/${quota} already full.`);
    }
  }

  const res = await httpJson(meta.port, meta.token, 'POST', '/model', {
    provider: spec.provider,
    modelId: spec.modelId,
    thinking,
  });
  console.log(
    flags.json
      ? JSON.stringify(res, null, 2)
      : `[omp-swarm] MODEL -> ${name}: ${spec.provider}/${spec.modelId}:${thinking}`
  );
}

async function collectStatuses(filterName = null) {
  const { alive, pruned } = listWorkerRecords({ pruneDead: true });
  const targets = filterName ? alive.filter((w) => w.name === filterName) : alive;
  const pids = targets.flatMap((w) => [w.pid, w.ompPid].filter(Boolean));
  const ramMap = getProcessRamMbMap(pids);

  const workers = [];
  for (const w of targets) {
    let st = null;
    try {
      st = await httpJson(w.port, w.token, 'GET', '/state', null, 3000);
    } catch (e) {
      st = {
        name: w.name,
        role: w.role || 'builder',
        status: 'unreachable',
        lastError: e.message,
        provider: w.provider,
        modelId: w.modelId,
        thinking: w.thinking,
        cwd: w.cwd,
        telemetry: { readsSinceWrite: 0, totalReads: 0, writesCount: 0, boundaryBlocks: 0 },
      };
    }
    const ramMb = (ramMap.get(w.pid) || 0) + (ramMap.get(w.ompPid) || 0);
    workers.push({ ...st, ramMb, logPath: w.logPath });
  }
  const dsCount = alive.filter((w) => w.provider === 'openkodo').length;
  const glmCount = alive.filter((w) => w.provider === 'zai-coding-cn').length;
  return {
    timestamp: nowIso(),
    ram: getRamInfo(),
    hasLocalCargo: hasLocalCargo(),
    quotas: {
      ds: { active: dsCount, max: PROVIDER_QUOTAS.openkodo },
      glm: { active: glmCount, max: PROVIDER_QUOTAS['zai-coding-cn'] },
    },
    pruned,
    workers,
  };
}

function diagnoseWorker(w, stallSec = 90) {
  const t = w.telemetry || { readsSinceWrite: 0, totalReads: 0, writesCount: 0, boundaryBlocks: 0 };
  const idleSec = w.lastActivityAt ? Math.round((Date.now() - Date.parse(w.lastActivityAt)) / 1000) : 0;
  const turnSec = w.turnStartedAt ? Math.round((Date.now() - Date.parse(w.turnStartedAt)) / 1000) : 0;
  const flags = [];
  let steerHint = null;

  if (w.status === 'exited' || w.status === 'unreachable') {
    flags.push(`ALERT:${w.status.toUpperCase()}`);
  } else if (w.status === 'running') {
    if (idleSec >= stallSec) {
      flags.push(`ALERT:STALLED(${idleSec}s)`);
      steerHint = `omp-swarm steer ${w.name} "Status check: stop looping, write your assigned files now and run verification."`;
    }
    if (!w.readOnly && w.readBlock > 0 && t.readsSinceWrite >= w.readBlock) {
      flags.push(`ALERT:READ_BLOCKED(${t.readsSinceWrite}r/${t.writesCount}w)`);
      steerHint = `omp-swarm steer ${w.name} "Stop read-only browsing immediately. Trust the frozen contract in your brief and write your owned files now."`;
    } else if (!w.readOnly && w.readWarn > 0 && t.readsSinceWrite >= w.readWarn) {
      flags.push(`WARN:READ_LOOP(${t.readsSinceWrite}r/${t.writesCount}w)`);
      steerHint = `omp-swarm steer ${w.name} "You have read ${t.readsSinceWrite} times without writing. Stop exploring and start writing code now."`;
    } else if (!w.readOnly && t.writesCount === 0 && turnSec >= 75) {
      flags.push(`WARN:NO_WRITE_YET(${turnSec}s)`);
      steerHint = `omp-swarm steer ${w.name} "75s elapsed with 0 file edits. Start writing your assigned files immediately and validate with checks."`;
    }
  }
  if (t.boundaryBlocks > 0) {
    flags.push(`ALERT:GUARD_BLOCKED(x${t.boundaryBlocks})`);
    if (!steerHint && w.status === 'running') {
      steerHint = `omp-swarm steer ${w.name} "Stay strictly inside your allowed write lane (${w.allowWrite || 'worktree'}) and do not inspect sibling directories."`;
    }
  }
  if (!flags.length) {
    flags.push(w.status === 'running' ? (t.writesCount > 0 ? 'OK:WRITING' : 'OK:RUNNING') : 'OK:IDLE');
  }
  return { idleSec, turnSec, flags, steerHint };
}

function renderStatusText(snap) {
  const lines = [];
  lines.push(
    `RAM: ${snap.ram.freeGb} GB free / ${snap.ram.totalGb} GB total (safe extra slots ~${snap.ram.safeExtraSlots}) | Quotas: DS ${snap.quotas.ds.active}/${snap.quotas.ds.max}, GLM ${snap.quotas.glm.active}/${snap.quotas.glm.max} | LocalCargo: ${snap.hasLocalCargo ? 'yes' : 'no'}`
  );
  if (!snap.workers.length) {
    lines.push('No active workers.');
    return lines.join('\n');
  }
  lines.push('NAME             ROLE     STATE     MODEL:THINK     RAM   R/W     BLK  ACTIVITY');
  lines.push('-'.repeat(102));
  for (const w of snap.workers) {
    const mShort = `${w.provider === 'openkodo' ? 'ds' : w.provider === 'zai-coding-cn' ? 'glm' : w.modelId}:${w.thinking || '?'}`;
    const t = w.telemetry || { readsSinceWrite: 0, writesCount: 0, boundaryBlocks: 0 };
    const rw = `${t.readsSinceWrite}r/${t.writesCount}w`;
    const act =
      w.status === 'running'
        ? w.activeTool || `thinking (${w.lastEventType})`
        : w.lastError
          ? `ERR: ${String(w.lastError).slice(0, 38)}`
          : w.lastStopReason || 'idle';
    lines.push(
      [
        String(w.name).padEnd(16).slice(0, 16),
        String(w.role || 'builder').padEnd(8).slice(0, 8),
        String(w.status).padEnd(9).slice(0, 9),
        mShort.padEnd(15).slice(0, 15),
        `${w.ramMb || '?'}M`.padEnd(5),
        rw.padEnd(7).slice(0, 7),
        String(t.boundaryBlocks || 0).padEnd(4),
        String(act).slice(0, 36),
      ].join(' ')
    );
  }
  return lines.join('\n');
}

async function cmdStatus(positional, flags) {
  const snap = await collectStatuses(positional[0] || null);
  if (flags.json) {
    console.log(JSON.stringify(snap, null, 2));
  } else {
    console.log(renderStatusText(snap));
    if (positional[0] && snap.workers[0]?.recentLogs?.length) {
      console.log('\nRecent log:');
      for (const l of snap.workers[0].recentLogs.slice(-12)) console.log('  ' + l);
    }
  }
}

async function cmdPatrol(flags) {
  const stallSec = Number(flags['stall-sec'] || 90);
  const snap = await collectStatuses();
  const report = snap.workers.map((w) => {
    const diag = diagnoseWorker(w, stallSec);
    return {
      name: w.name,
      role: w.role || 'builder',
      status: w.status,
      model: `${w.provider === 'openkodo' ? 'ds' : w.provider === 'zai-coding-cn' ? 'glm' : w.modelId}:${w.thinking}`,
      ramMb: w.ramMb,
      telemetry: w.telemetry,
      ...diag,
    };
  });

  if (flags.json) {
    console.log(JSON.stringify({ timestamp: snap.timestamp, ram: snap.ram, quotas: snap.quotas, report }, null, 2));
    return;
  }

  console.log(
    `[omp-swarm patrol ${hhmmss()}] RAM ${snap.ram.freeGb}/${snap.ram.totalGb} GB free | DS ${snap.quotas.ds.active}/${snap.quotas.ds.max} | GLM ${snap.quotas.glm.active}/${snap.quotas.glm.max}`
  );
  if (!report.length) {
    console.log('No active workers.');
    return;
  }
  console.log('NAME             ROLE     MODEL:THINK   R/W     TURN  DIAGNOSIS');
  console.log('-'.repeat(92));
  const hints = [];
  for (const r of report) {
    const rw = `${r.telemetry?.readsSinceWrite ?? 0}r/${r.telemetry?.writesCount ?? 0}w`;
    console.log(
      [
        r.name.padEnd(16).slice(0, 16),
        r.role.padEnd(8).slice(0, 8),
        r.model.padEnd(13).slice(0, 13),
        rw.padEnd(7).slice(0, 7),
        `${r.turnSec}s`.padEnd(5),
        r.flags.join(' | '),
      ].join(' ')
    );
    if (r.steerHint) hints.push(r.steerHint);
  }
  if (hints.length) {
    console.log('\nRecommended Steer Actions:');
    for (const h of hints) console.log('  ' + h);
  }
}

async function cmdWait(positional, flags) {
  const names = positional.length ? positional : listWorkerRecords({ pruneDead: true }).alive.map((w) => w.name);
  if (!names.length) {
    console.log('[omp-swarm] No active workers to wait for.');
    return;
  }
  const timeoutSec = Number(flags.timeout || 600);
  const pollMs = Math.max(500, Number(flags.poll || 2) * 1000);
  const deadline = Date.now() + timeoutSec * 1000;

  while (Date.now() < deadline) {
    const results = [];
    let allSettled = true;
    for (const name of names) {
      try {
        const meta = getWorkerMeta(name);
        const st = await httpJson(meta.port, meta.token, 'GET', '/state', null, 4000);
        results.push(st);
        if (st.status === 'starting' || st.status === 'running') allSettled = false;
      } catch (e) {
        results.push({ name, status: 'exited', lastError: e.message });
      }
    }
    if (allSettled) {
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, results }, null, 2));
      } else {
        for (const r of results) {
          const t = r.telemetry || {};
          console.log(
            `=== WORKER ${r.name} [${r.role || 'builder'}:${r.status}] turns=${r.turns ?? 0} writes=${t.writesCount ?? 0} reads=${t.totalReads ?? 0} blocks=${t.boundaryBlocks ?? 0} in=${r.usage?.input ?? 0} out=${r.usage?.output ?? 0} reason=${r.usage?.reasoningTokens ?? 0} ===`
          );
          if (r.lastError) console.log(`ERROR: ${r.lastError}`);
          if (r.lastAssistantText) console.log(r.lastAssistantText.slice(-3000));
        }
      }
      return;
    }
    await sleep(pollMs);
  }
  throw new Error(`Timed out after ${timeoutSec}s waiting for workers: ${names.join(', ')}`);
}

async function cmdLogs(positional, flags) {
  const name = positional[0];
  validateName(name);
  const file = path.join(LOGS_DIR, `${name}.${flags.raw ? 'jsonl' : 'log'}`);
  if (!fs.existsSync(file)) throw new Error(`Log file not found: ${file}`);
  const lines = Number(flags.lines || 40);
  const content = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  console.log(content.slice(-lines).join('\n'));
  if (flags.follow) {
    let pos = fs.statSync(file).size;
    while (true) {
      await sleep(500);
      const sz = fs.statSync(file).size;
      if (sz > pos) {
        const fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(sz - pos);
        fs.readSync(fd, buf, 0, sz - pos, pos);
        fs.closeSync(fd);
        process.stdout.write(buf.toString('utf8'));
        pos = sz;
      }
    }
  }
}

async function cmdWatch(flags) {
  const intervalMs = Math.max(1000, Number(flags.interval || 2) * 1000);
  while (true) {
    const snap = await collectStatuses();
    process.stdout.write('\x1b[2J\x1b[H');
    console.log(`omp-swarm v2 live monitor (${hhmmss()}) — Ctrl+C to exit\n`);
    console.log(renderStatusText(snap));
    await sleep(intervalMs);
  }
}

async function cmdStop(positional, flags) {
  const { alive } = listWorkerRecords({ pruneDead: true });
  const targets = flags.all ? alive : alive.filter((w) => positional.includes(w.name));
  if (!targets.length) {
    console.log('[omp-swarm] No matching active workers to stop.');
    return;
  }
  for (const w of targets) {
    try {
      await httpJson(w.port, w.token, 'POST', '/stop', {}, 3000);
    } catch {
      killTree(w.ompPid);
      killTree(w.pid);
    }
    fs.rmSync(workerMetaPath(w.name), { force: true });
    console.log(`[omp-swarm] STOPPED ${w.name} (pid=${w.pid}, ompPid=${w.ompPid})`);
    if (flags['remove-worktree'] && w.worktree?.repo && w.worktree?.path) {
      try {
        execFileSync('git', ['-C', w.worktree.repo, 'worktree', 'remove', '--force', w.worktree.path], {
          stdio: 'inherit',
        });
        if (flags['delete-branch'] && w.worktree.branch) {
          execFileSync('git', ['-C', w.worktree.repo, 'branch', '-D', w.worktree.branch], { stdio: 'inherit' });
        }
      } catch (e) {
        console.error(`[omp-swarm] WARN worktree cleanup failed for ${w.name}: ${e.message}`);
      }
    }
  }
}

function cmdPrune() {
  const { alive, pruned } = listWorkerRecords({ pruneDead: true });
  console.log(`[omp-swarm] Pruned ${pruned.length} stale worker(s); ${alive.length} active.`);
}

function printHelp() {
  console.log(`omp-swarm v2 — Persistent, steerable, guardrail-enforced multi-worker controller for omp (--mode rpc)

USAGE
  omp-swarm spawn <name> [--role builder|scout|reviewer|game-reverse]
                         [--model ds|glm] [--thinking low|high|max]
                         [--cwd <dir> | --worktree <repo> --branch <branch> [--base <ref>]]
                         [--allow-write "src/a/**,tests/a.rs"] [--forbid-write "Cargo.toml"]
                         [--read-warn 10] [--read-block 16] [--no-jail] [--no-guard]
                         [--no-cargo | --allow-cargo] [--lsp] [--resume <sessionId>]
                         [--prompt <text> | --prompt-file <file>] [--agent-prompt <file>]
                         [--min-free-mb 900] [--json]
  omp-swarm patrol [--stall-sec 90] [--json]               (triage READ_LOOP / STALLED / GUARD_BLOCKED)
  omp-swarm send <name> <prompt> | --file <path>
  omp-swarm steer <name> <instruction> | --file <path>     (real-time mid-turn steering)
  omp-swarm followup <name> <instruction> | --file <path>  (queue after current turn)
  omp-swarm abort <name>                                   (interrupt turn, keep session)
  omp-swarm model <name> ds|glm [--thinking high|max]      (hot-switch model mid-session; GLM low blocked)
  omp-swarm status [name] [--json]                         (RAM, 6/2 quotas, R/W & block telemetry)
  omp-swarm wait [name...] [--timeout 600] [--json]        (block until idle, print summary)
  omp-swarm logs <name> [-n 40] [--raw] [--follow]
  omp-swarm watch [--interval 2]                           (live terminal dashboard)
  omp-swarm stop <name... | --all> [--remove-worktree] [--delete-branch]
  omp-swarm prune                                          (clean stale PIDs after reboot)
`);
}

async function main() {
  const [, , cmd, ...rest] = process.argv;
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printHelp();
    return;
  }
  if (cmd === '__daemon') {
    await runDaemon(rest[0]);
    return;
  }
  const { positional, flags } = parseFlags(rest);
  switch (cmd) {
    case 'spawn':
      await cmdSpawn(positional, flags);
      break;
    case 'patrol':
      await cmdPatrol(flags);
      break;
    case 'send':
      await cmdSendLike('/prompt', positional, flags);
      break;
    case 'steer':
      await cmdSendLike('/steer', positional, flags);
      break;
    case 'followup':
      await cmdSendLike('/followup', positional, flags);
      break;
    case 'abort':
      await cmdAbort(positional, flags);
      break;
    case 'model':
      await cmdModel(positional, flags);
      break;
    case 'status':
      await cmdStatus(positional, flags);
      break;
    case 'wait':
      await cmdWait(positional, flags);
      break;
    case 'logs':
      await cmdLogs(positional, flags);
      break;
    case 'watch':
      await cmdWatch(flags);
      break;
    case 'stop':
      await cmdStop(positional, flags);
      break;
    case 'prune':
      cmdPrune();
      break;
    default:
      throw new Error(`Unknown command "${cmd}". Run "omp-swarm --help".`);
  }
}

main().catch((err) => {
  console.error(`[omp-swarm] ERROR: ${err.message}`);
  process.exit(1);
});
