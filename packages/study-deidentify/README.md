# @neurodesk/study-deidentify

Local study indexing, CSV matching, defacing and checked NIfTI export for Node 22+
and browser hosts. The host supplies DICOM conversion and defacing runtimes.
The package does not fetch data or persist the source-to-research ID mapping.

## Workflow

```js
import {
  filesToEntries, indexStudy, parseDelimited, readMapping, createLedger,
  buildPlan, defaultPolicy, runStudy, createZipSink,
} from '@neurodesk/study-deidentify';

const study = await indexStudy(filesToEntries(files), { signal });
const mapping = csvBytes ? readMapping(parseDelimited(csvBytes)) : undefined;
const ledger = createLedger(study.ledgerSeeds);
const plan = buildPlan(study, mapping, { ledger, layout: 'bids' });
if (plan.errors.length) throw new Error(plan.errors.join(' '));

const sink = createZipSink();
const { report, results, output } = await runStudy({
  plan, ledger, sink, signal, tools, policy: defaultPolicy('strict'),
});
```

- Inspect `study.skipped`, `plan.warnings`, `plan.unusedRuleRows` and each
  `item.series.holdReason` before running. Only likely volumetric structural MR,
  CT, PET, and NM scans are selected initially (2D/projection modalities such as
  XA are held as unsupported, and defacing is MRI-only). Repeated automatic paths
  get run numbers in study date, series number, series UID and row ID order.
  Conflicting explicit run numbers or filenames block export.
- `templateCsv()` gives a clinical example. Match by UR number or name+DOB, and
  verify the name and DOB when present (allowing DICOM `Last^First^Middle` vs
  `First Last` order, middle names/initials, diacritics, and DOB-corroborated
  name variations). If an exact UR is absent, a unique match after removing
  leading zeroes produces a warning. Check the match before export.
  Clinical research IDs such as `RES-001` become `RES001` in BIDS labels and
  sidecars. Ambiguous day/month values are checked both ways.
  `studyCsv(study, plan)` exports the full editable mapping. With a mapping,
  unmatched participants block the plan by default. Set `unmapped` to `skip` or
  `auto` to change this. Without a mapping the default is automatic numbering.
- The host's `tools.convert(item, { signal })` returns an array of volumes with
  `nifti` bytes, optional `json` object, optional paired `bval` and `bvec` strings,
  and a `suffix` such as `_e2` or `_ph`. Direct NIfTI inputs bypass conversion.
  `tools.deface({ input, method, item, signal })` returns the Deface pipeline result
  or an uncompressed or gzipped NIfTI byte array. An optional `createWorker(item,
  { signal })` can supply these tools per series. The runner calls `dispose()`
  after every series, including on cancellation.
- The runner processes series sequentially. A requested defacing operation
  must succeed and change the voxel payload. The `none` method scrubs metadata
  and records `defaced: false`. It requires `allowUndefaced: true` for every
  series. Review these images separately before sharing.
  A failed companion check withholds the entire series. Sink errors and cancellation
  stop the run. Previously saved folder files can remain after cancellation.
- ZIP output is a Blob. For large studies use `await createFolderSink(parent,
  { signal })` to create a fresh directory and save progress reports between
  participants. Both sinks support `await sink.read(path)` for local review.
  The report records counts and safe output paths. `results` ties statuses to
  the plan's local series IDs.

## Privacy and review

Strict mode rebuilds each sidecar from validated technical fields. The
`clinical_research` preset retains validated dates, replaces PatientID with
the research code and assigns study and instance pseudonyms using one random
salt per run. Selective mode accepts `actions`, `scrubExtra` and `keepExtra`.
Direct identifiers cannot be retained. Cleaned free text requires review.
Date exceptions apply only to the exact approved study, series and acquisition
date fields. A matching DOB or other identifier still blocks export.

Treat the study, mapping, plan and ledger as private. The optional
`buildPrivateNamingKeyCsv(plan, results)` contains identifiable information.
Download it separately and keep it away from the output dataset.

The residual scan checks known strings in paths, text files and NIfTI header
text and extensions. It cannot detect arbitrary information in voxel data.
In the two report files it skips the report's own closed words (`src/report-schema.js`:
the keys, generated ordinal series IDs (`s0`, `s1`, ...), statuses, method names, reason
codes, policy actions and versions), so a sidecar value such as dcm2niix's
`InstitutionalDepartmentName: "None"` or a patient ID such as `S001` cannot stop an
export. Participant, session, non-ordinal series IDs, output paths and field lists are
still scanned.
Review every exported image for facial features and annotations and inspect
retained metadata before sharing. The BIDS layout supplies naming and dataset
files. Individual study protocols may need additional BIDS metadata.

## Offline tests

Run `node --test test/*.test.js` from this directory in an installed workspace.
Tests use synthetic data, injected tools and an in-memory directory handle.
