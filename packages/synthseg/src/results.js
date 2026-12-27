// Output naming, CT detection and the label artifact, shared by the web app and the synthseg command line
// so both write the same downloads from the same decisions.
export const outputStem = (name) => name.replace(/\.nii(\.gz)?$/i, '');

/** The downloads for one input: the label map, its run report, the mri_synthseg volume table and the tissue maps. */
export function outputNames(inputName) {
  const stem = outputStem(inputName);
  return {
    labels: `${stem}_synthseg.nii.gz`,
    report: `${stem}_synthseg.json`,
    volumes: `${stem}_synthseg_vol.csv`,
    ...Object.fromEntries(TISSUES.map((tissue) => [tissue, `${stem}_synthseg_${tissue}.nii.gz`])),
  };
}

// The tissue probability maps, as exes/synthseg/src/post.rs groups the posteriors: each map is the sum of
// its structures' normalized posteriors, so GM + WM + CSF = 1 - P(background). Brainstem counts as WM and
// ventral DC as GM (FreeSurfer's SubCortGrayVol counts ventral DC).
export const TISSUES = Object.freeze(['gm', 'wm', 'csf']);
export const TISSUE_GROUPS = Object.freeze({
  gm: Object.freeze([3, 42, 8, 47, 10, 49, 11, 50, 12, 51, 13, 52, 17, 53, 18, 54, 26, 58, 28, 60]),
  wm: Object.freeze([2, 41, 7, 46, 16]),
  csf: Object.freeze([4, 43, 5, 44, 14, 15, 24]),
});
// FreeSurfer label of each VOLUME_COLUMNS entry after total intracranial (post.rs LABELS[1..]).
const VOLUME_LABELS = Object.freeze([
  2, 3, 4, 5, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 24, 26, 28, 41, 42, 43, 44, 46, 47, 49, 50, 51, 52, 53, 54, 58, 60,
]);

/** Each tissue's soft volume in mm³: the sum of its structures' volumes, which its map sums to times the voxel volume. */
export function tissueVolumes(volumes) {
  return Object.fromEntries(TISSUES.map((tissue) => [tissue, VOLUME_LABELS.reduce(
    (sum, label, index) => sum + (TISSUE_GROUPS[tissue].includes(label) ? volumes[VOLUME_COLUMNS[index + 1]] : 0),
    0,
  )]));
}

export const TISSUE_NAMES = Object.freeze({ gm: 'GM probability', wm: 'WM probability', csf: 'CSF probability' });

// mri_synthseg --vol columns after `subject`, in the order the pipeline reports them.
export const VOLUME_COLUMNS = Object.freeze([
  'total intracranial',
  'left cerebral white matter',
  'left cerebral cortex',
  'left lateral ventricle',
  'left inferior lateral ventricle',
  'left cerebellum white matter',
  'left cerebellum cortex',
  'left thalamus',
  'left caudate',
  'left putamen',
  'left pallidum',
  '3rd ventricle',
  '4th ventricle',
  'brain-stem',
  'left hippocampus',
  'left amygdala',
  'csf',
  'left accumbens area',
  'left ventral DC',
  'right cerebral white matter',
  'right cerebral cortex',
  'right lateral ventricle',
  'right inferior lateral ventricle',
  'right cerebellum white matter',
  'right cerebellum cortex',
  'right thalamus',
  'right caudate',
  'right putamen',
  'right pallidum',
  'right hippocampus',
  'right amygdala',
  'right accumbens area',
  'right ventral DC',
]);

// Python prints a whole float as "12.0"; otherwise JavaScript's shortest round-trip form matches repr().
const pythonFloat = (value) => (Number.isInteger(value) ? value.toFixed(1) : String(value));

/** The mri_synthseg --vol table: a header and one row for `subject`, volumes in mm³, CRLF as Python's csv writes. */
export function volumesCsv(subject, volumes) {
  const header = ['subject', ...VOLUME_COLUMNS].join(',');
  const row = [subject, ...VOLUME_COLUMNS.map((name) => pythonFloat(volumes[name]))].join(',');
  return `${header}\r\n${row}\r\n`;
}

/** Parse an mri_synthseg --vol table with one subject row into `{ subject, volumes }`. */
export function parseVolumesCsv(text) {
  const rows = text.split(/\r?\n/).filter((line) => line.trim()).map((line) => line.split(','));
  if (rows.length !== 2 || rows[0].length !== rows[1].length || rows[0][0] !== 'subject') {
    throw new Error('Expected one header and one subject row in a SynthSeg volume table.');
  }
  const volumes = Object.fromEntries(rows[0].slice(1).map((name, index) => [name.trim(), Number(rows[1][index + 1])]));
  return { subject: rows[1][0], volumes };
}

