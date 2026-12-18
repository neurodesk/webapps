// A synthetic clinical study for the browser tests: head-shaped phantoms as DICOM series whose
// headers carry invented identifiers in every place a scanner writes one. Nothing here is a real
// person. The phantom is coarse (64 slices of 64 x 64 at 3 mm) but head-shaped enough for the
// allineate fit to remove voxels, so a run exercises conversion, defacing and scrubbing together.
import { dicomFile, explicit, uint16 } from "../../../test-utils/dicom-fixture.mjs";

const SIZE = 64;
const VOXEL_MM = 3;
const MR_IMAGE_STORAGE = "1.2.840.10008.5.1.4.1.1.4";
const CT_IMAGE_STORAGE = "1.2.840.10008.5.1.4.1.1.2";
const XA_IMAGE_STORAGE = "1.2.840.10008.5.1.4.1.1.12.1";
const UID_ROOT = "1.2.826.0.1.3680043.10.543.77";

/** Two invented patients. `canaries` are the strings that must never leave the source files. */
export const PATIENTS = Object.freeze({
  first: Object.freeze({
    key: 1,
    name: "Quillfeather^Zenobia",
    id: "UR7731904",
    birthDate: "19630917",
    studyDate: "20210304",
    studyTime: "142233.120000",
    accession: "ACC5550142",
    institution: "Saint Larkspur Infirmary",
    station: "LARKSPURMR02",
    serial: "660173",
    referrer: "Thistlewood^Barnaby",
    operator: "Wrenfield^Odalys",
    address: "41 Gossamer Lane Dunmarrow",
    phone: "0491570156",
    comment: "Follow up for Zenobia after fall",
    researchId: "RES-101",
  }),
  second: Object.freeze({
    key: 2,
    name: "Marrowgate^Ignatius",
    id: "UR8842015",
    birthDate: "19710228",
    studyDate: "20220611",
    studyTime: "091455.870000",
    accession: "ACC6660253",
    institution: "Saint Larkspur Infirmary",
    station: "LARKSPURMR02",
    serial: "660173",
    referrer: "Pemberwick^Ottoline",
    operator: "Wrenfield^Odalys",
    address: "9 Tallowmere Court Eskwith",
    phone: "0491570187",
    comment: "Ignatius reports headaches",
    researchId: "RES-102",
  }),
});

const iso = date => `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`;
const uids = (patient, series) => ({
  study: `${UID_ROOT}.${patient.key}`,
  frame: `${UID_ROOT}.${patient.key}.9`,
  series: `${UID_ROOT}.${patient.key}.${series}`,
});

/**
 * Every source string an export must not hold, for one patient. Kept dates are not listed:
 * the clinical policy keeps the study date, and the tests assert its exact form instead.
 */
export function canaries(patient, seriesNumbers = [1]) {
  const [family, given, middle] = patient.name.split("^");
  const time = patient.studyTime.slice(0, 6);
  return [
    family, given, ...(middle ? [middle] : []), patient.id, patient.id.replace(/\D/g, ""),
    patient.birthDate, iso(patient.birthDate),
    time, `${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4)}`,
    patient.accession, "Larkspur", patient.station, patient.serial,
    ...patient.referrer.split("^"), ...patient.operator.split("^"),
    "Gossamer", "Tallowmere", "Dunmarrow", "Eskwith", patient.phone,
    "Follow up for", "reports headaches", "Brain MRI for",
    "PRIVATE NOTE", UID_ROOT,
    ...seriesNumbers.map(series => uids(patient, series).series),
  ];
}

function pixels(slice, { blank }) {
  const data = Buffer.alloc(SIZE * SIZE * 2);
  if (blank) return data;
  const centre = (SIZE - 1) / 2;
  const z = (slice - centre) * VOXEL_MM;
  for (let row = 0; row < SIZE; row++) {
    for (let column = 0; column < SIZE; column++) {
      // LPS: columns run right to left, rows anterior to posterior, slices upwards.
      const x = (column - centre) * VOXEL_MM;
      const y = (row - centre) * VOXEL_MM;
      const head = (x / 78) ** 2 + ((y - 5) / 95) ** 2 + ((z - 5) / 88) ** 2;
      const brain = (x / 66) ** 2 + ((y - 12) / 80) ** 2 + ((z - 18) / 62) ** 2;
      const nose = (x / 16) ** 2 + ((y + 92) / 22) ** 2 + ((z + 30) / 20) ** 2;
      let value = 0;
      if (head < 1 || nose < 1) value = 300;
      if (brain < 1) value = 700 + Math.round(120 * Math.sin(x / 9) * Math.cos(y / 11));
      if (brain < 0.25) value = 450;
      data.writeUInt16LE(value, 2 * (column + SIZE * row));
    }
  }
  return data;
}

