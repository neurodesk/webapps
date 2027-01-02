// Pure DOM-free dermatology output serializers: CSV formatting, numeric formatters,
// provenance records, XML escaping, and tightly-backed PNG encoders via fast-png.
import { encode as encodePng } from "fast-png";

const FORMULA_PREFIX = /^[=+\-@\t\r]/;

/** Strip image file extension to produce a clean output filename stem. */
export function outputStem(
  filename = "image",
  { fallback = "image", extensions = /\.(jpe?g|png)$/i } = {},
) {
  const text = filename === null || filename === undefined ? "" : String(filename);
  const stripped = text.replace(extensions, "");
  return stripped || fallback;
}

/** Prefix spreadsheet formula triggers (=, +, -, @, tab, CR) with a leading quote. */
export function sanitizeCsvText(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return FORMULA_PREFIX.test(text) ? `'${text}` : text;
}

/** Format a single RFC 4180 CSV cell with optional significant-digit number formatting. */
export function csvCell(value, { precision = null, sanitizeFormula = false } = {}) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "";
    return precision !== null ? String(Number(value.toPrecision(precision))) : String(value);
  }
  const text = sanitizeFormula ? sanitizeCsvText(value) : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Format a CSV header and rows with trailing newline and optional comment preamble line. */
export function formatCsv(header, rows, { precision = null, sanitizeFormula = false, preamble = null } = {}) {
  const cellOptions = { precision, sanitizeFormula };
  const body = [header, ...rows]
    .map((row) => row.map((value) => csvCell(value, cellOptions)).join(","))
    .join("\n");
  return preamble ? `${preamble}\n${body}\n` : `${body}\n`;
}

/** Format a finite number to fixed decimal digits, returning `empty` for null/non-finite values. */
export function formatFixed(value, digits = 3, empty = "") {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return empty;
  return Number(value).toFixed(digits);
}

/** Format a finite number for UI/report display, returning `"—"` when unavailable. */
export function formatNumber(value, digits = 2, empty = "—") {
  return formatFixed(value, digits, empty);
}

/** Format a finite number with an explicit `+` or `-` sign, returning `"—"` when unavailable. */
export function formatSigned(value, digits = 2, empty = "—") {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return empty;
  const num = Number(value);
  return `${num >= 0 ? "+" : ""}${num.toFixed(digits)}`;
}

/** Format a finite percentage value with a `%` suffix, returning `"—"` when unavailable. */
export function formatPercent(value, digits = 1, empty = "—") {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return empty;
  return `${Number(value).toFixed(digits)}%`;
}

/** Serialize a provenance object as formatted JSON with trailing newline. */
export function provenanceJson(record) {
  return `${JSON.stringify(record, null, 2)}\n`;
}

/** Build a structured provenance record envelope with normalized app/version/timestamp fields. */
export function buildProvenance({ app, version, timestamp = false, ...fields }) {
  const header = {};
  if (app !== undefined) header.app = app;
  if (version !== undefined) header.version = version;
  if (timestamp === true) header.timestamp = new Date().toISOString();
  else if (typeof timestamp === "string") header.timestamp = timestamp;
  return { ...header, ...fields };
}

function tightlyBacked(bytes) {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes
    : bytes.slice();
}

/** Encode an 8-bit RGBA pixel buffer into tightly-backed PNG bytes via fast-png. */
export function encodeRgbaPng(rgba, width, height) {
  const data = rgba instanceof Uint8Array
    ? rgba
    : new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  return tightlyBacked(
    encodePng({
      width,
      height,
      data,
      channels: 4,
      depth: 8,
    }),
  );
}

/** Encode a binary (0/1) mask as tightly-backed 8-bit grayscale (0/255) PNG bytes via fast-png. */
export function encodeMaskPng(mask, width, height) {
  const gray = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) {
    gray[i] = mask[i] ? 255 : 0;
  }
  return tightlyBacked(
    encodePng({
      width,
      height,
      data: gray,
      channels: 1,
      depth: 8,
    }),
  );
}

/** Escape XML/SVG text content and attribute values. */
export function escapeXml(text) {
  return String(text).replace(
    /[&<>"]/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch],
  );
}
