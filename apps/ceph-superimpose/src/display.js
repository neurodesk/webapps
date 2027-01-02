// Structured HTML report renderer for `#report` (.nd-viewer-report) in Ceph Superimpose.
import { renderDentalReport } from "@neurodesk/dental-core/report";

function fmtNum(val, decimals = 2, signed = false) {
  if (!Number.isFinite(val)) return "—";
  const prefix = signed && val > 0 ? "+" : "";
  return `${prefix}${val.toFixed(decimals)}`;
}

export function renderSuperimposeReport(container, run) {
  const { analysis, t1Info, t2Info } = run;
  const { registration, pancherz, angularDeltas, landmarkDisplacements, calibration } = analysis;

  const banners = t2Info?.flippedHorizontal
    ? [
        {
          text: "Follow-up T2 was flipped horizontally before registration; exported T2 coordinates are in flipped image space (x_flipped = width − 1 − x_file).",
          kind: "info",
        },
      ]
    : [];

  const tables = [
    {
      caption: `Rigid 2D registration (${t1Info.name} ← ${t2Info.name})`,
      headers: ["Parameter", "Value", "Detail"],
      rows: [
        { cells: ["Method", registration.label, registration.citation] },
        {
          cells: [
            "Reference landmarks",
            registration.landmarksUsed.join(", "),
            `det(R) = ${registration.det.toFixed(4)} (proper rotation)`,
          ],
        },
        {
          cells: [
            "Rotation θ (T2 → T1)",
            `${fmtNum(registration.rotationDeg, 3, true)}°`,
            `${fmtNum(registration.thetaRad, 4)} rad`,
          ],
        },
        {
          cells: [
            "Translation (tx, ty)",
            `${fmtNum(registration.tx, 2, true)}, ${fmtNum(registration.ty, 2, true)} ${registration.unit}`,
            `${fmtNum(registration.txPx, 2, true)}, ${fmtNum(registration.tyPx, 2, true)} px`,
          ],
        },
        {
          cells: [
            calibration.anisotropic
              ? "Axis scale ratios (X / Y) before rotation"
              : "Isotropic scale ratio",
            calibration.anisotropic &&
            Number.isFinite(registration.scaleX) &&
            Number.isFinite(registration.scaleY)
              ? `${registration.scaleX.toFixed(4)}× / ${registration.scaleY.toFixed(4)}×`
              : `${registration.scaleRatio.toFixed(4)}×`,
            calibration.anisotropic
              ? calibration.calibrated
                ? "T2 column and row spacing divided by T1 column spacing"
                : "T2 pixel aspect correction only (uncalibrated)"
              : calibration.calibrated
                ? `T1 ${calibration.pxPerMmT1.toFixed(2)} / T2 ${calibration.pxPerMmT2.toFixed(2)} px/mm`
                : "Uncalibrated (1:1 px)",
          ],
        },
        {
          cells: [
            "Registration RMS residual",
            `${fmtNum(registration.rms, 3)} ${registration.unit}`,
            `${fmtNum(registration.rmsPx, 3)} px (${registration.status})`,
          ],
        },
        ...(t2Info?.flippedHorizontal
          ? [
              {
                cells: [
                  "Follow-up T2 orientation",
                  "Flipped horizontally",
                  "Mirrored before registration (x_flipped = width − 1 − x_file)",
                ],
              },
            ]
          : []),
      ],
      numeric: [1],
    },
  ];

  if (pancherz.available) {
    tables.push({
      caption: `Pancherz (1982) Sagittal Occlusal analysis (OL/OLp via ${pancherz.transferMethod})`,
      headers: ["Measure", "Component", "T1", "T2", "Δ (T2 − T1)", "Unit"],
      rows: pancherz.measures.map((m) => ({
        cells: [
          m.label,
          m.category,
          fmtNum(m.t1, 2),
          fmtNum(m.t2, 2),
          fmtNum(m.delta, 2, true),
          m.unit,
        ],
      })),
      numeric: [2, 3, 4],
    });

    const decompRows = [];
    if (pancherz.overjetDecomposition) {
      const d = pancherz.overjetDecomposition;
      decompRows.push({
        cells: [
          "Overjet change Δ((U1−L1)/OLp)",
          fmtNum(d.skeletalDelta, 2, true),
          fmtNum(d.dentalDelta, 2, true),
          fmtNum(d.totalDelta, 2, true),
          d.unit,
        ],
      });
    }
    if (pancherz.molarDecomposition) {
      const d = pancherz.molarDecomposition;
      decompRows.push({
        cells: [
          "Molar relation change Δ((U6−L6)/OLp)",
          fmtNum(d.skeletalDelta, 2, true),
          fmtNum(d.dentalDelta, 2, true),
          fmtNum(d.totalDelta, 2, true),
          d.unit,
        ],
      });
    }
    if (decompRows.length) {
      tables.push({
        caption: "Skeletal vs dental decomposition (ΔTotal = ΔSkeletal + ΔDental)",
        headers: ["Occlusal change", "ΔSkeletal ((A−Pg)/OLp)", "ΔDental", "ΔTotal", "Unit"],
        rows: decompRows,
        numeric: [1, 2, 3],
      });
    }
  }

  tables.push(
    {
      caption: "Standard cephalometric angular deltas (facing-direction invariant)",
      headers: ["Angle", "T1 (°)", "T2 (°)", "Δ (T2 − T1)", "Unit", "Citation"],
      rows: angularDeltas.map((a) => ({
        cells: [
          a.label,
          fmtNum(a.t1Deg, 2),
          fmtNum(a.t2Deg, 2),
          fmtNum(a.deltaDeg, 2, true),
          "deg",
          a.citation,
        ],
      })),
      numeric: [1, 2, 3],
    },
    {
      caption: `Per-landmark 2D displacement vectors (${registration.label})`,
      headers: ["ID", "Landmark", "Region", "ΔAnterior", "ΔInferior", "Magnitude", "Unit"],
      rows: landmarkDisplacements.map((lm) => ({
        cells: [
          lm.id,
          lm.name,
          lm.group,
          fmtNum(lm.deltaAnterior, 2, true),
          fmtNum(lm.deltaInferior, 2, true),
          fmtNum(lm.magnitude, 2),
          lm.unit,
        ],
      })),
      numeric: [3, 4, 5],
    },
  );

  renderDentalReport(container, {
    disclaimer: analysis.disclaimer,
    warnings: analysis.warnings,
    lead: [
      registration.label,
      `θ ${fmtNum(registration.rotationDeg, 2, true)}°`,
      `RMS ${fmtNum(registration.rms, 3)} ${registration.unit}`,
      calibration.anisotropic ? null : `Scale T2→T1 ${registration.scaleRatio.toFixed(3)}×`,
      `Facing ${analysis.facing}`,
      calibration.note,
    ],
    banners,
    tables,
    notes:
      "Note: Cranial-base (S, N, Se, AW) and regional (ANS–PNS, Pg–Me–Go) modes are rigid point-landmark approximations rather than Björk structural contour fits on internal stable structures. Citations: Kabsch W (1976) Acta Crystallogr A32:922–923; Björk A & Skieller V (1983) Eur J Orthod 5(1):1–46 (structural context); Pancherz H (1982) Am J Orthod 82(2):104–113; Steiner CC (1953) Am J Orthod 39:729–755; Tweed CH (1946) Am J Orthod Oral Surg 32:175–230. Research and educational tool only; not a medical device or clinical diagnosis.",
  });
}
