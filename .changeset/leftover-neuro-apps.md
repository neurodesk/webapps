---
"deface": patch
"study-deidentify": patch
"histo2mri": patch
"lcmodel": patch
"@neurodesk/lcmodel": patch
"@neurodesk/spinalcordtoolbox": patch
"@neurodesk/synthseg": patch
---

Deface and Study de-identification now explain how long Hellinger registration can take and point to the faster option. Histology to MRI keeps the page responsive while reading tissue masks and explains what to check when few points match.

MR-spectroscopy retries interrupted basis downloads on the command line and reports damaged or oversized basis sets in the browser. Spinal Cord Toolbox retries temporary download failures during validation. SynthSeg is less likely to mistake masked phase images or padded MRI scans for CT.
