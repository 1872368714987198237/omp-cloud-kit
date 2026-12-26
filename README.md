# omp-cloud-kit

Portable multi-agent coding kit for Antigravity + Oh My Pi (`omp`) + `omp-swarm` (DeepSeek V4.1 Flash 1214 primary, max 6 concurrent + GLM-5.4 secondary, max 2 concurrent).

## Contents
- `swarm/omp-swarm.mjs`: Zero-dependency persistent RPC multi-worker controller (`spawn`, `send`, `steer`, `followup`, `abort`, `model`, `status`, `wait`, `logs`, `watch`, `stop`, `prune`).
- `skills/`: Curated React/TS (`vercel-labs/agent-skills` + `react-ts-webui`) and Rust (`rust-backend-cloud`, `rust-backend-no-cargo`) skills.
- `agents/`: Specialist subagent prompts (`rust-builder.md`, `react-builder.md`, `visual-ui-architect.md`, `deep-reviewer.md`).
- `config.cloud.yml` & `install-cloud.sh`: One-command Linux/Cloud bootstrap.

## Cloud Bootstrap
```bash
git clone https://github.com/1872368714987198237/omp-cloud-kit.git ~/.omp-kit
OPENKODO_API_KEY="..." ZAI_CODING_API_KEY="..." bash ~/.omp-kit/install-cloud.sh
```
