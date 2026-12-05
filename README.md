# Sonetto-d — a plugin-based AI-agent harness

Sonetto-d is a personal AI-agent harness and multi-agent orchestration system, in active development. Its goal: one assistant that can take a development task from a phone, dispatch it to coding agents on a server, supervise the work, and report back only verified results.

This repository is the public showcase for the project: the architecture, the acceptance method, and a small runnable demo of the acceptance gate. The main codebase lives in a private repository; everything here is written to be readable without it.

## The idea

Mature agent harnesses (coding CLIs, agent frameworks, orchestration tools) each do some things very well. Sonetto-d does not try to out-build them from scratch. Instead it treats a harness as a set of **capability slots** — tools, memory, dispatch, supervision, acceptance, session handling — and maps every slot to a **replaceable plugin**:

- A **standard module dictionary** defines each slot once.
- A **coverage matrix** maps `(source project, module)` to exactly one plugin, so every plugin is traceable back to the upstream implementation it was adapted from.
- Plugins can be swapped per slot, so two harnesses can be compared slot by slot on the same workload instead of by marketing claims.

## How work flows

1. **Dispatch.** A manager agent turns a request into independent, visible work packages. Each package runs in its own isolated checkout.
2. **Execution.** Worker agents implement one package each. Workers do not grade their own work.
3. **Acceptance.** A fresh reviewer context — a different agent session that did not write the code — checks the delivery against the *same commit* the worker produced: tests, evidence, and scope. Only then is a package marked done.
4. **Reporting.** The user sees verified results and the next decision gate, not progress narration. Partial results are reported as partial, with blocked and not-run items kept separate.

The acceptance gate is the heart of the system, so it is the part demonstrated in code here: see [`demo/acceptance_gate.py`](demo/acceptance_gate.py).

## What is in this repo

- [`docs/architecture.md`](docs/architecture.md) — slots, plugins, and the dispatch/supervision/acceptance loop.
- [`docs/acceptance-method.md`](docs/acceptance-method.md) — how deliveries are verified, and why "done" is a gated state.
- [`docs/grok-evaluation-plan.md`](docs/grok-evaluation-plan.md) — how Grok Build and the Grok API will be evaluated inside this harness.
- [`demo/`](demo/) — a minimal, dependency-free implementation of the acceptance gate, with tests.

## Status

Active development. The system runs daily across a Linux server and a Windows workstation: the same backend and harness on both, a phone-first client for dispatching tasks, and layered review rounds in which the harness is used to review itself. Acceptance ledgers from those rounds are kept with pass / partial / blocked / not-run recorded separately — a conditional pass is never reported as a whole-product pass.

## Run the demo

```bash
python3 -m unittest discover -s demo -v
```

No dependencies beyond the Python standard library.

## License

MIT — see [LICENSE](LICENSE).
