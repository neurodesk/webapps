import { analyzeCardiacCine } from "@neurodesk/cardiac-cine";
import {
  affineDeterminant3,
  parseNiftiVolumeHeader,
} from "@neurodesk/webapp-components/file-io/nifti-volume";
import { decodeNiftiBuffer } from "@neurodesk/webapp-components/file-io";
import { imageResult, requireGrid } from "@neurodesk/analysis-workspace/volume";
import { table } from "@neurodesk/analysis-workspace/tables";

const MAX_SAMPLES = 128 * 1024 * 1024;

const SCALAR_TYPES = Object.freeze({
  2: { method: "getUint8", bytes: 1, bigint: false },
  4: { method: "getInt16", bytes: 2, bigint: false },
  8: { method: "getInt32", bytes: 4, bigint: false },
  16: { method: "getFloat32", bytes: 4, bigint: false },
  64: { method: "getFloat64", bytes: 8, bigint: false },
  256: { method: "getInt8", bytes: 1, bigint: false },
  512: { method: "getUint16", bytes: 2, bigint: false },
  768: { method: "getUint32", bytes: 4, bigint: false },
  1024: { method: "getBigInt64", bytes: 8, bigint: true },
  1280: { method: "getBigUint64", bytes: 8, bigint: true },
});

function readPixdim4(raw, hdr) {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  // NIfTI-1 pixdim[4] is float32 at byte 92; NIfTI-2 pixdim[4] is float64 at byte 136
  const val = hdr.version === 2 ? view.getFloat64(136, hdr.littleEndian) : view.getFloat32(92, hdr.littleEndian);
  if (!Number.isFinite(val) || val <= 0) return null;
  const tCode = hdr.xyztUnits & 0x38;
  if (tCode === 8) return val;
  if (tCode === 16) return val / 1000;
  if (tCode === 24) return val / 1e6;
  return null;
}

function checkGeometry(hdr, byteLength) {
  const unitCode = hdr.xyztUnits & 7;
  const hasValidUnits = unitCode >= 1 && unitCode <= 3;
  const isUnitless = unitCode === 0;
  if ((!hasValidUnits && !isUnitless) || hdr.affineSource === "fallback") {
    throw new Error("Physical cardiac measurements need a coded NIfTI affine and spatial units (mm, µm, or m).");
  }
  if (hdr.affine.flat().some((x) => !Number.isFinite(x)) || Math.abs(affineDeterminant3(hdr.affine)) < 1e-12) {
    throw new Error("Invalid or singular spatial transform.");
  }
  const minDataOffset = hdr.version === 2 ? 544 : 352;
  const dataOffset = Math.trunc(hdr.voxOffset);
  if (
    !Number.isFinite(hdr.voxOffset) ||
    hdr.voxOffset !== dataOffset ||
    dataOffset < minDataOffset ||
    dataOffset >= byteLength
  ) {
    throw new Error(
      `Invalid NIfTI vox_offset (${hdr.voxOffset}); expected >= ${minDataOffset} for single-file NIfTI-${hdr.version}.`
    );
  }
  return { hdr, dataOffset, hasValidUnits };
}

