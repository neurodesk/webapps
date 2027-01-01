/**
 * Lightweight pure-TypeScript DICOM Part-10 / raw header parser tailored for
 * PET metadata extraction (stops before PixelData 7FE0,0010, matching
 * `pydicom.dcmread(..., stop_before_pixels=True)`).
 *
 * Preserves top-level tag isolation for `pypet2bids` parity while also capturing
 * the first item of `RadiopharmaceuticalInformationSequence` (0054,0016) into
 * `radiopharmaceuticalInfo` so missing-field fallbacks can convert DICOM units cleanly.
 */

const LONG_VRS = new Set([
  "OB",
  "OD",
  "OF",
  "OL",
  "OV",
  "OW",
  "SQ",
  "SV",
  "UC",
  "UN",
  "UR",
  "UT",
  "UV",
]);

const IMPLICIT_LE_TS = "1.2.840.10008.1.2";
const EXPLICIT_BE_TS = "1.2.840.10008.1.2.2";

const TAG_NAMES: Record<string, string> = {
  "0002,0002": "MediaStorageSOPClassUID",
  "0002,0010": "TransferSyntaxUID",
  "0008,0016": "SOPClassUID",
  "0008,0020": "StudyDate",
  "0008,0022": "AcquisitionDate",
  "0008,002A": "AcquisitionDateTime",
  "0008,0030": "StudyTime",
  "0008,0031": "SeriesTime",
  "0008,0032": "AcquisitionTime",
  "0008,0060": "Modality",
  "0008,0070": "Manufacturer",
  "0008,0080": "InstitutionName",
  "0008,0081": "InstitutionAddress",
  "0008,1030": "StudyDescription",
  "0008,103E": "SeriesDescription",
  "0008,1040": "InstitutionalDepartmentName",
  "0008,1090": "ManufacturerModelName",
  "0008,0100": "CodeValue",
  "0008,0104": "CodeMeaning",
  "0008,0105": "MappingResource",
  "0008,0122": "MappingResourceName",
  "0010,0020": "PatientID",
  "0018,0015": "BodyPartExamined",
  "0018,0031": "Radiopharmaceutical",
  "0018,0034": "InterventionDrugName",
  "0018,0028": "InterventionDrugDose",
  "0018,1030": "ProtocolName",
  "0018,1071": "RadiopharmaceuticalVolume",
  "0018,1072": "RadiopharmaceuticalStartTime",
  "0018,1073": "RadiopharmaceuticalStopTime",
  "0018,1074": "RadionuclideTotalDose",
  "0018,1075": "RadionuclideHalfLife",
  "0018,1076": "RadionuclidePositronFraction",
  "0018,1077": "RadiopharmaceuticalSpecificActivity",
  "0018,1078": "RadiopharmaceuticalStartDateTime",
  "0018,1079": "RadiopharmaceuticalStopDateTime",
  "0018,1210": "ConvolutionKernel",
  "0018,1242": "ActualFrameDuration",
  "0020,000E": "SeriesInstanceUID",
  "0020,0011": "SeriesNumber",
  "0020,0013": "InstanceNumber",
  "0020,0100": "TemporalPositionIdentifier",
  "0028,0008": "NumberOfFrames",
  "0054,0016": "RadiopharmaceuticalInformationSequence",
  "0054,0300": "RadionuclideCodeSequence",
  "0054,1001": "Units",
  "0054,1100": "RandomsCorrectionMethod",
  "0054,1101": "AttenuationCorrectionMethod",
  "0054,1102": "DecayCorrection",
  "0054,1103": "ReconstructionMethod",
  "0054,1105": "ScatterCorrectionMethod",
  "0054,1300": "FrameReferenceTime",
  "0054,1321": "DecayFactor",
  "0054,1322": "DoseCalibrationFactor",
  "0054,1323": "ScatterFractionFactor",
};

