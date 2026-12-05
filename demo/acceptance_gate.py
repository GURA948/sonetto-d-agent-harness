"""Minimal implementation of the Sonetto-d acceptance gate.

A delivery counts as done only when a fresh reviewer accepts the exact
commit the worker delivered, with evidence attached and scope respected.
This demo is intentionally small: it encodes the gate's rules, not the
full harness.
"""

from dataclasses import dataclass, field


@dataclass
class WorkPackage:
    package_id: str
    allowed_paths: tuple  # path prefixes the worker may change


@dataclass
class Delivery:
    package_id: str
    worker_id: str
    commit: str
    changed_paths: tuple
    evidence: tuple = ()  # e.g. ("tests: 42 passed", "build: ok")


@dataclass
class Review:
    reviewer_id: str
    reviewed_commit: str
    verdict: str  # "accept" or "request_changes"


@dataclass
class GateResult:
    accepted: bool
    reasons: list = field(default_factory=list)


def evaluate(package: WorkPackage, delivery: Delivery, review: Review) -> GateResult:
    """Apply the acceptance gate. Every failed rule is named."""
    reasons = []

    if delivery.package_id != package.package_id:
        reasons.append("delivery does not belong to this work package")

    if review.reviewed_commit != delivery.commit:
        reasons.append(
            "reviewer examined a different commit than the one delivered"
        )

    if review.reviewer_id == delivery.worker_id:
        reasons.append("worker cannot accept its own delivery")

    if review.verdict != "accept":
        reasons.append("reviewer did not accept")

    if not delivery.evidence:
        reasons.append("no evidence attached to the delivery")

    out_of_scope = [
        path
        for path in delivery.changed_paths
        if not any(path.startswith(prefix) for prefix in package.allowed_paths)
    ]
    if out_of_scope:
        reasons.append(f"changes outside allowed scope: {', '.join(out_of_scope)}")

    return GateResult(accepted=not reasons, reasons=reasons)
