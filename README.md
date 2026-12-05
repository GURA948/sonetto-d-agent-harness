# Sonetto-d

**A cloud-based personal AI system for managing everyday life and delivering verified work.**

Sonetto is a personal AI system designed to automate the management of a user's life and work. It is built for a single user, with a phone-first interface and a cloud-centered runtime.

Rather than treating personal assistance and software development as the same conversation, Sonetto organizes them into two equally important systems: an **assistant system** that understands the user's needs and manages ongoing responsibilities, and a **development system** that turns requests into engineering work and verifies the results.

Sonetto-d is the plugin-based harness implementation behind Sonetto, built on DSH. It provides a foundation for configuring agent capabilities, coordinating specialized teams, and evaluating work through explicit acceptance gates.

This repository is the public home of an actively developed personal project. It contains architecture documentation, the acceptance method, an evaluation plan for Grok, a runnable demonstration of the acceptance gate, and a sanitized source snapshot of the main implementation (see [SNAPSHOT.md](SNAPSHOT.md) for provenance, inclusions, and exclusions).

## Two systems, one user experience

```text
                         User (phone-first)
                                 |
                                 v
                     +-----------------------+
                     |   Assistant system    |
                     |   Life and work       |
                     |   coordination        |
                     +-----------------------+
                          |             ^
                    Work request     Verified result
                          |             |
                          v             |
                     +-----------------------+
                     |  Development system   |
                     |  Teams and workflows  |
                     |  Execution and review |
                     +-----------------------+
                                 |
                    Linux server / workstation
```

The two systems cooperate through explicit task handoffs and delivery records while maintaining separate instructions and memory boundaries. The assistant does not need to carry the entire development conversation in its context, and the development system does not need unrestricted access to the user's personal information.

### Assistant system

The assistant system is the user's persistent point of contact. Its responsibility is to understand what needs attention, manage the relevant information, and follow through on requests over time.

Its scope includes:

- Schedules, reminders, and personal task management.
- Notifications, briefings, and organization of information from authorized sources.
- Ongoing follow-up on tasks, monitored conditions, and matters requiring the user's attention.
- Personal context and memory, with explicit boundaries on what other agents receive.
- Translating development requests into actionable assignments and following them through to delivery.

A user can describe a development request in ordinary language from a phone. The assistant clarifies the objective when necessary, hands the work to the development system, and receives the resulting delivery for reporting.

The goal is for the user to manage intentions, priorities, and decisions without having to manage each underlying agent process.

### Development system

The development system is responsible for carrying out engineering work, rather than simply answering questions about it.

It combines project management, configurable workflows, specialized team templates, coding agents, scoped workspaces, and independent review. Work is organized as a project with explicit responsibilities, dependencies, deliverables, and acceptance criteria.

Existing agents can participate in this system alongside Sonetto's own agents. The choice of executor does not replace the need for task boundaries, evidence, or acceptance.

The development system returns verified outcomes to the assistant system, including what passed, what remains unresolved, and which decisions require the user.

## How the development system works

### Team templates and project ownership

A team template defines the structure of a specialized team. It can describe roles, instructions, skills, model choices, and workflow configuration.

A development team, for example, can separate requirements and technical analysis from implementation and independent review. Other templates can be organized around review disciplines such as correctness, performance, reliability, or security.

Templates are reusable across projects. Project assignments retain their relationship to the responsible team, allowing follow-up work and defect remediation to return to the original team rather than starting without project context.

Role instances can also reuse approved experience within the appropriate project and role boundary. This preserves relevant knowledge without making every role share the same memory.

### Configurable workflows

Different kinds of work require different sequences of steps. Sonetto supports configurable workflows rather than imposing one fixed pipeline on every request.

Examples include:

- **Feature development:** analyze requirements, implement a change, review the candidate, and deliver it.
- **Defect remediation:** identify the responsible layer, make a scoped correction, and verify the revised candidate.
- **Layered review:** examine a project from distinct engineering perspectives and independently verify the findings.
- **Acceptance runs:** execute defined checks against a frozen revision and report the outcome of each check.

