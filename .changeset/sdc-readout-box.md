---
"sdc": minor
---

The total readout time is now an editable box in the sidebar for PyHySCO, B-spline PE-polar and SyN-SDC. It is read from the sidecars (TotalReadoutTime, or EffectiveEchoSpacing × (N − 1)) and shows 0.05 s when they give neither, so a missing value no longer stops a run. The readout time scales the field in Hz; the corrected images do not depend on it. Field map sidecars record `TotalReadoutTimeSource` (sidecar, default or entered), and the `pyhysco` and `pepolar` automation operations take an optional `totalReadoutTime`. PyHySCO still refuses a pair whose sidecars give different readout times; B-spline PE-polar uses each image's own value then.
