# pivot-tables

## 0.1.20261230

### Patch Changes

- 43f754a: Improve table loading, default settings, charts and error reporting across Data Science apps:

  - Detect semicolon-separated CSV files, skip Excel `sep=` headers, convert European decimal commas and thousands dots with visible notices, and name blank headers.
  - Treat `?` as missing in table analyses, leave `rownames`, `Unnamed: 0`, unique `rank`, blank-header row indices and mostly missing numeric columns unchecked by default, and name the worst-missing column when too few complete rows remain.
  - Keep user-chosen `Summary`, `Calculation` and colour settings across table loads, reset `Filter` and `Rename` when the column changes, and re-tick an auto-excluded predictor when the target or group changes.
  - Allow dropping or choosing multi-table inputs one at a time, swapping tables together with their keys, and preferring shared key columns in Table Join.
  - Format ISO-8601 timestamp and shared-prefix axis labels cleanly and show full download errors with retry advice when Python packages fail to load.
  - Report excluded rows and add a literal-categories option in Pivot Tables and Distribution Plots.
  - Compare `Equals` numerically on ordinary numeric columns and by trimmed text on identifiers and text columns in Data Wrangler.
  - Prefer `Source`/`Target` and overlapping node columns, trim node whitespace, keep literal `NA` node names, and report skipped rows in Network Explorer.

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

## 0.1.20261216

### Patch Changes

- Keep only public, measured inputs in the example menu and offline inventory.

## 0.1.20261214

### Patch Changes

- Updated dependencies
  - @neurodesk/datascience-core@0.1.20261214

## 0.1.20261213

### Minor Changes

- Reshape a grouped summary into a wide table. Includes a pinned example, browser automation and downloadable results.