Workflow nodes can have dependencies and user decision points. The relevant reports, source references, and evidence are passed between stages; unrelated conversation history does not need to follow every worker.

### From request to delivery

```text
User request
    |
    v
Clarify requirements and acceptance criteria
    |
    v
Plan work packages and dependencies
    |
    v
Execute in isolated checkouts
    |
    v
Deliver candidate commits and evidence
    |
    v
Independent acceptance of the same commits
    |                              |
    | accepted                     | changes requested
    v                              v
Integrate accepted work         Rework and review again
    |
    v
Report verified results to the user
```

1. The manager decomposes a request into scoped work packages with clear deliverables and acceptance criteria.
2. Workers implement their assigned packages in isolated checkouts, subject to the relevant file and tool boundaries.
3. Each worker submits a candidate revision and evidence, such as test output and the changes covered by it.
4. A reviewer working in a fresh, independent context examines the exact candidate revision and accepts it or requests changes.
5. Only accepted packages are eligible for integration. A changed candidate must be reviewed again.
6. The assistant reports the verified outcome, remaining work, and next decision point to the user.

### Acceptance is a gate, not a declaration

A worker's statement that a task is complete is not enough to mark the delivery as done.

The acceptance method requires that:

- The reviewer examines the same commit the worker delivered.
- The reviewer is independent of the worker who produced that delivery.
- The delivery includes evidence supporting the claimed result.
- The changes remain within the assigned scope.
- The reviewer explicitly accepts the candidate.

Acceptance is bound to the reviewed commit. If that commit changes, the previous acceptance no longer applies to the new candidate.

Reporting also distinguishes **pass**, **partial**, **blocked**, and **not run**. A conditional result is reported with its conditions and remaining checks, not promoted to a full pass.

See [the acceptance method](docs/acceptance-method.md) for the rationale and [the runnable demo](demo/) for the minimal gate implementation.

## An open harness architecture

Sonetto-d treats a harness as a collection of capability slots with defined responsibilities, rather than requiring every capability to come from a single agent implementation.

| Capability slot | Responsibility |
| --- | --- |
| Session | Conversation state, resumption, and context management |
| Tools | Tool access, permission policy, and execution boundaries |
| Memory | Retrieval and maintenance of relevant long-term context |
| Dispatch | Assignment of scoped work packages |
| Supervision | Monitoring execution, detecting anomalies, and steering work |
| Acceptance | Independent verification of candidate deliveries |
| Reporting | Presenting verified state and unresolved items to the user |

The architectural model gives each slot a defined contract and a replaceable plugin. A standard module dictionary identifies capabilities, and a coverage matrix maps a source project and module to its corresponding plugin.

This makes the provenance of adapted capabilities explicit and provides a method for comparing implementations on the same workload, slot by slot.

### Agent and model integration

Sonetto is designed to use existing coding agents, including Codex and agy, rather than requiring every execution capability to be rebuilt inside its own harness. These agents can participate in the development workflow as external execution surfaces. Sonetto's own agents can use custom model endpoints through a configurable model gateway.

Model selection and agent implementation are separate concerns: a role can be assigned a model, while a work package can be executed by a suitable agent. The aim is to preserve a common assignment, evidence, and acceptance method across those choices.

The maturity of individual integrations varies. An available adapter or an execution surface used during development should not be interpreted as proof that every agent is interchangeable across every capability slot.

See [the architecture documentation](docs/architecture.md) for the slot model and dispatch loop.

## Supervision and cross-device operation

Sonetto is cloud-centered and phone-first. The project operates across a Linux server and a Windows workstation, with a shared backend and harness that can support dispatch from a phone and execution where the required tools or target platform are available.

Long-running work can be supervised through scripted state polling, with agent attention reserved for anomalies and decisions. Routine status observations do not need to become repeated model conversations.

The user receives a report of verified results, blockers, and required decisions. Platform-specific claims are limited to the environments in which the relevant checks were performed.

