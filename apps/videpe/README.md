# VIDEPE

![Version](https://img.shields.io/badge/version-1.0.1-blue)
[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.23312820.svg)](https://doi.org/10.5281/zenodo.23312820)

**V**isualization & **I**ntegration of **D**ata for **E**pilepsy **P**resurgical **E**valuation

A web-based viewer for EEG and neuroimaging data (MRI, PET, SPECT), developed at the [Epilepsy and Brain Networks Lab, UNIGE](https://www.unige.ch/medecine/neucli/groupes-de-recherche/serge-vulliemoz/open-science/videpe2).

**No installation needed** — just open [https://videpe.github.io/videpe](https://videpe.github.io/videpe/) in your browser and start exploring.

**New to VIDEPE?** [Getting started](docs/getting-started.md) takes you through it step by step, with the built-in demo or your own files.

**Want to know how something works?** The [user guides](docs/README.md#using-videpe) explain how to save your view as a scene, how to build a montage, how the filters and source imaging work, and whether your channel names are recognised.

> **Note:** VIDEPE has left its beta phase with version 1.0. New versions will keep bringing improvements and fixes. Found a problem or missing something? Let us know on [GitHub](https://github.com/VIDEPE/videpe/issues).

## Contents

- **About VIDEPE:** [Research use only](#disclaimer-research-use-only) · [Safe for patient data](#safe-for-patient-data-100-local-processing) · [Shanoir integration](#shanoir-integration)
- **Features:** [EEG viewer](#eeg-viewer) · [Neuroimaging viewer](#neuroimaging-viewer) · [Demo](#built-in-demo) · [Additional features](#additional-features) · [Supported formats](#supported-formats)
- **For developers:** [Tech stack](#tech-stack) · [Development](#development) · [Docker image](#docker-image) · [CI/CD](#cicd)
- **Project:** [Team](#team) · [Funding](#funding--support) · [How to cite](#how-to-cite-videpe) · [Links](#links)

## Disclaimer: Research Use Only

VIDEPE is a research software tool intended exclusively for scientific research and investigational purposes. It is not a medical device and has not been certified or approved for clinical use. VIDEPE is not intended to be used for medical diagnosis, treatment decisions, or patient management. The software is provided “AS IS”, without warranties of any kind, express or implied, including but not limited to warranties of accuracy, reliability, fitness for a particular purpose, or clinical suitability. The developers and institutions involved in its development accept no liability for any direct or indirect damages arising from its use. All clinical decisions must be made independently by qualified healthcare professionals using validated clinical tools and procedures.

## Safe for patient data: 100% local processing

All data processing happens entirely in your browser. No files are ever uploaded to a server, sent to a third party, or stored outside your own machine. This makes VIDEPE safe to use with sensitive medical data — including identifiable patient recordings — without any institutional data-sharing agreement or de-identification step.

## Shanoir integration

VIDEPE can also be opened from the [Shanoir](https://github.com/fli-iam/shanoir-ng) neuroimaging database: the **View in VIDEPE** button on an examination opens its EEG and imaging directly in VIDEPE, after signing in with the user's Shanoir account (single sign-on). In this mode the data is downloaded from Shanoir over HTTPS and, as always, processed only in the browser; VIDEPE never writes back to Shanoir.

This mode only exists on a Shanoir deployment, which serves VIDEPE from its own server using the [VIDEPE Docker image](https://github.com/VIDEPE/videpe/pkgs/container/videpe). The GitHub Pages version always works with local files only. See [docs/shanoir.md](docs/shanoir.md) for how to use it, and [docs/shanoir-integration.md](docs/shanoir-integration.md) for how Shanoir sets it up.

## Features

### EEG Viewer

High-performance multichannel viewer built on [uPlot](https://github.com/leeoniya/uplot), optimised for long recordings and high channel count.

- Accepts BrainVision, EDF/EDF+, Micromed TRC and XDF format EEG recordings — from an XDF file, all channels of the EEG stream are shown; other streams (e.g. markers, other devices) are not shown yet
- Stack/unstack EEG — overlay all visible channels on a single plot to spot cross-channel patterns
- Click a channel label to move the neuroimaging crosshair to its electrode — bipolar rows jump to the midpoint between their two electrodes
- **Controls:**
  - Adjustable range (µV scale), window size, and time step
  - Interactive timeline scrubber for fast navigation across the full recording
  - Keyboard navigation — arrow keys for range/panning, Page Up/Down and Space for window jumps, Home/End to jump to the start/end
  - Configurable number of simultaneously visible channels.
  - Global frequency filters — high-pass, low-pass and mains notch (zero-phase Butterworth) per channel type (EEG, SEEG, Other), set from the Filters button, optionally also notching the 2nd and 3rd harmonic. They also apply to the topography, 3D connectome and ESI. See [docs/filtering.md](docs/filtering.md) for the filter details, e.g. for a methods section.
- **Built for big recordings** — only part of the file is kept in memory, and drawing and filtering run in the background, so hour-long, high-channel-count recordings stay smooth

- **Montage Editor** — a dedicated window for channel selection, re-referencing and building custom EEG montages.
  - Re-reference on the fly or select preset montage (e.g. double banana) — while a preset is selected, each channel name is followed by its 10-20 name in brackets, e.g. `E18 (Fp2)`
  - Select and flag channels (bad-channel, per-channel type)
  - Build referenced or bipolar montage rows with custom per-row colors, reorder and sort them, and the waveform view switches to showing exactly those rows.
  - Per-row filter overrides — a row's own high-pass, low-pass or notch wins over the global filter of its channel type (e.g. for an ECG channel); empty fields show the global value greyed out.
  - Import montage files in AnyWave (XML) or Cartool (plain-text) format — auto-detected from file content, loaded in the editor or by dropping them on the EEG panel — and export back out as AnyWave XML, with each row's effective filters (its own or the global ones) included, and global filters saved this way load back as global filters.
  - Montages saved in a Micromed TRC recording are listed under "From recording" in the montage dropdown, ready to pick (none is applied on load).
  - See [docs/montage-editor.md](docs/montage-editor.md) for how to build, load and save a montage.

- **EEG topography** — a resizable panel showing a 3D voltage map at the selected time point using [NiiVue](https://niivue.com/) mesh rendering
  - Automatically selects the best-matching bundled electrode-position template; load custom positions via `.elc` or `*_electrodes.tsv` (BIDS specifications) file
  - 3D rotation is synchronised with the neuroimaging viewer — rotate one and the other follows
  - Matrix electrode overview to spot outliers

- **Intracranial (SEEG) support** — SEEG channels are auto-detected from channel naming
  - Custom channel type setting as EEG/SEEG will toggle VIDEPE options accordingly and changes rendering style of the 3D electrodes configuration in the neuroimaging viewer
  - Colour/size the 3D electrode connectome nodes by any custom metric read from extra `*_electrodes.tsv` columns, not just voltage
- **Electrical Source Imaging** — load an inverse solution (currently only FieldTrip `*_inversefilters.mat`), enable ESI, and click the EEG plot to see the source power at that time point.
  - Rendered as either a 3D volumetric heatmap or a connectome
  - The crosshair jumps to the source with the highest power on every click
  - Every channel in the inverse solution must be in the recording and typed EEG; bad channels are set to 0 µV, and the common-average reference is always used, whatever montage the waveform shows
  - See [docs/esi.md](docs/esi.md) for how to read the result, how it's calculated and how to make the inverse solution file

### **Neuroimaging viewer**

Full multiplanar and 3D rendering powered by [NiiVue](https://niivue.com/). Load multiple volumes/meshes simultaneously and adjust each one independently.

- Multi-layer support for e.g. MRI, PET, and SPECT in one view
- Supports NIfTI (`.nii`, `.nii.gz`), MGH/MGZ, DICOM (`.dcm`, converted to NIfTI on load via dcm2niix), GIFTI, PLY, OBJ, connectome files (`.jcon`, `.json`), and any other format NiiVue reads
- Per-layer opacity/mesh xray, colormap, inversion, colorbar and thresholding controls
- Drag-to-reorder layers, with a modality subtype label shown on each volume
- Slice view buttons for axial, coronal, sagittal, multiplanar, and 3D render
- Radiological/neurological convention toggle and clip plane toggle (3D render view only)
- Performance mode toggle — renders at screen-pixel rather than full HiDPI resolution for smoother 3D on high-density screens and phones; turns on automatically when the window is narrower than 640px
- Adjustable node/edge size for connectome layers (ESI, SEEG electrode and connectome files)

### Built-in Demo

Hit **EEG Demo** to instantly load a synthetic scalp EEG recording with its electrode positions and inverse solution, or **iEEG Demo** for a synthetic intracranial (SEEG) recording with its electrode positions — both alongside aligned MRI volumes. No upload, no account, no wait.

### Additional features:

- **Drag & drop file loading** — drop files, folders or zips onto either viewer panel. VIDEPE detects the format automatically, sends each file to the panel that shows it (EEG or neuroimaging), and guides you when multiple files are required.
  - **BIDS aware** — VIDEPE reads a dropped BIDS dataset's subjects, sessions and derivatives. When it holds a choice (several subjects, sessions or recordings, derivatives, or many images), VIDEPE asks what to load: pick a subject and session, then its EEG recording, electrode positions, inverse solution, montage and images. Derivatives are pre-selected. See [docs/bids-datasets.md](docs/bids-datasets.md).
- **Scenes** — save which files are open and how they're shown (time window, filters, montage, layers, crosshair, 3D view) as a small file next to your data, and open the same view again later by dropping the dataset. See [docs/scenes.md](docs/scenes.md).
- **Side-by-side split view** — EEG and neuroimaging panels with a draggable divider. Each panel can be independently maximised, restored, or reset, and the two panels can be swapped without reloading any data. Double-click or double-tap a resize bar (the divider, or the EEG plot and imaging canvas row handles) to reset it.
- **Cross-platform** — runs entirely in the browser, no installation or plugins required. Works on modern desktop and mobile browsers. Dark/light mode follows OS preference, with a manual toggle always available.
- **Open source** — licensed under [AGPL-3.0](LICENSE). The source code is publicly available on [GitHub](https://github.com/VIDEPE/videpe). All derivative works must remain open source. Bug reports, feature requests, and pull requests are welcome.

## Supported formats

| Modality            | Formats                                                                                |
| ------------------- | -------------------------------------------------------------------------------------- |
| EEG                 | BrainVision (`.vhdr` + `.eeg`), EDF/EDF+ (`.edf`), Micromed TRC (`.trc`), XDF (`.xdf`) |
| Electrode positions | `.elc`, `*_electrodes.tsv`                                                             |
| Montages            | AnyWave, Cartool (`.mtg`)                                                              |
| Volumes             | NIfTI (`.nii`, `.nii.gz`), MGH/MGZ, DICOM (`.dcm`)                                     |
| Meshes              | GIFTI (`.gii`), PLY, OBJ                                                               |
| Connectomes         | NiiVue connectome (`.jcon`, `.json`)                                                   |

Other volume and mesh formats NiiVue reads (e.g. `.nrrd`, `.mha`, `.stl`, `.vtk`, `.trk`) load too. See [docs/neuroimaging-viewer.md](docs/neuroimaging-viewer.md) for how the viewer loads imaging files and how to add new formats.

## Tech stack

| Area                     | Library                                       |
| ------------------------ | --------------------------------------------- |
| Framework                | React 19 + Vite 8                             |
| Routing                  | React Router v7 (HashRouter for GitHub Pages) |
| Styling                  | Tailwind CSS v4                               |
| EEG plots                | uPlot + uplot-react                           |
| EEG filters              | fili (filter design)                          |
| Neuroimaging             | NiiVue                                        |
| Drag & drop              | @dnd-kit                                      |
| Inverse solution parsing | mat-for-js                                    |
| Testing                  | Vitest + React Testing Library                |

## Development

Want to work on VIDEPE's code? The [developer guides](docs/README.md#working-on-the-code) explain how each part works and why. Start with [Maintaining VIDEPE](docs/maintaining.md) for the branches, pull requests and releases. To open VIDEPE from your own software, see the [integration guides](docs/README.md#opening-videpe-from-other-software).

### Prerequisites

VIDEPE is built using [npm](https://www.npmjs.com/) to manage dependencies, testing and running the development server. npm is bundled with [Node.js](https://nodejs.org/en/download) — installing Node.js is all you need (ensure npm is ticked during installation).

### Getting started

```bash
# Install the dependencies to the local node_modules folder (only needed once)
npm install
# Start the development server
npm run dev
```

After the development server is started the app is served at: [`http://localhost:5173/videpe/`](http://localhost:5173/videpe/).

### Running tests

```bash
npm test          # watch mode (re-runs affected tests after file changes)
npm run test:run  # single run (used in CI)
```

### Previewing the Shanoir mode

Under `npm run dev`, these URLs show the Shanoir screens without a Shanoir server:

- [`/videpe/?preview=shanoir`](http://localhost:5173/videpe/?preview=shanoir) — the patient view as if opened from Shanoir, loading the demo data through a fake Shanoir client
- [`/videpe/?preview=shanoir-signin`](http://localhost:5173/videpe/?preview=shanoir-signin) and [`/videpe/?preview=shanoir-error`](http://localhost:5173/videpe/?preview=shanoir-error) — the sign-in and error pages

### Docker image

The [`Dockerfile`](Dockerfile) packages the built app in nginx under `/videpe/`, for servers that host VIDEPE themselves (see [Shanoir integration](#shanoir-integration)). To try it locally (requires [Docker](https://www.docker.com/)):

```bash
npm run build                      # the image contains the built dist/ folder
docker build -t videpe .
docker run --rm -p 8080:80 videpe  # then open http://localhost:8080/
```

Runtime settings, such as the Shanoir connection, live in [`public/app-config.js`](public/app-config.js); a deployment replaces that file instead of rebuilding the app.

## CI/CD

Three GitHub Actions workflows handle testing and deployment:

- [`test.yml`](.github/workflows/test.yml) — runs on every pull request targeting `develop` or `main`. Installs dependencies and runs the test suite; PRs targeting `main` additionally run a production build to catch build-only failures before release.
- [`deploy.yml`](.github/workflows/deploy.yml) — runs on every push to `main`. Builds the app and publishes it to GitHub Pages.
- [`docker.yml`](.github/workflows/docker.yml) — runs on every push to `main` (or manually). Builds the app and publishes the Docker image to `ghcr.io/videpe/videpe`, tagged with the version and `latest`; manual runs from other branches only build it.

## Team

- **Dr. Jeroen Buil**: Biomedical Engineer & Software Developer, Department of Clinical Neuroscience, University of Geneva (UNIGE) ([website](https://jeroenbuil.github.io/), [LinkedIn](https://linkedin.com/in/jeroen-buil))
- **Prof. Serge Vulliémoz, MD**: Associate Professor, EEG and Epilepsy Unit, Geneva University Hospitals (HUG) and Center for Biomedical Imaging (CIBM) ([research group](https://neurocenter-unige.ch/research-groups/serge-vulliemoz/))
- **Dr. Isotta Rigoni**: Maître Assistante, Department of Clinical Neuroscience, University of Geneva (UNIGE) ([profile](https://www.unige.ch/medecine/neucli/groupes-de-recherche/serge-vulliemoz/membres-du-groupe/isotta-rigoni), [LinkedIn](https://linkedin.com/in/isotta-rigoni))
- **Dr. Nicolas Roehri**: Principal Investigator, Department of Clinical Neuroscience, University of Geneva (UNIGE) ([research group](https://neurocenter-unige.ch/research-groups/nicolas-roehri/), [LinkedIn](https://linkedin.com/in/nicolas-roehri-43526580))

## Funding & Support

- This work was funded by the [CIBM Center for Biomedical Imaging](https://cibm.ch/).
- This work was funded by [a grant](https://www.fondationhug.org/reunir-les-donnees-pour-mieux-soigner-une-solution-numerique-pour-la-chirurgie-de-lepilepsie) from the [Private Foundation of the Geneva University Hospitals (HUG)](https://www.fondationhug.org/en).
- This work received the Pépite Award from the [Innovation Center of the Geneva University Hospitals (HUG)](https://www.hug.ch/en/innovation-center).
- Dr. Nicolas Roehri is supported by the [Swiss National Science Foundation](https://www.snf.ch/en) ([Ambizione grant 209120](https://data.snf.ch/grants/grant/209120)).

## How to cite VIDEPE

If you use VIDEPE in your work, please cite it, with the version you used (shown at the bottom of VIDEPE) and the year that version was released:

> Buil, J., Vulliémoz, S., Rigoni, I., & Roehri, N. (2026). _VIDEPE: Visualization & Integration of Data for Epilepsy Presurgical Evaluation_ (Version 1.0.1) [Computer software]. Zenodo. https://doi.org/10.5281/zenodo.23312820

```bibtex
@software{videpe,
  author    = {Buil, Jeroen and Vulliémoz, Serge and Rigoni, Isotta and Roehri, Nicolas},
  title     = {{VIDEPE: Visualization \& Integration of Data for Epilepsy Presurgical Evaluation}},
  year      = {2026},
  version   = {1.0.1},
  publisher = {Zenodo},
  doi       = {10.5281/zenodo.23312820},
  url       = {https://doi.org/10.5281/zenodo.23312820}
}
```

This DOI covers all versions. Each version also has its own DOI, listed on the [Zenodo page](https://doi.org/10.5281/zenodo.23312820).

## Links

- [All guides](docs/README.md), for users, developers and teams that integrate VIDEPE
- [GitHub repository](https://github.com/VIDEPE/videpe)
- [UNIGE Open Science page](https://www.unige.ch/medecine/neucli/groupes-de-recherche/serge-vulliemoz/open-science/videpe2)
