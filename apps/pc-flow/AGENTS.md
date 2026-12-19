# apps/pc-flow

General-purpose 2D cine phase-contrast MRI flow quantification (`@neurodesk/pc-flow`) running on `@neurodesk/analysis-workspace`.

## Invariants

- **Explicit phase encoding only:** Never guess vendor phase scaling automatically. Require explicit selection (`cm_s`, `radians`, `siemens_signed_4096`, `siemens_signed_2048`, `siemens_unsigned_4096`) and require `vencCmS` for all non-`cm_s` encodings and whenever phase unwrapping is enabled. Reject `cm_s` inputs exceeding `1.05 × VENC` when VENC is provided.
- **Magnitude-backed guards:** Automatic vessel detection, static-tissue polynomial background correction (`order !== "none"`), and 2D + temporal phase unwrapping all require a co-registered 4D magnitude/modulus series.
- **Prediction-SE background fallback:** Static-tissue polynomial fitting centers/scales coordinates on the static mask, excludes steady-flow contamination (`|vMean - median| <= min(5, 0.1 * VENC)`), and automatically downgrades (`quadratic → linear → constant → none`) whenever ROI prediction SE exceeds `0.5 cm/s` or `diag(R)` ratio falls below `1e-6`.
- **Sign-separated vessel detection:** Connected components are labeled independently for positive-mean and negative-mean candidates so adjacent arteries and veins never merge.
- **Primary scan Undo & acquisition reset:** Replacing the primary phase series clears companions, resets `phaseEncoding`, `vencCmS`, and `rrIntervalMs`, offers Undo on page drop, slot drop, and file-picker replacement, and withdraws Undo immediately once analysis starts.
- **Relationship to `carotid-flow`:** `carotid-flow` targets automated bilateral neck carotid tracking with mask editing; `pc-flow` provides general vessel flow quantification with static-tissue eddy-current correction, aliasing unwrapping, dynamic 4D/3D multi-label ROIs, stroke volume, and bidirectional flow metrics. Gate 4 of `packages/pc-flow/validation/verify_reference.py` enforces cross-app consistency (`r > 0.995`) on the shared neck dataset.
