// DOM-independent app configuration, parameter validation, and default contact presets.
// Kept pure so it can be unit-tested under Node without a browser.
import {
  DENTAL_DISCLAIMER,
  SUPPORTED_NOTATIONS,
  formatTooth,
  generateBitewingPhantom,
  isValidFdi,
  listPermanentFdi,
} from "@neurodesk/dental-core";
import automation from "../automation.json" with { type: "json" };
import packageJson from "../package.json" with { type: "json" };

export const APP = Object.freeze({
  id: "bitewing-overlap",
  title: automation.title,
  version: packageJson.version,
});

export const DISCLAIMER = DENTAL_DISCLAIMER;

export const AXIS_MODES = Object.freeze(["local", "horizontal"]);
export const CALIBRATION_MODES = Object.freeze(["auto", "ruler", "none"]);

export const DEFAULTS = Object.freeze({
  notation: "fdi",
  axisMode: "local",
  calibrationMode: "auto",
  pixelsPerMm: 0,
  knownMm: 10,
  bandHalfPx: 12,
  contactsJson: "",
});

const CONTACT_ALLOWED_KEYS = new Set([
  "id",
  "toothA",
  "toothB",
  "arch",
  "aLeft",
  "aRight",
  "bLeft",
  "bRight",
]);
const CONTACT_POINT_KEYS = ["aLeft", "aRight", "bLeft", "bRight"];
const CONTACT_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;
const MAX_CONTACTS = 32;

function parseContactPoint(value, label, { width = null, height = null } = {}) {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new SettingsError(
      "contactsJson",
      `${label} must be a 2-element [x, y] pixel coordinate array.`,
    );
  }
  const [x, y] = value;
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw new SettingsError(
      "contactsJson",
      `${label} coordinates must be finite numbers.`,
    );
  }
  if (x < 0 || y < 0) {
    throw new SettingsError(
      "contactsJson",
      `${label} coordinates must be non-negative pixel values.`,
    );
  }
  if (Number.isFinite(width) && width > 0 && x > width) {
    throw new SettingsError(
      "contactsJson",
      `${label} x coordinate (${x}) exceeds image width (${width}).`,
    );
  }
  if (Number.isFinite(height) && height > 0 && y > height) {
    throw new SettingsError(
      "contactsJson",
      `${label} y coordinate (${y}) exceeds image height (${height}).`,
    );
  }
  return Object.freeze({ x, y });
}

export function parseContactsJson(raw, { width = null, height = null } = {}) {
  if (typeof raw !== "string") {
    throw new SettingsError("contactsJson", "contactsJson must be a JSON string.");
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new SettingsError(
      "contactsJson",
      `contactsJson is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_CONTACTS) {
    throw new SettingsError(
      "contactsJson",
      `contactsJson must be a JSON array of 1 to ${MAX_CONTACTS} contact pair objects.`,
    );
  }

  const seenIds = new Set();
  const normalized = parsed.map((entry, index) => {
    const prefix = `contactsJson[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new SettingsError("contactsJson", `${prefix} must be a plain object.`);
    }
    for (const key of Object.keys(entry)) {
      if (!CONTACT_ALLOWED_KEYS.has(key)) {
        throw new SettingsError("contactsJson", `${prefix} contains unsupported property "${key}".`);
      }
    }
    if (typeof entry.id !== "string" || !CONTACT_ID_RE.test(entry.id)) {
      throw new SettingsError(
        "contactsJson",
        `${prefix}.id must be a 1–32 character alphanumeric/dash/underscore string.`,
      );
    }
    if (seenIds.has(entry.id)) {
      throw new SettingsError("contactsJson", `${prefix}.id "${entry.id}" is duplicated.`);
    }
    seenIds.add(entry.id);

    if (!Number.isInteger(entry.toothA) || !isValidFdi(entry.toothA)) {
      throw new SettingsError(
        "contactsJson",
        `${prefix}.toothA must be a valid permanent ISO 3950 FDI integer.`,
      );
    }
    if (!Number.isInteger(entry.toothB) || !isValidFdi(entry.toothB)) {
      throw new SettingsError(
        "contactsJson",
        `${prefix}.toothB must be a valid permanent ISO 3950 FDI integer.`,
      );
    }
    if (entry.toothA === entry.toothB) {
      throw new SettingsError(
        "contactsJson",
        `${prefix}.toothA and toothB must identify two distinct teeth.`,
      );
    }

    let arch;
    if (entry.arch === undefined) {
      arch = entry.toothA < 30 ? "upper" : "lower";
    } else if (entry.arch === "upper" || entry.arch === "lower") {
      arch = entry.arch;
    } else {
      throw new SettingsError("contactsJson", `${prefix}.arch must be "upper" or "lower".`);
    }

    const points = {};
    for (const key of CONTACT_POINT_KEYS) {
      points[key] = parseContactPoint(entry[key], `${prefix}.${key}`, { width, height });
    }

    return Object.freeze({
      id: entry.id,
      toothAFdi: entry.toothA,
      toothBFdi: entry.toothB,
      arch,
      ...points,
    });
  });

  return Object.freeze(normalized);
}

