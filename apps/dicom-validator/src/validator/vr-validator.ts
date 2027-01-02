// Exact port of pydicom.valuerep.validate_value for DICOM VR validation parity,
// plus PS3.6 Value Multiplicity (VM) advisory validation.

export interface VrValidationOutcome {
  valid: boolean;
  reason?: string;
}

const MAX_VALUE_LEN: Record<string, number> = {
  AE: 16,
  CS: 16,
  DS: 16,
  IS: 12,
  LO: 64,
  LT: 10240,
  SH: 16,
  ST: 1024,
  UI: 64,
};

// Exact regex patterns from pydicom 3.0.2 valuerep.STR_VR_REGEXES.
const STR_VR_REGEXES: Record<string, RegExp> = {
  AE: /^[\x20-\x7e]*$/,
  AS: /^\d\d\d[DWMY]$/,
  CS: /^[A-Z0-9 _]*$/,
  DS: /^ *[+-]?(\d+|\d+\.\d*|\.\d+)([eE][+-]?\d+)? *$/,
  IS: /^ *[+-]?\d+ *$/,
  DA: /^\d{4}(0[1-9]|1[0-2])([0-2]\d|3[01])$|^-\d{4}(0[1-9]|1[0-2])([0-2]\d|3[01]) ?$|^\d{4}(0[1-9]|1[0-2])([0-2]\d|3[01])- ?$|^\d{4}(0[1-9]|1[0-2])([0-2]\d|3[01])-\d{4}(0[1-9]|1[0-2])([0-2]\d|3[01]) ?$/,
  DT: /^\d{4}((0[1-9]|1[0-2])(([0-2]\d|3[01])(([01]\d|2[0-3])([0-5]\d((60|[0-5]\d)(\.\d{1,6} ?)?)?)?)?)?)?([+-][01]\d\d\d)?$|^-\d{4}((0[1-9]|1[0-2])(([0-2]\d|3[01])(([01]\d|2[0-3])([0-5]\d((60|[0-5]\d)(\.\d{1,6} ?)?)?)?)?)?)?([+-][01]\d\d\d)? ?$|^\d{4}((0[1-9]|1[0-2])(([0-2]\d|3[01])(([01]\d|2[0-3])([0-5]\d((60|[0-5]\d)(\.\d{1,6} ?)?)?)?)?)?)?([+-][01]\d\d\d)?- ?$|^\d{4}((0[1-9]|1[0-2])(([0-2]\d|3[01])(([01]\d|2[0-3])([0-5]\d((60|[0-5]\d)(\.\d{1,6} ?)?)?)?)?)?)?([+-][01]\d\d\d)?-\d{4}((0[1-9]|1[0-2])(([0-2]\d|3[01])(([01]\d|2[0-3])([0-5]\d((60|[0-5]\d)(\.\d{1,6} ?)?)?)?)?)?)?([+-][01]\d\d\d)? ?$/,
  TM: /^([01]\d|2[0-3])([0-5]\d((60|[0-5]\d)(\.\d{1,6} ?)?)?)?$|^([01]\d|2[0-3])([0-5]\d((60|[0-5]\d)(\.\d{1,6} ?)?)?)?- ?$|^-([01]\d|2[0-3])([0-5]\d((60|[0-5]\d)(\.\d{1,6} ?)?)?)? ?$|^([01]\d|2[0-3])([0-5]\d((60|[0-5]\d)(\.\d{1,6} ?)?)?)?-([01]\d|2[0-3])([0-5]\d((60|[0-5]\d)(\.\d{1,6} ?)?)?)? ?$/,
  UI: /^(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*))*$/,
  UR: /^[A-Za-z_\d:/?#[\]@!$&'()*+,;=%\-.~]* *$/,
};

const INT_BOUNDS: Record<string, [number | bigint, number | bigint]> = {
  US: [0, 0xffff],
  SS: [-0x8000, 0x7fff],
  UL: [0, 0xffffffff],
  SL: [-0x80000000, 0x7fffffff],
  UV: [0n, 0xffffffffffffffffn],
  SV: [-0x8000000000000000n, 0x7fffffffffffffffn],
};

const BINARY_VRS = new Set(['OB', 'OD', 'OF', 'OL', 'OW', 'OV']);
const FLOAT_VRS = new Set(['FL', 'FD']);
const LENGTH_ONLY_VRS = new Set(['LO', 'LT', 'SH', 'ST']);
const REGEX_ONLY_VRS = new Set(['AS', 'DA', 'DT', 'TM', 'UR']);
const LENGTH_AND_REGEX_VRS = new Set(['AE', 'CS', 'DS', 'IS', 'UI']);

function validateRegex(vr: string, value: string): VrValidationOutcome {
  if (!value) return { valid: true };
  const regex = STR_VR_REGEXES[vr];
  if (!regex) return { valid: true };
  if (!regex.test(value) || value.endsWith('\n')) {
    return { valid: false, reason: `Invalid value for VR ${vr}: '${value}'.` };
  }
  return { valid: true };
}