const IMPLICIT_VRS: Record<string, string> = {
  "0008,0016": "UI",
  "0008,0020": "DA",
  "0008,0022": "DA",
  "0008,002A": "DT",
  "0008,0030": "TM",
  "0008,0031": "TM",
  "0008,0032": "TM",
  "0008,0060": "CS",
  "0008,0070": "LO",
  "0008,0080": "LO",
  "0008,0081": "ST",
  "0008,1030": "LO",
  "0008,103E": "LO",
  "0008,1040": "LO",
  "0008,1090": "LO",
  "0008,0100": "SH",
  "0008,0104": "LO",
  "0008,0105": "CS",
  "0008,0122": "LO",
  "0010,0020": "LO",
  "0018,0015": "CS",
  "0018,0031": "LO",
  "0018,0034": "LO",
  "0018,0028": "DS",
  "0018,1030": "LO",
  "0018,1071": "DS",
  "0018,1072": "TM",
  "0018,1073": "TM",
  "0018,1074": "DS",
  "0018,1075": "DS",
  "0018,1076": "DS",
  "0018,1077": "DS",
  "0018,1078": "DT",
  "0018,1079": "DT",
  "0018,1210": "SH",
  "0018,1242": "IS",
  "0020,000E": "UI",
  "0020,0011": "IS",
  "0020,0013": "IS",
  "0020,0100": "IS",
  "0028,0008": "IS",
  "0054,0016": "SQ",
  "0054,0300": "SQ",
  "0054,1001": "CS",
  "0054,1100": "CS",
  "0054,1101": "LO",
  "0054,1102": "CS",
  "0054,1103": "LO",
  "0054,1105": "LO",
  "0054,1300": "DS",
  "0054,1321": "DS",
  "0054,1322": "DS",
  "0054,1323": "DS",
};

const TEXT_DECODER = new TextDecoder("latin1");

function formatTag(group: number, elem: number): string {
  return `${group.toString(16).padStart(4, "0").toUpperCase()},${elem
    .toString(16)
    .padStart(4, "0")
    .toUpperCase()}`;
}

function decodeAsciiString(bytes: Uint8Array, start: number, len: number): string {
  let end = start + len;
  while (end > start && (bytes[end - 1] === 0 || bytes[end - 1] === 0x20)) {
    end -= 1;
  }
  return TEXT_DECODER.decode(bytes.subarray(start, end)).trim();
}

function decodeValue(
  bytes: Uint8Array,
  view: DataView,
  vr: string,
  start: number,
  len: number,
  littleEndian: boolean,
): string | number | number[] | string[] | null {
  if (len <= 0 || start + len > bytes.length) return null;
  switch (vr) {
    case "US":
      return len >= 2 ? view.getUint16(start, littleEndian) : null;
    case "SS":
      return len >= 2 ? view.getInt16(start, littleEndian) : null;
    case "UL":
      return len >= 4 ? view.getUint32(start, littleEndian) : null;
    case "SL":
      return len >= 4 ? view.getInt32(start, littleEndian) : null;
    case "FL":
      return len >= 4 ? view.getFloat32(start, littleEndian) : null;
    case "FD":
      return len >= 8 ? view.getFloat64(start, littleEndian) : null;
    case "DS": {
      const s = decodeAsciiString(bytes, start, len);
      if (!s) return null;
      if (s.includes("\\")) {
        const parts = s.split("\\").map((p) => Number(p.trim()));
        return parts.every(Number.isFinite) ? parts : s;
      }
      const n = Number(s);
      return Number.isFinite(n) ? n : s;
    }
    case "IS": {
      const s = decodeAsciiString(bytes, start, len);
      if (!s) return null;
      if (s.includes("\\")) {
        const parts = s.split("\\").map((p) => Number.parseInt(p.trim(), 10));
        return parts.every(Number.isFinite) ? parts : s;
      }
      const n = Number.parseInt(s, 10);
      return Number.isFinite(n) ? n : s;
    }
    default:
      return decodeAsciiString(bytes, start, len);
  }
}

