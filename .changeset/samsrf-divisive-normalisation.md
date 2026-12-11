---
"@neurodesk/samsrf": minor
"samsrf": minor
---

Add the Aqil, Knapen & Dumoulin (2021) divisive-normalisation (DN) pRF model (`Divisive_Normalisation: true`, preset `divnorm`) to the SamSrf engine, package, Inspector, and web app. Uses the algebraically equivalent identifiable formulation `p(t) = (E - Delta * N) / (N + NormConst)` (where `Delta = b * c / (a * d)` and `NormConst = d / c` in % pRF overlap, with `a / c` absorbed by GLM `Beta` and exact zero response on blank frames), cached `(E, N)` search-space generation, Gaussian/DoG fine-fit auto-seeding, exact Inspect time-course replay with linear-regime 2D spatial profile rendering, and full support across Nelder-Mead, Hooke-Jeeves, BOBYQA, Bounded LM, concurrent HRF fitting, and single precision.
