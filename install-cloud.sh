#!/usr/bin/env bash
set -euo pipefail

# One-shot Linux/Cloud bootstrap for Antigravity + OMP Swarm v2
# Usage:
#   OPENKODO_API_KEY="..." ZAI_CODING_API_KEY="..." bash install-cloud.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PATH="$HOME/.local/bin:$HOME/.omp/bin:$PATH"

echo "=== 1. Install omp (Oh My Pi) if missing ==="
if ! command -v omp >/dev/null 2>&1; then
  curl -fsSL https://omp.sh/install.sh | bash
  export PATH="$HOME/.local/bin:$HOME/.omp/bin:$PATH"
fi
OMP_BIN="$(command -v omp)"
echo "omp: $OMP_BIN ($("$OMP_BIN" --version))"

echo "=== 2. Install omp-swarm v2 + worker-guard extension ==="
mkdir -p "$HOME/.omp/swarm" "$HOME/.local/bin" "$HOME/.omp/agent/skills" "$HOME/.omp/agent/agents"
cp "$SCRIPT_DIR/swarm/omp-swarm.mjs" "$HOME/.omp/swarm/omp-swarm.mjs"
cp "$SCRIPT_DIR/swarm/worker-guard.mjs" "$HOME/.omp/swarm/worker-guard.mjs"
chmod +x "$HOME/.omp/swarm/omp-swarm.mjs"
cat > "$HOME/.local/bin/omp-swarm" <<'EOF'
#!/usr/bin/env bash
export OMP_EXE="${OMP_EXE:-$(command -v omp)}"
exec node "$HOME/.omp/swarm/omp-swarm.mjs" "$@"
EOF
chmod +x "$HOME/.local/bin/omp-swarm"

echo "=== 3. Install Rust-first universal skill matrix ==="
rm -rf "$HOME/.omp/agent/skills/rust-backend-cloud" "$HOME/.omp/agent/skills/rust-backend-no-cargo"
for s in \
  rust-skills \
  rust-mastery-meta \
  go-2api-engineering \
  vanilla-admin-console \
  react-ts-webui \
  react-best-practices \
  composition-patterns \
  web-design-guidelines \
  python-ts-automation \
  game-dev-h5-modding; do
  if [ -d "$SCRIPT_DIR/skills/$s" ]; then
    rm -rf "$HOME/.omp/agent/skills/$s"
    cp -r "$SCRIPT_DIR/skills/$s" "$HOME/.omp/agent/skills/$s"
  fi
done

echo "=== 4. Install specialist agent prompts & worker APPEND_SYSTEM.md ==="
cp "$SCRIPT_DIR/agents/"*.md "$HOME/.omp/agent/agents/"
cp "$SCRIPT_DIR/APPEND_SYSTEM.md" "$HOME/.omp/agent/APPEND_SYSTEM.md"

echo "=== 5. Install config.yml ==="
cp "$SCRIPT_DIR/config.cloud.yml" "$HOME/.omp/agent/config.yml"

echo "=== 6. Render models.yml from OPENKODO_API_KEY & ZAI_CODING_API_KEY ==="
if [ -n "${OPENKODO_API_KEY:-}" ] && [ -n "${ZAI_CODING_API_KEY:-}" ]; then
  cat > "$HOME/.omp/agent/models.yml" <<EOF
providers:
  openkodo:
    baseUrl: https://api.openkodo.ai/v1
    api: openai-completions
    apiKey: ${OPENKODO_API_KEY}
    models:
      - id: deepseek-v4.1-flash-1214
        name: DeepSeek V4.1 Flash 1214
        reasoning: true
        input:
          - text
          - image
        cost:
          input: 0.15
          output: 0.6
          cacheRead: 0.003
          cacheWrite: 0
        contextWindow: 512000
        maxTokens: 128000
        thinking:
          mode: effort
          minLevel: low
          maxLevel: max
          levels:
            - low
            - high
            - max
        compat:
          supportsStore: false
          supportsReasoningEffort: true
          maxTokensField: max_tokens
          thinkingFormat: openai
          reasoningContentField: reasoning_content
          requiresReasoningContentForToolCalls: true
          supportsStrictMode: true
  zai-coding-cn:
    baseUrl: https://open.bigmodel.cn/api/coding/paas/v4
    api: openai-completions
    apiKey: ${ZAI_CODING_API_KEY}
    models:
      - id: glm-5.4
        name: GLM-5.4
        reasoning: true
        input:
          - text
          - image
        cost:
          input: 1.4
          output: 4.4
          cacheRead: 0.26
          cacheWrite: 0
        contextWindow: 512000
        maxTokens: 128000
        thinking:
          mode: effort
          minLevel: low
          maxLevel: max
          levels:
            - low
            - high
            - max
        compat:
          supportsStore: false
          supportsDeveloperRole: false
          supportsReasoningEffort: true
          maxTokensField: max_tokens
          thinkingFormat: zai
          reasoningContentField: reasoning_content
          requiresReasoningContentForToolCalls: true
          supportsStrictMode: true
EOF
  chmod 600 "$HOME/.omp/agent/models.yml"
  echo "Rendered ~/.omp/agent/models.yml (chmod 600)"
else
  echo "WARN: OPENKODO_API_KEY or ZAI_CODING_API_KEY not set; skipped models.yml"
fi

echo "=== 7. Verify ==="
"$OMP_BIN" models
"$HOME/.local/bin/omp-swarm" status
echo "=== DONE: omp-cloud-kit v2 installed ==="