export interface RadiopharmaceuticalInfo {
  Radiopharmaceutical?: string;
  RadionuclideTotalDose?: number; // DICOM Bq
  RadionuclideHalfLife?: number; // DICOM s
  RadionuclidePositronFraction?: number;
  RadiopharmaceuticalSpecificActivity?: number; // DICOM Bq/mol
  RadiopharmaceuticalVolume?: number; // DICOM mL
  RadiopharmaceuticalStartTime?: string; // DICOM TM
  RadiopharmaceuticalStopTime?: string; // DICOM TM
  RadiopharmaceuticalStartDateTime?: string; // DICOM DT
  RadiopharmaceuticalStopDateTime?: string; // DICOM DT
}

export interface DicomPetHeader {
  fileName: string;
  SOPClassUID?: string;
  MediaStorageSOPClassUID?: string;
  TransferSyntaxUID?: string;
  Modality?: string;
  SeriesInstanceUID?: string;
  SeriesNumber?: number;
  InstanceNumber?: number;
  StudyDate?: string;
  StudyTime?: string;
  SeriesTime?: string;
  AcquisitionDate?: string;
  AcquisitionTime?: string;
  AcquisitionDateTime?: string;
  Manufacturer?: string;
  ManufacturerModelName?: string;
  InstitutionName?: string;
  InstitutionAddress?: string;
  InstitutionalDepartmentName?: string;
  StudyDescription?: string;
  SeriesDescription?: string;
  ProtocolName?: string;
  PatientID?: string;
  BodyPartExamined?: string;
  Units?: string;
  DecayCorrection?: string;
  AttenuationCorrectionMethod?: string;
  ReconstructionMethod?: string;
  ScatterCorrectionMethod?: string;
  RandomsCorrectionMethod?: string;
  ConvolutionKernel?: string;
  ActualFrameDuration?: number;
  FrameReferenceTime?: number;
  TemporalPositionIdentifier?: number;
  DecayFactor?: number;
  DoseCalibrationFactor?: number;
  ScatterFractionFactor?: number;
  NumberOfFrames?: number;
  Radiopharmaceutical?: string;
  RadionuclideTotalDose?: number;
  RadionuclideHalfLife?: number;
  RadionuclidePositronFraction?: number;
  RadiopharmaceuticalSpecificActivity?: number;
  RadiopharmaceuticalVolume?: number;
  RadiopharmaceuticalStartTime?: string;
  RadiopharmaceuticalStopTime?: string;
  InterventionDrugName?: string;
  InterventionDrugDose?: number;
  RadionuclideCodeValue?: string;
  RadionuclideCodeMeaning?: string;
  MappingResource?: string;
  MappingResourceName?: string;
  radiopharmaceuticalInfo?: RadiopharmaceuticalInfo;
  [key: string]: unknown;
}

const RADIOPHARM_SEQ_FIELDS = new Set<keyof RadiopharmaceuticalInfo>([
  "Radiopharmaceutical",
  "RadionuclideTotalDose",
  "RadionuclideHalfLife",
  "RadionuclidePositronFraction",
  "RadiopharmaceuticalSpecificActivity",
  "RadiopharmaceuticalVolume",
  "RadiopharmaceuticalStartTime",
  "RadiopharmaceuticalStopTime",
  "RadiopharmaceuticalStartDateTime",
  "RadiopharmaceuticalStopDateTime",
]);

function isPlausibleExplicitVr(b0: number, b1: number): boolean {
  return b0 >= 0x41 && b0 <= 0x5a && b1 >= 0x41 && b1 <= 0x5a;
}

interface ParseContext {
  bytes: Uint8Array;
  view: DataView;
  explicitVr: boolean;
  littleEndian: boolean;
  out: DicomPetHeader;
  seqDepth: number;
  inRadiopharmSeq: boolean;
  inRadionuclideSeq: boolean;
}

