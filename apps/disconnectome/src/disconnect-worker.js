// Fetch a tract atlas once, then score a lesion against every bundle in it. The atlases are
// 7.9 MB (ENIGMA) and 21.8 MB (HCP1065) gzipped and inflate to many times that, so each is
// cached and kept open for the life of the worker; the queries themselves take about 60 ms,
// which is why the worker exists for the download rather than for the arithmetic.
import { fetchModel } from '@neurodesk/webapp-components/worker';
import { gunzip, openAtlas, prepareLesionNifti } from '@neurodesk/nii2tvx';

// Keyed by URL, so switching atlas and switching back does not download or inflate twice.
const opened = new Map();

self.onmessage = async ({ data: job }) => {
  const progress = (value, message) => self.postMessage({ type: 'progress', value, message });
  try {
    const lesionBytes = new Uint8Array(job.lesion);
    // Validate NIfTI header, dimensionality and intensity type before downloading an atlas.
    progress(0.02, 'Checking the lesion mask…');
    prepareLesionNifti(await gunzip(lesionBytes));

    const { url, bytes, sha256, label } = job.atlas;
    if (!opened.has(url)) {
      opened.set(url, (async () => {
        progress(0.05, `Downloading the ${label} atlas…`);
        // fetchModel verifies the checksum on a cache hit too, so a corrupted cache entry is
        // evicted and refetched rather than opened.
        const data = await fetchModel({ url, integrity: { bytes, sha256 } }, {
          onProgress: ({ fraction }) => progress(0.05 + 0.65 * (fraction ?? 0),
            `Downloading the ${label} atlas · ${((fraction ?? 0) * 100).toFixed(0)}%`),
        });
        progress(0.75, 'Opening the tract atlas…');
        return openAtlas(new Uint8Array(data));
      })().catch((error) => { opened.delete(url); throw error; }));
    }
    const atlas = await opened.get(url);
    progress(0.9, `Scoring ${atlas.tracts.length} bundles…`);
    let notice = { warnings: [], notices: [], thresholded: false, reoriented: false };
    const fractions = await atlas.query(lesionBytes, {
      onNotice: (info) => { notice = info; },
    });
    self.postMessage(
      {
        type: 'result',
        tracts: atlas.tracts,
        fractions,
        warnings: notice.warnings,
        notices: notice.notices,
        thresholded: notice.thresholded,
        reoriented: notice.reoriented,
      },
      [fractions.buffer],
    );
  } catch (error) {
    self.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
