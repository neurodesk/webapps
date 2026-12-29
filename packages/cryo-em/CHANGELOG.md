# @neurodesk/cryo-em

## 0.2.1

### Patch Changes

- e46fe29: Cryo-EM now handles the files a real RELION 5.1.1 run writes. Motion correction shows its first micrograph when it finishes. 2D class averages open as a grid of classes to click for Class selection, instead of as a 3D volume. 3D refinement starts with the initial model and mask creation with the final map; other iterations and half maps stay selectable, and gradient moment files are no longer offered or accepted as maps. Particle picking no longer offers imported movies as micrographs, and post-processing takes the final half maps when the refinement also kept unfiltered ones of every iteration. Opening an MRC file through a browser agent or the desktop app now reports success instead of failing after the file is shown, and the agent can read and switch the views.

  Class averages choose classes only while the finished job they came from is open in its project; otherwise the grid is view only and says why. A run submits exactly the files its form shows, and files chosen from a deleted job or another project are never submitted. The gain reference chosen in a data root stays named while other folders are open. Class numbers, clicked or typed, belong to the particle file they were chosen for: they stay with it when a newer classification finishes, and are cleared, with a message, when the form shows another file. The average of a classification with a single class can now be chosen too. The first click on Run is no longer lost after a correction in a scrolled sidebar. The image viewer retries after it failed to start, an earlier display error no longer stays above another view, and an image a browser agent loads is shown under its own name.

- Use the unflipped tutorial gain reference and check GPU reconstructions for flattened maps and unreliable half-map correlations.

## 0.2.0

### Minor Changes

- 6ca6f49: Add `@neurodesk/cryo-em`, the RELION 5.1.1 job definition shared by the Cryo-EM app, the Node reference server and `neurodesk-compute`: validation, command lines that equal RELION's own `note.txt` (checked with `relion_pipeliner`), outputs and progress. The compute client gains projects, data-root listings and project-relative output names for single-owner servers.
