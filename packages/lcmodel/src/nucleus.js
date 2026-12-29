// Zero-dependency MRS nucleus metadata shared by basis selection and MRSI analysis.

export const GYROMAGNETIC_MHZ_PER_T = Object.freeze({
  "1H": 42.577478518,
  "2H": 6.535901319,
  "31P": 17.235,
});

/**
 * Normalize a nucleus string or NIfTI-MRS array ("1H", "2H", "31P").
 * Missing/empty values default to "1H"; explicit unsupported nuclei (e.g. "13C")
 * are preserved as cleaned uppercase tokens rather than misclassified as "1H".
 */
export function parseNucleus(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return "1H";
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!cleaned || cleaned === "1H" || cleaned === "H1" || cleaned === "PROTON") return "1H";
  if (cleaned === "2H" || cleaned === "H2" || cleaned === "DEUTERIUM") return "2H";
  if (cleaned === "31P" || cleaned === "P31" || cleaned === "PHOSPHORUS") return "31P";
  return cleaned;
}

export function fieldStrengthT(frequencyMhz, nucleus = "1H") {
  const gamma = GYROMAGNETIC_MHZ_PER_T[parseNucleus(nucleus)];
  if (!gamma) return null;
  return Number.isFinite(frequencyMhz) && frequencyMhz > 0 ? frequencyMhz / gamma : null;
}
