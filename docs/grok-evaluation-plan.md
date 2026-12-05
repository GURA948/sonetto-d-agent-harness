# Grok evaluation plan

How Grok will be used and measured inside Sonetto-d. The point of the harness design is that a new model or coding agent can be slotted in and compared on identical work, so this plan is written to be runnable, not aspirational.

## Roles to test

1. **Worker (Grok Build).** Give Grok Build the same work packages other workers receive: one isolated checkout, one scoped task, evidence required on delivery. Measure: acceptance rate on first review, number of change-request rounds, and whether failures cluster in specific slots (e.g. test writing vs. scope discipline).
2. **Reviewer (Grok API).** Use a Grok model as the fresh-context reviewer for deliveries produced by other workers. Measure: agreement with the existing reviewer on the same commits, and — more important — catches: defects the first reviewer missed, and false alarms it raises.
3. **Long-running supervised tasks (Grok Bot).** Run a recurring, supervised task (state polling with anomaly-only wake-ups) and measure how reliably verified results, rather than progress narration, come back.

## Comparison method

- Same work packages, same commits, same acceptance gate for every candidate.
- Results recorded per slot in the coverage matrix, so "better" always decomposes into "better at which slot, on what evidence".
- Failures classified by layer (model reasoning, tool use, harness integration, environment) before any conclusion is drawn.

## What gets published

The comparison method, the per-slot results, and the failure classifications will be published in this repository as they are produced, including negative results. Feedback to the Grok team will be structured the same way: slot, workload, evidence, and the layer where the failure occurred.
