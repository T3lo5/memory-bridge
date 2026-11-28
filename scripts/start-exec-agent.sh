#!/usr/bin/env bash
# Roda no Zorin (host), não dentro do container.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p "$HOME/.config/memory-bridge"
export EXEC_HOST="${EXEC_HOST:-0.0.0.0}"
export EXEC_PORT="${EXEC_PORT:-8791}"
exec node src/exec-agent.mjs
