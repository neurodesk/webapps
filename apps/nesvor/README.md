# NeSVoR

Fetal and neonatal brain slice-to-volume reconstruction with
[NeSVoR](https://github.com/daviddmc/NeSVoR), run on a compute server in the
user's own network. The browser loads the stacks, prefills slice thicknesses,
pairs masks, offers the upstream protocols (fetal brain, neonatal brain, fetal
body) and reviews the reconstructed volume. Remote computation uses the pinned
Neurodesk `nesvor` 0.5.0 container on the machine named in the Compute server
section. Design and rationale: [docs/architecture/nesvor-remote-compute.md](../../docs/architecture/nesvor-remote-compute.md);
wire protocol: [docs/architecture/remote-compute-protocol.md](../../docs/architecture/remote-compute-protocol.md);
server: [exes/compute-server](../../exes/compute-server).

## Layout

- `index.html` — the shared workspace vocabulary with the stack table, the
  compute server section and the reconstruction settings.
- `src/main.js` — shell mount, viewer, stack table, protocol presets, job
  submission through `@neurodesk/webapp-components/compute`.
- `src/spec.js` — presets, job spec validation and the `nesvor` command line.
  The Node reference server (`test-utils/compute-reference-server.mjs`) imports
  this module so both sides validate identically.
- `src/stacks.js` — NIfTI header inspection, thickness defaults, mask pairing.
- The online example reads four fetal MRI stacks directly from the [PVR authors](https://github.com/bkainz/fetalReconstruction/tree/9918e88717c2665f2f668cf584b5a992476e724c). The project lists MIT without separate data terms. These stacks are excluded from offline bundles. The regression suite uses SVRTK’s
  simulated stacks (Apache-2.0) from `test/example-fixtures/nesvor.json`.

## Tests

```
pnpm --filter nesvor test        # spec, stacks and config unit tests
pnpm --filter nesvor test:e2e    # built app + reference compute server (simulated nesvor)
node --test test/remote-compute-protocol.test.mjs   # protocol conformance (reference server)
COMPUTE_SERVER_URL=http://127.0.0.1:8765 COMPUTE_SERVER_TOKEN=dev node --test test/remote-compute-protocol.test.mjs
```

The last line runs the same suite against `neurodesk-compute serve --runner simulate --insecure-http --listen 127.0.0.1:8765 --token dev`.

Remote full-preset reconstruction requires a Linux NVIDIA Docker host. Pairing creates an owned session and the app can recover its jobs after a tab reload. Slice thickness defaults to spacing for uploads. The four verified example files use PVR's documented default of twice the spacing (2.5 mm). This is an editable estimate. The NIfTI header establishes only the 1.25 mm spacing. DICOM series convert locally.

The experimental WebGPU option runs the same exposed reconstruction methods locally:
SVoRT or rigid registration, automatic fetal brain masks, N4, Otsu, stack
intersections and deformable fitting. Pinned SVoRT and MONAIfbs model weights
download from the Neurodesk dataset; examinations stay local. App builds stage the
verified N4 runtime. `NESVOR_MODEL_DIR` optionally bundles SVoRT graphs locally.
The reduced CPU reference remains available separately. Full-acquisition,
hardware-throughput and CUDA parity validation remain outstanding. See the
[browser engine](../../packages/nesvor/README.md) for numerical evidence and the
repeatable hardware validation command.

The real scientific gate is `node scripts/verify-nesvor-real.mjs`, run from the repository root with the backend, credentials, confirmed example thicknesses and external report directory configured. It refuses simulation. Full CUDA validation and browser/container numerical parity remain outstanding.
