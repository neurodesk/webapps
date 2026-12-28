# PACS Destination Qualification (Stages 3–4 of #988)

This document defines the destination qualification procedure required before
enabling `store` on any PACS node in `neurodesk-compute`, and records the first
qualified reference destination profile (**Orthanc 1.12.8** with **Orthanc Stone
Web Viewer**).

Archive return remains disabled for any destination whose profile has not passed
these checks and been bound to an explicit `profileRevision` in `--pacs-config`.

## 1. Recorded Reference Destination Profile

| Field | Qualified Value |
| --- | --- |
| **Destination ID / Revision** | `orthanc-25.6.3-stone` (`profileRevision: "r3-qual"`) |
| **PACS Product & Version** | Orthanc `1.12.8` (`orthancteam/orthanc:25.6.3@sha256:b58aab778e06b5965d99d9ff0b2a7c5d5cca269a85813fbbd1010f4222d21404`) |
| **Viewer Product & Version** | Orthanc Stone Web Viewer `mainline-e90ddb89c3ae` (`libStoneWebViewer.so`) over `libOrthancDicomWeb.so` |
| **DIMSE AE / Network Config** | Remote PACS AET `TESTPACS` (`:4242`); private gateway Orthanc AET `GWORTHANC` (`:4242`) on isolated hospital/bridge network; gateway Orthanc HTTP admin (`:8042`) bound privately with Basic Auth |
| **DICOMweb Endpoints** | QIDO-RS / WADO-RS / STOW-RS at `/dicom-web/`; Stone Web Viewer at `/stone-webviewer/index.html?study=<StudyInstanceUID>` |
| **Authentication** | Browser → gateway: pairing-mode per-owner Bearer token (`ownership: "pairing"`) over HTTPS; gateway → private Orthanc: HTTP Basic Auth; gateway Orthanc → PACS: DIMSE AE title mapping |
| **Retrieval Methods Tested** | DIMSE `C-MOVE` (Orthanc adapter) and `WADO-RS` (DICOMweb adapter, multipart/related `application/dicom`) |
| **Accepted SOP Classes** | `1.2.840.10008.5.1.4.1.1.4` (Classic MR Image Storage, `derivedMR`); Stage 4 profile also qualifies `1.2.840.10008.5.1.4.1.1.66.4` (Segmentation Storage, `seg`) and `1.2.840.10008.5.1.4.1.1.88.33` / `.88.22` (Comprehensive / Enhanced SR Storage, `sr`) |
| **Accepted Transfer Syntaxes** | `1.2.840.10008.1.2.1` (Explicit VR Little Endian), `1.2.840.10008.1.2` (Implicit VR Little Endian) |
| **Duplicate-UID Behavior** | Default `OverwriteInstances: false` returns `Status: "AlreadyStored"` on identical SOP Instance UID re-submission without creating a duplicate series or mutating stored bytes. Gateway protected delivery records independently block duplicate reservations after export expiry. (Tested against both `ignore-duplicate` on Orthanc and `reject-duplicate` 409 STOW-RS / memory adapters.) |
| **Attribute Coercion Policy** | `coercionPolicy: "none"`, `allowedCoercions: []` on Orthanc 1.12.8 (0 coerced attributes observed on 18/18 delivered slices). Gateway read-back validates `allowedCoercions` against a strict allowlist (forbidding immutable identity/geometry/pixel/unit/reference attributes including `PatientID`, `IssuerOfPatientID`, `Modality`, `BitsStored`, `HighBit`, `SpacingBetweenSlices`, `RescaleSlope`/`RescaleIntercept`/`RescaleType`, `SourceImageSequence`, and `PixelData`), compares all remaining dataset tags/sequences generically, uses a dedicated unitless direction-cosine tolerance (`1e-4`) for `ImageOrientationPatient`, classifies permitted coercions without echoing raw PHI or remote free text, and escalates any non-allowlisted or non-finite difference. |
| **Receipt & Verification** | Per-object C-STORE / STOW-RS receipts, `verification.query` (18/18 C-FIND / QIDO-RS), `verification.readBack` (18/18 decoded pixel max delta `0.0`, max geometry delta `0.0 mm`, 0 coercions, 0 escalations; gateway revalidates owner eligibility, pause/expiry, `profileRevision`, and `retrieve` grant before pulling, purges all matching local Orthanc copies by `SOPInstanceUID` fail-closed before pull so post-crash stale copies cannot mask remote bytes, and cleans up temporary copies afterwards), and `verification.viewer` recorded for accepted non-expired deliveries via `neurodesk-compute pacs record-viewer-confirmation` over `operator.sock` (validated against `viewerProduct`, audited before state persistence, and preserved on protected delivery records). |
| **First Processed Workflow** | Easy-MP2RAGE quantitative T1 (ms) from classic single-frame UNI + INV2 + 2-echo SA2RAGE: delivered 18-slice derived MR series under patient `ORTH-STG3` (`ORTHANC^STAGE3`) and source study UID alongside 3 byte-identical original series. Verified in headless Chromium Stone Web Viewer after dismissing the "Intended use" modal: all 4 series listed under one study, derived `T1 map (ms) - Easy-MP2RAGE` selected, `ORTH-STG3` / `ORTHANC^STAGE3` / `/ 18` / `ww/wc` HUD overlays observed, and composited `#canvas1` screenshot confirmed non-uniform rendered image pixels with zero page errors. Automated smoke records only the directly observed viewer flags (`patientVerified`, `studyVerified`); quantitative geometry and `ms` unit fidelity are verified by gateway `readBack` (and by physicist inspection during clinical site sign-off). |