async function readCineNifti(file, { kind = "cine", reference = null } = {}) {
  const bytes = await decodeNiftiBuffer(await file.arrayBuffer(), { maxBytes: 512 * 1024 * 1024 });
  const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const { hdr, dataOffset, hasValidUnits } = checkGeometry(parseNiftiVolumeHeader(raw), raw.byteLength);

  const ndim = hdr.dims[0];
  const nx = hdr.dims[1];
  const ny = hdr.dims[2];
  const nz = ndim >= 3 ? hdr.dims[3] : 1;
  const frames = ndim >= 4 ? hdr.dims[4] : 1;

  if (!Number.isInteger(nx) || nx < 2 || !Number.isInteger(ny) || ny < 2 || !Number.isInteger(nz) || nz < 1) {
    throw new Error(`Invalid spatial dimensions [${hdr.dims.slice(1, 4).join(", ")}].`);
  }
  for (let d = 5; d <= ndim; d += 1) {
    if (hdr.dims[d] !== 1) {
      throw new Error(`Unsupported higher NIfTI dimension dim[${d}]=${hdr.dims[d]}.`);
    }
  }
  if (ndim < 4 || !Number.isInteger(frames) || frames < 2) {
    throw new Error(
      `Expected a 4D short-axis cine NIfTI with at least 2 frames (got dim[0]=${ndim}, dim[4]=${frames}).`
    );
  }

  const dims = [nx, ny, nz];
  const totalSamples = nx * ny * nz * frames;
  if (totalSamples < 1 || totalSamples > MAX_SAMPLES) {
    throw new Error(`NIfTI series (${dims.join("x")}x${frames}) exceeds supported sample limit.`);
  }

  const type = SCALAR_TYPES[hdr.datatype];
  if (!type) {
    throw new Error(`Unsupported NIfTI scalar datatype code ${hdr.datatype}.`);
  }
  const neededBytes = dataOffset + totalSamples * type.bytes;
  if (neededBytes > raw.byteLength) {
    throw new Error(`Truncated NIfTI voxel payload: expected ${neededBytes} bytes, got ${raw.byteLength}.`);
  }

  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const useScale = Number.isFinite(hdr.sclSlope) && hdr.sclSlope !== 0;
  const slope = useScale ? hdr.sclSlope : 1;
  const inter = useScale && Number.isFinite(hdr.sclInter) ? hdr.sclInter : 0;

  let data = null;
  if (kind === "mask") {
    data = new Uint16Array(totalSamples);
    for (let i = 0; i < totalSamples; i += 1) {
      const sample = view[type.method](dataOffset + i * type.bytes, hdr.littleEndian);
      const val = (type.bigint ? Number(sample) : sample) * slope + inter;
      if (!Number.isFinite(val) || val < 0 || val > 65535 || Math.abs(val - Math.round(val)) > 1e-4) {
        throw new Error("Segmentation mask must contain finite non-negative integer labels (0–65535).");
      }
      data[i] = Math.round(val);
    }
  } else {
    // Validate finiteness of the primary cine without retaining a redundant full copy
    for (let i = 0; i < totalSamples; i += 1) {
      const sample = view[type.method](dataOffset + i * type.bytes, hdr.littleEndian);
      const val = (type.bigint ? Number(sample) : sample) * slope + inter;
      if (!Number.isFinite(val)) {
        throw new Error("The cine MRI NIfTI file contains non-finite values.");
      }
    }
  }

  // Flag significant disagreement when both sform and qform are coded
  let transformNote = null;
  if (
    hdr.transforms?.sformCode > 0 &&
    hdr.transforms?.qformCode > 0 &&
    Array.isArray(hdr.transforms.sform) &&
    Array.isArray(hdr.transforms.qform)
  ) {
    let maxDiff = 0;
    for (let r = 0; r < 3; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        const d = Math.abs(hdr.transforms.sform[r][c] - hdr.transforms.qform[r][c]);
        if (d > maxDiff) maxDiff = d;
      }
    }
    if (maxDiff > 1e-3) {
      transformNote = `${kind === "mask" ? "Mask" : "Cine"} NIfTI sform and qform differ (max ${maxDiff.toFixed(3)} mm); sform was used.`;
    }
  }

  const grid = {
    dims,
    frames,
    affine: hdr.affine,
    transforms: hdr.transforms,
    version: hdr.version,
    hasValidUnits,
    transformNote,
    dtSeconds: readPixdim4(raw, hdr),
    data,
  };

  if (reference) {
    requireGrid(reference, grid);
    if (frames !== reference.frames) {
      throw new Error(`Mask frame count (${frames}) differs from cine series (${reference.frames}).`);
    }
  }
  return grid;
}

function fmt(v, digits = 2) {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  return Number(v.toFixed(digits));
}

