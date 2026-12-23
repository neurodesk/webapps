// Structured HTML volumetry report renderer for `#report` (.nd-viewer-report).

function makeTable(doc, caption, header, rows, { numeric = [] } = {}) {
  const wrapper = doc.createElement("div");
  wrapper.className = "nd-table-scroll";
  const table = doc.createElement("table");
  table.className = "nd-data-table";
  const cap = doc.createElement("caption");
  cap.textContent = caption;
  const thead = doc.createElement("thead");
  const headRow = doc.createElement("tr");
  header.forEach((label, index) => {
    const th = doc.createElement("th");
    th.scope = "col";
    if (numeric.includes(index)) th.className = "nd-numeric";
    th.textContent = label;
    headRow.append(th);
  });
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

function fmt(val, digits = 2, fallback = "—") {
  return Number.isFinite(val) ? val.toFixed(digits) : fallback;
}

export function renderVolumetryReport(container, run, inputName) {
  const doc = container.ownerDocument;
  const { analysis } = run;
  const { metrics, leakGuard, parameters } = analysis;
  const isSinus = analysis.mode === "sinus";

  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  const disclaimer = doc.createElement("p");
  disclaimer.className = "nd-message warning";
  disclaimer.textContent = analysis.disclaimer;
  stack.append(disclaimer);

  const lead = doc.createElement("p");
  lead.className = "nd-report-lead";
  if (isSinus && metrics.sinus) {
    const s = metrics.sinus;
    lead.textContent = `Maxillary sinus volume ${fmt(s.volumeCm3, 2)} cm³ · Floor Z ${fmt(s.floorZMm, 1)} mm · Virtual graft (+${fmt(s.graftLiftMm, 1)} mm, planar lift): ${fmt(s.graftVolumeCm3, 2)} cm³ (${fmt(s.graftVolumeMm3, 0)} mm³)`;
  } else {
    const mca = metrics.mca;
    lead.textContent = `Pharyngeal airway volume ${fmt(metrics.volumeCm3, 2)} cm³ · Axial MCA ${fmt(mca?.areaMm2, 2)} mm² at Z = ${fmt(mca?.zMm, 1)} mm · Height ${fmt(metrics.heightMm, 1)} mm`;
  }
  stack.append(lead);

  if (analysis.warnings?.length) {
    for (const warningText of analysis.warnings) {
      const banner = doc.createElement("p");
      banner.className = !leakGuard.passed ? "nd-message error" : "nd-message warning";
      banner.textContent = warningText;
      stack.append(banner);
    }
  } else if (!leakGuard.passed) {
    const leakBanner = doc.createElement("p");
    leakBanner.className = "nd-message error";
    leakBanner.textContent =
      "Warning: segmented cavity triggered a leak guard. Lower the CBCT grey-value threshold or tighten Z bounds before relying on measurements.";
    stack.append(leakBanner);
  }

  const summaryRows = isSinus && metrics.sinus
    ? [
        { cells: ["Total sinus volume", `${fmt(metrics.sinus.volumeCm3, 3)} cm³ (${fmt(metrics.sinus.volumeMm3, 1)} mm³)`] },
        { cells: ["Sinus floor Z-level (physical base)", `${fmt(metrics.sinus.floorZMm, 2)} mm`] },
        { cells: ["Sinus roof Z-level", `${fmt(metrics.sinus.roofZMm, 2)} mm`] },
        { cells: ["Superior–inferior extent", `${fmt(metrics.sinus.superiorExtentMm, 2)} mm`] },
        { cells: ["Anteroposterior extent", `${fmt(metrics.sinus.apExtentMm, 2)} mm`] },
        { cells: ["Mediolateral extent", `${fmt(metrics.sinus.mlExtentMm, 2)} mm`] },
        { cells: ["Virtual graft elevation height", `${fmt(metrics.sinus.graftLiftMm, 1)} mm`] },
        {
          cells: [
            "Virtual sinus-floor graft fill volume (planar horizontal lift)",
            `${fmt(metrics.sinus.graftVolumeCm3, 3)} cm³ (${fmt(metrics.sinus.graftVolumeMm3, 1)} mm³ · ${fmt(metrics.sinus.graftFractionPct, 1)}% of sinus)`,
          ],
        },
        { cells: ["Upper air threshold (CBCT grey value)", `${parameters.maxIntensity} CBCT grey value`] },
        { cells: ["Seed position (patient mm)", parameters.seedMm.map((v) => fmt(v, 1)).join(", ")] },
        { cells: ["Leak guard", leakGuard.passed ? "Passed (enclosed cavity)" : "Warning (see leak-guard warning above)"] },
        { cells: ["Watertight STL mesh (RAS mm)", `${analysis.mesh?.triangleCount?.toLocaleString() ?? "0"} triangles`] },
      ]
    : [
        { cells: ["Total airway volume", `${fmt(metrics.volumeCm3, 3)} cm³ (${fmt(metrics.volumeMm3, 1)} mm³)`] },
        { cells: ["Axial-plane Minimum Cross-Sectional Area (axial MCA)", `${fmt(metrics.mca?.areaMm2, 2)} mm²`], flag: "highlight" },
        { cells: ["Axial MCA Z-position", `${fmt(metrics.mca?.zMm, 2)} mm (slice ${metrics.mca?.sliceIndex ?? "—"})`] },
        { cells: ["AP diameter at axial MCA", `${fmt(metrics.mca?.apMm, 2)} mm`] },
        { cells: ["Lateral diameter at axial MCA", `${fmt(metrics.mca?.lateralMm, 2)} mm`] },
        { cells: ["Mean cross-sectional area", `${fmt(metrics.meanAreaMm2, 2)} mm²`] },
        { cells: ["Airway vertical height", `${fmt(metrics.heightMm, 2)} mm`] },
        { cells: ["Active Z bounds", `${fmt(parameters.activeZMinMm, 1)} to ${fmt(parameters.activeZMaxMm, 1)} mm`] },
        { cells: ["Upper air threshold (CBCT grey value)", `${parameters.maxIntensity} CBCT grey value`] },
        { cells: ["Seed position (patient mm)", parameters.seedMm.map((v) => fmt(v, 1)).join(", ")] },
        { cells: ["Leak guard", leakGuard.passed ? "Passed (enclosed cavity)" : "Warning (see leak-guard warning above)"] },
        { cells: ["Watertight STL mesh (RAS mm)", `${analysis.mesh?.triangleCount?.toLocaleString() ?? "0"} triangles`] },
      ];

  const summaryTable = makeTable(
    doc,
    `${isSinus ? "Maxillary sinus volumetry" : "Pharyngeal airway volumetry"} (${inputName})`,
    ["Metric", "Value"],
    summaryRows,
    { numeric: [1] },
  );
  stack.append(summaryTable);

  const mcaIdx = metrics.mca?.sliceIndex ?? -1;
  const profileRows = analysis.profile.map((row) => ({
    cells: [
      String(row.sliceIndex),
      fmt(row.zMm, 2),
      fmt(row.areaMm2, 2),
      fmt(row.apMm, 2),
      fmt(row.lateralMm, 2),
      String(row.voxelCount),
    ],
    flag: !isSinus && row.sliceIndex === mcaIdx ? "outlier" : undefined,
  }));

  const profileTable = makeTable(
    doc,
    `Axial cross-sectional area profile (${analysis.profile.length} slices)`,
    ["Slice", "Z (mm)", "Area (mm²)", "AP (mm)", "Lateral (mm)", "Voxels"],
    profileRows,
    { numeric: [0, 1, 2, 3, 4, 5] },
  );
  stack.append(profileTable);

  const notes = doc.createElement("p");
  notes.className = "nd-report-notes";
  notes.textContent =
    "Model & intensity notes: CBCT grey values are relative scanner intensities, not calibrated Hounsfield Units; airway and sinus volumes are sensitive to threshold selection, patient posture, and breathing phase. Virtual sinus-floor graft fill uses a full-sinus-width planar horizontal lift model with fractional voxel overlap (Uchida et al., 1998, J Oral Maxillofac Surg 56:1158–1163). Exported STL meshes use patient-space RAS mm coordinates. References: Guijarro-Martínez & Swennen (2011) Int J Oral Maxillofac Surg 40:1227–1237; Weissheimer et al. (2012) Am J Orthod Dentofacial Orthop 142:801–813; Ariji et al. (1994) Dentomaxillofac Radiol 23:163–168; Sahlstrand-Johnson et al. (2011) BMC Med Imaging 11:8. Research and educational tool only; not a medical device or clinical diagnosis.";
  stack.append(notes);

  container.replaceChildren(stack);
}
