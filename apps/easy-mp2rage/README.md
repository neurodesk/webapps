# Easy MP2RAGE T1 Map

B1-corrected T1 mapping from MP2RAGE, at 3T and 7T. Runs in the browser or from
the command line.

Web app: https://mp2rage.neurodesk.org/

Drag in DICOM folders or NIfTI files, set their roles, and it computes a
B1-corrected T1 map in your browser. Your images are never uploaded and all
processing runs client-side. Outputs download as NIfTI. When the input was a
DICOM folder, the T1 map also downloads as a derived DICOM series.

The shared Neurodesk hosting shell uses Google Analytics for page views only; it
makes no analytics request when Do Not Track or Global Privacy Control is enabled
and never sends images, results, or custom events. The application source itself
contains no analytics bootstrap, so a standalone self-hosted copy has no tracking.

## What it does

- T1 map: B1-corrected T1 (ms) from MP2RAGE, using either a SA2RAGE scan or a
  generic Siemens B1 map (for example a tfl / TB1TFL flip-angle map) as the B1
  source. A B1 map with a smaller field of view than the MP2RAGE can be extended
  to cover the brain with a smooth low-order fit.
- SA2RAGE to B1 map: the relative B1 map on its own.
- UNI denoising: MP2RAGE UNI to UNI-DEN (O'Brien robust combination), which
  removes the background noise.

## What it is based on

The maths is a port of the T1-mapping parts of Jose Marques'
MP2RAGE-related-scripts (https://github.com/JosePMarques/MP2RAGE-related-scripts):

- MP2RAGE T1 lookup and B1 correction: Marques et al. 2010, NeuroImage.
- SA2RAGE B1 mapping: Eggenschwiler et al. 2012, MRM.
- UNI denoising (robust combination): O'Brien et al. 2014, PLoS ONE.

There are three implementations in this repo. The numeric core is validated to
match across all three (see crates/mp2rage-cli/tests and tools/gen_golden.py):

- mp2rage_t1/ is the reference Python package and CLI.
- crates/ is a Rust port (mp2rage-core), a native CLI (mp2rage-cli), and a
  WebAssembly build (mp2rage-wasm).
- web/ is the in-browser app (the Rust core compiled to WASM).

## Command line (Python)

Install:

    pip install -e .        # add ".[qc]" for the QC figure

numpy, scipy, nibabel and pydicom install automatically. dcm2niix is only needed
for DICOM input. Point it at scan folders (DICOM) or dcm2niix NIfTI files (with
their .json sidecars), in any order. Roles and timing are read from the headers,
including field strength.

    # SA2RAGE B1 source (typically 7T)
    easy-mp2rage-t1map -i INV1 INV2 UNI SA2RAGE -o out --qc

    # generic Siemens B1 map instead of SA2RAGE (typically 3T)
    easy-mp2rage-t1map -i INV1 INV2 UNI -o out --b1-map B1MAP --b1-map-type tfl

UNI plus one B1 source (SA2RAGE, --b1-map, or a tfl flip-angle map passed in -i)
are required. INV2 (used for the brain mask) and INV1 are used if present. Run
easy-mp2rage-t1map -h for all options.

Output:

    out/t1map/<sub>_T1map.nii.gz     B1-corrected T1 in ms (main output)
        b1map/<sub>_B1map.nii.gz     relative B1 (1.0 = nominal)
        <sub>_parameters.json        every value used

Check these against your protocol:

- --trflash is the MP2RAGE GRE readout TR (the time between pulses, in ms). It is
  not stored in DICOM. For NIfTI input it is read from the UNI's .json sidecar if
  the value there looks right. Otherwise 7.0 ms is assumed, with a warning in the
  log. An error of 1 ms is about 40 ms in T1.
- The number of pulses before and after the k-space centre is worked out from the
  slices and partial Fourier (NZ in the log). This is wrong for some versions of
  the sequence. A NIfTI's .json sidecar rarely says whether the slices were partial
  Fourier (its PartialFourier is the phase direction's). None is then assumed, with a
  warning. Override with --mp2rage-nz BEFORE AFTER.
- The SA2RAGE outer TR, two delays, two flip angles, pulse counts and time between
  pulses are read from the header where it has them. Otherwise 2.4 s, 0.15 and 1.5 s,
  the first angle for both, no partial Fourier and 5.0 ms are assumed, and the log
  names each one. B1 and T1 depend on them. Override with --sa2rage-tr, --sa2rage-td1,
  --sa2rage-td2, --sa2rage-fa, --sa2rage-nz and --sa2rage-trflash.
- The first SA2RAGE image is negative where B1 is above about 1.1 (the middle of
  the brain at 7T), but scanners save magnitudes. Those voxels get their sign back
  and the log gives their number. --sa2rage-keep-sign turns this off.
- Field strength is auto-detected and sets the SA2RAGE average T1 (1.2 s at 3T
  and below, 1.5 s at 7T). Override with --b0 or --sa2rage-avgt1.
- With --b1-map, set --b1-map-type to how it stores B1: tfl (Siemens flip-angle
  map, value = flip degrees times 10, prep angle from its header or --b1-ref-angle),
  percent (100 = nominal), or relative (1.0 = nominal).

## Command line (Rust)

    cargo run -p mp2rage-cli --release -- \
      --uni UNI.nii.gz --inv2 INV2.nii.gz --b1-map B1.nii.gz \
      --b1-map-type tfl --b1-extend-fov --out out \
      --mp-tr 5 --mp-ti 0.7 2.5 --mp-fa 4 5 --mp-nz 40 80 --mp-trflash 0.007

It reads no scan settings from the headers. Give your own protocol's: the times are in
seconds, and --mp-nz is the pulses before and after the k-space centre. Without them it
uses a 7T protocol's values, with a warning. With --sa2rage, give --sa-tr, --sa-ti,
--sa-fa, --sa-nz and --sa-trflash as well.

The Rust CLI has no denoising or DICOM input and is not released.

## Residual slope of T1 on B1 (an option, off by default)

After the B1 correction, T1 can still rise with B1. --t1-b1-slope S takes that out: S ms
off T1 for each 0.1 of B1 above 1, and S ms added for each 0.1 below. On the web page it
is the field under Sequence parameters, Advanced. The default is 0, which changes nothing.

- It is not a standard step. Do not use it at another field strength without checking.
- All of it is taken out for a T1 of 0.7 to 2.5 s, fading to none at 0.5 s and at 4 s.
  The B1-corrected UNI is made from the new T1. The uncorrected T1 does not change.
- The Python tool, the portable command line and the web page write the value into the
  parameters file.

## Command line (portable)

The released command line is `easy-mp2rage` from `packages/easy-mp2rage`. It
runs the web app's WebAssembly core with Node, offers the `correct` and
`denoise` operations with the web app's parameters, and writes the web app's
download files. Portable archives for Linux x64, Windows x64 and macOS arm64
bundle their own Node runtime. See packages/easy-mp2rage/README.md.

    easy-mp2rage correct --uni UNI.nii.gz --inv2 INV2.nii.gz \
      --b1 B1.nii.gz --b1-type tfl \
      --mp2rage 5.0,0.7,2.5,4,5,64,128,0.0067,0.96 results

## Run the web app locally

The web app is a static site (Rust compiled to WebAssembly). To build and run it
yourself, following the same approach as QSMbly:

The WebAssembly build is committed in packages/easy-mp2rage/wasm/. Stage it
into web/:

    bash tools/stage_core.sh

After changing crates/mp2rage-core or crates/mp2rage-wasm, rebuild it with Rust
1.98.0 (https://rustup.rs/), wasm-pack 0.13.1 and binaryen version_117 wasm-opt
(packages/easy-mp2rage/README.md lists why each is pinned):

    pnpm --filter @neurodesk/easy-mp2rage build:wasm

Serve the web/ folder over HTTP and open it. It uses ES modules and WebAssembly,
so it must be served over http, not opened as a file:// path:

    cd web
    python3 -m http.server 8080
    # then open http://localhost:8080

Any static file server works (for example `npx serve web`). All processing runs
client-side; there is no backend and your images are never uploaded.

Tests:

    python tests/test_pipeline.py  # Python pipeline on made-up scans
    cargo test                     # Rust core parity + CLI + WASM API
    node web/test/e2e_node.mjs     # headless data path (WASM in Node)

## Notes

- DICOM: a Siemens tfl B1 map (TB1TFL) exports two series, an anatomical
  reference and the flip-angle map. Only the flip-angle map (the FLIP ANGLE MAP,
  or "famp", one) is the B1 map. Prefer the distortion-corrected (DIS2D/DIS3D)
  MP2RAGE images over the non-corrected _ND versions. The web app flags both.
- An SA2RAGE is its two images, in one DICOM series or two. The B1 map that the
  scanner makes from them is not used.
- B1 holds at the reference voltage of its own scan (TxRefAmp). The page and the Python
  tool read it from the headers or sidecars and multiply B1 by the MP2RAGE's voltage over
  the B1 scan's. The B1 map they save is the MP2RAGE's. Without both voltages the factor
  is 1. In every command line, --b1-scale sets it.
- Use the plain UNI, not UNI-DEN, as the input to correction if you have it.
  Voxels where the B1 fit does not converge are left as 0.
- Research code, no warranty. Check the maps and the parameters.

## Deploying

The web app is a static site (Rust compiled to WASM). GitHub Pages builds and
publishes it. See docs/DEPLOY.md.

## License

GPL-3.0-or-later. Please cite Marques 2010 (NeuroImage), Marques and Gruetter
2013 (PLoS ONE), Eggenschwiler 2012 (MRM) and O'Brien 2014 (PLoS ONE). See
CITATION.cff.