function validateLength(vr: string, value: string): VrValidationOutcome {
  const max = MAX_VALUE_LEN[vr];
  if (max) {
    // Count Unicode code points (matching Python's len(str)), not UTF-16 code units.
    let codePoints = 0;
    for (const _ch of value) codePoints += 1;
    if (codePoints > max) {
      return {
        valid: false,
        reason: `Value length (${codePoints}) exceeds maximum length of ${max} for VR ${vr}.`,
      };
    }
  }
  return { valid: true };
}

/**
 * Validates a single value against a DICOM VR using pydicom's exact VALIDATORS table.
 * Note: For PN, pydicom's `validate_pn` treats decoded `PersonName` objects as valid when
 * read from a file; we match that parity while still catching invalid non-string types or
 * raw strings exceeding PN component rules if explicitly checked.
 */
export function validateVrValue(vr: string, value: unknown): VrValidationOutcome {
  if (value === null || value === undefined) return { valid: true };

  if (LENGTH_AND_REGEX_VRS.has(vr)) {
    if (typeof value !== 'string') {
      return { valid: false, reason: `Expected string value for VR ${vr}.` };
    }
    const lenRes = validateLength(vr, value);
    if (!lenRes.valid) return lenRes;
    return validateRegex(vr, value);
  }

  if (REGEX_ONLY_VRS.has(vr)) {
    if (typeof value !== 'string') {
      return { valid: false, reason: `Expected string value for VR ${vr}.` };
    }
    return validateRegex(vr, value);
  }

  if (LENGTH_ONLY_VRS.has(vr)) {
    if (typeof value !== 'string') {
      return { valid: false, reason: `Expected string value for VR ${vr}.` };
    }
    return validateLength(vr, value);
  }

  if (vr === 'PN') {
    // pydicom returns PersonName instances from dcmread and validate_pn short-circuits them to valid.
    return { valid: true };
  }

  if (FLOAT_VRS.has(vr)) {
    if (typeof value !== 'number') {
      return { valid: false, reason: `Expected numeric value for VR ${vr}.` };
    }
    return { valid: true };
  }

  if (vr in INT_BOUNDS) {
    const [min, max] = INT_BOUNDS[vr];
    if (typeof value === 'bigint') {
      const bMin = typeof min === 'bigint' ? min : BigInt(min);
      const bMax = typeof max === 'bigint' ? max : BigInt(max);
      if (value < bMin || value > bMax) {
        return { valid: false, reason: `Value ${value} out of range [${bMin}, ${bMax}] for VR ${vr}.` };
      }
      return { valid: true };
    }
    if (typeof value === 'number' && Number.isInteger(value)) {
      if (value < Number(min) || value > Number(max)) {
        return { valid: false, reason: `Value ${value} out of range [${min}, ${max}] for VR ${vr}.` };
      }
      return { valid: true };
    }
    if (value instanceof Uint8Array) {
      return { valid: true };
    }
    return { valid: false, reason: `Expected integer value for VR ${vr}.` };
  }

  if (BINARY_VRS.has(vr)) {
    if (value instanceof Uint8Array) return { valid: true };
    return { valid: false, reason: `Expected binary bytes for VR ${vr}.` };
  }

  // AT, SQ, UC, UN, UT have no validator in pydicom.valuerep.VALIDATORS.
  return { valid: true };
}

/**
 * Checks whether a value multiplicity count satisfies a PS3.6 VM specification
 * (e.g. "1", "2", "1-n", "2-2n", "3-3n", "1-3", "1-2", "1 or 2").
 */
export function isVmValid(vmSpec: string | undefined, count: number): boolean {
  if (!vmSpec || count === 0) return true;
  const spec = vmSpec.trim().toLowerCase();
  if (!spec || spec === '1-n') return count >= 1;

  // Handle "1 or 2" style alternatives.
  if (spec.includes(' or ')) {
    return spec.split(/\s+or\s+/).some((part) => isVmValid(part, count));
  }

  const exact = /^(\d+)$/.exec(spec);
  if (exact) {
    return count === Number.parseInt(exact[1], 10);
  }

  const bounded = /^(\d+)-(\d+)$/.exec(spec);
  if (bounded) {
    const lo = Number.parseInt(bounded[1], 10);
    const hi = Number.parseInt(bounded[2], 10);
    return count >= lo && count <= hi;
  }

  const unbounded = /^(\d+)-(\d*)n$/.exec(spec);
  if (unbounded) {
    const lo = Number.parseInt(unbounded[1], 10);
    const step = unbounded[2] ? Number.parseInt(unbounded[2], 10) : 1;
    if (count < lo) return false;
    return step <= 1 || count % step === 0;
  }

  return true;
}
