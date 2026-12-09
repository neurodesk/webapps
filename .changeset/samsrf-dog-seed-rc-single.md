---
"samsrf": minor
"@neurodesk/samsrf": minor
---

Align DoG fine-fit auto-seeding with SamSrf's balanced zero-DC `FitDoG.m` triple (`Centre = Sigma * sqrt(2)`, `Surround = Sigma * 2`, `Delta = 0.5`) when falling back from Gaussian `Sigma`, and enable `Data_Precision: "single"` for reverse-correlation 2D `Prf_Function` fits across the Rust/WASM core, CLI, and web app (including "Use MATLAB fit settings"), while keeping connective-field Gaussian (`Fit_pRF = 1`) fits double-only.
