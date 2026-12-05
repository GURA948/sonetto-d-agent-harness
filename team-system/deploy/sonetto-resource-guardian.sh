#!/usr/bin/env bash
# Read-only Guardian tick. Inert unless the env file exists. Never applies cleanup.
set -euo pipefail
config="${XDG_CONFIG_HOME:-$HOME/.config}/sonetto/resource-guardian.env"
[ -f "$config" ] || exit 0
# shellcheck disable=SC1090
. "$config"
: "${SONETTO_GUARDIAN_PROJECT:?}"
: "${SONETTO_GUARDIAN_CLI:?}"
python="${SONETTO_GUARDIAN_PYTHON:-python3}"
log="${SONETTO_GUARDIAN_LOG:-$HOME/.local/state/sonetto/resource-guardian.log}"
mkdir -p "$(dirname "$log")"
{
  printf '{"at":"%s","event":"check"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  "$python" -B "$SONETTO_GUARDIAN_CLI" check || true
  "$python" -B "$SONETTO_GUARDIAN_CLI" preview "$SONETTO_GUARDIAN_PROJECT" || true
} >> "$log" 2>&1
