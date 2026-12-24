---
"cryo-em": patch
"@neurodesk/cryo-em": patch
---

Cryo-EM now handles the files a real RELION 5.1.1 run writes. 2D class averages open as a grid of classes to click for Class selection, instead of as a 3D volume. 3D refinement starts with the initial model and mask creation with the final map; other iterations and half maps stay selectable, and gradient moment files are no longer offered or accepted as maps. Particle picking no longer offers imported movies as micrographs, and post-processing takes the final half maps when the refinement also kept unfiltered ones of every iteration. Opening an MRC file through a browser agent or the desktop app now reports success instead of failing after the file is shown, and the agent can read and switch the views.

Class averages choose classes only while the finished job they came from is open in its project; otherwise the grid is view only and says why. A run submits exactly the files its form shows, and files chosen from a deleted job or another project are never submitted. Class numbers, clicked or typed, belong to the particle file they were chosen for: they stay with it when a newer classification finishes, and are cleared, with a message, when the form shows another file. The average of a classification with a single class can now be chosen too. The image viewer retries after it failed to start, an earlier display error no longer stays above another view, and an image a browser agent loads is shown under its own name.