function parseDataset(
  ctx: ParseContext,
  startPos: number,
  endPos: number,
  stopAtItemDelim: boolean,
): number {
  let pos = startPos;
  const { bytes, view, explicitVr, littleEndian } = ctx;

  while (pos + 8 <= endPos) {
    const group = view.getUint16(pos, littleEndian);
    const elem = view.getUint16(pos + 2, littleEndian);

    if (group === 0xfffe) {
      if (elem === 0xe00d) {
        pos += 8;
        if (stopAtItemDelim) return pos;
        continue;
      }
      if (elem === 0xe0dd) {
        return pos + 8;
      }
      if (elem === 0xe000) {
        const itemLen = view.getUint32(pos + 4, littleEndian);
        pos += 8;
        if (itemLen === 0xffffffff) {
          pos = parseDataset(ctx, pos, endPos, true);
        } else {
          const itemEnd = Math.min(endPos, pos + itemLen);
          parseDataset(ctx, pos, itemEnd, false);
          pos = itemEnd;
        }
        continue;
      }
      return pos;
    }

    if (group === 0x7fe0 && elem === 0x0010) {
      return endPos;
    }

    const tag = formatTag(group, elem);
    let vr: string;
    let len: number;
    let valStart: number;

    if (explicitVr && isPlausibleExplicitVr(bytes[pos + 4], bytes[pos + 5])) {
      vr = String.fromCharCode(bytes[pos + 4], bytes[pos + 5]);
      if (LONG_VRS.has(vr)) {
        if (pos + 12 > endPos) return endPos;
        len = view.getUint32(pos + 8, littleEndian);
        valStart = pos + 12;
      } else {
        len = view.getUint16(pos + 6, littleEndian);
        valStart = pos + 8;
      }
    } else {
      vr = IMPLICIT_VRS[tag] ?? "UN";
      len = view.getUint32(pos + 4, littleEndian);
      valStart = pos + 8;
    }

    const isSeq = vr === "SQ" || len === 0xffffffff;
    if (isSeq) {
      const enterRadiopharm = tag === "0054,0016" || ctx.inRadiopharmSeq;
      const enterRadioCode = tag === "0054,0300" || ctx.inRadionuclideSeq;
      const shouldParse =
        tag === "0054,0016" ||
        tag === "0054,0300" ||
        tag === "0054,0304" ||
        len === 0xffffffff;

      if (len === 0xffffffff) {
        const subCtx: ParseContext = {
          ...ctx,
          seqDepth: ctx.seqDepth + 1,
          inRadiopharmSeq: enterRadiopharm,
          inRadionuclideSeq: enterRadioCode,
        };
        pos = parseSequenceUndefined(subCtx, valStart, endPos);
      } else {
        const seqEnd = Math.min(endPos, valStart + len);
        if (shouldParse) {
          const subCtx: ParseContext = {
            ...ctx,
            seqDepth: ctx.seqDepth + 1,
            inRadiopharmSeq: enterRadiopharm,
            inRadionuclideSeq: enterRadioCode,
          };
          parseDataset(subCtx, valStart, seqEnd, false);
        }
        pos = seqEnd;
      }
      continue;
    }

    if (valStart + len > endPos) return endPos;

    const fieldName = TAG_NAMES[tag];
    if (fieldName) {
      const value = decodeValue(bytes, view, vr, valStart, len, littleEndian);
      if (value !== null && value !== "") {
        if (ctx.inRadionuclideSeq && fieldName === "CodeValue") {
          ctx.out.RadionuclideCodeValue ??= String(value);
        } else if (ctx.inRadionuclideSeq && fieldName === "CodeMeaning") {
          ctx.out.RadionuclideCodeMeaning ??= String(value);
        } else if (
          ctx.inRadiopharmSeq &&
          !ctx.inRadionuclideSeq &&
          RADIOPHARM_SEQ_FIELDS.has(fieldName as keyof RadiopharmaceuticalInfo)
        ) {
          ctx.out.radiopharmaceuticalInfo ??= {};
          const key = fieldName as keyof RadiopharmaceuticalInfo;
          if (ctx.out.radiopharmaceuticalInfo[key] === undefined) {
            (ctx.out.radiopharmaceuticalInfo as Record<string, unknown>)[key] = value;
          }
        } else if (ctx.seqDepth === 0 && ctx.out[fieldName] === undefined) {
          ctx.out[fieldName] = value;
        }
      }
    }

    pos = valStart + len;
  }

  return pos;
}

