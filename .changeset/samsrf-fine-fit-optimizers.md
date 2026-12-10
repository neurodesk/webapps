---
"@neurodesk/samsrf": minor
"samsrf": minor
---

Fix Hooke-Jeeves fine fitting for compressive spatial summation (`Compressive_Nonlinearity`) and concurrent HRF (`Hrf: "Inf"`), and add opt-in bounded forward-pRF fine-fit optimizers (`Fine_Fit_Optimizer`: `"bobyqa"` and `"bounded-lm"` for BOBYQA-style bounded quadratic approximation after Powell 2009 and variable-projection bounded Levenberg-Marquardt) with fine-fit provenance metadata and UI selector controls.
