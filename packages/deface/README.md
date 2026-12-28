# @neurodesk/deface

The Deface pipeline, shared by the Deface web app and the `deface` command line.
`src/pipeline.js` builds every niimath argv and the MindGrab call; the app and the
command line inject their own runtimes, so both run the same commands on the same
WebAssembly and write the same files.

## Command line

`deface` removes the face from one NIfTI image on the CPU and writes
`defaced.nii`, the file the web app downloads, on the input's grid (a robustfov method crops it):

```sh
deface head.nii.gz results                              # allineate (fast)
deface head.nii.gz results --method allineate_hel       # exhaustive Hellinger
deface head.nii.gz results --method mindgrab8           # MindGrab, 8 mm border
deface download-models                                  # MNI template, once
deface self-check
```

| Method | What it runs |
| --- | --- |
| `allineate` (default) | niimath registers the MNI template to the image and zeroes the voxels under its face mask (`-deface`, fast engine) |
| `allineate_robustfov` | the same after a `-robustfov` neck crop |
| `allineate_hel`, `allineate_hel_robustfov` | the exhaustive Hellinger engine (`-cost hel`); minutes on a full head |
| `mindgrab`, `mindgrab_robust` | MindGrab brain extraction, then the image times the brain mask |
| `mindgrab8`, `mindgrab_robust8` | the same with the mask grown by 8 mm (`-close 1 8 0`) |

The MindGrab methods also write `brain-mask.nii`, the mask the image was
multiplied by. A robustfov method writes the cropped grid. `--cache-dir DIR` and
`--offline` choose the template directory and forbid downloads. The output
directory must be new or empty. The command prints a JSON report with the
provenance, including the template checksums or the MindGrab version and backend.

The scanner descriptor offers only `allineate`, `allineate_hel`, `mindgrab` and
`mindgrab8` because scanners require the original grid. All eight methods remain
available through `--method`.

### Face check

niimath also reports success when the template lands on the wrong part of the head, and then
the eyes stay in the image. So the command line checks each result, of every method, before it
writes it (`src/face-check.js`), and otherwise fails with the reason and the measurements.
It registers the template with `-allineate` and, if all is well so far, compares the brain of the
template with the one that MindGrab finds without a template (the MindGrab methods already have it).
This adds one to two minutes and needs 3 to 4 GB of memory. It refuses a result when

- the template does not fit the head, or fits hardly better than one that faces backwards,
- the scan does not show tissue 2 cm below both eyes: the registration of shorter scans can be
  wrong by some centimetres,
- the template does not fit the face, or fits an eye or the front of the head in a single slice
  much better when it is shifted, as after movement,
- the brain does not lie at the height and place where the template has it, or its front is more than 8 mm away: the ghosts
  of a head that moved can pull the template away by centimetres, and it still seems to fit, or
- more than a quarter of an eye or a tenth of the tissue of the face is left.

The limits come from 22 T1w, T2w and PD scans of adult heads (IXI): whole, cut off, turned, with
one eye or a few slices moved, and with simulated movement. The check is an estimate. An eye or
slices that moved by about 1 cm, every second slice that moved further, or a head that is tilted far
back, can still leave a part of an eye.
It does not look for a nose that is folded over to the back of the image. It also refuses some good
results, even of the MindGrab methods: a head tilted back by 40 degrees, a very dark face, a
saturation band below the eyes, or a brain that ends more than 8 mm further back or several
millimetres lower than usual, as with strong atrophy or fluid around it. Look at every image before you share it.
`--skip-face-check` writes the result without the check.
GE SIGNA Works and Philips PRIDE run this command and always check. The web apps
show the result for review. Both the web apps and the command line warn if the input header
has no orientation. The allineate methods also warn if too much or too little tissue was
removed. MindGrab keeps only the brain and an optional border, so those limits do not apply.

After a neck crop, the allineate tissue check compares retained voxels with their original
positions in millimetres. It needs a NIfTI sform in both images. If the crop cannot be matched,
including when the input has only a qform, a warning says the automatic check was unavailable.
Inspect the crop boundary as well as the face before sharing the result. The check cannot
assess tissue in discarded slices.

### Runtimes

niimath runs the frozen BSD-2 WebAssembly build the app uses
(`@neurodesk/runtime-support/niimath`), one fresh module per command through
`@neurodesk/node-drivers/niimath`. MindGrab runs `@brainchop/mindgrab`'s threaded
CPU module through `@neurodesk/node-drivers/mindgrab`: about 50 s and 3 GB on the
1 mm example with 16 cores. Its weights are compiled into the module, so only the
MNI template (13 MB) is downloaded, also for the face check, pinned by
`model.manifest.json` and checked by SHA-256 on every load. DICOM input needs the
web app.

## Template and face mask

The template is the MNI152NLin2009cAsym 1 mm head, whose licence allows redistribution.
`src/face-mask.js` draws the mask in its millimetre space: a surface that follows the
forehead, cuts back into the eye sockets and runs to the back of the jaw, another that follows the
back of the scalp, and bounds at the ears and above the head. It stays about 6 mm or more from the template's brain. Until December 2026 the package used avg152T1 and a mask drawn on it,
neither with a recorded licence, so outputs of the allineate methods differ from
earlier versions.

## MindGrab

The app used to run MindGrab from its own copy of the model: tinygrad-generated
WebGPU shaders that needed `shader-f16`, NiiVue's conform worker and a min-max
intensity normalisation, then niimath `-reslice_nn` back to the input grid. Its
`net_mindgrab.safetensors` holds the same 27 float32 tensors, byte for byte, as
the weights compiled into `@brainchop/mindgrab` 0.1.20260925 (25 MeshNet layers
of 15 channels and the 2-class head). The app now runs the package itself, through
the shared browser runtime `@neurodesk/runtime-support/mindgrab`: the package's
conform, normalisation, largest-component cleanup and reslice, on a hardware GPU
when there is one and on the threaded CPU module otherwise. The command line runs
that CPU module. The brain extraction app and Brain2Print run the same package.

## Validation

`validation/browser-reference.mjs` builds `validation/harness/` with Vite and runs
the app's pipeline and browser runtimes in Chromium on the app's example
(`apps/deface/examples.json`), with MindGrab on its CPU backend. It records each
file's SHA-256 in `browser-reference.json`. Each MindGrab mask is packed to one
bit per voxel and stored at a commit-pinned Hugging Face URL there, with its
SHA-256 and byte size. Both validators cache these masks outside the source
repository and verify them on every read. `--check` reruns the browser pipeline
and fails on any difference. `.github/workflows/deface-native.yml` does that
before packaging.

After changing the pipeline or its runtimes, record with
`node validation/browser-reference.mjs --output /storage/path/references`.
The mask output directory must be outside the source repository. Upload changed
masks to `neurodeskorg/webapps`, then pin their dataset commit URLs, checksums and
sizes in `browser-reference.json`. Keep only the JSON and recording code in Git.

`validation/cli-check.mjs --executable PATH` holds a command line to that run:
niimath's `defaced.nii` must be the browser's byte for byte; a MindGrab mask must
reach Dice 0.99 with the browser's, and when it is identical, so must the defaced
image. On linux-x64 every file was identical. Hellinger is not a release case: it
differs from the fast engine only by `-cost hel` and takes minutes. The example with
empty slices below it must be cropped and keep the rest in place, and the example cut off near
the eyes must be refused.

The portable archives are built by `exes/node-cli` for Linux x64, Windows x64 and
macOS arm64, and each must pass the check.
