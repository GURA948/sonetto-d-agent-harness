# Recovered original review (H4)

Settle the original pending review stage from the **already completed** rc.5 review of the
original execution, after that execution was stopped. The path never prepares or sends a new
worker turn and never calls a model; it re-reads the retained physical evidence, then asks
Paperclip to settle that exact stage.

## Entry

```python
live_project.recovered_review(root, route, issue, phase, assignment, task=None) -> dict | None
```

- `root`: current generation root (`generation_store.task_root`).
- `route`: the project route (`role_profiles.read_route`); reviewer must be `route['actors']['dev-reviewer']`.
- `issue`: Paperclip issue id of the retained work order.
- `phase`, `assignment`: current phase and `plan-initial.json` content.
- Returns the approval record (`issue`, `sha`, `reviewer`, `session`, `runId`, `terminalSeq`, `passed`, …)
  or `None` when the publication lock is no longer held.

Call it only after the original execution is confirmed stopped/failed and its review journal is
terminal. A failure means **do not approve and do not resend**; it is not a signal to retry.

## Required configuration

| Env | Meaning |
| --- | --- |
| `SONETTO_RECOVERED_REVIEW_RECEIPT` | Absolute path of the trusted receipt. Must equal the Paperclip server's `PAPERCLIP_RECOVERED_REVIEW_RECEIPT_FILE`. Must live on the same host/uid as the Paperclip server. |

## Preconditions verified before any network call

- The current task/generation still owns the work item; the reviewer is not the candidate owner.
- The rc.5 ledger has exactly one operation for the original review request, in stage `bound` or
  `complete`, with the same `agentId`, `runId` and session.
- The original review journal on disk is the one bound to that operation: regular file, single link,
  size ≤ 32 MiB, `realpath` matches; header session id, terminal `turn/end` (completed), one structured
  `project_submit` with `approved`, one `project_check` with a passed check list.
- The candidate SHA comes from `git show` of the review focus source; the journal's `project_read`
  payload must hash to the same artifact SHA (`inspectWorkerReview`).
- Exactly one `resolved`/`blocked` `legacy_execution_requires_reconciliation` recovery action exists
  for that source run.

## What it does

1. Reads the ledger and journal only (`live_harness` inspect branch: no directory creation, no `prepare`/`send`).
2. Recomputes the request id from the frozen identity and confirms it equals the ledger key.
3. Writes the receipt atomically (`0600`, `fsync`, `os.replace`) with company/project/issue/action/run/
   reviewer/generation/candidate SHA/request/session/terminal seq/journal hash/`approved:true`/timestamp.
4. `POST /issues/{issue}/recovery-actions/settle-review` as the board (no agent token) and verifies the
   response's `candidateSha`, `runId`, `reviewerId` and `decisionId`.
5. Under the work-item publication lock: writes `review-{issue}.json` and the `review_approved` event,
   then calls `deliver(...)`, which keeps the existing single-delivery dedupe.

## Failure semantics

- Identity, ledger, journal, SHA or action mismatch raises `RuntimeError` **before** writing the receipt
  or sending anything; no state is changed.
- A rejected or failed settlement leaves the ledger unchanged; the retry stays parked and the original
  failed run is untouched.
- Never fall back to `prepare`/`send`, and never invent an approval after a failure.
- Repeating the call after a successful settlement returns the same decision; the H delivery remains a
  single row keyed by the receipt.

## Boundaries

- Single final review stage, one reviewer, legacy failed run, no successor run, unique parked retry.
- Multi-stage policies, native runs, approval stages and already-decided issues are refused by the
  Paperclip receiver; do not work around it by editing state.
- No background scheduler is wired here: the caller decides when recovery is appropriate.

## Usage example

```python
import json
from pathlib import Path
import generation_store, live_project, role_profiles

project = Path(product_root) / "environments/teams/project-product/projects" / project_key
route = role_profiles.read_route(project)
task = generation_store.current_task(project)
root = generation_store.task_root(project, task)
assignment = json.loads((root / "plan-initial.json").read_bytes())
approval = live_project.recovered_review(root, route, issue_id, "initial", assignment, task)
# approval is None only when the publication lock is no longer held;
# otherwise it carries issue, sha, reviewer, session, runId, terminalSeq, passed.
```

## Preflight (read-only)

Before settling — or when wiring a caller — use the read-only check to see whether every
precondition holds. It never writes the receipt, never posts a settlement and never calls a model;
it does read the retained journal if `inspect` is left on.

```python
report = live_project.recovered_review_preflight(root, route, issue, "initial", assignment, task)
# {"issue": ..., "phase": "initial", "ready": true, "reasons": [],
#  "reviewer": ..., "runId": ..., "request": ..., "sha": ..., "actionId": ...,
#  "session": ..., "terminalSeq": ..., "journalSha256": ...}
```

Command line (explicit, no scheduler):

```bash
# Read-only preflight; exit 0 = ready, exit 2 = blocked (reasons in the JSON).
python3 team-system/recovered_review_cli.py <project-dir> <issue> --phase initial

# One explicit settlement after a ready preflight (exit 0 = settled).
python3 team-system/recovered_review_cli.py <project-dir> <issue> --phase initial --settle
```

Blocked reports list the failed precondition verbatim (missing receipt config, stale assignment,
invalid candidate, unbound ledger operation, missing workspace, non-approved review, non-unique
recovery action, …). A caller should surface that report instead of retrying or editing state.

## Scheduled trigger (opt-in)

`team-system/recovered_review_runner.py` is the one-shot trigger used by a timer: it takes a per-log
lock, runs the read-only preflight, settles once when ready, and logs `settled` / `blocked` / `error`.
`team-system/deploy/` carries a user-systemd service + timer (or a cron fallback) and the
`~/.config/sonetto/recovered-review.env` contract. Without that env file the service is skipped; the
target list is explicit (no directory scan). See `team-system/deploy/README.md`.
