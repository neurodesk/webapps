/**
 * PET DICOM → PET-BIDS sidecar enrichment pipeline.
 *
 * Ports `Dcm2niix4PET.run_dcm2niix()` and `update_json_with_dicom_value()`
 * from `pypet2bids` 1.6.0 on top of `@neurodesk/runtime-support`'s `dcm2niix` output.
 */

import type { DicomPetHeader } from "./dicom-header.ts";
import {
  crc32Unsigned,
  formatDicomTimeHms,
  groupDicomHeadersByFrame,
} from "./dicom-header.ts";
import {
  DICOM2BIDS_PAIRS,
  PYPET2BIDS_REFERENCE_VERSION,
  checkMetaRadioInputs,
  checkPetBidsSidecar,
  getReconMethod,
  parseClockTimeSeconds,
  resolveRadionuclideFromCode,
  scrubPetExportMetadata,
  type SidecarValidationReport,
} from "./pet-metadata.ts";

export interface EnrichDicomPetOptions {
  /** User-supplied or metadata-spreadsheet BIDS overrides (highest precedence). */
  overrides?: Record<string, unknown>;
  /** Frame count from the converted NIfTI volume (for per-frame recovery checks). */
  niftiFrames?: number;
  /** Optional privacy mode: scrub institution, station, serial, free-text, and dates. */
  omitIdentifiers?: boolean;
  /** Optional explicit SeriesInstanceUID to bind headers strictly to one PET series. */
  seriesInstanceUid?: string;
}

export interface EnrichDicomPetResult {
  sidecar: Record<string, unknown>;
  validation: SidecarValidationReport;
  warnings: string[];
}

function isMissingOrEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

function signedClockDiffSeconds(targetHms: string, originHms: string): number | null {
  const t = parseClockTimeSeconds(targetHms);
  const o = parseClockTimeSeconds(originHms);
  if (t === null || o === null) return null;
  let diff = t - o;
  // Shortest signed wrap across midnight
  if (diff > 43200) diff -= 86400;
  if (diff < -43200) diff += 86400;
  return diff;
}

function selectSeriesHeaders(
  sidecar: Record<string, unknown>,
  dicomHeaders: readonly DicomPetHeader[],
  explicitUid?: string,
): DicomPetHeader[] {
  if (dicomHeaders.length === 0) return [];
  const targetUid =
    explicitUid ||
    (typeof sidecar.SeriesInstanceUID === "string" ? sidecar.SeriesInstanceUID : undefined);
  if (targetUid) {
    const byUid = dicomHeaders.filter((h) => h.SeriesInstanceUID === targetUid);
    if (byUid.length > 0) return byUid;
  }
  const seriesNum = sidecar.SeriesNumber;
  if (seriesNum !== undefined && seriesNum !== null) {
    const byNum = dicomHeaders.filter(
      (h) =>
        h.SeriesNumber === Number(seriesNum) ||
        (h.SeriesNumber === undefined &&
          h.SeriesInstanceUID &&
          crc32Unsigned(h.SeriesInstanceUID) === Number(seriesNum)),
    );
    if (byNum.length > 0) return byNum;
  }
  const petHeaders = dicomHeaders.filter((h) => !h.Modality || h.Modality === "PT");
  const distinctUids = new Set(
    petHeaders.map((h) => h.SeriesInstanceUID).filter((u): u is string => Boolean(u)),
  );
  if (distinctUids.size === 1) return petHeaders;
  if (distinctUids.size > 1 && typeof sidecar.SeriesDescription === "string") {
    const byDesc = petHeaders.filter((h) => h.SeriesDescription === sidecar.SeriesDescription);
    if (byDesc.length > 0) return byDesc;
  }
  return petHeaders.length > 0 ? petHeaders : [...dicomHeaders];
}

/**
 * Enrich a `dcm2niix` PET JSON sidecar with DICOM header fields, per-frame
 * decay/scatter recovery, convolution kernel & reconstruction method parsing,
 * radiotracer unit inference, and user overrides.
 */