export const PERMANENT_FDI_TEETH = Object.freeze(listPermanentFdi());

export const SYNTHETIC_BITEWING_FILENAME = "synthetic-bitewing.png";

export class SettingsError extends Error {
  constructor(field, message) {
    super(message);
    this.name = "SettingsError";
    this.field = field;
  }
}

export function readSettings(raw = {}) {
  const notation = String(raw.notation ?? DEFAULTS.notation).trim().toLowerCase();
  if (!SUPPORTED_NOTATIONS.includes(notation)) {
    throw new SettingsError(
      "notation",
      `Unsupported dental notation "${notation}"; expected ${SUPPORTED_NOTATIONS.join(", ")}.`,
    );
  }

  const axisMode = String(raw.axisMode ?? DEFAULTS.axisMode).trim().toLowerCase();
  if (!AXIS_MODES.includes(axisMode)) {
    throw new SettingsError(
      "axisMode",
      `Unsupported projection axis "${axisMode}"; expected ${AXIS_MODES.join(" or ")}.`,
    );
  }

  const calibrationMode = String(raw.calibrationMode ?? DEFAULTS.calibrationMode).trim().toLowerCase();
  if (!CALIBRATION_MODES.includes(calibrationMode)) {
    throw new SettingsError(
      "calibrationMode",
      `Unsupported calibration mode "${calibrationMode}"; expected ${CALIBRATION_MODES.join(", ")}.`,
    );
  }

  const rawScale = raw.pixelsPerMm === "" || raw.pixelsPerMm === undefined || raw.pixelsPerMm === null
    ? DEFAULTS.pixelsPerMm
    : Number(raw.pixelsPerMm);
  if (!Number.isFinite(rawScale) || rawScale < 0 || rawScale > 1000) {
    throw new SettingsError("pixelsPerMm", "Scale (px/mm) must be a finite number between 0 and 1000.");
  }

  const rawKnownMm = raw.knownMm === "" || raw.knownMm === undefined || raw.knownMm === null
    ? DEFAULTS.knownMm
    : Number(raw.knownMm);
  if (!Number.isFinite(rawKnownMm) || rawKnownMm < 0.1 || rawKnownMm > 500) {
    throw new SettingsError("knownMm", "Calibration bar length must be between 0.1 and 500 mm.");
  }

  const rawBand = raw.bandHalfPx === "" || raw.bandHalfPx === undefined || raw.bandHalfPx === null
    ? DEFAULTS.bandHalfPx
    : Number(raw.bandHalfPx);
  if (!Number.isInteger(rawBand) || rawBand < 2 || rawBand > 48) {
    throw new SettingsError("bandHalfPx", "Intensity sampling half-height must be an integer between 2 and 48 px.");
  }

  const rawContactsJson = raw.contactsJson;
  let contactsJson = DEFAULTS.contactsJson;
  if (rawContactsJson !== undefined && rawContactsJson !== null && rawContactsJson !== "") {
    parseContactsJson(rawContactsJson);
    contactsJson = rawContactsJson;
  }

  return Object.freeze({
    notation,
    axisMode,
    calibrationMode,
    pixelsPerMm: rawScale,
    knownMm: rawKnownMm,
    bandHalfPx: rawBand,
    contactsJson,
  });
}

