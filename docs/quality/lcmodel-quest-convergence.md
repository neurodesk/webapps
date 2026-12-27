# QUEST linewidth bounds and background sensitivity

Replayed the pinned LCModel sLASER example on 2026-12-27 against commit
`4588e697d`. The input was `sub-01_run-1_mrsi.nii.gz` from
[the example manifest](../../apps/lcmodel/examples.json), with the FID-A
slaser-3t-te40 basis. The prepared WASM fit used the VOI mask, 4.0–0.2 ppm,
25 ms truncation, water removal, no water scaling or ECC, 0.05 ppm maximum
individual shift and 5 Hz maximum individual damping. Both runs processed
all 102 selected voxels. The earlier 95-voxel comparison used a different
denominator.

## Diagnosis

In voxel (4, 11, 0), the original Gaussian width stayed at zero throughout
both full-record fits. The Lorentzian width still moved from 3.25 to 3.24 Hz
during the last ten iterations of the first fit. The reported 90 iterations
combine 60 after subtraction and 30 after the background amplitude refit.
The truncated initialization has its own 40-step budget.

Gaussian damping depends on squared width. At zero width its derivative
with respect to width vanishes. The forward difference left a small column
correlated with Lorentzian damping. Clipping the Gaussian step after solving
left the other parameters compensating for a step the solver could not take.
The revised solve uses squared width and holds outward-pointing bound
variables fixed for that iteration. It reevaluates the bounds at every step.
The stopping thresholds, iteration budgets, physical width limits and Fisher
calculation are unchanged.

| VOI measure | Original | Revised |
| --- | ---: | ---: |
| Converged | 52/102 | 99/102 |
| Median reported iterations | 66 | 44 |
| Median GABA/tCr | 0.233 | 0.190 |
| Target voxel iterations | 90 | 36 |
| Target GABA/tCr (GABA %SD) | 0.510 (24%) | 0.309 (37%) |

## Background experiment

For a sensitivity check, replaced the HSVD pole selection locally with six
fixed 50 Hz Lorentzians at 0.9, 1.2, 1.4, 1.7, 2.0 and 3.0 ppm. Each used
the existing complex amplitude refit. This tests fixed broad components
without assuming tissue-specific amplitude ratios. The experimental run
retained the solver's conservative pole nuisance columns for uncertainty.

| Native fit | Revised Subtract-QUEST | Fixed broad components |
| --- | ---: | ---: |
| Seeded weak multiplet GABA/Cr (truth 0.15) | 0.139 (12%) | 0.144 (13%) |
| Target GABA/tCr | 0.309 (37%) | 0.220 (58%) |
| Target residual-adjusted CRLB noise scale | 192541 | 233800 |

Keep the adaptive Subtract-QUEST model. The fixed model slightly improved
the synthetic point estimate but increased uncertainty and the noise scale
in the measured voxel. There is no known in-vivo ground truth here. A
lower GABA estimate alone cannot validate a model or justify tying peak
amplitudes. A user-facing alternative would need independent validation
across acquisition protocols and a covariance calculation for its constraints.