function parseSequenceUndefined(
  ctx: ParseContext,
  startPos: number,
  endPos: number,
): number {
  let pos = startPos;
  const { view, littleEndian } = ctx;
  while (pos + 8 <= endPos) {
    const group = view.getUint16(pos, littleEndian);
    const elem = view.getUint16(pos + 2, littleEndian);
    if (group === 0xfffe && elem === 0xe0dd) {
      return pos + 8;
    }
    if (group === 0xfffe && elem === 0xe000) {
      const itemLen = view.getUint32(pos + 4, littleEndian);
      pos += 8;
      if (itemLen === 0xffffffff) {
        pos = parseDataset(ctx, pos, endPos, true);
      } else {
        const itemEnd = Math.min(endPos, pos + itemLen);
        parseDataset(ctx, pos, itemEnd, false);
        pos = itemEnd;
      }
    } else {
      return pos;
    }
  }
  return pos;
}

/**
 * Parse a single DICOM file's header (stopping before pixel data).
 * Returns `null` if the bytes do not look like a DICOM object.
 */
export function parseDicomHeader(
  bytes: Uint8Array,
  fileName = "",
): DicomPetHeader | null {
  if (bytes.length < 16) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const hasPreamble =
    bytes.length >= 136 &&
    bytes[128] === 0x44 &&
    bytes[129] === 0x49 &&
    bytes[130] === 0x43 &&
    bytes[131] === 0x4d;

  let pos = hasPreamble ? 132 : 0;
  let transferSyntax = "";
  let metaEnd = -1;
  const out: DicomPetHeader = { fileName };

  while (pos + 8 <= bytes.length) {
    const group = view.getUint16(pos, true);
    if (group !== 0x0002) break;
    const elem = view.getUint16(pos + 2, true);
    if (!isPlausibleExplicitVr(bytes[pos + 4], bytes[pos + 5])) break;
    const vr = String.fromCharCode(bytes[pos + 4], bytes[pos + 5]);
    let len: number;
    let valStart: number;
    if (LONG_VRS.has(vr)) {
      if (pos + 12 > bytes.length) break;
      len = view.getUint32(pos + 8, true);
      valStart = pos + 12;
    } else {
      len = view.getUint16(pos + 6, true);
      valStart = pos + 8;
    }
    if (len === 0xffffffff || valStart + len > bytes.length) break;
    if (elem === 0x0000 && len === 4) {
      metaEnd = valStart + len + view.getUint32(valStart, true);
    } else if (elem === 0x0002) {
      out.MediaStorageSOPClassUID = decodeAsciiString(bytes, valStart, len);
    } else if (elem === 0x0010) {
      transferSyntax = decodeAsciiString(bytes, valStart, len);
      out.TransferSyntaxUID = transferSyntax;
    }
    pos = valStart + len;
  }

  if (metaEnd >= pos && metaEnd <= bytes.length) {
    pos = metaEnd;
  }

  if (!hasPreamble && pos === 0) {
    const g0 = view.getUint16(0, true);
    if (g0 !== 0x0008 && g0 !== 0x0002) return null;
  }

  let explicitVr = transferSyntax !== IMPLICIT_LE_TS;
  const littleEndian = transferSyntax !== EXPLICIT_BE_TS;

  if (!transferSyntax && pos + 8 <= bytes.length) {
    explicitVr = isPlausibleExplicitVr(bytes[pos + 4], bytes[pos + 5]);
  }

  parseDataset(
    {
      bytes,
      view,
      explicitVr,
      littleEndian,
      out,
      seqDepth: 0,
      inRadiopharmSeq: false,
      inRadionuclideSeq: false,
    },
    pos,
    bytes.length,
    false,
  );

  if (!out.SOPClassUID && !out.MediaStorageSOPClassUID) {
    return null;
  }
  return out;
}

export interface DicomFrameGroup {
  seriesUid: string;
  frameKeyKind: string;
  frameKey: string;
  headers: DicomPetHeader[];
}

