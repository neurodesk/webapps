# Cryo-EM GPU comparison, 2026-12-29 UTC

The app's generated commands passed all three [ADR-0004](../../../docs/adr/0004-hpc-batch-compute-for-cryo-em.md)
comparisons on the 24-movie EMPIAR-10204 tutorial. Both reconstructions
reached the sampling limit. The maps have opposite handedness.

## Runs

Both Slurm allocations used nine CPUs, 30 GiB RAM and one GRID A100X-20C
(20 GiB, driver 535.288.01) on Ubuntu 24.04.4, Slurm 23.11.4, Apptainer
1.6.1, RELION 5.1.1 and Node 22.16.0. We checked the SIF digest and
the tutorial files against their pinned checksums. The earlier
`neurodesk-compute` 0.6.20261227 `check-slurm` probe on this node passed
(job 66, two seconds) after configuring the private Apptainer library path.

- Job 119 ran from 20:58:12 to 21:30:04. We drove RELION's GUI pipeline
  engine headlessly with `--addJobFromStar`, `--addJobOptions` and
  `--RunJobs`. RELION generated and executed the commands. A second
  empty project repeated the first five jobs through Extract. Both runs
  produced identical command lines for these steps.
- Job 120 saved the [reference and tolerances](relion-reference.json)
  at 21:30:05 before launching the first app command. The LF file's SHA-256
  was `a10b18a75b6d823e4e6b263c622f254a93ec38106968d27e12e80afd28aa6ef0`.
  The [release comparison](../README.md#gpu-release-comparison) ran in a
  third empty project using the app's command generator at `7ed024245`
  with the new validation harness. It launched each step in a fresh
  container, including the additional selection by class number. The
  allocation ended at 21:58:54 after 28 min 50 s. Both jobs exited 0.

These were batch runs. The separate browser suite used simulated compute.
Neither run required graphical interaction with the RELION desktop.

## Results

All 11 jobs with a RELION command matched their recorded arguments and
resources, including the automatic ranker. In the app run, selecting the
ranker's 16 classes by number returned the same 3,719 particles. The
reference and app used their own Class2D results and the same 0.25 cutoff.

| Measurement | RELION | App |
| --- | ---: | ---: |
| Movies / corrected micrographs / CTF micrographs | 24 / 24 / 24 twice | 24 / 24 / 24 |
| Extracted particles | 5,740 and 5,741 | 5,741 |
| Selected classes / particles | 14 / 3,249 | 16 / 3,719 |
| Initial map short/long RMS spread | 0.484 | 0.480 |
| Refined map short/long RMS spread | 0.473 | 0.474 |
| Refine3D iterations | 18 | 19 |
| PostProcess resolution | 7.08 Å | 7.08 Å |
| Last-shell corrected FSC | 0.6336 | 0.6247 |
| Last-shell phase-randomised FSC | 0.0139 | 0.0189 |

All 33 shells passed the FSC checks. Neither curve crossed 0.143.
With a 64³ box at 3.54 Å per voxel, 7.08 Å is the finest sampled spacing.
This test cannot measure resolution beyond that limit.

## Handedness

As a supplementary check, we compared the full unmasked volumes by
mean-centred normalised cross-correlation over signed axis permutations
and integer periodic translations. For `postprocess.mrc`, the best
orientation-preserving result was 0.568. Interchanging X and Z with no
shift gave 0.988 (0.990 for the refined maps). This interchange reverses
handedness. We left both outputs unchanged. As described in the
[RELION tutorial](https://relion.readthedocs.io/en/release-5.0/SPA_tutorial/Validation.html#checking-the-handedness),
independent reconstructions can differ in hand. The comparison does not
establish the absolute hand for model building.
