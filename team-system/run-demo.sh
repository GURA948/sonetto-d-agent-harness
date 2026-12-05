#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
mkdir -p evidence/team-system
log=$(mktemp "$root/evidence/team-system/complete-demo.XXXXXX.log")
printf 'Evidence: %s\n' "$log"
python3 -u team-system/team.py launch | tee "$log"
key=$(sed -n '1s/^PROJECT_KEY=//p' "$log")
test -n "$key"
python3 -u team-system/team.py repair "$key" | tee -a "$log"
python3 team-system/verify.py "$key" | tee -a "$log"
