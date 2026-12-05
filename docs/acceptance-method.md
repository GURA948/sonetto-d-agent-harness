# Acceptance method

"Done" is a gated state in Sonetto-d, not a status a worker can declare. This page describes the gate; [`../demo/acceptance_gate.py`](../demo/acceptance_gate.py) is a minimal implementation of it.

## The gate

A delivery is accepted only when all of the following hold:

1. **Same commit.** The reviewer examined exactly the commit the worker delivered. A verdict about any other commit is void.
2. **Independent reviewer.** The accepting context is not the worker that produced the delivery.
3. **Evidence attached.** Test results and the artifacts they cover travel with the delivery; a claim without evidence is treated as unverified.
4. **Scope respected.** The delivery changed what the work package allowed, and nothing outside it.

If any condition fails, the package returns to the worker with the failing condition named. There is no "mostly done" state that integrates.

## Evidence discipline

Acceptance ledgers record four states separately: **pass**, **partial**, **blocked**, and **not run**. They are never collapsed into a single percentage, because they mean different things:

- A *blocked* item needs an environment or a decision, not more effort.
- A *not run* item is unknown, and is reported as unknown.
- A *partial* pass names exactly which sub-cases passed.

A conditional pass (for example, verified on Linux with Windows and real-device checks still queued) is reported as conditional, with the remaining queue named. This is slower than declaring victory, and it is the reason the reports can be trusted.

## Root-cause rule for fixes

Every fix states the layer where the failure actually occurred and the evidence for that layer, and the fix lands in that layer. A workaround at the symptom layer is recorded as technical debt with a structural fix attached, not as a resolution. The gate checks this too: a patch that hides a symptom without addressing its layer is sent back.