/**
 * One series as Playwright file payloads. `contrast` is "T1" or "T2"; `blank` makes an image
 * with no signal, which no defacing method can change, so the pipeline refuses to save it.
 * File names carry the patient's name on purpose: a source name must never reach the page.
 */
export function phantomSeries(patient, { series = 1, contrast = "T1", blank = false } = {}) {
  const uid = uids(patient, series);
  const t2 = contrast === "T2";
  const description = t2 ? "t2_space_sag_iso" : "t1_mprage_sag_iso";
  const origin = -((SIZE - 1) / 2) * VOXEL_MM;
  const label = patient.name.replace("^", "_").toUpperCase();
  return Array.from({ length: SIZE }, (_, slice) => {
    const instance = `${uid.series}.${slice + 1}`;
    const buffer = dicomFile("1.2.840.10008.1.2.1", [
      explicit(0x08, 0x08, "CS", "ORIGINAL\\PRIMARY\\M\\ND"),
      explicit(0x08, 0x16, "UI", MR_IMAGE_STORAGE),
      explicit(0x08, 0x18, "UI", instance),
      explicit(0x08, 0x20, "DA", patient.studyDate),
      explicit(0x08, 0x21, "DA", patient.studyDate),
      explicit(0x08, 0x22, "DA", patient.studyDate),
      explicit(0x08, 0x30, "TM", patient.studyTime),
      explicit(0x08, 0x31, "TM", patient.studyTime),
      explicit(0x08, 0x32, "TM", patient.studyTime),
      explicit(0x08, 0x50, "SH", patient.accession),
      explicit(0x08, 0x60, "CS", "MR"),
      explicit(0x08, 0x70, "LO", "SIEMENS"),
      explicit(0x08, 0x80, "LO", patient.institution),
      explicit(0x08, 0x90, "PN", patient.referrer),
      explicit(0x08, 0x1010, "SH", patient.station),
      explicit(0x08, 0x1030, "LO", `Brain MRI for ${patient.name.split("^")[0]}`),
      explicit(0x08, 0x103e, "LO", description),
      explicit(0x08, 0x1070, "PN", patient.operator),
      explicit(0x08, 0x1090, "LO", "Prisma"),
      explicit(0x10, 0x10, "PN", patient.name),
      explicit(0x10, 0x20, "LO", patient.id),
      explicit(0x10, 0x30, "DA", patient.birthDate),
      explicit(0x10, 0x40, "CS", "F"),
      explicit(0x10, 0x1010, "AS", "057Y"),
      explicit(0x10, 0x1040, "LO", patient.address),
      explicit(0x10, 0x2154, "SH", patient.phone),
      explicit(0x10, 0x4000, "LT", patient.comment),
      explicit(0x18, 0x23, "CS", "3D"),
      explicit(0x18, 0x50, "DS", String(VOXEL_MM)),
      explicit(0x18, 0x80, "DS", t2 ? "3200" : "2300"),
      explicit(0x18, 0x81, "DS", t2 ? "408" : "2.98"),
      ...(t2 ? [] : [explicit(0x18, 0x82, "DS", "900")]),
      explicit(0x18, 0x1000, "LO", patient.serial),
      explicit(0x18, 0x1030, "LO", description),
      explicit(0x18, 0x1314, "DS", t2 ? "120" : "9"),
      explicit(0x20, 0x0d, "UI", uid.study),
      explicit(0x20, 0x0e, "UI", uid.series),
      explicit(0x20, 0x10, "SH", "1"),
      explicit(0x20, 0x11, "IS", series),
      explicit(0x20, 0x13, "IS", slice + 1),
      explicit(0x20, 0x32, "DS", `${origin}\\${origin}\\${origin + slice * VOXEL_MM}`),
      explicit(0x20, 0x37, "DS", "1\\0\\0\\0\\1\\0"),
      explicit(0x20, 0x52, "UI", uid.frame),
      explicit(0x20, 0x4000, "LT", patient.comment),
      explicit(0x28, 0x02, "US", uint16(1)),
      explicit(0x28, 0x04, "CS", "MONOCHROME2"),
      explicit(0x28, 0x10, "US", uint16(SIZE)),
      explicit(0x28, 0x11, "US", uint16(SIZE)),
      explicit(0x28, 0x30, "DS", `${VOXEL_MM}\\${VOXEL_MM}`),
      explicit(0x28, 0x100, "US", uint16(16)),
      explicit(0x28, 0x101, "US", uint16(16)),
      explicit(0x28, 0x102, "US", uint16(15)),
      explicit(0x28, 0x103, "US", uint16(0)),
      explicit(0x29, 0x10, "LO", "LARKSPUR PRIVATE"),
      explicit(0x29, 0x1010, "LO", `PRIVATE NOTE ${patient.id}`),
      explicit(0x7fe0, 0x10, "OW", pixels(slice, { blank })),
    ]);
    return { name: `${label}_${patient.id}_s${series}_${String(slice + 1).padStart(3, "0")}.dcm`, mimeType: "application/dicom", buffer };
  });
}