## 2. Transport, Browser Security & Desktop Policy Verification

All checks run without browser security bypass flags (`--disable-web-security`
or `--ignore-certificate-errors` are never used):

- **Trusted HTTPS (`--tls-cert` / `--tls-key`):** Verified in
  `test/pacs-stage3-destination.test.mjs` against the Rust `neurodesk-compute`
  binary using an ephemeral root CA and CA-signed leaf certificate (`SAN:
  DNS:localhost, IP:127.0.0.1`). Clients without the CA fail TLS verification;
  CA-trusted clients (`rejectUnauthorized: true`) complete search, retrieve,
  export, delivery, `query`, `readBack`, and live `operator.sock` viewer
  confirmation over HTTPS.
- **CORS & Isolated Origin Policy (`--strict-origins`):** When a hospital
  restricts archive access to an isolated origin (`--strict-origins
  --allow-origin <origin>`), built-in public origins (`https://webapps.neurodesk.org`,
  `https://neurodesk.github.io`) and loopback origins are denied: `OPTIONS`
  preflights return `204 No Content` with no `Access-Control-Allow-Origin` or
  `Access-Control-Allow-Private-Network` headers (causing the browser to block
  the request), and non-`OPTIONS` requests return `403 Forbidden`. Admitted
  origins (explicit `--allow-origin` entries and the server's own origin)
  receive `Access-Control-Allow-Origin`, `Access-Control-Allow-Headers:
  Authorization, Content-Type, Idempotency-Key`,
  `Access-Control-Allow-Private-Network: true`, and `Vary: Origin`. When running
  behind a TLS-terminating reverse proxy (where the gateway itself listens over
  loopback `http://`), pass the public `https://` origin explicitly via
  `--allow-origin` and enforce an explicit `Host` allowlist at the reverse
  proxy (never expose plain HTTP `neurodesk-compute` directly to untrusted
  networks, as own-origin matching relies on the request `Host` header).
  Verified in real Chromium (`test/pacs-stage3-browser-security.smoke.mjs`) and
  against both Rust and Node servers (`test/pacs-stage3-destination.test.mjs`).
- **Browser Local-Network Permission Denial:** When Chromium blocks private
  network access (`net::ERR_FAILED`), `describeConnectionError` surfaces
  actionable guidance for browser **Local network access** site permissions,
  trusted certificates, and `--allow-origin` without leaking credentials or
  enabling archive controls.
- **Desktop Destination Policy (`NEURODESK_COMPUTE_ORIGINS`):** Verified in
  `packages/desktop/test/compute-origins.test.js`,
  `test/pacs-stage3-destination.test.mjs`, and
  `test/pacs-stage3-browser-security.smoke.mjs`. The desktop suite admits only
  explicit `http(s)` origins listed in `NEURODESK_COMPUTE_ORIGINS` (rejecting
  embedded credentials, scheme downgrades, and direct PACS/Orthanc ports) and
  marks offline pages with `data-neurodesk-offline` so connection errors direct
  users to `NEURODESK_COMPUTE_ORIGINS`.

## 3. Qualifying a Clinical Hospital Destination

Before enabling `store` for a hospital PACS and viewer:

1. **Configure the private node profile** in `--pacs-config`:
   - Set `destinationIdentity`, `profileRevision`, `destinationProduct`,
     `viewerProduct`, `acceptedSopClasses`, `acceptedTransferSyntaxes`,
     `duplicatePolicy`, `coercionPolicy`, `allowedCoercions` (immutable
     identity/geometry/pixel/unit/reference attributes are rejected at config
     load), `pixelTolerance`, and `geometryToleranceMm`.
   - Enable `verification: ["query", "readBack"]`.
   - Start `neurodesk-compute serve` with hospital CA-signed `--tls-cert` /
     `--tls-key` and `--strict-origins --allow-origin <isolated-origin>` when
     isolating archive access from the public catalogue.
2. **Run the automated qualification suites** against a non-production / test
   patient on the target PACS:
   - `exes/compute-server/scripts/conformance.sh <neurodesk-compute>`
   - `make -C exes/compute-server pacs-orthanc` (reference Orthanc + Stone Web
     Viewer baseline)
   - `node test/pacs-stage3-browser-security.smoke.mjs`
3. **Verify in the hospital clinical viewer** (with a de-identified phantom or
   approved test study):
   - Confirm the derived series appears under the exact source `PatientID`,
     `IssuerOfPatientID`, and `StudyInstanceUID`.
   - Confirm windowing, physical geometry/orientation, and `ms` units display
     correctly and source series remain unchanged.
   - Confirm `verification.readBack.complete === true` and inspect any entries
     in `verification.readBack.coercions`.
4. **Record viewer confirmation on the gateway** via the local operator console:

```bash
neurodesk-compute pacs record-viewer-confirmation \
  --data-dir /var/lib/neurodesk-compute \
  --pacs-config /etc/neurodesk-compute/pacs.json \
  --transfer-id <transferId> \
  --operator "<physicist-or-admin>" \
  --viewer-product "<Vendor Viewer>" \
  --viewer-version "<Version>" \
  --patient-verified \
  --study-verified \
  --geometry-verified \
  --units-verified \
  --notes "<verified phantom study observation>"
```

5. **Freeze the `profileRevision`**: any later change to the PACS version,
   viewer, AE/endpoint, transfer syntax, duplicate handling, or coercion policy
   requires bumping `profileRevision`, re-running qualification, and authorizing
   any paused transfers explicitly through `neurodesk-compute pacs
   authorize-revision`.

## 4. Stage 4 Qualification: DICOM SEG and TID 1500 Measurement Report SR

Enabling `seg` or `sr` on a destination requires explicit opt-in in **both** the
node's `outputFamilies` and `acceptedSopClasses` (config load fails closed when
they disagree) and per-owner grants (`--output-families`). A destination
authorized only for `derivedMR` never exposes SEG or SR return controls and
rejects `seg`/`sr` export reservations (`403`).

