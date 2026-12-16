---
"sdc": minor
---

Add B-spline PE-polar (`@neurodesk/pepolar`, `exes/dwi/pepolar`) to SDC as a clean-room Apache-2.0 reverse phase-encoding estimator following Andersson, Skare and Ashburner (2003). It jointly estimates a 3D cubic B-spline susceptibility field and 6-DOF head movement across every `b ≤ 50` volume, supports unequal readout times and odd spatial dimensions, and writes `intent_code = 2016` B-spline field coefficients alongside the field map, QC images, movement parameters and acquisition parameters.
