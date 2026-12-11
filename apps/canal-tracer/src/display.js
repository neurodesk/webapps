// Structured HTML report renderer for Mandibular Canal Tracer (`#report`, `.nd-viewer-report`).

function makeTable(doc, caption, header, rows, { numeric = [] } = {}) {
  const wrapper = doc.createElement("div");
  wrapper.className = "nd-table-scroll";
  const table = doc.createElement("table");
  table.className = "nd-data-table";
  const cap = doc.createElement("caption");
  cap.textContent = caption;
  const thead = doc.createElement("thead");
  const headRow = doc.createElement("tr");
  for (const label of header) {
    const th = doc.createElement("th");
    th.scope = "col";
    th.textContent = label;
    headRow.append(th);
  }
  thead.append(headRow);
  const tbody = doc.createElement("tbody");
  for (const { cells, flag } of rows) {
    const tr = doc.createElement("tr");
    if (flag) tr.dataset.flag = flag;
    cells.forEach((text, index) => {
      const td = doc.createElement("td");
      if (numeric.includes(index)) td.className = "nd-numeric";
      td.textContent = text;
      tr.append(td);
    });
    tbody.append(tr);
  }
  table.append(cap, thead, tbody);
  wrapper.append(table);
  return wrapper;
}

function fmtPt(pt) {
  if (!Array.isArray(pt) || pt.length !== 3) return "—";
  return `${pt[0].toFixed(2)}, ${pt[1].toFixed(2)}, ${pt[2].toFixed(2)}`;
}

export function renderCanalReport(container, run, inputName) {
  const doc = container.ownerDocument;
  const { analysis } = run;
  const { summary, profile, seeds, warnings } = analysis;

  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const warning = doc.createElement("p");
  warning.className = "nd-message warning";
  warning.textContent = analysis.disclaimer;

  const sideLabel = summary.side === "left" ? "Left mandible" : "Right mandible";
  const apexHeadline = summary.rootApex
    ? ` · Root-apex wall clearance ${summary.rootApex.wallClearanceMm.toFixed(2)} mm`
    : "";
  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  lead.textContent =
    `${sideLabel} · Length ${summary.lengthMm.toFixed(2)} mm · ` +
    `Mean diameter ${summary.meanDiameterMm.toFixed(2)} mm ` +
    `(${summary.minDiameterMm.toFixed(2)}–${summary.maxDiameterMm.toFixed(2)} mm) · ` +
    `Lowest Z ${summary.lowestZMm.toFixed(2)} mm${apexHeadline}`;

  const summaryRows = [
    { cells: ["Mandibular side", sideLabel, "—"] },
    { cells: ["3D canal arc length", summary.lengthMm.toFixed(2), "mm"] },
    { cells: ["Chord length (foramen-to-foramen)", summary.chordLengthMm.toFixed(2), "mm"] },
    { cells: ["Tortuosity ratio (arc / chord)", summary.tortuosity.toFixed(3), "ratio"] },
    { cells: ["Mean canal lumen diameter", summary.meanDiameterMm.toFixed(2), "mm"] },
    { cells: ["Minimum canal lumen diameter", summary.minDiameterMm.toFixed(2), "mm"] },
    { cells: ["Maximum canal lumen diameter", summary.maxDiameterMm.toFixed(2), "mm"] },
    { cells: ["Lowest canal Z position", summary.lowestZMm.toFixed(2), "mm"] },
    { cells: ["Lowest Z coordinate (X, Y, Z)", fmtPt(summary.lowestZPointMm), "mm"] },
    { cells: ["Mandibular foramen seed (start)", fmtPt(seeds.startMm), "mm"] },
    { cells: ["Mental foramen seed (end)", fmtPt(seeds.endMm), "mm"] },
    {
      cells: [
        "Wall contrast quality",
        `${summary.goodQualitySamples}/${summary.sampleCount} good`,
        "stations",
      ],
    },
    { cells: ["3D canal mask volume", `${summary.maskVolumeMm3.toFixed(1)} (${summary.maskVoxelCount} vox)`, "mm³"] },
    { cells: ["Exported binary STL triangles", String(summary.stlTriangleCount), "triangles"] },
  ];

  if (summary.rootApex) {
    summaryRows.push(
      { cells: ["Root apex landmark (X, Y, Z)", fmtPt(summary.rootApex.rootApexMm), "mm"] },
      {
        cells: [
          "Root apex to canal centerline (3D)",
          summary.rootApex.centerlineDistanceMm.toFixed(2),
          "mm",
        ],
      },
      {
        cells: [
          "Root apex to canal wall clearance (3D)",
          summary.rootApex.wallClearanceMm.toFixed(2),
          "mm",
        ],
        flag: summary.rootApex.wallClearanceMm < 2.0 ? "outlier" : undefined,
      },
      {
        cells: [
          "Closest canal point (X, Y, Z)",
          fmtPt(summary.rootApex.closestCenterlineMm),
          "mm",
        ],
      },
    );
  }

  const summaryTable = makeTable(
    doc,
    `Mandibular canal morphometry (${inputName})`,
    ["Metric", "Value", "Unit"],
    summaryRows,
    { numeric: [1] },
  );

  const profileRows = profile.map((st) => ({
    cells: [
      String(st.index),
      st.arcMm.toFixed(1),
      st.pointMm[0].toFixed(2),
      st.pointMm[1].toFixed(2),
      st.pointMm[2].toFixed(2),
      st.diameterMm.toFixed(2),
      String(st.lumenHu),
      st.quality === "good" ? "Good" : "Weak wall",
    ],
    flag: st.quality !== "good" ? "outlier" : undefined,
  }));

  const profileTable = makeTable(
    doc,
    `Centerline & orthogonal diameter profile (${profile.length} stations at ${analysis.stepMm.toFixed(1)} mm step)`,
    ["#", "Arc (mm)", "X (mm)", "Y (mm)", "Z (mm)", "Diameter (mm)", "Lumen (HU)", "Quality"],
    profileRows,
    { numeric: [0, 1, 2, 3, 4, 5, 6] },
  );

  const nodes = [warning, lead];
  for (const w of warnings || []) {
    const notice = doc.createElement("p");
    notice.className = "nd-message info";
    notice.textContent = w;
    nodes.push(notice);
  }

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent =
    "Centerline tracing uses 3D minimal-path Dijkstra search between user-placed foramen seeds with orthogonal dark-lumen recentering and half-maximum radial cortical wall profiling. Citations: Greenstein G & Tarnow D (2006) J Periodontol 77(12):1933–1943; Angelopoulos C et al. (2008) J Oral Maxillofac Surg 66(10):2130–2135. Research and educational tool only; not a medical device or clinical diagnosis.";

  nodes.push(summaryTable, profileTable, notes);
  stack.append(...nodes);
  container.replaceChildren(stack);
}
