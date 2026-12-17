// Snapshot-based output serializers for TMJ Joint Space:
// - tmj-joint-space.png (annotated multi-panel TMJ PNG)
// - tmj-joint-space.csv (Ikeda-Kawamura joint spaces, Pullinger-Hollender concentricity, asymmetry)
// - tmj-joint-space.json (full structured JSON & provenance report)
import { buildCsv, buildProvenanceReport } from "@neurodesk/dental-core/report";
import { APP, JOINT_SPACE_KEYS } from "./config.js";

function roundOrNull(val, decimals = 3) {
  return Number.isFinite(val) ? Number(val.toFixed(decimals)) : null;
}

function serializeSideForJson(sideResult) {
  if (!sideResult) return null;
  const spaces = {};
  for (const key of JOINT_SPACE_KEYS) {
    const sp = sideResult.spaces[key];
    spaces[key] = {
      id: sp.id,
      shortLabel: sp.shortLabel,
      label: sp.label,
      plane: sp.plane,
      angleNote: sp.angleNote,
      distanceMm: roundOrNull(sp.distanceMm, 3),
      normMeanMm: sp.normMeanMm,
      normSdMm: sp.normSdMm,
      zScore: roundOrNull(sp.zScore, 2),
      status: sp.status,
      source: sp.source,
      condylePointMm: sp.condylePointMm
        ? sp.condylePointMm.map((v) => Number(v.toFixed(3)))
        : null,
      fossaPointMm: sp.fossaPointMm
        ? sp.fossaPointMm.map((v) => Number(v.toFixed(3)))
        : null,
      citation: sp.citation,
    };
  }
  return {
    side: sideResult.side,
    centerMm: sideResult.centerMm.map((v) => Number(v.toFixed(3))),
    seedCenterMm: sideResult.seedCenterMm
      ? sideResult.seedCenterMm.map((v) => Number(v.toFixed(3)))
      : sideResult.centerMm.map((v) => Number(v.toFixed(3))),
    centerRefined: Boolean(sideResult.centerRefined),
    centerShiftMm: roundOrNull(sideResult.centerShiftMm ?? 0, 3),
    horizontalAngleDeg: Number(sideResult.horizontalAngleDeg.toFixed(2)),
    spaces,
    condyle: {
      mediolateralWidthMm: roundOrNull(sideResult.condyle.mediolateralWidthMm, 3),
      anteroposteriorDepthMm: roundOrNull(sideResult.condyle.anteroposteriorDepthMm, 3),
    },
    pullinger: {
      linearRatioPct: roundOrNull(sideResult.pullinger.linearRatioPct, 2),
      logRatio: roundOrNull(sideResult.pullinger.logRatio, 4),
      category: sideResult.pullinger.category,
      bandLabel: sideResult.pullinger.bandLabel,
      bandReference: sideResult.pullinger.bandReference,
    },
    warnings: sideResult.warnings,
  };
}

