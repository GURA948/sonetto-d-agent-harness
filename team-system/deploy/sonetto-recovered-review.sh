#!/usr/bin/env bash
# Opt-in trigger wrapper for the H4 recovered-review settlement.
# Does nothing unless ~/.config/sonetto/recovered-review.env exists.
set -euo pipefail

env_file=${SONETTO_RECOVERED_REVIEW_ENV:-$HOME/.config/sonetto/recovered-review.env}
[[ -f $env_file ]] || exit 0
set -a
# shellcheck disable=SC1090
. "$env_file"
set +a

: "${SONETTO_RECOVERED_REVIEW_RECEIPT:?SONETTO_RECOVERED_REVIEW_RECEIPT is required}"
targets=${SONETTO_RECOVERED_REVIEW_TARGETS:-}
[[ -n $targets ]] || exit 0
log=${SONETTO_RECOVERED_REVIEW_LOG:-$HOME/.local/state/sonetto/recovered-review.log}
mkdir -p "$(dirname "$log")"
runner=${SONETTO_RECOVERED_REVIEW_RUNNER:-$(cd "$(dirname "$0")/.." && pwd)/recovered_review_runner.py}
[[ -f $runner ]] || { echo "recovered-review runner not found: $runner" >&2; exit 1; }

status=0
while IFS='|' read -r project issue phase; do
  [[ -z ${project//[[:space:]]/} ]] && continue
  [[ $project == \#* ]] && continue
  /usr/bin/python3 -I -B "$runner" --project "$project" --issue "$issue" \
    --phase "${phase:-initial}" --log "$log" || status=1
done <<< "$targets"
exit "$status"
