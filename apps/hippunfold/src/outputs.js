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

    if (h.metrics.coordsIO) {
      zipFiles[`${sub}/coords/${sub}_dir-IO_hemi-${hemi}_space-corobl_label-hipp_desc-equidist_coords.nii.gz`] =
        toUint8(h.metrics.coordsIO);
    }
    if (h.metrics.coordsAP) {
      zipFiles[`${sub}/surf/${sub}_dir-AP_hemi-${hemi}_den-native_label-hipp_desc-laplace_coords.shape.gii`] =
        toUint8(h.metrics.coordsAP);
    }
    if (h.metrics.coordsPD) {
      zipFiles[`${sub}/surf/${sub}_dir-PD_hemi-${hemi}_den-native_label-hipp_desc-laplace_coords.shape.gii`] =
        toUint8(h.metrics.coordsPD);
    }

    const hLow = hemi.toLowerCase();
    artifacts.push({ id: `subfields-${hLow}`, role: "subfields", file: sfOrigFile });
    artifacts.push({ id: `inner-${hLow}`, role: "surfaces", file: innerFile });
    artifacts.push({ id: `midthickness-${hLow}`, role: "surfaces", file: midFile });
    artifacts.push({ id: `outer-${hLow}`, role: "surfaces", file: outerFile });
    artifacts.push({ id: `unfold-${hLow}`, role: "surfaces", file: unfoldFile });
    artifacts.push({ id: `thickness-${hLow}`, role: "metrics", file: thickFile });
    artifacts.push({ id: `curvature-${hLow}`, role: "metrics", file: curvFile });
    artifacts.push({ id: `gyrification-${hLow}`, role: "metrics", file: gyrFile });
    artifacts.push({ id: `subfields-label-${hLow}`, role: "metrics", file: lblFile });

    if (h.dentate) {
      const dgMidName = `${sub}_hemi-${hemi}_space-${mod}_den-native_label-dentate_midthickness.surf.gii`;
      const dgInnerName = `${sub}_hemi-${hemi}_space-${mod}_den-native_label-dentate_inner.surf.gii`;
      const dgOuterName = `${sub}_hemi-${hemi}_space-${mod}_den-native_label-dentate_outer.surf.gii`;
      const dgUnfoldName = `${sub}_hemi-${hemi}_space-unfold_den-native_label-dentate_midthickness.surf.gii`;
      const dgThickName = `${sub}_hemi-${hemi}_den-native_label-dentate_thickness.shape.gii`;
      const dgCurvName = `${sub}_hemi-${hemi}_den-native_label-dentate_curvature.shape.gii`;
      const dgGyrName = `${sub}_hemi-${hemi}_den-native_label-dentate_gyrification.shape.gii`;

      const dgMidFile = makeFile(h.dentate.midthicknessOrig, dgMidName, "application/xml");
      const dgInnerFile = makeFile(h.dentate.innerOrig, dgInnerName, "application/xml");
      const dgOuterFile = makeFile(h.dentate.outerOrig, dgOuterName, "application/xml");
      const dgUnfoldFile = makeFile(h.dentate.unfoldedMidthickness, dgUnfoldName, "application/xml");
      const dgThickFile = makeFile(h.dentate.thickness, dgThickName, "application/xml");
      const dgCurvFile = makeFile(h.dentate.curvature, dgCurvName, "application/xml");
      const dgGyrFile = makeFile(h.dentate.gyrification, dgGyrName, "application/xml");

      const dgOverlays = { thickness: dgThickFile, curvature: dgCurvFile, gyrification: dgGyrFile };
      entries[`dentate_mid_${hemi}`] = {
        description: `${hemi} dentate midthickness`,
        file: dgMidFile,
        kind: "surface-native",
        hemi,
        overlayFiles: dgOverlays,
      };
      entries[`dentate_unfold_${hemi}`] = {
        description: `${hemi} dentate flatmap`,
        file: dgUnfoldFile,
        kind: "surface-unfold",
        hemi,
        overlayFiles: dgOverlays,
      };
      entries[`dentate_inner_${hemi}`] = {
        description: `${hemi} dentate inner surface`,
        file: dgInnerFile,
        kind: "surface-native",
        hemi,
        overlayFiles: dgOverlays,
      };
      entries[`dentate_outer_${hemi}`] = {
        description: `${hemi} dentate outer surface`,
        file: dgOuterFile,
        kind: "surface-native",
        hemi,
        overlayFiles: dgOverlays,
      };
      entries[`dentate_thickness_${hemi}`] = {
        description: `${hemi} dentate thickness`,
        file: dgThickFile,
        kind: "metric",
        hemi,
        surfaceStage: `dentate_mid_${hemi}`,
        overlayKey: "thickness",
      };
      entries[`dentate_curvature_${hemi}`] = {
        description: `${hemi} dentate curvature`,
        file: dgCurvFile,
        kind: "metric",
        hemi,
        surfaceStage: `dentate_mid_${hemi}`,
        overlayKey: "curvature",
      };
      entries[`dentate_gyrification_${hemi}`] = {
        description: `${hemi} dentate gyrification`,
        file: dgGyrFile,
        kind: "metric",
        hemi,
        surfaceStage: `dentate_mid_${hemi}`,
        overlayKey: "gyrification",
      };

      zipFiles[`${sub}/surf/${dgMidName}`] = toUint8(h.dentate.midthicknessOrig);
      zipFiles[`${sub}/surf/${dgInnerName}`] = toUint8(h.dentate.innerOrig);
      zipFiles[`${sub}/surf/${dgOuterName}`] = toUint8(h.dentate.outerOrig);
      zipFiles[`${sub}/surf/${dgUnfoldName}`] = toUint8(h.dentate.unfoldedMidthickness);
      zipFiles[`${sub}/surf/${dgThickName}`] = toUint8(h.dentate.thickness);
      zipFiles[`${sub}/surf/${dgCurvName}`] = toUint8(h.dentate.curvature);
      zipFiles[`${sub}/surf/${dgGyrName}`] = toUint8(h.dentate.gyrification);

      artifacts.push({ id: `dentate-inner-${hLow}`, role: "surfaces", file: dgInnerFile });
      artifacts.push({ id: `dentate-midthickness-${hLow}`, role: "surfaces", file: dgMidFile });
      artifacts.push({ id: `dentate-outer-${hLow}`, role: "surfaces", file: dgOuterFile });
      artifacts.push({ id: `dentate-unfold-${hLow}`, role: "surfaces", file: dgUnfoldFile });
      artifacts.push({ id: `dentate-thickness-${hLow}`, role: "metrics", file: dgThickFile });
      artifacts.push({ id: `dentate-curvature-${hLow}`, role: "metrics", file: dgCurvFile });
      artifacts.push({ id: `dentate-gyrification-${hLow}`, role: "metrics", file: dgGyrFile });
    }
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
