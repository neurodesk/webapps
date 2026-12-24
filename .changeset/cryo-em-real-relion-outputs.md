---
"cryo-em": patch
"@neurodesk/cryo-em": patch
---

Cryo-EM now handles the files a real RELION 5.1.1 run writes. 2D class averages open as a grid of classes to click for Class selection, instead of as a 3D volume. 3D refinement starts with the initial model and mask creation with the final map; other iterations and half maps stay selectable, and gradient moment files are no longer offered or accepted as maps. Particle picking no longer offers imported movies as micrographs, and post-processing takes the final half maps when the refinement also kept unfiltered ones of every iteration. Opening an MRC file through a browser agent or the desktop app now reports success instead of failing after the file is shown, and the agent can read and switch the views.
