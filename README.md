# omp-cloud-kit (v2)

Portable, secret-free **Antigravity + Oh My Pi (`omp-swarm` v2)** bootstrap kit for Linux / Cloud Remote Agents (identical core to local Windows setup).

## What's Inside
- **`swarm/omp-swarm.mjs` (v2)**: Cross-platform RPC multi-worker controller with `--role`, `--allow-write`, `--forbid-write`, `patrol` active anti-paralysis watchdog, hard quotas (`DS <= 6`, `GLM <= 2`), calibrated thinking defaults (`ds:high`, `glm:high`, GLM `low` hard-blocked), and auto-detected local `cargo` availability.
- **`swarm/worker-guard.mjs`**: Trusted OMP `tool_call` / `tool_result` extension enforcing file-ownership whitelists, worktree read/write jail, anti-paralysis read-loop cap (warn 10 / block 16), no-local-cargo guard, and warmup-project/git-push bans.
- **`APPEND_SYSTEM.md` & `config.cloud.yml`**: Pure Swarm Worker system discipline (`maxRecursionDepth: 0`, `browser/computer: false`).
- **Rust-First Universal Skills (`skills/`)**: `rust-skills` (268 rules, Rust 1.100 / 2024 edition), `rust-mastery-meta` (meta-cognition + dual-mode local/cloud verification), `go-2api-engineering`, `vanilla-admin-console`, `react-ts-webui` + Vercel React skills (`react-best-practices`, `composition-patterns`, `web-design-guidelines`), `python-ts-automation`, `game-dev-h5-modding`.
- **8 Specialist Agents (`agents/`)**: `rust-builder`, `go-builder`, `react-builder`, `console-builder`, `game-builder`, `visual-ui-architect`, `deep-reviewer`, `fast-scout`.

## One-Shot Cloud Install
```bash
git clone https://github.com/1872368714987198237/omp-cloud-kit.git /tmp/omp-cloud-kit
OPENKODO_API_KEY="$OPENKODO_API_KEY" ZAI_CODING_API_KEY="$ZAI_CODING_API_KEY" bash /tmp/omp-cloud-kit/install-cloud.sh
```