export function parseFdiPairLabel(pairLabel) {
  const parts = String(pairLabel || "")
    .split(/[^0-9]+/)
    .map((token) => Number.parseInt(token, 10))
    .filter((n) => Number.isInteger(n) && isValidFdi(n));
  if (parts.length >= 2) {
    return [parts[0], parts[1]];
  }
  return [46, 45];
}

export function formatPairLabel(toothAFdi, toothBFdi, notation = "fdi") {
  const a = isValidFdi(toothAFdi) ? formatTooth(toothAFdi, notation) : String(toothAFdi);
  const b = isValidFdi(toothBFdi) ? formatTooth(toothBFdi, notation) : String(toothBFdi);
  return `${a}–${b}`;
}

let cachedPhantomTruth = null;

export function getBitewingPhantomTruth() {
  if (!cachedPhantomTruth) {
    cachedPhantomTruth = generateBitewingPhantom().truth;
  }
  return cachedPhantomTruth;
}

export function buildPhantomPreset() {
  const truth = getBitewingPhantomTruth();
  const contacts = truth.contacts.map((c) => {
    const [toothAFdi, toothBFdi] = parseFdiPairLabel(c.pairLabel);
    return {
      id: c.id,
      toothAFdi,
      toothBFdi,
      arch: c.arch,
      aLeft: { x: c.toothA.x0, y: c.toothA.y },
      aRight: { x: c.toothA.x1, y: c.toothA.y },
      bLeft: { x: c.toothB.x0, y: c.toothB.y },
      bRight: { x: c.toothB.x1, y: c.toothB.y },
    };
  });
  return {
    pixelsPerMm: truth.pixelsPerMm,
    ruler: {
      p1: { ...truth.ruler.p1 },
      p2: { ...truth.ruler.p2 },
      knownMm: truth.ruler.knownMm,
    },
    contacts,
  };
}

export function buildDefaultContacts(width, height) {
  const w = Math.max(64, Number(width) || 640);
  const h = Math.max(64, Number(height) || 480);
  const yLower = Math.round(h * 0.65);
  const yUpper = Math.round(h * 0.33);
  return [
    {
      id: "c1",
      toothAFdi: 46,
      toothBFdi: 45,
      arch: "lower",
      aLeft: { x: Math.round(w * 0.12), y: yLower },
      aRight: { x: Math.round(w * 0.28), y: yLower },
      bLeft: { x: Math.round(w * 0.29), y: yLower },
      bRight: { x: Math.round(w * 0.44), y: yLower },
    },
    {
      id: "c2",
      toothAFdi: 45,
      toothBFdi: 44,
      arch: "lower",
      aLeft: { x: Math.round(w * 0.50), y: yLower },
      aRight: { x: Math.round(w * 0.66), y: yLower },
      bLeft: { x: Math.round(w * 0.64), y: yLower },
      bRight: { x: Math.round(w * 0.80), y: yLower },
    },
    {
      id: "c3",
      toothAFdi: 16,
      toothBFdi: 15,
      arch: "upper",
      aLeft: { x: Math.round(w * 0.22), y: yUpper },
      aRight: { x: Math.round(w * 0.40), y: yUpper },
      bLeft: { x: Math.round(w * 0.37), y: yUpper },
      bRight: { x: Math.round(w * 0.55), y: yUpper },
    },
  ];
}

export function buildDefaultRuler(width, height) {
  const w = Math.max(64, Number(width) || 640);
  const h = Math.max(64, Number(height) || 480);
  return {
    p1: { x: Math.round(w * 0.78), y: Math.round(h * 0.08) },
    p2: { x: Math.round(w * 0.94), y: Math.round(h * 0.08) },
    knownMm: DEFAULTS.knownMm,
  };
}