export function buildTmjCsv(analysis) {
  const headers = [
    "side",
    "metric_id",
    "label",
    "plane",
    "value",
    "unit",
    "norm_mean",
    "norm_sd",
    "z_score",
    "status_or_band",
    "source",
    "citation",
  ];
  const rows = [];

  for (const sideRes of [analysis.right, analysis.left]) {
    if (!sideRes) continue;
    for (const key of JOINT_SPACE_KEYS) {
      const sp = sideRes.spaces[key];
      rows.push([
        sideRes.side,
        sp.id,
        sp.label,
        sp.plane,
        roundOrNull(sp.distanceMm, 3) ?? "",
        "mm",
        sp.normMeanMm,
        sp.normSdMm,
        roundOrNull(sp.zScore, 2) ?? "",
        sp.status,
        sp.source,
        sp.citation,
      ]);
    }

    rows.push([
      sideRes.side,
      "condyle_ml_width",
      "Condylar Mediolateral Width",
      "Oblique Coronal",
      roundOrNull(sideRes.condyle.mediolateralWidthMm, 3) ?? "",
      "mm",
      "",
      "",
      "",
      "measured",
      "raycast",
      "Ikeda, Kawamura & Ikeda (2011)",
    ]);

    rows.push([
      sideRes.side,
      "condyle_ap_depth",
      "Condylar Anteroposterior Depth",
      "Oblique Sagittal",
      roundOrNull(sideRes.condyle.anteroposteriorDepthMm, 3) ?? "",
      "mm",
      "",
      "",
      "",
      "measured",
      "raycast",
      "Ikeda & Kawamura (2009)",
    ]);

    rows.push([
      sideRes.side,
      "pullinger_linear_pct",
      "Pullinger-Hollender Linear Ratio ((PJS - AJS) / (PJS + AJS) * 100)",
      "Oblique Sagittal",
      roundOrNull(sideRes.pullinger.linearRatioPct, 2) ?? "",
      "%",
      0,
      12,
      "",
      sideRes.pullinger.bandLabel,
      "derived",
      "Pullinger & Hollender (1986)",
    ]);

    rows.push([
      sideRes.side,
      "pullinger_log_ratio",
      "Exploratory symmetric log ratio (ln(PJS/AJS))",
      "Oblique Sagittal",
      roundOrNull(sideRes.pullinger.logRatio, 4) ?? "",
      "ln-ratio",
      0,
      "",
      "",
      sideRes.pullinger.category,
      "derived",
      "Exploratory symmetric log ratio",
    ]);
  }

  if (analysis.asymmetry) {
    for (const item of analysis.asymmetry.rows) {
      rows.push([
        "bilateral-asymmetry",
        `diff_${item.id}`,
        `Right − Left ${item.label}`,
        "Bilateral",
        roundOrNull(item.signedDiff, 3) ?? "",
        item.unit,
        "",
        "",
        "",
        Number.isFinite(item.absDiff) ? `|Δ|=${item.absDiff.toFixed(2)} ${item.unit}` : "",
        "derived",
        "Bilateral comparison",
      ]);
    }
  }

  return buildCsv(headers, rows);
}

export function buildOutputFiles(
  analysis,
  { inputName, sha256, volumeMeta, settings, annotatedPngBytes },
) {
  const csvText = buildTmjCsv(analysis);
  const rightJson = serializeSideForJson(analysis.right);
  const leftJson = serializeSideForJson(analysis.left);

  const record = buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName,
    imageWidth: volumeMeta.dims[0],
    imageHeight: volumeMeta.dims[1],
    calibration: {
      kind: `nifti-${volumeMeta.affineSource}`,
      spacingMm: volumeMeta.spacing.map((v) => Number(v.toFixed(4))),
      dims: [...volumeMeta.dims],
    },
    notation: "tmj-ikeda-pullinger",
    parameters: {
      sha256,
      side: settings.side,
      boneThreshold: settings.boneThreshold,
      rightCenterMm: settings.rightCenterMm,
      rightAngleDeg: settings.rightAngleDeg,
      leftCenterMm: settings.leftCenterMm,
      leftAngleDeg: settings.leftAngleDeg,
    },
    landmarks: {
      ...(rightJson ? { right: rightJson.spaces } : {}),
      ...(leftJson ? { left: leftJson.spaces } : {}),
    },
    results: {
      sideMode: analysis.sideMode,
      boneThreshold: analysis.boneThreshold,
      right: rightJson,
      left: leftJson,
      asymmetry: analysis.asymmetry,
      normCaveat: analysis.normCaveat,
      pullingerNote: analysis.pullingerNote,
    },
    warnings: analysis.warnings,
  });

  const pngFile = new File(
    [annotatedPngBytes ?? new Uint8Array()],
    "tmj-joint-space.png",
    { type: "image/png" },
  );
  const csvFile = new File([csvText], "tmj-joint-space.csv", {
    type: "text/csv;charset=utf-8",
  });
  const jsonFile = new File(
    [`${JSON.stringify(record, null, 2)}\n`],
    "tmj-joint-space.json",
    { type: "application/json" },
  );

  return {
    record,
    csvText,
    files: {
      annotated: {
        description: "Annotated multi-panel TMJ (PNG)",
        file: pngFile,
      },
      metrics: {
        description: "Joint space & Pullinger metrics (CSV)",
        file: csvFile,
      },
      provenance: {
        description: "Joint space & provenance report (JSON)",
        file: jsonFile,
      },
    },
  };
}
