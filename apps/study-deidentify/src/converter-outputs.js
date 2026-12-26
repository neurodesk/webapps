/** Pair dcm2niix output files by series suffix. */
export function groupOutputs(outputs) {
  const byName = new Map(outputs.map(file => [file.name, file]));
  const volumes = [];
  for (const file of outputs) {
    const match = /^series(.*?)\.nii(?:\.gz)?$/.exec(file.name);
    if (!match) continue;
    const stem = `series${match[1]}`;
    volumes.push({
      suffix: match[1],
      image: file,
      json: byName.get(`${stem}.json`),
      bval: byName.get(`${stem}.bval`),
      bvec: byName.get(`${stem}.bvec`),
    });
  }
  return volumes;
}

/**
 * Collect converted NIfTI volumes with raw sidecar text so the pipeline harvests every
 * parseable echo before rejecting an invalid or unsafe sidecar.
 */
export async function collectConvertedVolumes(outputs, signal) {
  const volumes = [];
  for (const volume of groupOutputs(outputs)) {
    signal?.throwIfAborted();
    volumes.push({
      suffix: volume.suffix,
      nifti: new Uint8Array(await volume.image.arrayBuffer()),
      json: volume.json ? await volume.json.text() : null,
      ...(volume.bval && { bval: await volume.bval.text() }),
      ...(volume.bvec && { bvec: await volume.bvec.text() }),
    });
  }
  if (!volumes.length) throw new Error("dcm2niix produced no image for this series.");
  return volumes;
}