export function enrichDcm2niixPetSidecar(
  rawSidecar: Record<string, unknown>,
  dicomHeaders: readonly DicomPetHeader[],
  options: EnrichDicomPetOptions = {},
): EnrichDicomPetResult {
  const sidecar: Record<string, unknown> = structuredClone(rawSidecar);
  const warnings: string[] = [];
  const overrides = cleanOverrides(options.overrides ?? {});

  const seriesHeaders = selectSeriesHeaders(sidecar, dicomHeaders, options.seriesInstanceUid);
  const representative = seriesHeaders[0];

  // 1. Units: Unit -> Units, fallback to DICOM Units
  if (isMissingOrEmpty(sidecar.Units)) {
    if (!isMissingOrEmpty(sidecar.Unit)) {
      sidecar.Units = sidecar.Unit;
      delete sidecar.Unit;
    } else if (representative?.Units) {
      sidecar.Units = representative.Units;
    }
  }

  // 1b. Restore SeriesNumber when 32-bit WASM dcm2niix omits an unsigned >2^31-1 value:
  // native 64-bit dcm2niix uses tag (0020,0011) if present, else CRC32(SeriesInstanceUID).
  if (sidecar.SeriesNumber === undefined && representative) {
    if (representative.SeriesNumber !== undefined) {
      sidecar.SeriesNumber = representative.SeriesNumber;
    } else if (representative.SeriesInstanceUID) {
      sidecar.SeriesNumber = crc32Unsigned(representative.SeriesInstanceUID);
    }
  }

  // 2. TimeZero from SeriesTime (always resolve original SeriesTime AND effective TimeZero
  //    before fallback offset calculation so overrides.TimeZero shifts ScanStart, FrameTimesStart,
  //    and InjectionStart/End consistently).
  const origTz =
    formatDicomTimeHms(sidecar.SeriesTime as string | undefined) ??
    formatDicomTimeHms(representative?.SeriesTime);
  const overrideTz =
    typeof overrides.TimeZero === "string" && overrides.TimeZero.trim()
      ? overrides.TimeZero.trim()
      : null;

  if (isMissingOrEmpty(sidecar.TimeZero) && !overrideTz && origTz) {
    sidecar.TimeZero = origTz;
    delete sidecar.AcquisitionTime;
    if (sidecar.ScanStart === undefined || sidecar.ScanStart === null) {
      sidecar.ScanStart = 0;
    }
  }

  const effectiveTz =
    overrideTz ??
    (typeof sidecar.TimeZero === "string" && sidecar.TimeZero.trim()
      ? sidecar.TimeZero.trim()
      : origTz);

  // If TimeZero is overridden relative to the scan's original SeriesTime, shift relative
  // timing fields (ScanStart, FrameTimesStart) unless explicitly overridden.
  const timeZeroDelta =
    overrideTz && origTz ? signedClockDiffSeconds(origTz, overrideTz) : null;
  if (timeZeroDelta !== null && timeZeroDelta !== 0) {
    delete sidecar.AcquisitionTime;
    if (!("ScanStart" in overrides)) {
      const baseScanStart =
        typeof sidecar.ScanStart === "number" && Number.isFinite(sidecar.ScanStart)
          ? sidecar.ScanStart
          : 0;
      sidecar.ScanStart = Math.round((baseScanStart + timeZeroDelta) * 1e6) / 1e6;
    }
    if (!("FrameTimesStart" in overrides) && Array.isArray(sidecar.FrameTimesStart)) {
      sidecar.FrameTimesStart = (sidecar.FrameTimesStart as unknown[]).map((v) =>
        typeof v === "number" && Number.isFinite(v)
          ? Math.round((v + timeZeroDelta) * 1e6) / 1e6
          : v,
      );
    }
  }

  // 3. Fill missing fields from DICOM header via dicom2bids map with unit-safe conversion
  if (representative) {
    const regexCases = new Set(["ReconstructionMethod", "ConvolutionKernel"]);
    const rp = representative.radiopharmaceuticalInfo;
    const tzStr = effectiveTz;

    for (const [bidsKey, dicomKey] of DICOM2BIDS_PAIRS) {
      if (!isMissingOrEmpty(sidecar[bidsKey]) || bidsKey in overrides) continue;
      // Top-level DICOM tag first (matching pydicom getattr), with explicit unit conversion
      const dicomVal = representative[dicomKey];
      if (dicomVal === undefined || dicomVal === null || dicomVal === "" || dicomVal === 0) {
        continue;
      }
      if (regexCases.has(dicomKey)) {
        if (dicomKey === "ReconstructionMethod") {
          delete sidecar.ReconstructionMethod;
          if (representative.ReconstructionMethod) {
            const parsed = getReconMethod(representative.ReconstructionMethod);
            Object.assign(sidecar, parsed);
          }
        }
      } else if (bidsKey === "InjectedRadioactivity" && typeof dicomVal === "number") {
        // DICOM RadionuclideTotalDose (0018,1074) is in Bq -> BIDS default MBq
        sidecar.InjectedRadioactivity = dicomVal / 1e6;
        if (isMissingOrEmpty(sidecar.InjectedRadioactivityUnits)) {
          sidecar.InjectedRadioactivityUnits = "MBq";
        }
      } else if (bidsKey === "FrameDuration" && typeof dicomVal === "number") {
        // DICOM ActualFrameDuration (0018,1242) is in ms -> BIDS seconds
        sidecar.FrameDuration = [dicomVal / 1000];
      } else if (bidsKey === "InjectionStart" || bidsKey === "InjectionEnd") {
        if (typeof dicomVal === "string" && tzStr) {
          const hms = formatDicomTimeHms(dicomVal);
          const offset = hms ? signedClockDiffSeconds(hms, tzStr) : null;
          if (offset !== null) {
            sidecar[bidsKey] = offset;
          }
        } else if (typeof dicomVal === "number" && Number.isFinite(dicomVal)) {
          sidecar[bidsKey] = dicomVal;
        }
      } else {
        sidecar[bidsKey] = dicomVal;
      }
    }

    // Nested RadiopharmaceuticalInformationSequence fallback ONLY when dcm2niix did not extract it
    if (rp) {
      if (isMissingOrEmpty(sidecar.TracerName) && !("TracerName" in overrides) && rp.Radiopharmaceutical) {
        sidecar.TracerName = rp.Radiopharmaceutical;
      }
      if (
        isMissingOrEmpty(sidecar.InjectedRadioactivity) &&
        !("InjectedRadioactivity" in overrides) &&
        typeof rp.RadionuclideTotalDose === "number" &&
        rp.RadionuclideTotalDose > 0
      ) {
        sidecar.InjectedRadioactivity = rp.RadionuclideTotalDose / 1e6;
        if (isMissingOrEmpty(sidecar.InjectedRadioactivityUnits)) {
          sidecar.InjectedRadioactivityUnits = "MBq";
        }
      }
      if (
        isMissingOrEmpty(sidecar.RadionuclideHalfLife) &&
        typeof rp.RadionuclideHalfLife === "number" &&
        rp.RadionuclideHalfLife > 0
      ) {
        sidecar.RadionuclideHalfLife = rp.RadionuclideHalfLife;
      }
      if (
        isMissingOrEmpty(sidecar.RadionuclidePositronFraction) &&
        typeof rp.RadionuclidePositronFraction === "number" &&
        rp.RadionuclidePositronFraction > 0
      ) {
        sidecar.RadionuclidePositronFraction = rp.RadionuclidePositronFraction;
      }
      // When the user explicitly overrides TimeZero, derive InjectionStart/InjectionEnd
      // relative to the overridden TimeZero from nested RadiopharmaceuticalInformationSequence
      // (without disturbing default pypet2bids 1.6.0 parity when TimeZero is not overridden).
      if (overrideTz) {
        if (
          isMissingOrEmpty(sidecar.InjectionStart) &&
          !("InjectionStart" in overrides) &&
          typeof rp.RadiopharmaceuticalStartTime === "string" &&
          rp.RadiopharmaceuticalStartTime
        ) {
          const hms = formatDicomTimeHms(rp.RadiopharmaceuticalStartTime);
          const offset = hms ? signedClockDiffSeconds(hms, overrideTz) : null;
          if (offset !== null) {
            sidecar.InjectionStart = offset;
          }
        }
        if (
          isMissingOrEmpty(sidecar.InjectionEnd) &&
          !("InjectionEnd" in overrides) &&
          typeof rp.RadiopharmaceuticalStopTime === "string" &&
          rp.RadiopharmaceuticalStopTime
        ) {
          const hms = formatDicomTimeHms(rp.RadiopharmaceuticalStopTime);
          const offset = hms ? signedClockDiffSeconds(hms, overrideTz) : null;
          if (offset !== null) {
            sidecar.InjectionEnd = offset;
          }
        }
      }
    }
  }

  if (isMissingOrEmpty(sidecar.ScanStart) && !("ScanStart" in overrides)) {
    sidecar.ScanStart = 0;
  }
  if (isMissingOrEmpty(sidecar.InjectionStart) && !("InjectionStart" in overrides)) {
    sidecar.InjectionStart = 0;
  }

  // 4. Normalize BQML -> Bq/mL
  if (sidecar.Units === "BQML") {
    sidecar.Units = "Bq/mL";
  }

  // 5. TracerRadionuclide from DICOM RadionuclideCodeSequence
  if (representative && isMissingOrEmpty(sidecar.TracerRadionuclide)) {
    const nuclide = resolveRadionuclideFromCode(
      representative.RadionuclideCodeValue,
      representative.RadionuclideCodeMeaning,
    );
    if (nuclide) {
      sidecar.TracerRadionuclide = nuclide;
    }
  }

  // 6. Remove ScanDate (BIDS PET forbids raw dates in default anonymized output)
  delete sidecar.ScanDate;

  // 7. Per-frame DecayCorrectionFactor and ScatterFraction recovery across DICOM frames
  const frameTimes = sidecar.FrameTimesStart;
  const numFrames = Array.isArray(frameTimes)
    ? frameTimes.length
    : options.niftiFrames ?? 1;

  if (seriesHeaders.length > 0) {
    const groupedFrames = groupDicomHeadersByFrame(seriesHeaders);
    const frameRepresentatives = groupedFrames.map((g) => g.headers[0]);

    for (const [jsonField, dicomField] of [
      ["DecayCorrectionFactor", "DecayFactor"],
      ["ScatterFraction", "ScatterFractionFactor"],
    ] as const) {
      const existing = sidecar[jsonField];
      if (Array.isArray(existing) && existing.length === numFrames) continue;
      const values = frameRepresentatives
        .map((h) => h[dicomField])
        .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
      if (values.length === numFrames) {
        sidecar[jsonField] = values;
      }
    }
  }

  // 8. Apply user overrides (first pass, before array normalization & ConvolutionKernel)
  Object.assign(sidecar, overrides);

  // 9. Ensure FrameDuration, FrameTimesStart, ReconFilterSize are arrays where appropriate
  for (const arrayField of ["FrameDuration", "FrameTimesStart", "ReconFilterSize"] as const) {
    const val = sidecar[arrayField];
    if (val && !Array.isArray(val)) {
      sidecar[arrayField] = [val];
    }
  }

  // 10. Parse ConvolutionKernel into ReconFilterSize + ReconFilterType
  const convKernel = sidecar.ConvolutionKernel;
  if (convKernel) {
    delete sidecar.ConvolutionKernel;
  }
  if (
    !(sidecar.ReconFilterType && sidecar.ReconFilterSize) &&
    typeof convKernel === "string" &&
    convKernel.trim() !== ""
  ) {
    let filterSizeStr = "";
    const numMatch = /\d+\.\d+/.exec(convKernel);
    if (numMatch) {
      const exactMatch = /\d+\.\d*/.exec(convKernel);
      if (exactMatch) {
        const parsed = Number.parseFloat(exactMatch[0]);
        if (Number.isFinite(parsed)) {
          sidecar.ReconFilterSize = parsed;
          filterSizeStr = Number.isInteger(parsed) ? `${parsed}.0` : String(parsed);
        }
      }
    }
    const filterType = convKernel
      .replace(filterSizeStr, "")
      .replace(/[^a-zA-Z0-9]/g, " ")
      .replace(/ +/g, " ");
    sidecar.ReconFilterType = filterType;
  }

  if (overrides.ReconFilterSize !== undefined) {
    sidecar.ReconFilterSize = overrides.ReconFilterSize;
  }
  if (overrides.ReconFilterType !== undefined) {
    sidecar.ReconFilterType = overrides.ReconFilterType;
  }

  // 11. Tag ConversionSoftware & ConversionSoftwareVersion matching pypet2bids
  const prevSw = sidecar.ConversionSoftware;
  const prevVer = sidecar.ConversionSoftwareVersion;
  sidecar.ConversionSoftware = Array.isArray(prevSw)
    ? prevSw.includes("pypet2bids")
      ? prevSw
      : [...prevSw, "pypet2bids"]
    : [prevSw ?? "dcm2niix", "pypet2bids"];
  sidecar.ConversionSoftwareVersion = Array.isArray(prevVer)
    ? prevVer.length >= (sidecar.ConversionSoftware as unknown[]).length
      ? prevVer
      : [...prevVer, PYPET2BIDS_REFERENCE_VERSION]
    : [prevVer ?? "unknown", PYPET2BIDS_REFERENCE_VERSION];

  // 12. Re-apply user overrides with highest precedence, then infer radiotracer quantities
  Object.assign(sidecar, overrides);
  const radioResult = checkMetaRadioInputs(sidecar);
  Object.assign(sidecar, radioResult.updates);
  warnings.push(...radioResult.warnings);
  delete sidecar.MolecularWeight;
  delete sidecar.MolecularWeightUnits;

  // 13. Lowercase ModeOfAdministration
  if (typeof sidecar.ModeOfAdministration === "string" && sidecar.ModeOfAdministration) {
    sidecar.ModeOfAdministration = sidecar.ModeOfAdministration.toLowerCase();
  }

  // 14. Optional final identifier scrub (applied after all overrides)
  if (options.omitIdentifiers) {
    scrubPetExportMetadata(sidecar, "dicom");
  }

  const validation = checkPetBidsSidecar(sidecar, options.niftiFrames);
  return { sidecar, validation, warnings };
}

function cleanOverrides(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null || v === "") continue;
    out[k] = v;
  }
  return out;
}
