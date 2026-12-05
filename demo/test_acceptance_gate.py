import unittest

from acceptance_gate import Delivery, Review, WorkPackage, evaluate

PACKAGE = WorkPackage(package_id="pkg-1", allowed_paths=("src/", "tests/"))


def good_delivery(**overrides):
    values = dict(
        package_id="pkg-1",
        worker_id="worker-a",
        commit="abc123",
        changed_paths=("src/feature.py", "tests/test_feature.py"),
        evidence=("tests: 42 passed",),
    )
    values.update(overrides)
    return Delivery(**values)


def good_review(**overrides):
    values = dict(reviewer_id="reviewer-b", reviewed_commit="abc123", verdict="accept")
    values.update(overrides)
    return Review(**values)


class AcceptanceGateTest(unittest.TestCase):
    def test_clean_delivery_is_accepted(self):
        result = evaluate(PACKAGE, good_delivery(), good_review())
        self.assertTrue(result.accepted)
        self.assertEqual(result.reasons, [])

    def test_review_of_another_commit_is_void(self):
        result = evaluate(PACKAGE, good_delivery(), good_review(reviewed_commit="def456"))
        self.assertFalse(result.accepted)
        self.assertTrue(any("different commit" in r for r in result.reasons))

    def test_worker_cannot_accept_own_work(self):
        result = evaluate(PACKAGE, good_delivery(), good_review(reviewer_id="worker-a"))
        self.assertFalse(result.accepted)
        self.assertTrue(any("own delivery" in r for r in result.reasons))

    def test_missing_evidence_blocks_acceptance(self):
        result = evaluate(PACKAGE, good_delivery(evidence=()), good_review())
        self.assertFalse(result.accepted)
        self.assertTrue(any("evidence" in r for r in result.reasons))

    def test_out_of_scope_change_blocks_acceptance(self):
        delivery = good_delivery(changed_paths=("src/feature.py", "config/prod.yaml"))
        result = evaluate(PACKAGE, delivery, good_review())
        self.assertFalse(result.accepted)
        self.assertTrue(any("outside allowed scope" in r for r in result.reasons))

    def test_change_request_blocks_acceptance(self):
        result = evaluate(PACKAGE, good_delivery(), good_review(verdict="request_changes"))
        self.assertFalse(result.accepted)


if __name__ == "__main__":
    unittest.main()
