# k-means

## 0.2.20261230

### Patch Changes

- d21e74b: Improve numerical reliability and diagnostics across Data Science statistical and modelling apps:

  - **Mixed Effects Models:** Profile the 1D REML variance ratio directly instead of relying on local optimizers that can stall far from the optimum or report false singular-covariance warnings, and warn when near-zero residual variance reaches the upper optimization limit.
  - **Bootstrap Explorer:** Scale the permutation tie tolerance to the magnitude of the measurements so tied splits on offset values are counted accurately.
  - **Survival Analysis:** Use a floating-point tolerance when finding the Kaplan–Meier median at 0.5 survival, and standardize Cox regression predictors before fitting so large-scale covariates converge reliably.
  - **Multiple Regression & Logistic Regression:** Centre and scale predictors before checking rank (with a rounding-aware singular-value tolerance) and fitting, then transform coefficients, standard errors and intervals back to original units so full-rank predictors on very different scales are accepted while collinear pairs are still rejected.
  - **Reliability Analysis:** Normalize trailing `.0` on integer Cohen's kappa labels cell by cell (preserving distinct codes such as `1.1` vs `1.10` and `01` vs `1`) and warn when two raters share no matching category labels.
  - **Forecast Studio:** Fit Holt smoothing on a standardized series from multiple starting values and keep the lowest SSE so oscillatory or large-scale series converge to a better fit.
  - **K-Means:** Use seeded k-means++ restarts (up to ten, reduced for very large tables) with per-restart progress reporting keeping the lowest inertia, show inertia in the summary cards, and warn when a cluster contains only one row.
  - **Feature Selection:** Leave constant numeric columns unchecked at load and skip any constant columns passed during analysis with a clear notice (refusing only when all selected features are constant).
  - **Synthetic Data Generator & Plot Sampling:** Use deterministic stratified sampling for large scatter plots so alternating groups do not disappear, keep exported filenames prefixed with `generated_` even when a reference table is loaded, and show a numeric distribution comparison table when a reference table is loaded.
  - **K-Nearest Neighbours:** Check the neighbour count against the training split size and show a clear message instead of the raw library error.

- 74e1bfa: Upgrade example data across 42 webapps using already-pinned Hugging Face assets (Wave 1): replace BrowserQC's undefaced `t1_crop.nii.gz` (and its sidecar) with defaced CC0 MR-ART T1w scans (`brain2print` and `brainchop` remain for a separate follow-up); promote faster/domain-appropriate primary examples for T1 Mapping, T2 Mapping, N4, and LCModel and add multi-contrast/CT examples for SynthSeg and Radiomics; replace non-commercial FSL templates across EdgeReg, Greedy, ANTs, FireANTs, and Elastix (and SYNcro's non-commercial CT) with permissive MNI152NLin2009cAsym and CC-BY-4.0 UCLH CT (with bundled attribution notices); exclude survey `year` from default PCA Explorer and K-Means features, declare `GPL-2.0-or-later` on all Orthodont examples, and reassign 8 Data Science apps onto richer CC0/CC-BY tables; upgrade OMOP Survival (competing deaths), OMOP Disclosure Audit (RREF cell suppression), and OMOP Oncology (unmasked synthetic KPIs); fix Dixon Fat's off-resonance alias bound (`<= 250 Hz`); and synchronize offline asset inventories and lockfiles.
- Updated dependencies [4308431]
- Updated dependencies [1edb503]
- Updated dependencies [3b74b63]
- Updated dependencies [79cad65]
- Updated dependencies [813b07e]
- Updated dependencies [4980af0]
- Updated dependencies [2a773a7]
- Updated dependencies [7889509]
- Updated dependencies [7889509]
- Updated dependencies [959fc5c]
- Updated dependencies [883422c]
- Updated dependencies [7c87374]
- Updated dependencies [a72c04c]
- Updated dependencies [d21e74b]
- Updated dependencies [43f754a]
- Updated dependencies [d37c324]
- Updated dependencies [143efd0]
- Updated dependencies [3771a99]
- Updated dependencies [7889509]
- Updated dependencies [e5bb8a1]
- Updated dependencies [57d7cd4]
- Updated dependencies [20602fb]
- Updated dependencies [6aa9c25]
- Updated dependencies [c35b57d]
- Updated dependencies [7bb26bb]
- Updated dependencies [85025fb]
- Updated dependencies [b1a3f1f]
- Updated dependencies [781ac80]
- Updated dependencies [1ba1091]
- Updated dependencies [0f1fb3e]
- Updated dependencies [781ac80]
- Updated dependencies [db5a0bc]
- Updated dependencies [7ab0d1f]
- Updated dependencies [866b000]
- Updated dependencies [462553f]
- Updated dependencies [c1ece03]
- Updated dependencies [711a8f8]
- Updated dependencies [360d6a6]
- Updated dependencies [915a7cf]
- Updated dependencies [3f35cec]
- Updated dependencies [cf29a26]
- Updated dependencies [ec1f1fb]
- Updated dependencies [7e6a226]
- Updated dependencies [2561cf8]
- Updated dependencies [12a05b1]
- Updated dependencies [26af0f2]
- Updated dependencies [3f5657b]
- Updated dependencies [6c35f9c]
- Updated dependencies [4b8670f]
- Updated dependencies [83597e6]
- Updated dependencies [0252eb4]
- Updated dependencies [f65d3fe]
- Updated dependencies [2911aaa]
- Updated dependencies [340dd99]
- Updated dependencies [c3f08e0]
- Updated dependencies [33d2ee0]
  - @neurodesk/webapp-components@0.30.0
  - @neurodesk/datascience-core@0.2.0

## 0.2.20261214

### Patch Changes

- Updated dependencies
  - @neurodesk/datascience-core@0.1.20261214

## 0.2.20261213

### Minor Changes

- Add a longitudinal research example, reusable settings and direct CSV transfers. Chart views now export SVG, PDF and high-resolution PNG.

### Patch Changes

- Use all 344 Palmer Penguins observations as the first example and check the downloaded results.

## 0.1.20261213

### Minor Changes

- Launch the SciGet Data Science catalogue with ten local CSV and TSV tools for preparation, exploration, regression, PCA and clustering. Each tool includes a pinned synthetic example, a table preview and downloadable results.
