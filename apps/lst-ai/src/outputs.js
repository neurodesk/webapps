import { readVolume } from "@neurodesk/synthsr";
import { computeAnnotatedStats, computeBinaryStats, computeLesionTable, outputNames } from "@neurodesk/lst-ai/results";
import { voxelSpacing } from "@neurodesk/lst-ai/nifti";

const ml = (value) => `${value.toFixed(2)} mL`;

export function lesionSummary({ count, totalMl }) {
  if (!count) return "0 lesions";
  return `${count} ${count === 1 ? "lesion" : "lesions"} · ${ml(totalMl)}`;
}

export function lesionStatistics(lesions, regions = null) {
  const total = lesions.reduce((sum, item) => sum + item.ml, 0);
  const rows = [
    ["Lesions", String(lesions.length)],
    ["Total volume", ml(total)],
  ];
  if (lesions.length) {
    rows.push(["Largest", ml(lesions[0].ml)]);
    rows.push(["Smallest", ml(lesions.at(-1).ml)]);
  }
  if (regions) {
    for (const region of regions) {
      const count = region.numLesions26 ?? region.numLesions;
      rows.push([region.region, `${count} · ${ml(region.volumeMl)}`]);
    }
  }
  return rows;
}

export function buildOutputEntries(flairFile, t1File, payload) {
  const names = outputNames(flairFile.name, {
    annotated: Boolean(payload.annotated),
    modelProbabilities: (payload.modelProbabilities || []).map((item) => item.variant),
  });
  const baseEntries = {
    flair: { description: "FLAIR", isInput: true, file: flairFile },
    t1: { description: "T1-weighted", isInput: true, file: t1File },
  };
  const maskFile = new File([payload.mask], names.mask, { type: "application/octet-stream" });
  const probFile = new File([payload.probability], names.probability, { type: "application/octet-stream" });
  const statsFile = new File([payload.statsCsv], names.stats, { type: "text/csv" });
  const tableFile = new File([payload.tsv], names.table, { type: "text/tab-separated-values" });
  const reportFile = new File([`${JSON.stringify(payload.provenance, null, 2)}\n`], `${flairFile.name.replace(/\.nii(\.gz)?$/i, "")}_lst-ai_report.json`, { type: "application/json" });

  const entries = { ...baseEntries };
  if (payload.annotated) {
    const annFile = new File([payload.annotated], names.annotated, { type: "application/octet-stream" });
    const annStatsFile = new File([payload.annotatedStatsCsv], names.annotatedStats, { type: "text/csv" });
    entries.annotated = {
      description: `McDonald regions · ${lesionSummary(payload.summary)}`,
      file: annFile,
      lesions: payload.lesions,
      regions: payload.summary.regions,
    };
    entries.mask = {
      description: `Lesion mask · ${lesionSummary(payload.summary)}`,
      file: maskFile,
      editable: true,
      lesions: payload.lesions,
      regions: payload.summary.regions,
    };
    entries.probability = { description: "Lesion probability", file: probFile };
    entries.annotatedStats = { description: "McDonald region stats · 6- & 26-connected (CSV)", file: annStatsFile, viewable: false };
    entries.stats = { description: "Lesion stats · 6- & 26-connected (CSV)", file: statsFile, viewable: false };
    entries.table = { description: "Lesion table · 26-connected (TSV)", file: tableFile, viewable: false };
    entries.report = { description: "Run report (JSON)", file: reportFile, viewable: false };
  } else {
    entries.mask = {
      description: `Lesion mask · ${lesionSummary(payload.summary)}`,
      file: maskFile,
      editable: true,
      lesions: payload.lesions,
      regions: null,
    };
    entries.probability = { description: "Lesion probability", file: probFile };
    entries.stats = { description: "Lesion stats · 6- & 26-connected (CSV)", file: statsFile, viewable: false };
    entries.table = { description: "Lesion table · 26-connected (TSV)", file: tableFile, viewable: false };
    entries.report = { description: "Run report (JSON)", file: reportFile, viewable: false };
  }
  return entries;
}

export async function recomputeFromEditedMask(editedFile, existingAnnotatedFile, names) {
  const editedVol = readVolume(await editedFile.arrayBuffer());
  const mask = Uint8Array.from(editedVol.data, (v) => (v > 0.5 ? 1 : 0));
  let annotatedMask = null;
  if (existingAnnotatedFile) {
    const annVol = readVolume(await existingAnnotatedFile.arrayBuffer());
    if (annVol.data.length === mask.length) {
      annotatedMask = Uint8Array.from(mask, (v, i) => (v ? (Math.round(annVol.data[i]) || 3) : 0));
    }
  }
  const spacing = voxelSpacing(editedVol.affine);
  const binStats = computeBinaryStats(mask, editedVol.dims, spacing);
  const table = computeLesionTable(mask, annotatedMask, editedVol.dims, editedVol.affine);
  const annStats = annotatedMask
    ? computeAnnotatedStats(annotatedMask, editedVol.dims, spacing, { lesions: table.rows })
    : null;
  return {
    summary: { count: table.rows.length, count6: binStats.numLesions, totalMl: table.totalMl, regions: annStats?.rows ?? null },
    lesions: table.rows.map(({ ml: volMl, region, regionId, world }) => ({ ml: volMl, region, regionId, world })),
    statsFile: new File([binStats.csv], names.stats, { type: "text/csv" }),
    tableFile: new File([table.tsv], names.table, { type: "text/tab-separated-values" }),
    annotatedStatsFile: annStats ? new File([annStats.csv], names.annotatedStats, { type: "text/csv" }) : null,
  };
}
