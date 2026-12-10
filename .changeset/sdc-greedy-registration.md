---
"@neurodesk/sdc": minor
"@neurodesk/hmc-registration": patch
"@neurodesk/greedy": patch
"sdc": minor
---

Add a greedy registration option to SyN-SDC: `registration: 'greedy'` in `correctSusceptibility`, `--registration greedy` on the command line and a Registration selector in the web app. greedy-rs runs the affines, the SyN step (deformation restricted to the phase-encoding axis as in ANTs) and the resampling, and a JavaScript Laplacian replaces ImageMath. It is roughly 10-15 times faster than ANTs; its metrics differ and it does not use the prior. ANTs stays the default and unchanged. `@neurodesk/hmc-registration` exports its `.mat` reader as `./mat`, and `@neurodesk/greedy` its module worker as `./worker`.