/** Synthetic volumetric head CT DICOM series with realistic CT tags. */
export function ctPhantomSeries(patient, { series = 1, sliceCount = 24 } = {}) {
  const uid = uids(patient, series);
  const origin = -((SIZE - 1) / 2) * VOXEL_MM;
  const label = patient.name.replaceAll("^", "_").toUpperCase();
  return Array.from({ length: sliceCount }, (_, slice) => {
    const instance = `${uid.series}.${slice + 1}`;
    const buffer = dicomFile("1.2.840.10008.1.2.1", [
      explicit(0x08, 0x08, "CS", "ORIGINAL\\PRIMARY\\AXIAL"),
      explicit(0x08, 0x16, "UI", CT_IMAGE_STORAGE),
      explicit(0x08, 0x18, "UI", instance),
      explicit(0x08, 0x20, "DA", patient.studyDate),
      explicit(0x08, 0x21, "DA", patient.studyDate),
      explicit(0x08, 0x22, "DA", patient.studyDate),
      explicit(0x08, 0x30, "TM", patient.studyTime),
      explicit(0x08, 0x50, "SH", patient.accession),
      explicit(0x08, 0x60, "CS", "CT"),
      explicit(0x08, 0x70, "LO", "SIEMENS"),
      explicit(0x08, 0x80, "LO", patient.institution),
      explicit(0x08, 0x1010, "SH", patient.station),
      explicit(0x08, 0x103e, "LO", "Head 5.0 Axial"),
      explicit(0x08, 0x1090, "LO", "SOMATOM Definition AS"),
      explicit(0x10, 0x10, "PN", patient.name),
      explicit(0x10, 0x20, "LO", patient.id),
      explicit(0x10, 0x30, "DA", patient.birthDate),
      explicit(0x18, 0x50, "DS", String(VOXEL_MM)),
      explicit(0x18, 0x60, "DS", "120"),
      explicit(0x18, 0x1000, "LO", patient.serial),
      explicit(0x18, 0x1110, "DS", "1085.6"),
      explicit(0x18, 0x1150, "IS", "1000"),
      explicit(0x18, 0x1151, "IS", "250"),
      explicit(0x18, 0x1210, "SH", "H31s"),
      explicit(0x20, 0x0d, "UI", uid.study),
      explicit(0x20, 0x0e, "UI", uid.series),
      explicit(0x20, 0x11, "IS", series),
      explicit(0x20, 0x13, "IS", slice + 1),
      explicit(0x20, 0x32, "DS", `${origin}\\${origin}\\${origin + slice * VOXEL_MM}`),
      explicit(0x20, 0x37, "DS", "1\\0\\0\\0\\1\\0"),
      explicit(0x20, 0x52, "UI", uid.frame),
      explicit(0x28, 0x02, "US", uint16(1)),
      explicit(0x28, 0x04, "CS", "MONOCHROME2"),
      explicit(0x28, 0x10, "US", uint16(SIZE)),
      explicit(0x28, 0x11, "US", uint16(SIZE)),
      explicit(0x28, 0x30, "DS", `${VOXEL_MM}\\${VOXEL_MM}`),
      explicit(0x28, 0x100, "US", uint16(16)),
      explicit(0x28, 0x101, "US", uint16(16)),
      explicit(0x28, 0x102, "US", uint16(15)),
      explicit(0x28, 0x103, "US", uint16(0)),
      explicit(0x28, 0x1052, "DS", "-1024"),
      explicit(0x28, 0x1053, "DS", "1"),
      explicit(0x7fe0, 0x10, "OW", pixels(slice, { blank: false })),
    ]);
    return { name: `${label}_CT_s${series}_${String(slice + 1).padStart(3, "0")}.dcm`, mimeType: "application/dicom", buffer };
  });
}

