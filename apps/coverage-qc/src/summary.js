import { serializeDelimited } from "@neurodesk/genomics-core/tables";

export function resolveTargetCoverage(result, fallbackTargetDepth = 20) {
  const targetDepth = result.targetDepth ?? fallbackTargetDepth;
  const targetBreadth = result.breadthTarget ?? result.breadth20x;
  return { targetDepth, targetBreadth };
}

export function formatCoverageHeadline(result, fallbackTargetDepth = 20) {
  const { targetDepth, targetBreadth } = resolveTargetCoverage(result, fallbackTargetDepth);
  return `Mean ${result.meanDepth.toFixed(1)}× · Median ${result.medianDepth}× · ≥${targetDepth}× ${targetBreadth.toFixed(1)}%`;
}

export function formatCoverageDoneMessage(result, fallbackTargetDepth = 20) {
  const { targetDepth, targetBreadth } = resolveTargetCoverage(result, fallbackTargetDepth);
  return `Coverage ready · mean ${result.meanDepth.toFixed(1)}× · ≥${targetDepth}× ${targetBreadth.toFixed(1)}%`;
}

export function buildCoverageReportSpec(result, fallbackTargetDepth = 20) {
  const isTargeted = result.qcScope === "targets";
  const { targetDepth, targetBreadth } = resolveTargetCoverage(result, fallbackTargetDepth);
  const cards = [
    { label: "Mean depth", value: `${result.meanDepth.toFixed(1)}×` },
    { label: "Median depth", value: `${result.medianDepth}×` },
    { label: "Breadth ≥1×", value: `${result.breadth1x.toFixed(1)}%` },
    { label: `Breadth ≥${targetDepth}×`, value: `${targetBreadth.toFixed(1)}%` },
    {
      label: isTargeted ? "Target reads" : "Mapped reads",
      value: isTargeted
        ? result.mappedReads.toLocaleString()
        : `${result.mappedReads.toLocaleString()} / ${result.totalReads.toLocaleString()}`,
    },
    { label: isTargeted ? "Target mean MAPQ" : "Mean MAPQ", value: result.meanMapq.toFixed(1) },
  ];
  const rows = result.hasTargets ? result.perTarget : result.perContig;
  const tableTitle = result.hasTargets ? "Per-Target BED Coverage" : "Per-Contig Coverage";
  const tableHeaders = [
    "Region",
    "Chrom",
    "Length (bp)",
    "Reads",
    "Mean depth",
    "Median",
    "≥1× (%)",
    "≥10× (%)",
    `≥${targetDepth}× (%)`,
  ];
  const tableRows = rows.slice(0, 200).map((r) => [
    r.name,
    r.chrom,
    r.length.toLocaleString(),
    (r.reads ?? 0).toLocaleString(),
    r.meanDepth.toFixed(2),
    String(r.medianDepth),
    r.breadth1x.toFixed(1),
    r.breadth10x.toFixed(1),
    (r.breadthTarget ?? r.breadth20x).toFixed(1),
  ]);
  return { targetDepth, targetBreadth, cards, tableTitle, tableHeaders, tableRows };
}

export function buildCoverageCsv(result) {
  const rows = result.hasTargets ? result.perTarget : result.perContig;
  return serializeDelimited(
    [
      "name",
      "chrom",
      "start",
      "end",
      "length",
      "reads",
      "meanDepth",
      "medianDepth",
      "breadth1x",
      "breadth10x",
      "breadth20x",
      "breadth30x",
      "breadthTarget",
    ],
    rows.map((r) => [
      r.name,
      r.chrom,
      r.start,
      r.end,
      r.length,
      r.reads ?? 0,
      r.meanDepth.toFixed(4),
      r.medianDepth,
      r.breadth1x.toFixed(2),
      r.breadth10x.toFixed(2),
      r.breadth20x.toFixed(2),
      r.breadth30x.toFixed(2),
      (r.breadthTarget ?? r.breadth20x).toFixed(2),
    ]),
    ",",
  );
}

export function buildCoverageProvenanceSummary(result, fallbackTargetDepth = 20) {
  const { targetDepth, targetBreadth } = resolveTargetCoverage(result, fallbackTargetDepth);
  return {
    totalReads: result.totalReads,
    mappedReads: result.mappedReads,
    unmappedReads: result.unmappedReads,
    duplicateReads: result.duplicateReads,
    meanDepth: Number(result.meanDepth.toFixed(4)),
    medianDepth: result.medianDepth,
    targetDepth,
    breadth1x: Number(result.breadth1x.toFixed(2)),
    breadth20x: Number(result.breadth20x.toFixed(2)),
    breadth30x: Number(result.breadth30x.toFixed(2)),
    breadthTarget: Number(targetBreadth.toFixed(2)),
    hasTargets: result.hasTargets,
    warnings: result.warnings,
  };
}
