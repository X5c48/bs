"""Exercise the production mask selection and tracing without loading model weights."""
import runpy
import unittest
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

worker = runpy.run_path(str(Path(__file__).parent / 'server' / 'sam2-worker.py'))


class CoverageTest(unittest.TestCase):
    def split(self, foreground, masks, limit, real_mask=True):
        height, width = foreground.shape
        rgb = np.zeros((height, width, 3), dtype=np.uint8)
        palette = [(score, int(m.sum()), m, worker['resize_mask_bool'](m, (128, 128)))
                   for score, m in masks]
        # Only the network and image loading are replaced. The actual postprocessing,
        # including NMS, the part budget and polygon tracing, runs end to end.
        auto = worker['handle_auto']
        from unittest.mock import patch
        with patch.dict(auto.__globals__, {
            'ensure_loaded': lambda: None, 'release_vram': lambda: None,
            'decode_data_url': lambda _: (Image.fromarray(rgb), 'fixture'),
            'get_embeddings': lambda *_: (None, None, rgb),
            'infer_foreground_mask': lambda *_: foreground,
            'decode_point_chunks': lambda *_: list(palette),
        }):
            parts = auto(dict(image='input', mask='alpha' if real_mask else None,
                              minArea=40, maxParts=limit))['parts']
        canvas = Image.new('1', (width, height))
        for part in parts:
            ImageDraw.Draw(canvas).polygon([(p['x'], p['y']) for p in part['points']], 1)
        return parts, np.asarray(canvas)

    def test_shell_survives_full_budget_alongside_a_separate_handle(self):
        y, x = np.indices((180, 250))
        fg = (x >= 10) & (x < 240) & (y >= 10) & (y < 170)
        left = fg & (x < 100)
        right = fg & (x >= 105)
        handle = fg & (x >= 85) & (x < 125) & (y >= 70) & (y < 95)
        inset = left & (x < 40) & (y < 40)
        masks = [(.98, left & ~handle), (.96, handle), (.92, inset), (.75, right & ~handle)]
        parts, covered = self.split(fg, masks, 3)
        self.assertEqual(len(parts), 3)
        self.assertGreater((covered & fg).sum() / fg.sum(), .985)
        self.assertTrue(any(35 < p['bounds']['width'] < 45 for p in parts))
        # A shared one-pixel boundary opens up after independent simplification
        # and beveling. A recovered shell needs a small, real contact surface.
        panels = sorted(parts, key=lambda p: -p['area'])[:2]
        left_panel, right_panel = sorted((p['bounds'] for p in panels), key=lambda b: b['x'])
        self.assertGreaterEqual(left_panel['x'] + left_panel['width'] - right_panel['x'], 2)
        self.assertFalse((covered & ~fg).any())
        _, fallback = self.split(fg, masks, 3, real_mask=False)
        self.assertFalse(fallback[90, 210])

    def test_real_background_gap_stays_open(self):
        y, x = np.indices((150, 260))
        fg = (y >= 10) & (y < 135) & (x > 8) & (x < 248) & ((x < 110) | (x > 117))
        left, right = fg & (x < 110), fg & (x > 117)
        parts, covered = self.split(fg, [(.96, left), (.88, left & (y < 50)), (.73, right)], 2)
        self.assertTrue(covered[90, 200])
        self.assertFalse(covered[:, 110:118].any())

    def test_narrow_external_strips_meet_even_below_panel_threshold(self):
        y, x = np.indices((250, 300))
        fg = (x >= 10) & (x < 290) & (y >= 10) & (y < 230)
        left = fg & (x < 140)
        right = fg & (x >= 140) & (x < 270)
        cap = fg & (x >= 270) & (y < 168)
        a = fg & (x >= 270) & (y >= 168) & (y < 196)
        # These two thin strips touch; the recovery must keep them joined
        # even if the traced outlines round to opposite sides of the seam.
        b = fg & (x >= 270) & (y >= 196)
        parts, covered = self.split(fg, [(.99, left), (.98, cap), (.96, a), (.95, b),
                                         (.92, left & (y < 60)), (.74, right)], 5)
        self.assertEqual(len(parts), 5)
        self.assertTrue(covered[190:210, 286].all())
        plugs = sorted([p['bounds'] for p in parts if p['bounds']['y'] > 155], key=lambda b: b['y'])
        self.assertEqual(len(plugs), 2)
        self.assertGreaterEqual(plugs[0]['y'] + plugs[0]['height'] - plugs[1]['y'], 2)
        # A narrow strip of unclaimed foreground may be supported by the
        # shell itself. No background may be visible through the assembly.
        _, bridged = self.split(fg, [(.99, left), (.98, cap), (.96, a), (.95, b & (y >= 201)),
                                     (.92, left & (y < 60)), (.74, right)], 5)
        self.assertTrue(bridged[190:210, 270:290].all())

    def test_narrow_seam_closes_below_part_budget(self):
        y, x = np.indices((160, 260))
        fg = (y >= 10) & (y < 145) & (x >= 10) & (x < 250)
        left = fg & (x < 126)
        right = fg & (x >= 131)  # 5px interior seam inside foreground
        parts, covered = self.split(fg, [(.97, left), (.95, right)], 8)
        self.assertEqual(len(parts), 2)
        self.assertTrue(covered[40:110, 125:133].all())
        self.assertFalse((covered & ~fg).any())

    def test_seam_closure_runs_at_most_once_even_above_part_budget(self):
        """Invariant: handle_auto must never double-dilate when len(filtered) > maxParts."""
        y, x = np.indices((180, 250))
        fg = (x >= 10) & (x < 240) & (y >= 10) & (y < 170)
        left = fg & (x < 100)
        right = fg & (x >= 105)
        handle = fg & (x >= 85) & (x < 125) & (y >= 70) & (y < 95)
        inset = left & (x < 40) & (y < 40)
        masks = [(.98, left & ~handle), (.96, handle), (.92, inset), (.75, right & ~handle)]
        orig_close = worker['close_panel_seams']
        calls = []

        def tracked_close(*args, **kwargs):
            calls.append(1)
            return orig_close(*args, **kwargs)

        from unittest.mock import patch
        with patch.dict(worker['handle_auto'].__globals__, {'close_panel_seams': tracked_close}):
            parts, covered = self.split(fg, masks, 3)
        self.assertLessEqual(len(calls), 1, f'close_panel_seams ran {len(calls)} times (double dilation!)')
        self.assertFalse((covered & ~fg).any())


if __name__ == '__main__':
    unittest.main()
