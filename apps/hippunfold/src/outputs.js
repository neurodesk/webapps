import { zipSync } from "fflate";

function toUint8(data) {
  if (data instanceof Uint8Array) return data;
  if (typeof data === "string") return new TextEncoder().encode(data);
  return new Uint8Array(data);
}

function makeFile(bytes, name, type = "application/octet-stream") {
  return new File([toUint8(bytes)], name, { type });
}

/**
 * Convert a `runHippUnfold` result object into BIDS-named File objects, result-list entries,
 * WebMCP artifacts, and a single downloadable BIDS ZIP archive.
 */
export function buildOutputs(result) {
  const sub = result.subjectId || "sub-01";
  const mod = result.modality || "T1w";
  const den = result.density || "8k";
  const entries = {};
  const zipFiles = {};
  const artifacts = [];

  for (const hemi of ["L", "R"]) {
    const h = result.hemispheres?.[hemi];
    if (!h) continue;

    const sfOrigName = `${sub}_hemi-${hemi}_space-${mod}_desc-subfields_atlas-multihist7sgi_dseg.nii.gz`;
    const sfCropName = `${sub}_hemi-${hemi}_space-crop${mod}_desc-subfields_atlas-multihist7sgi_dseg.nii.gz`;
    const midName = `${sub}_hemi-${hemi}_space-${mod}_den-${den}_label-hipp_midthickness.surf.gii`;
    const innerName = `${sub}_hemi-${hemi}_space-${mod}_den-${den}_label-hipp_inner.surf.gii`;
    const outerName = `${sub}_hemi-${hemi}_space-${mod}_den-${den}_label-hipp_outer.surf.gii`;
    const unfoldName = `${sub}_hemi-${hemi}_space-unfold_den-${den}_label-hipp_midthickness.surf.gii`;
    const thickName = `${sub}_hemi-${hemi}_den-${den}_label-hipp_thickness.shape.gii`;
    const curvName = `${sub}_hemi-${hemi}_den-${den}_label-hipp_curvature.shape.gii`;
    const gyrName = `${sub}_hemi-${hemi}_den-${den}_label-hipp_gyrification.shape.gii`;
    const lblName = `${sub}_hemi-${hemi}_den-${den}_label-hipp_atlas-multihist7sgi_subfields.label.gii`;

    const sfOrigFile = makeFile(h.subfieldsOrig, sfOrigName, "application/gzip");
    const sfCropFile = makeFile(h.subfieldsCrop, sfCropName, "application/gzip");
    const midFile = makeFile(h.surfaces.midthicknessOrig, midName, "application/xml");
    const innerFile = makeFile(h.surfaces.innerOrig, innerName, "application/xml");
    const outerFile = makeFile(h.surfaces.outerOrig, outerName, "application/xml");
    const unfoldFile = makeFile(h.surfaces.unfold, unfoldName, "application/xml");
    const thickFile = makeFile(h.metrics.thickness, thickName, "application/xml");
    const curvFile = makeFile(h.metrics.curvature, curvName, "application/xml");
    const gyrFile = makeFile(h.metrics.gyrification, gyrName, "application/xml");
    const lblFile = makeFile(h.metrics.subfieldsLabel, lblName, "application/xml");

    entries[`subfields_${hemi}`] = {
      description: `${hemi} subfields (${mod})`,
      file: sfOrigFile,
      kind: "volume",
      hemi,
    };
    entries[`subfields_crop_${hemi}`] = {
      description: `${hemi} subfields (0.2 mm crop)`,
      file: sfCropFile,
      kind: "volume",
      hemi,
    };
    entries[`surf_mid_${hemi}`] = {
      description: `${hemi} midthickness (${den})`,
      file: midFile,
      kind: "surface-native",
      hemi,
      overlayFiles: {
        subfields: lblFile,
        thickness: thickFile,
        curvature: curvFile,
        gyrification: gyrFile,
      },
    };
    entries[`surf_unfold_${hemi}`] = {
      description: `${hemi} unfolded flatmap (${den})`,
      file: unfoldFile,
      kind: "surface-unfold",
      hemi,
      overlayFiles: {
        subfields: lblFile,
        thickness: thickFile,
        curvature: curvFile,
        gyrification: gyrFile,
      },
    };
    entries[`surf_inner_${hemi}`] = {
      description: `${hemi} inner surface (${den})`,
      file: innerFile,
      kind: "surface-native",
      hemi,
      overlayFiles: { subfields: lblFile, thickness: thickFile },
    };
    entries[`surf_outer_${hemi}`] = {
      description: `${hemi} outer surface (${den})`,
      file: outerFile,
      kind: "surface-native",
      hemi,
      overlayFiles: { subfields: lblFile, thickness: thickFile },
    };

    zipFiles[`${sub}/anat/${sfOrigName}`] = toUint8(h.subfieldsOrig);
    zipFiles[`${sub}/anat/${sfCropName}`] = toUint8(h.subfieldsCrop);
    zipFiles[`${sub}/surf/${midName}`] = toUint8(h.surfaces.midthicknessOrig);
    zipFiles[`${sub}/surf/${innerName}`] = toUint8(h.surfaces.innerOrig);
    zipFiles[`${sub}/surf/${outerName}`] = toUint8(h.surfaces.outerOrig);
    zipFiles[`${sub}/surf/${unfoldName}`] = toUint8(h.surfaces.unfold);
    zipFiles[`${sub}/surf/${thickName}`] = toUint8(h.metrics.thickness);
    zipFiles[`${sub}/surf/${curvName}`] = toUint8(h.metrics.curvature);
    zipFiles[`${sub}/surf/${gyrName}`] = toUint8(h.metrics.gyrification);
    zipFiles[`${sub}/surf/${lblName}`] = toUint8(h.metrics.subfieldsLabel);

    if (h.surfaces.dentateUnfold) {
      const dgUnfoldName = `${sub}_hemi-${hemi}_space-unfold_den-native_label-dentate_midthickness.surf.gii`;
      zipFiles[`${sub}/surf/${dgUnfoldName}`] = toUint8(h.surfaces.dentateUnfold);
    }
    if (h.surfaces.dentateMidthicknessCorobl) {
      const dgMidName = `${sub}_hemi-${hemi}_space-corobl_den-native_label-dentate_midthickness.surf.gii`;
      zipFiles[`${sub}/surf/${dgMidName}`] = toUint8(h.surfaces.dentateMidthicknessCorobl);
    }

    const hLow = hemi.toLowerCase();
    artifacts.push({ id: `subfields-${hLow}`, role: "subfields", file: sfOrigFile });
    artifacts.push({ id: `midthickness-${hLow}`, role: "surfaces", file: midFile });
    artifacts.push({ id: `unfold-${hLow}`, role: "surfaces", file: unfoldFile });
  }

  const volsName = `${sub}_desc-subfields_volumes.tsv`;
  const qcName = `${sub}_desc-hippunfold_qc.json`;
  const volsFile = makeFile(result.volumesTsv, volsName, "text/tab-separated-values");
  const qcFile = makeFile(result.qcJson, qcName, "application/json");
  zipFiles[`${sub}/anat/${volsName}`] = toUint8(result.volumesTsv);
  zipFiles[`${sub}/qc/${qcName}`] = toUint8(result.qcJson);

  entries.volumes = { description: "Subfield volumes (TSV)", file: volsFile, kind: "table" };
  entries.qc = { description: "QC & provenance (JSON)", file: qcFile, kind: "json" };

  const zipBytes = zipSync(zipFiles, { level: 0 });
  const zipFile = makeFile(zipBytes, `${sub}_hippunfold.zip`, "application/zip");
  entries.bundle = { description: "All outputs (BIDS ZIP)", file: zipFile, kind: "archive" };

  artifacts.push({ id: "volumes", role: "volumes", file: volsFile });
  artifacts.push({ id: "qc", role: "qc", file: qcFile });

  return { entries, zipFile, artifacts };
}

export function formatVolumeSummary(result) {
  const parts = [];
  for (const hemi of ["L", "R"]) {
    const rows = result.hemispheres?.[hemi]?.subfieldVolumes;
    if (!rows?.length) continue;
    const total = rows
      .filter((r) => r.label >= 1 && r.label <= 6)
      .reduce((acc, r) => acc + Number(r.volume_mm3 || 0), 0);
    parts.push(`${hemi}: ${total.toFixed(0)} mm³`);
  }
  return parts.join(" · ");
}
