"""Offline geometry regression for analysis-real.py (run with its dependencies)."""

import runpy
import unittest
from pathlib import Path

import nibabel as nib
import numpy as np

camri_head = runpy.run_path(str(Path(__file__).with_name("analysis-real.py")))["camri_head"]


class CamriTest(unittest.TestCase):
    def test_model_grid_preserves_physical_landmarks(self):
        # Two 1.6 mm cubes, 4.8 mm apart. Keep their world positions through
        # the original scan's reversed axes as well as a canonical control.
        data = np.zeros((50, 20, 20), dtype=np.int16)
        data[5:15, 5:15, 5:15] = 100
        data[35:45, 5:15, 5:15] = 200
        for sign in (1, -1):
            affine = np.diag([0.16, 0.16 * sign, 0.16 * sign, 1])
            affine[:3, 3] = [-3.1, 2.5, 1.4]
            scan = nib.Nifti1Image(data, affine)
            scan.header.set_xyzt_units("mm")
            head = camri_head(scan)
            samples = np.asarray(head.dataobj)
            for indices, expected in [((9.5, 9.5, 9.5), 128), ((39.5, 9.5, 9.5), 255)]:
                world = nib.affines.apply_affine(affine, indices)
                voxel = nib.affines.apply_affine(np.linalg.inv(head.affine), world)
                self.assertAlmostEqual(int(samples[tuple(np.rint(voxel).astype(int))]), expected, delta=1)
            # Half the dimmer peak (128) separates the cubes from the padded background.
            self.assertEqual(np.count_nonzero(samples[:, 128, 128] > 64), 32)


if __name__ == "__main__":
    unittest.main()
