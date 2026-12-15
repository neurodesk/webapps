---
"@neurodesk/samsrf": minor
"samsrf": minor
---

Add the Aqil, Knapen & Dumoulin (2021) divisive-normalisation (DN) pRF model (`Divisive_Normalisation: true`, preset `divnorm`) to the SamSrf engine, package, Inspector, and web app. Uses the identifiable formulation `p(t) = (E - Delta * N) / (N + NormConst)` (algebraically equivalent to Aqil et al.'s `(a*E + b)/(c*N + d) - b/d` up to overall GLM `Beta` for `Delta >= 0` with `Delta = b * c / (a * d)` and `NormConst = d / c` in % pRF overlap, extending `Delta` to `Only_Positive: 0` so compression-dominated vertices near `Delta = 0` are not zeroed, with exact zero response on blank frames), cached `(E, N)` search-space generation, Gaussian/DoG fine-fit auto-seeding, exact Inspect time-course replay with linear-regime 2D spatial profile rendering, and full support across Nelder-Mead, Hooke-Jeeves, BOBYQA, Bounded LM, concurrent HRF fitting, and single precision.
