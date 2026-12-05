# H4 recovered-review trigger (opt-in)

This is the scheduled trigger for `live_project.recovered_review`. It only **invokes** the
settlement path that already exists; it does not approve reviews, dispatch runs, or call a model.

## Behaviour

Every timer tick the wrapper reads the target list and runs `recovered_review_runner.py` once per
target:

1. take a per-log file lock (overlapping ticks skip instead of doubling up);
2. run the read-only preflight (including the physical journal inspection);
3. `blocked` → append the reasons to the log, change nothing;
4. `ready` → settle once; append `settled` with run id, SHA and session;
5. any exception → append `error`, exit non-zero, leave state untouched.

A target that has already been settled reports `blocked` on the next tick (the recovery action is no
longer `resolved/blocked`), so the timer is naturally idempotent.

## Configuration

`~/.config/sonetto/recovered-review.env` (absence = the service is skipped by `ConditionPathExists`):

```bash
# Must equal the Paperclip server's PAPERCLIP_RECOVERED_REVIEW_RECEIPT_FILE.
SONETTO_RECOVERED_REVIEW_RECEIPT=/abs/path/settle-proof.json
# One target per line: <project-dir>|<issue-id>|<phase>
SONETTO_RECOVERED_REVIEW_TARGETS='
/mnt/sonetto-data/.../environments/teams/project-product/projects/<key>|<issue>|initial
'
# Optional; defaults to ~/.local/state/sonetto/recovered-review.log
SONETTO_RECOVERED_REVIEW_LOG=/mnt/sonetto-data/.../recovered-review.log
# If the wrapper is installed outside the source tree, point at the deployed runner:
SONETTO_RECOVERED_REVIEW_RUNNER=/mnt/sonetto-data/.../ops/recovered-review-.../team-system/recovered_review_runner.py
```

The project directory must contain the retained task, ledger, candidate and review journal for that
issue. Use the CLI preflight first to confirm the target is actually ready.

## Install (user units, no root)

```bash
install -m 0755 team-system/deploy/sonetto-recovered-review.sh ~/.local/bin/sonetto-recovered-review
mkdir -p ~/.config/systemd/user
cp team-system/deploy/sonetto-recovered-review.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now sonetto-recovered-review.timer
systemctl --user list-timers sonetto-recovered-review.timer
```

Enable is inert until the env file exists. To stop: `systemctl --user disable --now
sonetto-recovered-review.timer`. Logs: the JSONL file above plus `journalctl --user -u
sonetto-recovered-review.service`.

Cron fallback (same wrapper, same lock):

```cron
*/2 * * * * [ -f "$HOME/.config/sonetto/recovered-review.env" ] && "$HOME/.local/bin/sonetto-recovered-review"
```

## Safety

- Same host and uid as the Paperclip server; the receipt is a local 0600 file.
- Never edit issue/action state; a blocked preflight is reported, not worked around.
- One settlement per action; repeated ticks are no-ops.
- Keep the target list explicit; there is no directory scan or wildcard discovery.
