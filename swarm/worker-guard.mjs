/**
 * worker-guard.mjs — Trusted Oh My Pi (omp) Extension for Antigravity Swarm Workers.
 *
 * Enforces programmatic guardrails via `tool_call` / `tool_result` hooks:
 *   1. Hard File-Ownership Whitelist (SWARM_ALLOW_WRITE / SWARM_FORBID_WRITE)
 *   2. Hard Read-Only Lock for scout/reviewer roles (SWARM_READ_ONLY=1)
 *   3. Worktree Read/Write Jail (SWARM_JAIL=1, blocks escaping SWARM_CWD or peeking at sibling -wt-* dirs)
 *   4. Anti-Paralysis Read-Loop Guard (SWARM_READ_WARN=10 soft nudge, SWARM_READ_BLOCK=16 hard block)
 *   5. Environment Red Lines (SWARM_NO_CARGO=1 blocks local cargo/rustc; blocks temp warmup project creation & git push)
 */

import os from 'node:os';
import path from 'node:path';

const IS_WIN = process.platform === 'win32';

function normSlash(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+/g, '/');
}

function normCase(p) {
  return IS_WIN ? p.toLowerCase() : p;
}

function parseList(envVal) {
  return String(envVal || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function globToRegex(pattern) {
  let pat = normSlash(pattern).replace(/^\.\//, '').replace(/\/$/, '');
  if (!pat) return null;
  const hasWildcard = /[*?]/.test(pat);
  let re = '';
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === '*') {
      if (pat[i + 1] === '*') {
        if (pat[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      re += '\\' + ch;
    } else {
      re += ch;
    }
  }
  if (!hasWildcard) {
    // Allow matching either the exact file or anything inside a directory prefix
    re = `${re}(?:/.*)?`;
  }
  return new RegExp(`^${re}$`, IS_WIN ? 'i' : '');
}

function compilePatterns(list) {
  return list.map((raw) => ({ raw, re: globToRegex(raw) })).filter((x) => x.re);
}

function isInsideDir(targetAbs, rootAbs) {
  const rel = path.relative(rootAbs, targetAbs);
  if (!rel) return true;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return true;
}

function toRepoRel(targetAbs, rootAbs) {
  const rel = path.relative(rootAbs, targetAbs);
  return normSlash(rel).replace(/^\.\//, '');
}

function extractTargetPath(input) {
  if (!input || typeof input !== 'object') return null;
  const candidate =
    input.path ??
    input.file ??
    input.filePath ??
    input.file_path ??
    input.target ??
    input.directory ??
    input.dir ??
    input.cwd ??
    null;
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  return candidate.trim();
}

export default function workerGuardExtension(pi) {
  if (typeof pi.setLabel === 'function') {
    pi.setLabel('Swarm Worker Guard');
  }

  const workerName = process.env.SWARM_WORKER_NAME || 'worker';
  const role = process.env.SWARM_ROLE || 'builder';
  const rootAbs = path.resolve(process.env.SWARM_CWD || process.cwd());
  const rootBase = path.basename(rootAbs);
  const jailEnabled = process.env.SWARM_JAIL !== '0';
  const readOnly = process.env.SWARM_READ_ONLY === '1';
  const noCargo = process.env.SWARM_NO_CARGO === '1';
  const readWarn = Number(process.env.SWARM_READ_WARN ?? 10);
  const readBlock = Number(process.env.SWARM_READ_BLOCK ?? 16);

  const allowPatterns = compilePatterns(parseList(process.env.SWARM_ALLOW_WRITE));
  const forbidPatterns = compilePatterns(parseList(process.env.SWARM_FORBID_WRITE));

  // Always permit read-only access to OMP global skills & agents so workers can consult rust-skills/etc.
  const ompSkillsAbs = path.resolve(os.homedir(), '.omp', 'agent', 'skills');
  const ompAgentsAbs = path.resolve(os.homedir(), '.omp', 'agent', 'agents');

  let consecutiveReads = 0;
  let warnedThisBurst = false;

  const WRITE_TOOLS = new Set(['write', 'edit', 'ast_edit']);
  const READ_TOOLS = new Set(['read', 'grep', 'glob', 'find']);

  const CARGO_RE = /(^|[;&|(\n\r\s])(cargo|rustc|rustup|rust-analyzer)(\.exe)?(\s|$)/i;
  const WARMUP_PROJECT_RE = /\b(cargo\s+(init|new)|npm\s+create|pnpm\s+create|bun\s+create|npx\s+create-|create-vite|create-next-app)\b/i;
  const FORBIDDEN_GIT_RE = /\bgit\s+(push|reset\s+--hard|clean\s+-fd[x]?|worktree\s+remove|branch\s+-D)\b/i;
  const READ_ONLY_MUTATE_RE = /(>>?|\b(rm|mv|cp|mkdir|touch|tee|chmod|chown)\b|\bsed\s+-i\b|\bgit\s+(add|commit|checkout|switch|merge|rebase|apply|stash|reset|cherry-pick)\b)/i;

  function resolvePath(rawPath, ctxCwd) {
    const base = ctxCwd ? path.resolve(ctxCwd) : rootAbs;
    return path.resolve(base, rawPath);
  }

  function isOmpKnowledgePath(absPath) {
    return isInsideDir(absPath, ompSkillsAbs) || isInsideDir(absPath, ompAgentsAbs);
  }

  function referencesSiblingWorktree(text) {
    const matches = String(text || '').match(/[A-Za-z0-9._-]+-wt-[A-Za-z0-9._-]+/g);
    if (!matches) return null;
    for (const m of matches) {
      if (normCase(m) !== normCase(rootBase)) return m;
    }
    return null;
  }

  pi.on('tool_call', async (event, ctx) => {
    const toolName = String(event?.toolName || '').toLowerCase();
    const input = event?.input && typeof event.input === 'object' ? event.input : {};

    // 1. WRITE / EDIT / AST_EDIT GUARD
    if (WRITE_TOOLS.has(toolName)) {
      if (readOnly) {
        return {
          block: true,
          reason: `[worker-guard:${workerName}] READ_ONLY violation: role "${role}" is strictly read-only and cannot call ${toolName}.`,
        };
      }

      const rawTarget = extractTargetPath(input);
      if (rawTarget) {
        const absTarget = resolvePath(rawTarget, ctx?.cwd);
        if (jailEnabled && !isInsideDir(absTarget, rootAbs)) {
          return {
            block: true,
            reason: `[worker-guard:${workerName}] WORKTREE_JAIL violation: cannot write outside worktree root "${rootAbs}" (attempted "${absTarget}").`,
          };
        }

        const rel = toRepoRel(absTarget, rootAbs);
        for (const f of forbidPatterns) {
          if (f.re.test(rel)) {
            return {
              block: true,
              reason: `[worker-guard:${workerName}] OWNERSHIP_FORBIDDEN: "${rel}" matches forbidden pattern "${f.raw}". Do not modify shared/forbidden files.`,
            };
          }
        }

        if (allowPatterns.length > 0) {
          const allowed = allowPatterns.some((a) => a.re.test(rel));
          if (!allowed) {
            return {
              block: true,
              reason: `[worker-guard:${workerName}] OWNERSHIP_VIOLATION: "${rel}" is outside your allowed write lane [${allowPatterns.map((a) => a.raw).join(', ')}]. Stay strictly inside your assigned files.`,
            };
          }
        }
      }

      // Allowed write resets anti-paralysis burst counter
      consecutiveReads = 0;
      warnedThisBurst = false;
      return {};
    }

    // 2. READ / GREP / GLOB / FIND GUARD
    if (READ_TOOLS.has(toolName)) {
      const rawTarget = extractTargetPath(input);
      let isSkillLookup = false;
      if (rawTarget) {
        const absTarget = resolvePath(rawTarget, ctx?.cwd);
        isSkillLookup = isOmpKnowledgePath(absTarget);

        const sib = referencesSiblingWorktree(rawTarget);
        if (jailEnabled && sib) {
          return {
            block: true,
            reason: `[worker-guard:${workerName}] WORKTREE_JAIL violation: peeking at sibling worktree "${sib}" is forbidden. Stay inside your own worktree and trust your brief's frozen contract.`,
          };
        }

        if (jailEnabled && !isSkillLookup && !isInsideDir(absTarget, rootAbs)) {
          return {
            block: true,
            reason: `[worker-guard:${workerName}] WORKTREE_JAIL violation: "${rawTarget}" escapes worktree root "${rootAbs}". Read only files inside your own workspace (or ~/.omp/agent/skills).`,
          };
        }
      }

      if (!readOnly && !isSkillLookup && readBlock > 0) {
        consecutiveReads += 1;
        if (consecutiveReads >= readBlock) {
          return {
            block: true,
            reason: `[worker-guard:${workerName}] ANTI-PARALYSIS HARD STOP: ${consecutiveReads} consecutive read-only calls without writing any code. Stop exploring and start writing your assigned files NOW using the frozen contract in your brief. (If a required contract detail is genuinely missing, stop and report BLOCKER immediately.)`,
          };
        }
      }
      return {};
    }

    // 3. BASH GUARD
    if (toolName === 'bash') {
      const cmd = String(input.command || '');

      if (noCargo && CARGO_RE.test(cmd)) {
        return {
          block: true,
          reason: `[worker-guard:${workerName}] NO_LOCAL_CARGO violation: this machine has no local Rust toolchain. Do not run cargo/rustc/rust-analyzer; use Node static checks (e.g. scripts/local-rust-check.mjs) instead.`,
        };
      }

      if (FORBIDDEN_GIT_RE.test(cmd)) {
        return {
          block: true,
          reason: `[worker-guard:${workerName}] GIT_POLICY violation: workers must not push remotes or run destructive git commands. Leave clean commits/edits on your branch for the Leader to integrate.`,
        };
      }

      if (WARMUP_PROJECT_RE.test(cmd)) {
        return {
          block: true,
          reason: `[worker-guard:${workerName}] ANTI-OVERENGINEERING violation: do not scaffold temporary warmup projects (cargo init / create-vite / etc.). Write directly into your assigned target files.`,
        };
      }

      if (jailEnabled) {
        const sib = referencesSiblingWorktree(cmd);
        if (sib) {
          return {
            block: true,
            reason: `[worker-guard:${workerName}] WORKTREE_JAIL violation: shell command references sibling worktree "${sib}". Cross-worktree inspection is forbidden.`,
          };
        }
        if (/\.omp[/\\]swarm[/\\]logs/i.test(cmd)) {
          return {
            block: true,
            reason: `[worker-guard:${workerName}] WORKTREE_JAIL violation: reading swarm coordinator logs is forbidden.`,
          };
        }
      }

      if (readOnly && READ_ONLY_MUTATE_RE.test(cmd)) {
        return {
          block: true,
          reason: `[worker-guard:${workerName}] READ_ONLY violation: role "${role}" cannot run mutating shell commands.`,
        };
      }
    }

    return {};
  });

  // Soft anti-paralysis nudge when hitting SWARM_READ_WARN consecutive read calls
  pi.on('tool_result', async (event) => {
    try {
      const toolName = String(event?.toolName || '').toLowerCase();
      if (
        !readOnly &&
        READ_TOOLS.has(toolName) &&
        readWarn > 0 &&
        consecutiveReads >= readWarn &&
        consecutiveReads < readBlock &&
        !warnedThisBurst &&
        Array.isArray(event?.content)
      ) {
        warnedThisBurst = true;
        return {
          content: [
            ...event.content,
            {
              type: 'text',
              text: `\n\n[worker-guard WARNING] You have made ${consecutiveReads} consecutive read-only calls without writing any code (hard stop at ${readBlock}). Stop browsing, trust your brief's frozen contract, and start editing your owned files now.`,
            },
          ],
        };
      }
    } catch {
      // Fail open on telemetry nudge
    }
    return undefined;
  });
}
