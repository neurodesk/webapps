# Magnetization Transfer MRI (`apps/mt-mri`)

## Scientific and numerical invariants

- **Exact hMRI-toolbox (`2b7e548`) + qMRLab (`3.0.0`) parity:**
  - `angleApprox: "tangent"` (default) substitutes `2·tan(b·α/2)` in `R1` and `A` (Edwards et al. 2026 / `hMRI-toolbox` `small_angle_approx = false`), while `hmri_calc_MTsat` uses linear `b·α_MT`.
  - `angleApprox: "small_angle"` uses `b·α` (Helms et al. 2008 / `qMRLab` parity; bit-exact `0.0` median diff against `vnmd/qmrlab_3.0.0` without B1+ and exact `T1`/`MTR` parity with B1+).
  - `b1CorrectionModel: "helms"` (default, `C = 0.4`) computes nominal `MTsat` at `B1 = 1` and multiplies by `(1 - C) / (1 - C·B1)` (Helms 2015/2021).
  - `b1CorrectionModel: "lipp"` (`C = 1.2`) computes calibrated `MTsat` at `B1 = f_B1` and multiplies by `1 / (1 + C·(f_B1 - 1))` (Lipp 2023).
  - Never substitute `qMRLab` PR #497's hybrid `MTSAT_exec.m:41` B1+ equation for `MTsat`.
- **Unclipped Float32 outputs:** Write unclipped Float32 NIfTI maps (`0` only at invalid voxels) plus explicit `valid_mask`. Check `Math.fround(v)` finiteness before marking a voxel valid so a single extreme voxel never aborts volume export. Keep `T1`/`R1` validity independent of MTsat $B_1^+$ correction poles.
- **Swapped-input & B1+ unit checks:** When `MTw` and `PDw` share protocol (or in `mtr` mode), warn prominently if `median(MTw) > median(PDw)` so swapped or mismatched-gain inputs are surfaced without silently hard-blocking unusual contrasts. Reject `B1+` maps whose positive foreground median falls outside `[0.3, 3.0]` after unit conversion, and cap Helms `b1Factor` to `[0, 0.99]`.
- **Input role isolation & subject pairing:** Keep `pdw`, `t1w`, `b1map`, and `mask` marked `kind="mask"` so whole-page drops never silently mis-route a scan into the wrong contrast slot. Replacing any already-loaded primary contrast (`mtw`, `pdw`, or `t1w`) manually clears stale paired volumes and tags them `restoreWithUndo: true` (including hidden `t1w`/`b1map` in `mtr` mode). Keep `t1w` and `b1map` hidden and `inert` (not `disabled`) in `mtr` mode via `inputRequirements`.
- **Handoff:** Keep `handoff: none` in `registry/apps.yml` because MTsat requires three matched contrast volumes.