## Grok evaluation plan

The next planned integration and evaluation of Grok will use the same workflow and acceptance principles. The objective is to understand where Grok contributes to an existing agent-driven engineering system, using comparable tasks and inspectable evidence.

| Planned role | Integration | Evaluation focus |
| --- | --- | --- |
| Worker | Grok Build | Scoped implementation, evidence quality, first-review acceptance, and rework |
| Reviewer | Grok API | Independent assessment of the same candidate commits, defect detection, and false positives |
| Supervised task execution | Grok Bot | Reliability of verified results in recurring work with anomaly-driven supervision |

The comparison will use equivalent work packages, comparable execution conditions, and the same acceptance criteria. Reviewer comparisons will use the same frozen candidate commits.

Failures will be attributed to the relevant layer where evidence allows: model reasoning, tool use, harness integration, or the execution environment. The intent is to identify strengths and limitations at the capability level, rather than rank agents using unrelated tasks.

The evaluation method, results, and failure classifications, including negative results, are intended for publication in this repository. Feedback to the Grok team will describe the workload, capability slot, observed behavior, and supporting evidence.

This is a planned evaluation, not a claim that the Grok integrations or comparisons have already been completed.

See [the full Grok evaluation plan](docs/grok-evaluation-plan.md).

## What is in this repository

| Path | Contents |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | Capability slots, plugin traceability, and the dispatch, supervision, and acceptance loop |
| [docs/acceptance-method.md](docs/acceptance-method.md) | Independent acceptance, evidence discipline, and root-cause verification |
| [docs/grok-evaluation-plan.md](docs/grok-evaluation-plan.md) | Planned Grok Build, Grok API, and supervised-task evaluations |
| [demo/](demo/) | Minimal, runnable acceptance gate and its tests |
| [src/](src/) | Source snapshot: backend, assistant and development systems |
| [harness/](harness/) | Source snapshot: plugin-based harness, runtime, verification, workbench |
| [team-system/](team-system/) | Source snapshot: specialized team templates and team system |
| [web/](web/) | Source snapshot: web client |
| [test/](test/) | Source snapshot: test suite subset (see SNAPSHOT.md) |
| [SNAPSHOT.md](SNAPSHOT.md) | Snapshot provenance, sanitization notes, and test results |
| [LICENSE](LICENSE) | MIT license for this public repository |

### Run the acceptance gate demo

From the root of this repository, run:

```bash
python3 -m unittest discover -s demo -v
```

The demo uses only the Python standard library. It checks valid deliveries and rejection cases involving mismatched commits, self-acceptance, missing evidence, out-of-scope changes, and change requests.

The demo represents the gate's core rules. It does not run coding agents, execute project tests on behalf of reviewers, or enforce process-level isolation by itself; those responsibilities belong to the full system.

### Build and test the source snapshot

```bash
pnpm install --frozen-lockfile
pnpm run build
pnpm test
```

The snapshot is a sanitized export of the private mainline at its 2026-12-01 baseline. Personal connectors, device-specific fixtures, and private operational material are excluded; see [SNAPSHOT.md](SNAPSHOT.md) for the exact inclusions, exclusions, sanitization steps, and the snapshot's test results.

## Project status and open-source plan

Sonetto is a personal project, single-user by design and in active development. It is already used in the author's daily life for assistant tasks and in real development work for dispatch, implementation, acceptance, and layered review.

It is not a commercially released product or a public hosted service. Development and validation are ongoing, and a verified capability in one configuration does not imply that the entire system has passed acceptance.

The main codebase remains private while development continues. The source snapshot in this repository is an early, sanitized open-source release of the core implementation: credentials, personal information, personal connectors, and private operational details have been removed or replaced. The author plans to open-source the remaining parts as the project reaches completion. No release date is promised.

This repository makes the architecture, acceptance principles, evaluation plan, a small executable example, and the core source available in advance of that full release.

## License

This public repository is licensed under the MIT License. See [LICENSE](LICENSE).
