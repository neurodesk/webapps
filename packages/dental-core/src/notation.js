// Canonical tooth notation utilities.
// FDI two-digit notation (ISO 3950) is always stored internally; Universal and
// Palmer notations are display/conversion layers only. Never guess bare two-digit
// numbers without an explicit notation parameter.

const PERMANENT_FDI = [
  // Upper right (Q1: 18 -> 11)
  18, 17, 16, 15, 14, 13, 12, 11,
  // Upper left (Q2: 21 -> 28)
  21, 22, 23, 24, 25, 26, 27, 28,
  // Lower left (Q3: 38 -> 31 in Universal order 17..24 is 38..31)
  38, 37, 36, 35, 34, 33, 32, 31,
  // Lower right (Q4: 41 -> 48 -> Universal 25..32)
  41, 42, 43, 44, 45, 46, 47, 48,
];

const PRIMARY_FDI = [
  // Upper right (Q5: 55 -> 51 -> Universal A..E)
  55, 54, 53, 52, 51,
  // Upper left (Q6: 61 -> 65 -> Universal F..J)
  61, 62, 63, 64, 65,
  // Lower left (Q7: 75 -> 71 -> Universal K..O)
  75, 74, 73, 72, 71,
  // Lower right (Q8: 81 -> 85 -> Universal P..T)
  81, 82, 83, 84, 85,
];

const PERMANENT_FDI_SET = new Set(PERMANENT_FDI);
const PRIMARY_FDI_SET = new Set(PRIMARY_FDI);

const FDI_TO_UNIVERSAL = new Map();
const UNIVERSAL_TO_FDI = new Map();

PERMANENT_FDI.forEach((fdi, index) => {
  const universal = String(index + 1);
  FDI_TO_UNIVERSAL.set(fdi, universal);
  UNIVERSAL_TO_FDI.set(universal, fdi);
});

PRIMARY_FDI.forEach((fdi, index) => {
  const universal = String.fromCharCode(65 + index); // A..T
  FDI_TO_UNIVERSAL.set(fdi, universal);
  UNIVERSAL_TO_FDI.set(universal, fdi);
});

const PALMER_QUADRANT = {
  1: 'UR',
  2: 'UL',
  3: 'LL',
  4: 'LR',
  5: 'UR',
  6: 'UL',
  7: 'LL',
  8: 'LR',
};

const PALMER_PRIMARY_POS = ['A', 'B', 'C', 'D', 'E'];

const PERMANENT_NAMES = {
  1: 'Central incisor',
  2: 'Lateral incisor',
  3: 'Canine',
  4: 'First premolar',
  5: 'Second premolar',
  6: 'First molar',
  7: 'Second molar',
  8: 'Third molar',
};

const PRIMARY_NAMES = {
  1: 'Primary central incisor',
  2: 'Primary lateral incisor',
  3: 'Primary canine',
  4: 'Primary first molar',
  5: 'Primary second molar',
};

export const SUPPORTED_NOTATIONS = ['fdi', 'universal', 'palmer'];

export function isValidFdi(code) {
  const n = typeof code === 'number' ? code : Number.parseInt(String(code), 10);
  if (!Number.isInteger(n)) return false;
  return PERMANENT_FDI_SET.has(n) || PRIMARY_FDI_SET.has(n);
}

export function isPrimaryFdi(code) {
  return PRIMARY_FDI_SET.has(Number(code));
}

export function describeTooth(fdi) {
  const n = Number(fdi);
  if (!isValidFdi(n)) {
    throw new RangeError(`Invalid FDI tooth number: ${fdi}`);
  }
  const quadrant = Math.floor(n / 10);
  const position = n % 10;
  const primary = quadrant >= 5;
  const arch = quadrant === 1 || quadrant === 2 || quadrant === 5 || quadrant === 6 ? 'upper' : 'lower';
  const side = quadrant === 1 || quadrant === 4 || quadrant === 5 || quadrant === 8 ? 'right' : 'left';
  const toothName = primary ? PRIMARY_NAMES[position] : PERMANENT_NAMES[position];
  return {
    fdi: n,
    quadrant,
    position,
    dentition: primary ? 'primary' : 'permanent',
    arch,
    side,
    name: `${arch === 'upper' ? 'Maxillary' : 'Mandibular'} ${side} ${toothName.toLowerCase()}`,
  };
}

export function formatTooth(fdi, notation = 'fdi') {
  const n = Number(fdi);
  if (!isValidFdi(n)) {
    throw new RangeError(`Invalid FDI tooth number: ${fdi}`);
  }
  if (notation === 'fdi') {
    return String(n);
  }
  if (notation === 'universal') {
    return FDI_TO_UNIVERSAL.get(n);
  }
  if (notation === 'palmer') {
    const quadrant = Math.floor(n / 10);
    const position = n % 10;
    const prefix = PALMER_QUADRANT[quadrant];
    const token = quadrant >= 5 ? PALMER_PRIMARY_POS[position - 1] : String(position);
    return `${prefix}${token}`;
  }
  throw new RangeError(`Unsupported dental notation: ${notation}`);
}

export function parseTooth(value, notation) {
  if (!SUPPORTED_NOTATIONS.includes(notation)) {
    throw new RangeError(`Explicit notation (${SUPPORTED_NOTATIONS.join(', ')}) is required to parse tooth "${value}"`);
  }
  const raw = String(value).trim().toUpperCase();
  if (!raw) {
    throw new RangeError('Empty tooth identifier');
  }
  if (notation === 'fdi') {
    if (!/^\d{2}$/.test(raw)) {
      throw new RangeError(`Invalid FDI tooth token: ${value}`);
    }
    const n = Number.parseInt(raw, 10);
    if (!isValidFdi(n)) {
      throw new RangeError(`Unknown FDI tooth number: ${value}`);
    }
    return n;
  }
  if (notation === 'universal') {
    const fdi = UNIVERSAL_TO_FDI.get(raw);
    if (fdi === undefined) {
      throw new RangeError(`Unknown Universal tooth token: ${value}`);
    }
    return fdi;
  }
  // Palmer: UR1..UR8, URA..URE, UL.., LL.., LR..
  const match = /^(UR|UL|LL|LR)([1-8A-E])$/.exec(raw);
  if (!match) {
    throw new RangeError(`Invalid Palmer tooth token: ${value}`);
  }
  const [, quadStr, posStr] = match;
  const isPrim = /^[A-E]$/.test(posStr);
  const quadBase = quadStr === 'UR' ? 1 : quadStr === 'UL' ? 2 : quadStr === 'LL' ? 3 : 4;
  const quadrant = isPrim ? quadBase + 4 : quadBase;
  const position = isPrim ? posStr.charCodeAt(0) - 64 : Number.parseInt(posStr, 10);
  return quadrant * 10 + position;
}

export function listPermanentFdi() {
  return [...PERMANENT_FDI];
}

export function listPrimaryFdi() {
  return [...PRIMARY_FDI];
}