### Reference Orthanc 1.12.8 (`orthancteam/orthanc:25.6.3`) Qualification

Verified end-to-end in `test/pacs-stage4-orthanc-seg-sr.smoke.mjs` (included in
`make -C exes/compute-server pacs-orthanc`) driving the built
`apps/brain-extraction` web application in headless Chromium against the Rust
`neurodesk-compute` gateway and two real Orthanc 1.12.8 containers (`GWORTHANC`
↔ `TESTPACS` over DIMSE C-MOVE / C-STORE):

- **Capability gating in browser:** Loading the 95-slice T1w MR study from a
  `derivedMR`-only node (`orthanc-mr-only`) runs BET and keeps local NIfTI/JSON
  downloads working while keeping `#sendPacsSegBtn` and `#sendPacsSrBtn` hidden.
  Switching to the SEG/SR-authorized node (`orthanc-dimse`) exposes both return
  actions after extraction.
- **DICOM SEG (`1.2.840.10008.5.1.4.1.1.66.4`, `BINARY`, multi-frame):**
  Serialized from the BET brain mask in source-MR frame geometry with SNOMED-CT
  segment coding (`Brain`, `12738006`), explicit review modal confirmation,
  DIMSE C-STORE delivery, and `query` + `readBack` verification (`1/1` verified,
  69 non-empty frames, 234,671 foreground voxels, bit-exact `PixelData` and
  per-frame geometry match, 0 coercions, 0 escalations).
- **TID 1500 Measurement Report SR (`1.2.840.10008.5.1.4.1.1.88.33`):**
  Serialized with coded `Volume` measurements in UCUM `mm3` and `cm3`,
  `Tracking Identifier` / `Tracking Unique Identifier`, `Algorithm Name` /
  `Algorithm Version`, and `CurrentRequestedProcedureEvidenceSequence`
  referencing all 95 source MR SOP instances plus the sealed companion DICOM SEG
  instance (96 evidence references total). Verified on Orthanc via `query` +
  `readBack` (`1/1` verified, exact `ContentSequence` and numeric measurement
  parity, 0 coercions, 0 escalations).
- **Archive & `pydicom` checks:** Remote Orthanc (`TESTPACS`) stores 1 study
  with 3 series (`MR`, `SEG`, `SR`), leaves source MR bytes untouched, returns
  `Status: "AlreadyStored"` on duplicate SEG/SR re-submission without creating
  a fourth series, and passes independent `pydicom` validation on the archived
  SEG and SR objects. After read-back, `GWORTHANC` holds only the 95 source MR
  instances for the active retrieval. Discarding the staged copy empties
  `GWORTHANC` and preserves all three series on `TESTPACS`.
- **Observed Orthanc Stone Web Viewer behavior:** Opening the qualified study in
  Orthanc Stone Web Viewer (`libStoneWebViewer.so`) renders without JavaScript
  errors, shows patient identity (`ORTH-STG4` / `ORTHANC^STAGE4`), and lists
  the 95-slice source MR series (`#1 - 95`), **but does not display DICOM SEG
  overlays or DICOM SR reports in its series list** (`seriesItemCount: 1`,
  `segSeriesListed: false`, `srSeriesListed: false`). Sites enabling `seg` or
  `sr` must therefore confirm their target clinical viewer (for example OHIF or
  the hospital PACS workstation) renders SEG overlays aligned with the source MR
  and displays coded TID 1500 SR measurements with UCUM units before recording
  viewer confirmation and promoting the node for clinical use.