function parseOptionalPositive(raw, label) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    throw new Error(`${label} ("${text}") must be a valid number.`);
  }
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive number.`);
  }
  return value;
}

function parseOptionalAngle(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    throw new Error(`Septal reference angle ("${text}") must be a valid number.`);
  }
  const value = Number(text);
  if (!Number.isFinite(value)) {
    throw new Error("Septal reference angle must be finite.");
  }
  return value;
}

function parseOptionalFrame(raw, label) {
  const text = String(raw ?? "auto").trim().toLowerCase();
  if (!text || text === "auto") return "auto";
  if (!/^\d+$/.test(text)) {
    throw new Error(`${label} must be "auto" or a non-negative integer frame index.`);
  }
  return Number(text);
}

export async function analyze(inputs, params = {}, reportProgress) {
  const cineFile = inputs?.cine?.[0];
  const maskFile = inputs?.mask?.[0];
  if (!cineFile) throw new Error("Choose a 4D short-axis cardiac cine MRI NIfTI file.");
  if (!maskFile) throw new Error("Choose a matching 4D cardiac segmentation mask NIfTI file.");

  reportProgress?.(0.15, "Reading 4D cine MRI");
  const cineVol = await readCineNifti(cineFile, { kind: "cine" });

  reportProgress?.(0.35, "Reading 4D segmentation mask");
  const maskVol = await readCineNifti(maskFile, { kind: "mask", reference: cineVol });
  const unitlessCineNote = !cineVol.hasValidUnits
    ? "Cine header did not declare spatial units (xyzt_units=0); assumed millimetres."
    : null;
  const unitlessMaskNote = !maskVol.hasValidUnits
    ? "Mask header had unitless xyzt_units=0; assumed millimetres and matched the cine affine."
    : null;

  const labelConvention = params.labelConvention ?? "standard_lv";
  const unitScale = params.unitScale === "preclinical" ? "preclinical" : "clinical";
  const heartRateBpm = parseOptionalPositive(params.heartRateBpm, "Heart rate");
  const frameDurationMs = parseOptionalPositive(params.frameDurationMs, "Frame duration");
  const bsaM2 = parseOptionalPositive(params.bsaM2, "Body surface area");
  const myocardialDensity =
    params.myocardialDensity === undefined || params.myocardialDensity === ""
      ? 1.05
      : Number(params.myocardialDensity);
  const edFrame = parseOptionalFrame(params.edFrame, "ED frame");
  const esFrame = parseOptionalFrame(params.esFrame, "ES frame");
  const sliceOrder = params.sliceOrder ?? "auto";
  const anatomicalAha = params.anatomicalAha === "on" || params.anatomicalAha === true;
  const septalAngleDeg = parseOptionalAngle(params.septalAngleDeg);

  reportProgress?.(0.55, "Computing Simpson volumes & wall mechanics");
  const [nx, ny, nz] = cineVol.dims;
  const nt = cineVol.frames;

  const res = analyzeCardiacCine({
    maskData: maskVol.data,
    dims: [nx, ny, nz, nt],
    affine: cineVol.affine,
    dtSeconds: cineVol.dtSeconds ?? maskVol.dtSeconds,
    labelConvention,
    lvLabel: params.lvLabel,
    myoLabel: params.myoLabel,
    rvLabel: params.rvLabel,
    heartRateBpm,
    frameDurationMs,
    bsaM2,
    myocardialDensity,
    edFrame,
    esFrame,
    sliceOrder,
    anatomicalAha,
    septalAngleDeg,
  });

  reportProgress?.(0.85, "Building tables and maps");

  const isPreclinical = unitScale === "preclinical";
  const volFactor = isPreclinical ? 1000 : 1;
  const volUnit = isPreclinical ? "µL" : "mL";
  const massFactor = isPreclinical ? 1000 : 1;
  const massUnit = isPreclinical ? "mg" : "g";
  const coValue = isPreclinical ? res.global.cardiacOutputMlMin : res.global.cardiacOutputLMin;
  const coUnit = isPreclinical ? "mL/min" : "L/min";

  const metricsRows = [
    ["LV ED Frame", res.global.edFrame, "index", "Whole-stack maximum LV blood-pool volume"],
    ["LV ES Frame", res.global.esFrame, "index", "Whole-stack minimum LV blood-pool volume"],
    ["LV End-Diastolic Volume (EDV)", fmt(res.global.edvMl * volFactor, 2), volUnit, `${res.global.edvVoxels} voxels across all slices`],
    ["LV End-Systolic Volume (ESV)", fmt(res.global.esvMl * volFactor, 2), volUnit, `${res.global.esvVoxels} voxels across all slices`],
    ["LV Stroke Volume (SV)", fmt(res.global.svMl * volFactor, 2), volUnit, "EDV − ESV"],
    ["LV Ejection Fraction (EF)", fmt(res.global.efPct, 2), "%", "100 × SV / EDV"],
    [
      "Cardiac Output (CO)",
      coValue !== null ? fmt(coValue, 2) : null,
      coUnit,
      res.global.heartRateBpm !== null ? `Measured HR ${res.global.heartRateBpm} bpm` : "Unavailable (no measured HR)",
    ],
    [
      "LV Myocardial Mass (ED)",
      res.global.myoMassEdG !== null ? fmt(res.global.myoMassEdG * massFactor, 2) : null,
      massUnit,
      res.global.myoMassEdG !== null ? `ρ = ${myocardialDensity} g/mL (${res.global.myoVoxelsEd} voxels)` : "Unavailable",
    ],
    [
      "LV Myocardial Mass (ES)",
      res.global.myoMassEsG !== null ? fmt(res.global.myoMassEsG * massFactor, 2) : null,
      massUnit,
      res.global.myoMassEsG !== null
        ? (res.global.myoMassDiffPct !== null
            ? `ΔMass ${res.global.myoMassDiffPct >= 0 ? "+" : ""}${fmt(res.global.myoMassDiffPct, 1)}% vs ED`
            : `ρ = ${myocardialDensity} g/mL (${res.global.myoVoxelsEs} voxels)`)
        : "Unavailable (ES myocardium not labeled)",
    ],
    [
      "Mass-to-Volume Ratio (MVR)",
      res.global.mvrGMl !== null ? fmt(res.global.mvrGMl, 3) : null,
      "g/mL",
      "ED Myocardial Mass / EDV",
    ],
    [
      "Mean ED Radial Wall Thickness",
      fmt(res.mechanics.meanEdWallThicknessMm, 3),
      "mm",
      `${res.mechanics.pairedWallSliceCount > 0 ? res.mechanics.pairedWallSliceCount + " paired" : res.mechanics.edWallSliceCount + " ED"} slice(s)`,
    ],
    [
      "Mean ES Radial Wall Thickness",
      fmt(res.mechanics.meanEsWallThicknessMm, 3),
      "mm",
      res.mechanics.pairedWallSliceCount > 0 ? `${res.mechanics.pairedWallSliceCount} paired slice(s)` : "Unavailable",
    ],
    [
      "Systolic Wall Thickening",
      fmt(res.mechanics.wallThickeningPct, 2),
      "%",
      "Geometric radial thickness change (paired slices)",
    ],
    [
      "Endocardial Equiv-Radius Shortening",
      fmt(res.mechanics.endoEquivRadiusChangePct, 2),
      "%",
      `Area-derived descriptor (${res.mechanics.pairedEndoSliceCount}/${res.mechanics.totalEdLvSliceCount} paired slices)`,
    ],
    [
      "Mid-Wall Equiv-Radius Shortening",
      fmt(res.mechanics.midEquivRadiusChangePct, 2),
      "%",
      "Area-derived descriptor (not feature-tracking strain)",
    ],
  ];

  if (res.global.bsaM2 !== null) {
    metricsRows.push(
      ["LV EDVi", fmt(res.global.edviMlM2, 2), "mL/m²", `BSA ${res.global.bsaM2} m²`],
      ["LV ESVi", fmt(res.global.esviMlM2, 2), "mL/m²", `BSA ${res.global.bsaM2} m²`],
      ["LV SVi", fmt(res.global.sviMlM2, 2), "mL/m²", `BSA ${res.global.bsaM2} m²`],
      ["LV Mass Index (LVMi)", fmt(res.global.lvmiGM2, 2), "g/m²", `BSA ${res.global.bsaM2} m²`],
      ["Cardiac Index (CI)", fmt(res.global.ciLMinM2, 2), "L/min/m²", `BSA ${res.global.bsaM2} m²`]
    );
  }

  if (res.rv) {
    metricsRows.push(
      ["RV EDV", fmt(res.rv.edvMl * volFactor, 2), volUnit, `RV ED frame ${res.rv.edFrame}`],
      ["RV ESV", fmt(res.rv.esvMl * volFactor, 2), volUnit, `RV ES frame ${res.rv.esFrame}`],
      ["RV SV", fmt(res.rv.svMl * volFactor, 2), volUnit, "RV EDV − ESV"],
      ["RV EF", fmt(res.rv.efPct, 2), "%", "100 × RV SV / RV EDV"]
    );
  }

  if (res.dynamics.available) {
    metricsRows.push(
      [
        "Peak Ejection Rate (PER)",
        res.dynamics.perMlS !== null ? fmt(res.dynamics.perMlS * volFactor, 2) : null,
        `${volUnit}/s`,
        res.dynamics.perMlS !== null
          ? `${fmt(res.dynamics.perEdvS, 2)} EDV/s at frame ${res.dynamics.perFrame}`
          : `Unavailable (${res.dynamics.perReason ?? "not captured"})`,
      ],
      [
        "Peak Filling Rate (PFR)",
        res.dynamics.pfrMlS !== null ? fmt(res.dynamics.pfrMlS * volFactor, 2) : null,
        `${volUnit}/s`,
        res.dynamics.pfrMlS !== null
          ? `${fmt(res.dynamics.pfrEdvS, 2)} EDV/s at frame ${res.dynamics.pfrFrame}`
          : `Unavailable (${res.dynamics.pfrReason ?? "not captured"})`,
      ]
    );
  }

  const sliceColumns = [
    "slice",
    "level",
    "ed_lv_area_mm2",
    "es_lv_area_mm2",
    "ed_myo_area_mm2",
    "es_myo_area_mm2",
    "ed_wall_thickness_mm",
    "es_wall_thickness_mm",
    "wall_thickening_pct",
    "endo_equiv_radius_change_pct",
    "mid_equiv_radius_change_pct",
    "ed_coverage_pct",
    "ed_ring_status",
  ];
  const sliceRows = res.slices
    .filter((s) => s.edLvVoxels > 0 || s.esLvVoxels > 0 || s.edMyoVoxels > 0 || s.esMyoVoxels > 0)
    .map((s) => [
      s.slice,
      s.level,
      fmt(s.edLvAreaMm2, 3),
      fmt(s.esLvAreaMm2, 3),
      fmt(s.edMyoAreaMm2, 3),
      fmt(s.esMyoAreaMm2, 3),
      fmt(s.edWallThicknessMm, 3),
      fmt(s.esWallThicknessMm, 3),
      fmt(s.wallThickeningPct, 2),
      fmt(s.endoEquivRadiusChangePct, 2),
      fmt(s.midEquivRadiusChangePct, 2),
      fmt(s.edCoveragePct, 1),
      s.edRingStatus ?? null,
    ]);

  const sectorColumns = [
    "segment_id",
    "level",
    "sector_label",
    "angle_deg",
    "ed_wall_thickness_mm",
    "es_wall_thickness_mm",
    "wall_thickening_pct",
  ];
  const sectorRows = res.sectors.map((s) => [
    s.segmentId,
    s.level,
    s.label,
    s.angleRangeDeg,
    fmt(s.edWallThicknessMm, 3),
    fmt(s.esWallThicknessMm, 3),
    fmt(s.wallThickeningPct, 2),
  ]);

  const tvColumns = [
    "frame",
    `lv_volume_${isPreclinical ? "ul" : "ml"}`,
    `myo_mass_${isPreclinical ? "mg" : "g"}`,
    "lv_voxels",
    "myo_voxels",
    "rv_voxels",
  ];
  const labeledTv = res.timeVolume.filter((f) => f.lvVoxels > 0 || f.myoVoxels > 0 || f.rvVoxels > 0);
  const tvRows = labeledTv.map((f) => [
    f.frame,
    fmt(f.lvVolumeMl * volFactor, 3),
    fmt(f.myoMassG * massFactor, 3),
    f.lvVoxels,
    f.myoVoxels,
    f.rvVoxels,
  ]);

  // Build clean visualization plots
  const plots = [];
  if (labeledTv.length >= 4) {
    plots.push({
      title: `LV Time-Volume Curve (${volUnit})`,
      kind: "line",
      labels: labeledTv.map((f) => `F${f.frame}`),
      values: labeledTv.map((f) => Number((f.lvVolumeMl * volFactor).toFixed(2))),
    });
  } else {
    const activeSlices = res.slices.filter((s) => s.edWallThicknessMm !== null);
    if (activeSlices.length > 0) {
      plots.push({
        title: "ED Radial Wall Thickness by Slice (mm)",
        kind: "bar",
        labels: activeSlices.map((s) => `S${s.slice} (${s.level})`),
        values: activeSlices.map((s) => Number(s.edWallThicknessMm.toFixed(3))),
      });
    }
    const thickSlices = res.slices.filter((s) => s.wallThickeningPct !== null);
    if (thickSlices.length > 0) {
      plots.push({
        title: "Systolic Wall Thickening by Slice (%)",
        kind: "bar",
        labels: thickSlices.map((s) => `S${s.slice}`),
        values: thickSlices.map((s) => Number(s.wallThickeningPct.toFixed(1))),
      });
    } else {
      const endoSlices = res.slices.filter((s) => s.endoEquivRadiusChangePct !== null);
      if (endoSlices.length > 0) {
        plots.push({
          title: "Endocardial Equiv-Radius Change by Slice (%)",
          kind: "bar",
          labels: endoSlices.map((s) => `S${s.slice}`),
          values: endoSlices.map((s) => Number(s.endoEquivRadiusChangePct.toFixed(1))),
        });
      }
    }
  }

  const metricsTable = {
    ...table("Global Cardiac Function", ["Metric", "Value", "Unit", "Notes"], metricsRows),
    plots,
  };
  const slicesTable = table("Per-Slice Wall Mechanics", sliceColumns, sliceRows);
  const sectorsTable = table(
    res.regionalMode === "aha" ? "AHA 17-Segment Wall Metrics" : "Regional Geometric Sectors",
    sectorColumns,
    sectorRows
  );
  const timeVolumeTable = table("Labeled Frame Volumes", tvColumns, tvRows);

  // Extract 3D ED segmentation volume preserving full 0..65535 integer label range
  const nVol = nx * ny * nz;
  const edOff = res.global.edFrame * nVol;
  let maxEdLabel = 0;
  for (let i = 0; i < nVol; i += 1) {
    const v = maskVol.data[edOff + i];
    if (v > maxEdLabel) maxEdLabel = v;
  }
  const edSegData = maxEdLabel > 255 ? new Uint16Array(nVol) : new Uint8Array(nVol);
  for (let i = 0; i < nVol; i += 1) {
    edSegData[i] = maskVol.data[edOff + i];
  }

  const outGrid = {
    dims: [nx, ny, nz],
    affine: cineVol.affine,
    transforms: cineVol.transforms,
    version: cineVol.version,
  };

  const images = {
    ed_segmentation: imageResult("ED segmentation labels", outGrid, edSegData, true),
  };
  if (res.global.myoVoxelsEd > 0) {
    images.wall_thickness_ed = imageResult("ED wall thickness (mm)", outGrid, res.wallThicknessEdVolume);
  }
  if (res.wallThicknessEsVolume !== null) {
    images.wall_thickness_es = imageResult("ES wall thickness (mm)", outGrid, res.wallThicknessEsVolume);
  }

  const notes = [
    `LV EF ${fmt(res.global.efPct, 1)}% (EDV ${fmt(res.global.edvMl * volFactor, 2)} ${volUnit}, ESV ${fmt(res.global.esvMl * volFactor, 2)} ${volUnit}, SV ${fmt(res.global.svMl * volFactor, 2)} ${volUnit}).`,
  ];
  if (res.global.myoMassEdG !== null) {
    notes.push(`ED LV mass ${fmt(res.global.myoMassEdG * massFactor, 2)} ${massUnit}.`);
  }
  if (res.mechanics.wallThickeningPct !== null) {
    notes.push(
      `Radial wall thickness ${fmt(res.mechanics.meanEdWallThicknessMm, 2)} → ${fmt(res.mechanics.meanEsWallThicknessMm, 2)} mm (${res.mechanics.wallThickeningPct >= 0 ? "+" : ""}${fmt(res.mechanics.wallThickeningPct, 1)}%).`
    );
  } else if (res.mechanics.meanEdWallThicknessMm !== null) {
    notes.push(`ED radial wall thickness ${fmt(res.mechanics.meanEdWallThicknessMm, 2)} mm.`);
  }
  const ioWarnings = [unitlessCineNote, unitlessMaskNote, cineVol.transformNote, maskVol.transformNote].filter(Boolean);
  notes.push(...ioWarnings, ...res.warnings);

  reportProgress?.(1, "Complete");
  return {
    tables: {
      metrics: metricsTable,
      slices: slicesTable,
      sectors: sectorsTable,
      time_volume: timeVolumeTable,
    },
    images,
    plot: plots[0] ?? null,
    details: {
      unitScale,
      global: res.global,
      rv: res.rv,
      dynamics: {
        available: res.dynamics.available,
        reason: res.dynamics.reason,
        perReason: res.dynamics.perReason ?? null,
        pfrReason: res.dynamics.pfrReason ?? null,
        dtSeconds: res.dynamics.dtSeconds,
        timingSource: res.dynamics.timingSource,
        periodicWrapped: res.dynamics.periodicWrapped,
        perMlS: res.dynamics.perMlS,
        pfrMlS: res.dynamics.pfrMlS,
      },
      mechanics: res.mechanics,
      provenance: {
        ...res.provenance,
        assumedMillimetres: Boolean(unitlessCineNote || unitlessMaskNote),
      },
      warnings: [...ioWarnings, ...res.warnings],
      unitlessCineAssumedMm: Boolean(unitlessCineNote),
      unitlessMaskMatched: Boolean(unitlessMaskNote),
    },
    note: notes.join(" "),
  };
}
