# Architecture

## Capability slots

A harness is decomposed into slots. Each slot has one contract and one active plugin at a time:

| Slot | Responsibility |
| --- | --- |
| Session | Conversation state, resumption, compaction |
| Tools | Tool definitions, permission policy, execution sandbox |
| Memory | Long-term facts, retrieval, correction handling |
| Dispatch | Turning a request into independent work packages |
| Supervision | Watching workers, detecting stalls, steering mid-task |
| Acceptance | Independent verification of a delivery before it counts as done |
| Reporting | Turning verified state into a user-facing report |

## Traceability

Every plugin records where it came from. The coverage matrix enforces a one-to-one mapping:

```
(source project, module)  <->  plugin id
```

If two upstream projects implement the same slot differently, both can exist as plugins, but only one is active per slot in a given configuration — which is what makes slot-by-slot comparison possible.

## The loop

```
user request
   |
   v
manager: split into work packages (one package = one isolated checkout)
   |
   v
workers: implement, test, and deliver with evidence (commit + test output)
   |
   v
fresh reviewer: re-checks the SAME commit; accepts or requests changes
   |
   v
manager: integrates only accepted packages; reports verified state
```

Two rules keep the loop honest:

1. **A worker never accepts its own delivery.** Acceptance always comes from a fresh context that did not produce the work.
2. **Acceptance is bound to a commit.** If the code changes after review, the acceptance no longer applies; the new commit needs a new review.

## Deployment shape

The same backend and harness run on a Linux server and on a Windows workstation, so a task can be dispatched from a phone, executed where the tools are, and verified on the platform it will actually run on. Long-running work is supervised by scripts that poll state and wake an agent only on anomalies, which keeps supervision cheap and quiet.
