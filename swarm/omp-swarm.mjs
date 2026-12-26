#!/usr/bin/env node
/**
 * omp-swarm: Persistent, steerable, RAM-aware multi-worker controller for Oh My Pi (omp --mode rpc).
 * Designed for Antigravity orchestration on Windows (zero external dependencies).
 *
 * Hard provider quotas:
 *   - openkodo (DeepSeek V4.1 Flash): max 6 concurrent workers
 *   - zai-coding-cn (GLM-5.4):        max 2 concurrent workers
 * Low-RAM safety floor:
 *   - Default minimum Free RAM before spawning: 900 MB (estimated ~300-350 MB/worker)
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

const HOME = os.homedir();
const SWARM_ROOT = path.join(HOME, '.omp', 'swarm');
const WORKERS_DIR = path.join(SWARM_ROOT, 'workers');
const LOGS_DIR = path.join(SWARM_ROOT, 'logs');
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
    defaultThinking: 'max',
  },
  deepseek: {
    alias: 'ds',
    provider: 'openkodo',
    modelId: 'deepseek-v4.1-flash-1214',
    defaultThinking: 'max',
  },
  glm: {
    alias: 'glm',
    provider: 'zai-coding-cn',
    modelId: 'glm-5.4',
    defaultThinking: 'max',
  },
  'glm-5.4': {
    alias: 'glm',
    provider: 'zai-coding-cn',
    modelId: 'glm-5.4',
    defaultThinking: 'max',
  },
};

const PROVIDER_QUOTAS = {
  openkodo: 6,
  'zai-coding-cn': 2,
};

const EST_WORKER_MB = 350;
const DEFAULT_MIN_FREE_MB = 900;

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
      defaultThinking: 'max',
    };
  }
  throw new Error(`Unknown model "${input}". Use "ds" (openkodo/deepseek-v4.1-flash-1214) or "glm" (zai-coding-cn/glm-5.4).`);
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
  if (process.platform === 'linux') {
    for (const pid of pids) {
      try {
        const s = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
        const m = s.match(/^VmRSS:\s+(\d+)\s+kB/m);
        if (m) map.set(Number(pid), Math.round(parseInt(m[1], 10) / 1024));
      } catch {
        // ignore
      }
    }
    return map;
  }
  if (process.platform !== 'win32') return map;
  try {
    const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
    const wanted = new Set(pids.map(String));
    for (const line of out.split(/\r?\n/)) {
      if (!line.trim()) continue;
      // "name.exe","1234","Console","1","208,444 K"
      const m = line.match(/^"[^"]*","(\d+)","[^"]*","[^"]*","([^"]*)"$/);
      if (!m) continue;
      const pidStr = m[1];
      if (!wanted.has(pidStr)) continue;
      const kb = parseInt(m[2].replace(/[^0-9]/g, ''), 10);
      if (!Number.isNaN(kb)) map.set(Number(pidStr), Math.round(kb / 1024));
    }
  } catch {
    // ignore
  }
  return map;
}

function getRamInfo() {
  const totalMb = Math.round(os.totalmem() / (1024 * 1024));
  const freeMb = Math.round(os.freemem() / (1024 * 1024));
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
  const files = fs.readdirSync(WORKERS_DIR).filter((f) => f.endsWith('.json'));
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
          } catch (e) {
            reject(new Error(`Invalid JSON from worker (HTTP ${res.statusCode}): ${data.slice(0, 300)}`));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Request to worker timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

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
        if (
          next !== undefined &&
          !next.startsWith('--') &&
          !['json', 'lsp', 'no-lsp', 'force-low-ram', 'all', 'remove-worktree', 'delete-branch', 'raw', 'follow'].includes(key)
        ) {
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
// DAEMON MODE: holds a persistent `omp --mode rpc` child + local control API
// ============================================================================
async function runDaemon(configPath) {
  ensureDirs();
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  fs.rmSync(configPath, { force: true });

  const { name, provider, modelId, thinking, cwd, worktree, enableLsp, resume, sessionId, appendSystemPrompt, tools } = cfg;
  const token = crypto.randomBytes(24).toString('hex');
  const jsonlPath = path.join(LOGS_DIR, `${name}.jsonl`);
  const logPath = path.join(LOGS_DIR, `${name}.log`);

  const jsonlStream = fs.createWriteStream(jsonlPath, { flags: 'a' });
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });

  const recentLogs = [];
  function appendLog(line) {
    const formatted = `[${hhmmss()}] ${line}`;
    recentLogs.push(formatted);
    if (recentLogs.length > 60) recentLogs.shift();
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
  ];
  if (!enableLsp) ompArgs.push('--no-lsp');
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

  appendLog(`SPAWN model=${provider}/${modelId}:${thinking} cwd=${cwd}${enableLsp ? ' lsp=on' : ' lsp=off'}`);

  const child = spawn(OMP_EXE, ompArgs, {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, PI_NO_TITLE: '1' },
  });

  const state = {
    name,
    pid: process.pid,
    ompPid: child.pid,
    provider,
    modelId,
    thinking,
    cwd,
    worktree: worktree || null,
    status: 'starting', // starting | idle | running | exited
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
        // Refresh session metadata right away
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
        const tName = obj.toolName || obj.name || 'tool';
        let argHint = '';
        if (obj.args && typeof obj.args === 'object') {
          argHint = obj.args.path || obj.args.command || obj.args.pattern || obj.args.query || '';
          if (typeof argHint !== 'string') argHint = JSON.stringify(argHint);
          argHint = argHint.replace(/\s+/g, ' ').slice(0, 120);
        }
        state.activeTool = argHint ? `${tName}: ${argHint}` : tName;
        appendLog(`TOOL_START ${state.activeTool}`);
      } else if (obj.type === 'tool_execution_end') {
        const tName = obj.toolName || obj.name || 'tool';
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
          `TURN_END #${state.turns} (${dur}s, in=${state.usage.input} out=${state.usage.output} reason=${state.usage.reasoningTokens} stop=${state.lastStopReason || 'ok'})`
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
      pid: process.pid,
      ompPid: child.pid,
      port: serverPort,
      token,
      provider: state.provider,
      modelId: state.modelId,
      thinking: state.thinking,
      cwd,
      worktree: worktree || null,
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
        } catch (e) {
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

  const spec = resolveModelSpec(flags.model || 'ds');
  const thinking = flags.thinking || spec.defaultThinking;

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
  const cfgPath = path.join(WORKERS_DIR, `.spawn-${name}-${Date.now()}.tmp.json`);
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      name,
      provider: spec.provider,
      modelId: spec.modelId,
      thinking,
      cwd,
      worktree,
      enableLsp,
      resume: flags.resume || null,
      sessionId: flags['session-id'] || crypto.randomUUID(),
      appendSystemPrompt,
      tools: flags.tools || null,
    })
  );

  const daemon = spawn(process.execPath, [process.argv[1], '__daemon', cfgPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd,
  });
  daemon.unref();

  // Wait for meta file + ready state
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
      `[omp-swarm] SPAWNED ${name} (${spec.provider}/${spec.modelId}:${thinking}) pid=${meta.pid} ompPid=${meta.ompPid} status=${finalState.status} cwd=${cwd}`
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

  // Enforce quota if switching provider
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
      st = { name: w.name, status: 'unreachable', lastError: e.message, provider: w.provider, modelId: w.modelId, thinking: w.thinking, cwd: w.cwd };
    }
    const ramMb = (ramMap.get(w.pid) || 0) + (ramMap.get(w.ompPid) || 0);
    workers.push({ ...st, ramMb, logPath: w.logPath });
  }
  const dsCount = alive.filter((w) => w.provider === 'openkodo').length;
  const glmCount = alive.filter((w) => w.provider === 'zai-coding-cn').length;
  return {
    timestamp: nowIso(),
    ram: getRamInfo(),
    quotas: {
      ds: { active: dsCount, max: PROVIDER_QUOTAS.openkodo },
      glm: { active: glmCount, max: PROVIDER_QUOTAS['zai-coding-cn'] },
    },
    pruned,
    workers,
  };
}

function renderStatusText(snap) {
  const lines = [];
  lines.push(
    `RAM: ${snap.ram.freeGb} GB free / ${snap.ram.totalGb} GB total (safe extra slots ~${snap.ram.safeExtraSlots}) | Quotas: DS ${snap.quotas.ds.active}/${snap.quotas.ds.max}, GLM ${snap.quotas.glm.active}/${snap.quotas.glm.max}`
  );
  if (!snap.workers.length) {
    lines.push('No active workers.');
    return lines.join('\n');
  }
  lines.push(
    'NAME             STATE     MODEL          THINK  RAM    TURNS  ACTIVITY'
  );
  lines.push('-'.repeat(92));
  for (const w of snap.workers) {
    const mShort = w.provider === 'openkodo' ? 'ds-v4.1-flash' : w.provider === 'zai-coding-cn' ? 'glm-5.4' : w.modelId;
    const act =
      w.status === 'running'
        ? w.activeTool || `thinking (${w.lastEventType})`
        : w.lastError
          ? `ERR: ${String(w.lastError).slice(0, 40)}`
          : w.lastStopReason || 'idle';
    const row = [
      String(w.name).padEnd(16).slice(0, 16),
      String(w.status).padEnd(9).slice(0, 9),
      String(mShort).padEnd(14).slice(0, 14),
      String(w.thinking || '?').padEnd(6).slice(0, 6),
      `${w.ramMb || '?'}M`.padEnd(6),
      String(w.turns ?? 0).padEnd(6),
      String(act).slice(0, 42),
    ].join(' ');
    lines.push(row);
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
          console.log(`=== WORKER ${r.name} [${r.status}] turns=${r.turns ?? 0} in=${r.usage?.input ?? 0} out=${r.usage?.output ?? 0} reason=${r.usage?.reasoningTokens ?? 0} ===`);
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
    console.log(`omp-swarm live monitor (${hhmmss()}) — Ctrl+C to exit\n`);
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
  console.log(`omp-swarm — Persistent, steerable, RAM-aware multi-worker controller for omp (--mode rpc)

USAGE
  omp-swarm spawn <name> [--model ds|glm] [--thinking low|high|max] [--cwd <dir>]
                         [--worktree <repo> --branch <branch> [--base <ref>]]
                         [--resume <sessionId>] [--lsp] [--prompt <text> | --prompt-file <file>]
                         [--agent-prompt <file>] [--min-free-mb 900] [--json]
  omp-swarm send <name> <prompt> | --file <path>
  omp-swarm steer <name> <instruction> | --file <path>     (real-time mid-turn steering)
  omp-swarm followup <name> <instruction> | --file <path>  (queue after current turn)
  omp-swarm abort <name>                                   (interrupt turn, keep session)
  omp-swarm model <name> ds|glm [--thinking low|high|max]  (hot-switch model mid-session)
  omp-swarm status [name] [--json]                         (RAM, 6/2 quotas, live states)
  omp-swarm wait [name...] [--timeout 600] [--json]        (block until idle, print reply)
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
