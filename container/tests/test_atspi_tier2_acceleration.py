"""Tier-2 AT-SPI2 execution acceleration unit tests (Phase 2.4)."""

from __future__ import annotations

import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from hi0_guest.atspi_bridge import (
    AppStateDiffTracker,
    cull_scrollable_rows,
    verify_typed_text,
)


class AtspiTier2AccelerationTests(unittest.TestCase):
    def test_cull_scrollable_rows_under_20ms_on_5000_rows(self) -> None:
        # Simulate a 5,000-row virtualized GTK/Chromium table (each row 30px tall)
        rows = [
            {"ref": f"@r{i}", "role": "table-row", "y": i * 30.0, "height": 28.0}
            for i in range(5_000)
        ]
        # Viewport showing pixels [60_000 .. 60_600] (20 rows visible + margin)
        t0 = time.perf_counter()
        visible, culled = cull_scrollable_rows(rows, 60_000.0, 60_600.0, margin_px=30.0)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0

        self.assertLess(
            elapsed_ms, 20.0, f"Expected <20ms culling, took {elapsed_ms:.2f}ms"
        )
        self.assertGreaterEqual(len(visible), 20)
        self.assertLessEqual(len(visible), 26)
        self.assertEqual(len(visible) + culled, 5_000)
        self.assertTrue(all(59_940.0 <= r["y"] <= 60_630.0 for r in visible))

    def test_app_state_diff_tracker_keyed_by_pid_window_with_rounded_coords_and_vanished_refs(
        self,
    ) -> None:
        tracker = AppStateDiffTracker()
        snap1 = [
            {
                "ref": "@e1",
                "role": "button",
                "name": "Save",
                "x": 100.0,
                "y": 200.0,
                "width": 80.0,
                "height": 32.0,
            },
            {
                "ref": "@e2",
                "role": "textbox",
                "name": "Title",
                "value": "Draft",
                "x": 100.0,
                "y": 140.0,
                "width": 240.0,
                "height": 32.0,
            },
            {
                "ref": "@e3",
                "role": "button",
                "name": "Close Toast",
                "x": 500.0,
                "y": 40.0,
                "width": 24.0,
                "height": 24.0,
            },
        ]
        diff1 = tracker.compute_diff(4242, "win-1", snap1)
        self.assertTrue(diff1["full"])
        self.assertEqual(len(diff1["added"]), 3)
        self.assertEqual(diff1["vanished_refs"], [])

        # Sub-pixel jitter (+0.4px) on @e1 rounds identically -> unchanged!
        # @e2 value updated -> changed! @e3 dismissed -> vanished_refs! @e4 new -> added!
        snap2 = [
            {
                "ref": "@e1",
                "role": "button",
                "name": "Save",
                "x": 100.4,
                "y": 200.3,
                "width": 80.0,
                "height": 32.0,
            },
            {
                "ref": "@e2",
                "role": "textbox",
                "name": "Title",
                "value": "Final Report",
                "x": 100.0,
                "y": 140.0,
                "width": 240.0,
                "height": 32.0,
            },
            {
                "ref": "@e4",
                "role": "label",
                "name": "Saved!",
                "x": 100.0,
                "y": 240.0,
                "width": 60.0,
                "height": 20.0,
            },
        ]
        diff2 = tracker.compute_diff(4242, "win-1", snap2)
        self.assertFalse(diff2["full"])
        self.assertEqual(diff2["unchanged_count"], 1)
        self.assertEqual([n["ref"] for n in diff2["changed"]], ["@e2"])
        self.assertEqual([n["ref"] for n in diff2["added"]], ["@e4"])
        self.assertEqual(diff2["vanished_refs"], ["@e3"])

        # Distinct window key starts a clean full baseline
        diff_other = tracker.compute_diff(4242, "win-2", snap1[:1])
        self.assertTrue(diff_other["full"])

    def test_verify_typed_text_three_states(self) -> None:
        landed = verify_typed_text("hello", "hello world", "world")
        self.assertEqual(landed["status"], "landed")

        failed = verify_typed_text("hello", "hello", "world")
        self.assertEqual(failed["status"], "failed")
        self.assertEqual(failed["reason"], "value_unchanged")

        unverifiable_pw = verify_typed_text("", "••••••", "secret", is_password=True)
        self.assertEqual(unverifiable_pw["status"], "unverifiable")
        self.assertEqual(unverifiable_pw["reason"], "password_field_masked")

        unverifiable_canvas = verify_typed_text(None, None, "abc", readable=False)
        self.assertEqual(unverifiable_canvas["status"], "unverifiable")

        # Unchanged text matching expected must fail unless cleared=True
        failed_same = verify_typed_text("hello", "hello", "hello", cleared=False)
        self.assertEqual(failed_same["status"], "failed")
        self.assertEqual(failed_same["reason"], "value_unchanged")

        landed_cleared = verify_typed_text("hello", "hello", "hello", cleared=True)
        self.assertEqual(landed_cleared["status"], "landed")

    def test_cull_scrollable_rows_preserves_non_monotonic_visible_rows(self) -> None:
        # Four sample indices (0, 16, 33, 49) appear monotonic, yet index 25 sits inside viewport!
        rows = [{"ref": f"@r{i}", "y": i * 100.0, "height": 28.0} for i in range(50)]
        rows[25] = {"ref": "@sticky", "y": 500.0, "height": 28.0}
        visible, _ = cull_scrollable_rows(rows, 480.0, 560.0, margin_px=10.0)
        self.assertIn("@sticky", [r["ref"] for r in visible])


if __name__ == "__main__":
    unittest.main()