function frameIdentity(h: DicomPetHeader): [string, string] {
  if (h.TemporalPositionIdentifier !== undefined) {
    return ["TemporalPositionIdentifier", String(h.TemporalPositionIdentifier).trim()];
  }
  if (h.FrameReferenceTime !== undefined) {
    return ["FrameReferenceTime", String(h.FrameReferenceTime).trim()];
  }
  if (h.AcquisitionDateTime) {
    return ["AcquisitionDateTime", String(h.AcquisitionDateTime).trim()];
  }
  if (h.AcquisitionDate || h.AcquisitionTime) {
    return [
      "AcquisitionDate+AcquisitionTime",
      `${h.AcquisitionDate ?? ""}T${h.AcquisitionTime ?? ""}`,
    ];
  }
  return ["UnidentifiedFrame", "1"];
}

const FRAME_KIND_RANK: Record<string, number> = {
  TemporalPositionIdentifier: 0,
  FrameReferenceTime: 1,
  AcquisitionDateTime: 2,
  "AcquisitionDate+AcquisitionTime": 3,
  UnidentifiedFrame: 4,
};

export function groupDicomHeadersByFrame(
  headers: readonly DicomPetHeader[],
): DicomFrameGroup[] {
  const map = new Map<string, DicomFrameGroup>();
  for (const header of headers) {
    const seriesUid = header.SeriesInstanceUID || "missing-series-uid";
    const [frameKeyKind, frameKey] = frameIdentity(header);
    const key = `${seriesUid}\0${frameKeyKind}\0${frameKey}`;
    let group = map.get(key);
    if (!group) {
      group = { seriesUid, frameKeyKind, frameKey, headers: [] };
      map.set(key, group);
    }
    group.headers.push(header);
  }

  return [...map.values()].sort((a, b) => {
    if (a.seriesUid !== b.seriesUid) return a.seriesUid < b.seriesUid ? -1 : 1;
    const ra = FRAME_KIND_RANK[a.frameKeyKind] ?? 5;
    const rb = FRAME_KIND_RANK[b.frameKeyKind] ?? 5;
    if (ra !== rb) return ra - rb;
    if (
      a.frameKeyKind === "TemporalPositionIdentifier" ||
      a.frameKeyKind === "FrameReferenceTime"
    ) {
      const na = Number(a.frameKey);
      const nb = Number(b.frameKey);
      if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
    }
    return a.frameKey < b.frameKey ? -1 : a.frameKey > b.frameKey ? 1 : 0;
  });
}

export function dicomDateTimeToDcm2niixTime(
  date?: string,
  time?: string,
): string {
  if (!date || !time) return "";
  const parsedTime = String(Math.round(Number(time))).padStart(6, "0");
  return `${date}${parsedTime}`;
}

/**
 * Format DICOM TM (`HHMMSS[.frac]`), DT (`YYYYMMDDHHMMSS[.frac]`), or ISO time (`HH:MM:SS`)
 * as `HH:MM:SS`.
 */
export function formatDicomTimeHms(raw?: string | number | null): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const iso = /^(\d{2}):(\d{2}):(\d{2})/.exec(s);
  if (iso) return `${iso[1]}:${iso[2]}:${iso[3]}`;
  // DICOM DT: YYYYMMDDHHMMSS...
  const dt = /^\d{8}(\d{2})(\d{2})(\d{2})/.exec(s);
  if (dt) return `${dt[1]}:${dt[2]}:${dt[3]}`;
  const digits = /^(\d{2})(\d{2})(\d{2})/.exec(s.replace(/\.\d+$/, "").padStart(6, "0"));
  if (digits) return `${digits[1]}:${digits[2]}:${digits[3]}`;
  return null;
}

/** Standard IEEE 802.3 unsigned CRC-32 (matches dcm2niix's fallback SeriesNumber from SeriesInstanceUID). */
export function crc32Unsigned(input: string): number {
  let c = 0xffffffff;
  for (let i = 0; i < input.length; i += 1) {
    c ^= input.charCodeAt(i) & 0xff;
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}