// SynthSeg's CT path expects Hounsfield units (clamped to 0-80 HU).
// Exclude a single constant gantry padding value below air (e.g. -1500, -2000, -2048,
// -3024, -3071, -8192), reject broad sub-air ranges (phase/MP2RAGE) and zero-background
// MR volumes with negative spline undershoot, and accept both full-FOV CTs (air near
// -1000 HU + brain soft tissue) and cropped/clipped CTs (negative HU floor/fat + brain
// parenchyma peak + bone/high-HU upper range).
export function looksLikeCt(voxels) {
  let finite = 0;
  let minAll = Infinity;
  for (let i = 0; i < voxels.length; i++) {
    const value = voxels[i];
    if (!Number.isFinite(value)) continue;
    finite++;
    if (value < minAll) minAll = value;
  }
  if (finite === 0 || minAll >= 0) return false;

  let minCount = 0;
  if (minAll <= -200) {
    for (let i = 0; i < voxels.length; i++) {
      const value = voxels[i];
      if (Number.isFinite(value) && Math.abs(value - minAll) <= 1e-3) minCount++;
    }
  }
  const skipPad = minAll < -1150 && minCount / finite >= 0.005;
  const clippedMidNegFloor = minAll >= -850 && minAll <= -200 && minCount / finite >= 0.05;

  let valid = 0;
  let minValid = Infinity;
  let maxValid = -Infinity;
  let belowAir = 0;
  let airHu = 0;
  let midNeg = 0;
  let clippedFloor = 0;
  let fatNeg = 0;
  let nearZeroNeg = 0;
  let zeroExact = 0;
  let brainHu = 0;
  let midPos = 0;
  let boneHu = 0;
  let aboveBone = 0;

  for (let i = 0; i < voxels.length; i++) {
    const value = voxels[i];
    if (!Number.isFinite(value)) continue;
    if (skipPad && Math.abs(value - minAll) <= 1e-3) continue;
    valid++;
    if (value < minValid) minValid = value;
    if (value > maxValid) maxValid = value;
    if (value < -1150) belowAir++;
    else if (value <= -850) airHu++;
    else if (clippedMidNegFloor && Math.abs(value - minAll) <= 1e-3) clippedFloor++;
    else if (value < -200) midNeg++;
    else if (value < -20) fatNeg++;
    else if (value < -1e-3) nearZeroNeg++;
    else if (value <= 1e-3) zeroExact++;
    else if (value <= 100) brainHu++;
    else if (value < 300) midPos++;
    else if (value <= 3500) boneHu++;
    else aboveBone++;
  }

  // Masked-out zeros must not dilute the signed-range checks. A single mid-negative
  // floor with otherwise nonnegative data can be MR padding, so require additional
  // negative tissue values before enabling the destructive CT clamp automatically.
  const nonZeroValid = valid - zeroExact;
  const negativeTissue = midNeg + clippedFloor + fatNeg + nearZeroNeg;
  if (
    nonZeroValid === 0
    || (minAll > -850 && minAll <= -200 && negativeTissue === minCount)
    || minValid >= 0
    || maxValid < 20
    || maxValid > 32768
    || belowAir / nonZeroValid >= 0.05
    || aboveBone / valid >= 0.05
    || midNeg / nonZeroValid >= 0.15
  ) {
    return false;
  }

  const symmetricZeroBg = nearZeroNeg >= 0.35 * brainHu;
  if (symmetricZeroBg) return false;

  const hasAirAndSoft = airHu / valid >= 0.01 && brainHu / nonZeroValid >= 0.01;
  const hasCroppedOrClippedCt = (
    zeroExact / valid < 0.25
    && minValid <= -50
    && (airHu + midNeg + clippedFloor + fatNeg) / valid >= 0.01
    && brainHu / valid >= 0.05
    && brainHu > midPos
    && (boneHu / valid >= 0.005 || maxValid >= 250)
  );
  const hasClippedFloorZeroPadCt = (
    clippedMidNegFloor
    && clippedFloor / nonZeroValid >= 0.05
    && brainHu / nonZeroValid >= 0.05
    && brainHu > midPos
    && boneHu / nonZeroValid >= 0.005
  );
  return hasAirAndSoft || hasCroppedOrClippedCt || hasClippedFloorZeroPadCt;
}

export const TISSUE_ARTIFACT = Object.freeze({
  type: 'neuro:volume',
  mediaType: 'application/gzip',
  space: 'subject-1mm',
});

export const LABELS_ARTIFACT = Object.freeze({
  type: 'neuro:label-map',
  mediaType: 'application/gzip',
  space: 'subject-1mm',
  labelSystem: 'FreeSurfer',
});
