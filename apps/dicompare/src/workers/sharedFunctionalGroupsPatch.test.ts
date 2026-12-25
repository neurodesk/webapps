import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SHARED_FUNCTIONAL_GROUPS_PATCH } from './sharedFunctionalGroupsPatch';

describe('Enhanced DICOM SharedFunctionalGroupsSequence worker patch', () => {
  it('flattens all shared functional groups while letting per-frame groups win and preserving coil metadata', () => {
    expect(SHARED_FUNCTIONAL_GROUPS_PATCH).toContain('def _extract_shared_functional_groups_full(shared_seq):');
    expect(SHARED_FUNCTIONAL_GROUPS_PATCH).toContain('def _process_enhanced_dicom_full(ds, skip_pixel_data=True):');
    expect(SHARED_FUNCTIONAL_GROUPS_PATCH).toContain('_orig_extract_shared(shared_seq)');
    expect(SHARED_FUNCTIONAL_GROUPS_PATCH).toContain('if sk not in merged:');
    expect(SHARED_FUNCTIONAL_GROUPS_PATCH).toContain('_neurodesk_shared_fg_patched = True');
  });

  it('is wired into both pyodide.worker.ts and the standalone embed dicompare-worker.js', () => {
    const appWorker = readFileSync(resolve(process.cwd(), 'src/workers/pyodide.worker.ts'), 'utf8');
    const embedWorker = readFileSync(resolve(process.cwd(), 'public/embed/dicompare-worker.js'), 'utf8');

    expect(appWorker).toContain('SHARED_FUNCTIONAL_GROUPS_PATCH');
    expect(appWorker).toContain('await pyodide.runPythonAsync(SHARED_FUNCTIONAL_GROUPS_PATCH)');
    expect(embedWorker).toContain('def _extract_shared_functional_groups_full(shared_seq):');
    expect(embedWorker).toContain('def _process_enhanced_dicom_full(ds, skip_pixel_data=True):');
    expect(embedWorker).toContain('_dc_dicom._neurodesk_shared_fg_patched = True');
  });
});
