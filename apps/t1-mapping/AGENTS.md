# T1 Mapping (`apps/t1-mapping`, `packages/t1-mapping`)

## Invariants

- **Variable Flip Angle (`packages/t1-mapping/src/vfa.js`):**
  - Forward SPGR steady-state model $S(\alpha_i) = M_0 (1 - E_1) \sin(\alpha_i^{\mathrm{eff}}) / (1 - E_1 \cos(\alpha_i^{\mathrm{eff}}))$, $E_1 = \exp(-TR/T_1)$, $\alpha_i^{\mathrm{eff}} = \kappa_{B_1} \alpha_i$.
  - Linear DESPOT1 regressor is computed as $x_i = S_i \cos(\alpha_i^{\mathrm{eff}}) / \sin(\alpha_i^{\mathrm{eff}})$ (not $S_i / \tan$) so $\alpha = 90^\circ$ and obtuse angles up to $179.95^\circ$ remain exact without division-by-zero.
  - Both `linear` and `nlls` (raw-signal 1D variable projection over $\ln T_1$) require all flip-angle samples strictly positive, $M_0 > 0$, and strictly interior $T_1 \in (T_{1,\min}, T_{1,\max})$ (`t1_at_bound` rejected consistently in both estimators). For 2 flip angles, `nlls` uses the exact closed-form interior solution directly (0 residual degrees of freedom).
  - Optional 3D `B1+` map supports explicit `b1Units`: `"relative"` (`1 = nominal`) or `"percent"` (`100 = nominal`, BIDS `TB1map`), rejecting maps whose post-conversion foreground median falls outside `[0.3, 3.0]` or per-voxel values outside `[0.1, 3.0]`.
- **Inversion Recovery & MOLLI (`packages/t1-mapping/src/ir.js`):**
  - Barral et al. (2010) RD-NLS 1D variable projection over $\ln T_1$ (centered $2 \times 2$ normal equations with rank guard `eVar > 1e-18`), normalizing each voxel by `maxAbs` for scale invariance, scanning a 64-point log-spaced VarPro grid across all $G$ distinct TI polarity splits (keeping identical TIs in the same sign group and using exact `(-a, -b)` symmetry in magnitude mode), and refining all coarse local minima plus endpoints by 35-step golden-section search. No magnitude-space LM step is used.
  - In magnitude mode, the winning fit is oriented using `|a + b·e| == |(-a) + (-b)·e|` (`b > 0 -> (-a, -b)`) before sign classification so all-pre-null / long-T1 curves are recovered identically to signed mode while true decays (`a > 0, b > 0 -> a < 0, b < 0`) remain rejected as `non_inverting`.
  - Accepts exact zero magnitude samples at null crossings.
  - **Strict lowest-SSE candidate classification (no fallback to suboptimal feasible points):** rejects `non_inverting` ($a \le 0$ or $b \ge 0$), `t1_at_bound` / `t1star_at_bound` (fitted parameter pinned within $10^{-4}$ relative of search bounds), `implausible_inv_ratio` in IR mode ($-b/a \notin [0.5, 3.0]$), `non_positive_molli_t1` in MOLLI mode ($B/A \le 1$, no arbitrary `1.05` floor), and `corrected_t1_out_of_range` ($T_1 = T_1^*(B/A - 1) \notin [T_{1,\min}, T_{1,\max}]$).
  - MOLLI apparent $T_1^*$ search bounds (`t1StarMinMs`, `t1StarMaxMs`) and corrected $T_1$ acceptance bounds (`t1MinMs`, `t1MaxMs`) are validated independently.
  - Auto-masking (`buildAbsSignalMask`) uses polarity-insensitive mean absolute signal $\frac{1}{M}\sum|S_i|$ so signed IR/MOLLI voxels with all-negative samples are preserved.
- **UI, provenance & naming:**
  - Fit goodness-of-fit map is named `fit_r2` (never `r2`) so it cannot be confused with transverse relaxation rate $R_2$ alongside `r1_s1`.
  - Default `flipAnglesDeg` and `inversionTimesMs` in `automation.json` are empty strings (`""`) so personal scans never silently inherit example timings.
  - Both `b1map` and `mask` `<nd-file-field>` hosts set `kind="mask"`, excluding them from whole-page drop routing (they still accept their own file picker or a direct drop onto that field); replacing an already-loaded primary 4D image manually clears stale companions via `#b1mapClear` / `#maskClear` and reports `nd-files` with `restoreWithUndo: true` so Undo restores the scan together with its companions.
  - `makeModeAwareWorker` strips inactive inputs (`b1map` outside VFA) and inactive mode parameters before posting to the worker so hidden blank/invalid controls from another mode cannot block runs or leak into provenance.
  - Version string in `apps/t1-mapping/src/config.js` is imported from `../package.json`.
