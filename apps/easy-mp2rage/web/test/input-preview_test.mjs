import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  formatFilenameHtml,
  selectAutoPreviewTarget,
  selectInitialPreviewFile,
} from '../js/input-preview.js';

const volume = (name, role) => ({ name, role, data: new Float32Array([1, 2, 3, 4]) });

test('selectInitialPreviewFile prefers UNI with data and falls back to the first volume', () => {
  const inv1 = volume('sub-01_inv-1_MP2RAGE.nii.gz', 'INV1');
  const inv2 = volume('sub-01_inv-2_MP2RAGE.nii.gz', 'INV2');
  const uni = volume('sub-01_UNIT1.nii.gz', 'UNI');
  const emptyUni = { name: 'empty_UNI.nii.gz', role: 'UNI', data: new Float32Array(0) };

  assert.equal(selectInitialPreviewFile([inv1, inv2, uni]), uni);
  assert.equal(selectInitialPreviewFile([inv1, inv2]), inv1);
  assert.equal(selectInitialPreviewFile([emptyUni, inv2]), inv2);
  assert.equal(selectInitialPreviewFile([emptyUni]), null);
});

test('selectAutoPreviewTarget previews batch drops, upgrades incrementally to UNI, and protects computed results', () => {
  const inv1 = volume('MP2RAGE_INV1.nii.gz', 'INV1');
  const inv2 = volume('MP2RAGE_INV2.nii.gz', 'INV2');
  const uni = volume('MP2RAGE_UNI.nii.gz', 'UNI');
  const b1 = volume('B1map_relative.nii.gz', 'B1 map');

  // Batch drop: picks UNI immediately even when not first in the list.
  assert.equal(
    selectAutoPreviewTarget({
      addedFiles: [inv1, inv2, uni, b1],
      allFiles: [inv1, inv2, uni, b1],
      currentPreviewFile: null,
      showingComputedResult: false,
    }),
    uni,
  );

  // Incremental load: INV1 previews immediately, INV2 keeps INV1, UNI upgrades preview, B1 keeps UNI.
  const step1 = selectAutoPreviewTarget({
    addedFiles: [inv1],
    allFiles: [inv1],
    currentPreviewFile: null,
    showingComputedResult: false,
  });
  assert.equal(step1, inv1);

  const step2 = selectAutoPreviewTarget({
    addedFiles: [inv2],
    allFiles: [inv1, inv2],
    currentPreviewFile: step1,
    showingComputedResult: false,
  });
  assert.equal(step2, null);

  const step3 = selectAutoPreviewTarget({
    addedFiles: [uni],
    allFiles: [inv1, inv2, uni],
    currentPreviewFile: step1,
    showingComputedResult: false,
  });
  assert.equal(step3, uni);

  const step4 = selectAutoPreviewTarget({
    addedFiles: [b1],
    allFiles: [inv1, inv2, uni, b1],
    currentPreviewFile: step3,
    showingComputedResult: false,
  });
  assert.equal(step4, null);

  // Already displaying a computed result: adding files does not clobber the result view.
  assert.equal(
    selectAutoPreviewTarget({
      addedFiles: [uni],
      allFiles: [inv1, inv2, uni],
      currentPreviewFile: null,
      showingComputedResult: true,
    }),
    null,
  );

  // Non-image / empty addition leaves current preview unchanged.
  assert.equal(
    selectAutoPreviewTarget({
      addedFiles: [{ name: 'sidecar.json', role: '(ignore)', data: null }],
      allFiles: [inv1],
      currentPreviewFile: inv1,
      showingComputedResult: false,
    }),
    null,
  );

  // When the previously previewed file was removed, a newly added volume becomes the preview.
  assert.equal(
    selectAutoPreviewTarget({
      addedFiles: [inv2],
      allFiles: [inv2],
      currentPreviewFile: inv1,
      showingComputedResult: false,
    }),
    inv2,
  );
});

test('formatFilenameHtml inserts break points at delimiters while keeping extensions and escaped entities intact', () => {
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

  assert.equal(formatFilenameHtml('MP2RAGE_UNI.nii.gz', esc), 'MP2RAGE_<wbr>UNI.nii.gz');
  assert.equal(formatFilenameHtml('B1map_relative.nii.gz', esc), 'B1map_<wbr>relative.nii.gz');
  assert.equal(
    formatFilenameHtml('sub-01_ses-02/acq-famp_TB1TFL.nii.gz', esc),
    'sub-<wbr>01_<wbr>ses-<wbr>02/<wbr>acq-<wbr>famp_<wbr>TB1TFL.nii.gz',
  );
  assert.equal(formatFilenameHtml('scan<1>_a&b.nii.gz', esc), 'scan&lt;1&gt;_<wbr>a&amp;b.nii.gz');
  assert.equal(formatFilenameHtml('plain.nii.gz', esc), 'plain.nii.gz');
});

test('WASM initialization passes the non-deprecated object parameter in main thread and worker', async () => {
  const appSource = await readFile(new URL('../js/app.js', import.meta.url), 'utf8');
  const workerSource = await readFile(new URL('../js/worker.js', import.meta.url), 'utf8');
  assert.match(appSource, /initWasm\(\{\s*module_or_path:\s*new URL\(/);
  assert.match(workerSource, /init\(\{\s*module_or_path:\s*new URL\(/);
});
