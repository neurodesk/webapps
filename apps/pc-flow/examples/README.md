# PC-MRI Flow Quantification Examples

Both bundled examples derive from the open MIT-licensed test dataset in
[`MarkVestergaard/PCMCalculator`](https://github.com/MarkVestergaard/PCMCalculator/tree/4e47bff20d0a7818a7d0402bf2b54ac148a57ab8)
(commit `4e47bff20d0a7818a7d0402bf2b54ac148a57ab8`, MIT License):

- `neck_pc_velocity.nii.gz`: Lossless float32 copy of `Test/Input/PCMTest_ph.nii`
  (`400 × 400 × 1 × 28`, 0.6 × 0.6 × 8.0 mm, Philips 3T, VENC 100 cm/s, velocities in cm/s)
  with scrubbed `descrip` header and deterministic gzip (`mtime=0`).
- `neck_pc_modulus.nii.gz`: Lossless float32 copy of `Test/Input/PCMTest_mod.nii`
  with scrubbed `descrip` header and deterministic gzip (`mtime=0`).
- `neck_pc_carotid_roi4d.nii.gz`: Lossless uint8 binary conversion of
  `Test/Output/PCMTest_ph_Flow_data_ROIs.nii` with `xyzt_units=10` (mm + s),
  `sform_code=1`, and the exact affine of `PCMTest_ph.nii`.

Regenerate with `apps/pc-flow/scripts/prepare_example.py`.