/** Synthetic X-ray angiography (XA) series, unsupported for NIfTI conversion. */
export function xaPhantomSeries(patient, { series = 2, frameCount = 4 } = {}) {
  const uid = uids(patient, series);
  const label = patient.name.replaceAll("^", "_").toUpperCase();
  return Array.from({ length: frameCount }, (_, slice) => {
    const instance = `${uid.series}.${slice + 1}`;
    const buffer = dicomFile("1.2.840.10008.1.2.1", [
      explicit(0x08, 0x08, "CS", "ORIGINAL\\PRIMARY\\SINGLE PLANE"),
      explicit(0x08, 0x16, "UI", XA_IMAGE_STORAGE),
      explicit(0x08, 0x18, "UI", instance),
      explicit(0x08, 0x20, "DA", patient.studyDate),
      explicit(0x08, 0x60, "CS", "XA"),
      explicit(0x08, 0x103e, "LO", "Carotid DSA"),
      explicit(0x10, 0x10, "PN", patient.name),
      explicit(0x10, 0x20, "LO", patient.id),
      explicit(0x10, 0x30, "DA", patient.birthDate),
      explicit(0x20, 0x0d, "UI", uid.study),
      explicit(0x20, 0x0e, "UI", uid.series),
      explicit(0x20, 0x11, "IS", series),
      explicit(0x20, 0x13, "IS", slice + 1),
      explicit(0x28, 0x02, "US", uint16(1)),
      explicit(0x28, 0x04, "CS", "MONOCHROME2"),
      explicit(0x28, 0x10, "US", uint16(16)),
      explicit(0x28, 0x11, "US", uint16(16)),
      explicit(0x28, 0x100, "US", uint16(16)),
      explicit(0x28, 0x101, "US", uint16(16)),
      explicit(0x28, 0x102, "US", uint16(15)),
      explicit(0x28, 0x103, "US", uint16(0)),
      explicit(0x7fe0, 0x10, "OW", Buffer.alloc(16 * 16 * 2)),
    ]);
    return { name: `${label}_XA_s${series}_${String(slice + 1).padStart(3, "0")}.dcm`, mimeType: "application/dicom", buffer };
  });
}

/** The four-column naming CSV for these patients; `overrides` replaces a patient's cells by key. */
export function clinicalCsv(patients, overrides = {}) {
  const rows = patients.map(patient => {
    const row = { name: patient.name, dob: iso(patient.birthDate), id: patient.id, researchId: patient.researchId, ...overrides[patient.key] };
    return [row.name, row.dob, row.id, row.researchId].join(",");
  });
  return {
    name: "names.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(["patient name,DOB,UR number,research ID", ...rows].join("\n") + "\n"),
  };
}

/** `showDirectoryPicker` over an in-memory tree, installed with `page.addInitScript`. */
export function installFakeDirectoryPicker() {
  const state = { files: {}, removed: [], picker: "abort", failRemove: false, holdWrite: 0, held: null, writes: 0 };
  window.__folder = state;
  const notFound = () => new DOMException("Not found", "NotFoundError");
  function directory(name, path) {
    const children = new Map();
    const handle = {
      kind: "directory",
      name,
      requestPermission: async () => "granted",
      async getDirectoryHandle(child, { create = false } = {}) {
        if (!children.has(child)) {
          if (!create) throw notFound();
          children.set(child, directory(child, `${path}${child}/`));
        }
        const found = children.get(child);
        if (found.kind !== "directory") throw new DOMException("Not a directory", "TypeMismatchError");
        return found;
      },
      async getFileHandle(child, { create = false } = {}) {
        if (!children.has(child)) {
          if (!create) throw notFound();
          children.set(child, { kind: "file", name: child, path: `${path}${child}` });
        }
        const file = children.get(child);
        return {
          kind: "file",
          name: child,
          getFile: async () => new File([state.files[file.path] ?? new Uint8Array()], child),
          createWritable: async () => {
            let bytes = null;
            return {
              write: async (data) => {
                state.writes++;
                // Hold one write open until the test releases it, to cancel at a known point.
                if (state.holdWrite === state.writes) await new Promise((resolve) => { state.held = resolve; });
                bytes = new Uint8Array(data);
              },
              close: async () => { state.files[file.path] = bytes; },
              abort: async () => {},
            };
          },
        };
      },
      async removeEntry(child, { recursive = false } = {}) {
        if (state.failRemove) throw new DOMException("Not allowed", "NoModificationAllowedError");
        if (!children.has(child)) throw notFound();
        const prefix = `${path}${child}${children.get(child).kind === "directory" ? "/" : ""}`;
        if (!recursive && children.get(child).kind === "directory" && Object.keys(state.files).some((key) => key.startsWith(prefix))) {
          throw new DOMException("Not empty", "InvalidModificationError");
        }
        for (const key of Object.keys(state.files)) if (key.startsWith(prefix)) delete state.files[key];
        children.delete(child);
        state.removed.push(`${path}${child}`);
      },
      async* entries() {
        yield* children.entries();
      },
    };
    return handle;
  }
  window.showDirectoryPicker = async () => {
    if (state.picker === "abort") throw new DOMException("The user aborted a request.", "AbortError");
    return directory("Shared exports", "");
  };
}
