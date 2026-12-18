---
"@neurodesk/noddi": minor
"@neurodesk/shoreline": minor
"dwicorrect": patch
---

Add a BSD-3-Clause dipy OLS fibre-direction option (`directionFit: "ols"`) to `@neurodesk/noddi` (matching dipy `TensorModel(fit_method="OLS")`, while keeping `"wls"` as the default for AMICO 1.5.4 compatibility).

Fix `dwi-shoreline` post-estimation shell alignment (PEAS) to evaluate mutual information on the interior brain mask (`domain.mask`) instead of the 3-voxel dilated domain (eliminating a boundary `NaN → 0` cliff), and add an opt-in `--peas_pe` flag (`Options::peas_pe_only`) that restricts PEAS to PE-axis translation when interspersed `b0` volumes already anchor 6-DOF head motion across a uniform-polarity shell.
