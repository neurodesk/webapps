// Spherical harmonic basis generation and scanner constraint presets.
// Ported from Shimming Toolbox (shimming-toolbox/shimming-toolbox v1.5.0, GPL-3.0-only):
//   - shimmingtoolbox/conversion.py
//   - shimmingtoolbox/coils/spherical_harmonics.py
//   - shimmingtoolbox/coils/spher_harm_basis.py
//   - shimmingtoolbox/coils/coil.py

export const GYROMAGNETIC_RATIO = 42.577478517832555e6; // Hz / T

export const SHIM_CS = Object.freeze({
  SIEMENS: "LAI",
  GE: "LPI",
  PHILIPS: "RPI",
  GENERIC: "RAS",
});

export const CHANNEL_LABELS_BY_ORDER = Object.freeze({
  SIEMENS: {
    0: ["f0"],
    1: ["X", "Y", "Z"],
    2: ["Z2", "ZX", "ZY", "X2-Y2", "XY"],
    3: ["Z3", "Z2X", "Z2Y", "Z(X2-Y2)"],
  },
  PHILIPS: {
    0: ["f0"],
    1: ["X", "Y", "Z"],
    2: ["Z2", "ZX", "ZY", "X2-Y2", "XY"],
    3: ["Z3", "Z2X", "Z2Y", "Z(X2-Y2)", "XYZ", "X(X2-Y2)", "Y(X2-Y2)"],
  },
  GE: {
    0: ["f0"],
    1: ["X", "Y", "Z"],
    2: ["Z2", "ZX", "ZY", "X2-Y2", "XY"],
    3: ["Y(X2-Y2)", "XYZ", "Z2Y", "Z3", "Z2X", "Z(X2-Y2)", "X(X2-Y2)"],
  },
  GENERIC: {
    0: ["f0"],
    1: ["X", "Y", "Z"],
    2: ["Z2", "ZX", "ZY", "X2-Y2", "XY"],
    3: ["Z3", "Z2X", "Z2Y", "Z(X2-Y2)", "XYZ", "X(X2-Y2)", "Y(X2-Y2)"],
  },
});

export const CHANNEL_UNITS_BY_ORDER = Object.freeze({
  SIEMENS: { 0: "Hz", 1: "µT/m", 2: "µT/m²", 3: "µT/m³" },
  PHILIPS: { 0: "Hz", 1: "mT/m", 2: "mT/m²", 3: "mT/m³" },
  GE: { 0: "Hz", 1: "0.1 µT/m", 2: "mA", 3: "µT/m³" },
  GENERIC: { 0: "Hz", 1: "µT/m", 2: "µT/m²", 3: "µT/m³" },
});

/**
 * Scanner presets matching SCANNER_CONSTRAINTS in shimmingtoolbox/coils/coil.py.
 * Order-0 preset bounds are expressed in delta-Hz around center frequency when no
 * absolute ImagingFrequency is supplied; absoluteF0Bounds is used when ImagingFrequency
 * (in Hz) is available in BIDS metadata or coefsUsed["0"].
 */
export const SCANNER_PRESETS = Object.freeze({
  siemens_prisma_fit: {
    id: "siemens_prisma_fit",
    name: "MAGNETOM_Prisma_Fit_167006",
    label: "Siemens MAGNETOM Prisma fit 3T",
    manufacturer: "SIEMENS",
    shimCs: "LAI",
    absoluteF0Bounds: [123100100, 123265000],
    dacConstraints: {
      1: [14436.0, 14265.0, 14045.0],
      2: [9998.0, 9998.0, 9998.0, 9998.0, 9998.0],
    },
    coef_channel_minmax: {
      0: [[-82450, 82450]],
      1: [[-2300, 2300], [-2300, 2300], [-2300, 2300]],
      2: [
        [-4959.01, 4959.01],
        [-3551.29, 3551.29],
        [-3503.299, 3503.299],
        [-3551.29, 3551.29],
        [-3487.302, 3487.302],
      ],
      3: [
        [-Infinity, Infinity],
        [-Infinity, Infinity],
        [-Infinity, Infinity],
        [-Infinity, Infinity],
      ],
    },
    coef_sum_max: Infinity,
  },
  siemens_terra_7t: {
    id: "siemens_terra_7t",
    name: "Terra_79121",
    label: "Siemens MAGNETOM Terra 7T",
    manufacturer: "SIEMENS",
    shimCs: "LAI",
    absoluteF0Bounds: [296760000, 297250000],
    dacConstraints: {
      1: [17729.0, 18009.0, 17872.0],
      2: [12500.0, 12500.0, 12500.0, 12500.0, 12500.0],
    },
    coef_channel_minmax: {
      0: [[-245000, 245000]],
      1: [[-3000, 3000], [-3000, 3000], [-3000, 3000]],
      2: [
        [-9360.0, 9360.0],
        [-4680.0, 4680.0],
        [-4620.0, 4620.0],
        [-4620.0, 4620.0],
        [-4560.0, 4560.0],
      ],
      3: [
        [-15232.0, 15232.0],
        [-14016.0, 14016.0],
        [-14016.0, 14016.0],
        [-14016.0, 14016.0],
      ],
    },
    coef_sum_max: Infinity,
  },
  philips_ingenia: {
    id: "philips_ingenia",
    name: "Ingenia_Elition_X_45590",
    label: "Philips Ingenia Elition X 3T",
    manufacturer: "PHILIPS",
    shimCs: "RPI",
    absoluteF0Bounds: null,
    dacConstraints: null,
    coef_channel_minmax: {
      0: [[-Infinity, Infinity]],
      1: [[-1.0, 1.0], [-1.0, 1.0], [-1.0, 1.0]],
      2: [
        [-2.13291, 2.13291],
        [-5.422375, 5.422375],
        [-5.280444, 5.280444],
        [-2.216936, 2.216936],
        [-2.238412, 2.238412],
      ],
      3: Array.from({ length: 7 }, () => [-Infinity, Infinity]),
    },
    coef_sum_max: Infinity,
  },
  ge_generic: {
    id: "ge_generic",
    name: "GE_Scanner",
    label: "GE 3T (LPI, unconstrained)",
    manufacturer: "GE",
    shimCs: "LPI",
    absoluteF0Bounds: null,
    dacConstraints: null,
    coef_channel_minmax: {
      0: [[-Infinity, Infinity]],
      1: [[-Infinity, Infinity], [-Infinity, Infinity], [-Infinity, Infinity]],
      2: Array.from({ length: 5 }, () => [-Infinity, Infinity]),
      3: Array.from({ length: 7 }, () => [-Infinity, Infinity]),
    },
    coef_sum_max: Infinity,
  },
  generic_unconstrained: {
    id: "generic_unconstrained",
    name: "Generic_RAS",
    label: "Generic scanner (RAS, unconstrained)",
    manufacturer: "GENERIC",
    shimCs: "RAS",
    absoluteF0Bounds: null,
    dacConstraints: null,
    coef_channel_minmax: {
      0: [[-Infinity, Infinity]],
      1: [[-Infinity, Infinity], [-Infinity, Infinity], [-Infinity, Infinity]],
      2: Array.from({ length: 5 }, () => [-Infinity, Infinity]),
      3: Array.from({ length: 7 }, () => [-Infinity, Infinity]),
    },
    coef_sum_max: Infinity,
  },
});

export function channelsPerOrder(order, manufacturer = null) {
  const m = manufacturer ? String(manufacturer).toUpperCase() : null;
  if (m === "SIEMENS" && order === 3) return 4;
  return 2 * order + 1;
}

export function getChannelMetadata(orders, manufacturer = "GENERIC") {
  const m = (manufacturer || "GENERIC").toUpperCase();
  const labelMap = CHANNEL_LABELS_BY_ORDER[m] ?? CHANNEL_LABELS_BY_ORDER.GENERIC;
  const unitMap = CHANNEL_UNITS_BY_ORDER[m] ?? CHANNEL_UNITS_BY_ORDER.GENERIC;
  const meta = [];
  for (const order of orders) {
    const names = labelMap[order] ?? [];
    const unit = unitMap[order] ?? "a.u.";
    for (let i = 0; i < names.length; i += 1) {
      meta.push({ order, channelIndex: i, name: names[i], unit });
    }
  }
  return meta;
}

function factorial(n) {
  let out = 1;
  for (let i = 2; i <= n; i += 1) out *= i;
  return out;
}

function factorial2(n) {
  if (n <= 0) return 1;
  let out = 1;
  for (let i = n; i > 1; i -= 2) out *= i;
  return out;
}

/**
 * Associated Legendre polynomial P_n^m(x) with Condon-Shortley phase (-1)^m,
 * matching scipy.special.lpmv(m, n, x) for n in [0..3], 0 <= m <= n, x in [-1, 1].
 */
export function lpmv(m, n, x) {
  const s2 = Math.max(0, 1 - x * x);
  const s = Math.sqrt(s2);
  if (n === 0) return 1;
  if (n === 1) {
    if (m === 0) return x;
    if (m === 1) return -s;
  }
  if (n === 2) {
    if (m === 0) return 0.5 * (3 * x * x - 1);
    if (m === 1) return -3 * x * s;
    if (m === 2) return 3 * s2;
  }
  if (n === 3) {
    if (m === 0) return 0.5 * (5 * x * x * x - 3 * x);
    if (m === 1) return -1.5 * (5 * x * x - 1) * s;
    if (m === 2) return 15 * x * s2;
    if (m === 3) return -15 * s2 * s;
  }
  throw new Error(`Unsupported associated Legendre degree (m=${m}, n=${n}); supported orders are 0..3.`);
}

function evalSolidHarmonic(n, mSigned, xArr, yArr, zArr) {
  const count = xArr.length;
  const out = new Float64Array(count);
  const isCos = mSigned >= 0;
  const m = isCos ? mSigned : -mSigned;
  const rriNorm = factorial(n + m + 1) / factorial(n - m) / factorial2(2 * m);
  const scale = (n + m + 1) / rriNorm;

  for (let i = 0; i < count; i += 1) {
    const px = xArr[i];
    const py = yArr[i];
    const pz = zArr[i];
    const rho = Math.hypot(px, py);
    const r = Math.hypot(rho, pz);
    const phi = Math.atan2(py, px);
    const cosTheta = Math.cos(Math.atan2(rho, pz));
    const ymn = lpmv(m, n, cosTheta);
    const trig = isCos ? Math.cos(m * phi) : Math.sin(m * phi);
    const rn = n === 0 ? 1 : n === 1 ? r : n === 2 ? r * r : r * r * r;
    out[i] = scale * rn * trig * ymn;
  }
  return out;
}

export function sphericalHarmonics(orders, xArr, yArr, zArr) {
  const sortedOrders = [...orders];
  for (const n of sortedOrders) {
    if (!Number.isInteger(n) || n < 0 || n > 3) {
      throw new Error(`Spherical harmonic order must be an integer in [0, 3]; received ${n}.`);
    }
  }
  const channels = [];
  for (const n of sortedOrders) {
    if (n === 0) {
      channels.push(evalSolidHarmonic(0, 0, xArr, yArr, zArr));
    } else {
      for (let m = -n; m <= n; m += 1) {
        channels.push(evalSolidHarmonic(n, m, xArr, yArr, zArr));
      }
    }
  }
  return channels;
}

export function getScalingFactors(orders) {
  const gx = new Float64Array(27);
  const gy = new Float64Array(27);
  const gz = new Float64Array(27);
  let p = 0;
  for (let ix = -1; ix <= 1; ix += 1) {
    for (let iy = -1; iy <= 1; iy += 1) {
      for (let iz = -1; iz <= 1; iz += 1) {
        gx[p] = ix;
        gy[p] = iy;
        gz[p] = iz;
        p += 1;
      }
    }
  }
  const idx = (ix, iy, iz) => (ix + 1) * 9 + (iy + 1) * 3 + (iz + 1);
  const iX1 = idx(1, 0, 0);
  const iY1 = idx(0, 1, 0);
  const iZ1 = idx(0, 0, 1);
  const iX1Z1 = idx(1, 0, 1);
  const iY1Z1 = idx(0, 1, 1);
  const iX1Y1 = idx(1, 1, 0);
  const iX1Y1Z1 = idx(1, 1, 1);

  const iref = {
    0: [iX1],
    1: [iY1, iZ1, iX1],
    2: [iX1Y1, iY1Z1, iZ1, iX1Z1, iX1],
    3: [iX1Y1, iX1Y1Z1, iY1Z1, iZ1, iX1Z1, iX1Z1, iX1],
  };
  const s2 = Math.SQRT2;
  const s3 = Math.sqrt(3);
  const rRef = {
    0: [1],
    1: [1, 1, 1],
    2: [s2, s2, 1, s2, 1],
    3: [s2, s3, s2, 1, s2, s2, 1],
  };

  const sh = sphericalHarmonics(orders, gx, gy, gz);
  const factors = new Float64Array(sh.length);
  const hzPerMicroTesla = GYROMAGNETIC_RATIO * 1e-6;
  let ch = 0;
  for (const order of orders) {
    const nCh = 2 * order + 1;
    for (let i = 0; i < nCh; i += 1) {
      const refVal = sh[ch][iref[order][i]];
      if (order === 0) {
        factors[ch] = -1 / refVal;
      } else {
        factors[ch] = (hzPerMicroTesla * Math.pow(rRef[order][i] * 0.001, order)) / refVal;
      }
      ch += 1;
    }
  }
  return factors;
}

function splitChannelsByOrder(channels, orders) {
  const dict = new Map();
  let offset = 0;
  for (const order of orders) {
    const nCh = 2 * order + 1;
    dict.set(order, channels.slice(offset, offset + nCh));
    offset += nCh;
  }
  return dict;
}

function reorderDictToManufacturer(dict, manufacturer) {
  const m = manufacturer ? manufacturer.toUpperCase() : null;
  if (!m || !["SIEMENS", "GE", "PHILIPS"].includes(m)) {
    return dict;
  }
  const out = new Map();
  for (const [order, arr] of dict.entries()) {
    if (order === 0) {
      out.set(0, [arr[0]]);
    } else if (order === 1) {
      out.set(1, [arr[2], arr[0], arr[1]]);
    } else if (order === 2) {
      out.set(2, [arr[2], arr[3], arr[1], arr[4], arr[0]]);
    } else if (order === 3) {
      if (m === "SIEMENS") {
        out.set(3, [arr[3], arr[4], arr[2], arr[5]]);
      } else if (m === "PHILIPS") {
        out.set(3, [arr[3], arr[4], arr[2], arr[5], arr[1], arr[6], arr[0]]);
      } else {
        out.set(3, arr);
      }
    }
  }
  return out;
}

function flattenOrderedDict(dict) {
  const keys = [...dict.keys()].sort((a, b) => a - b);
  const out = [];
  for (const k of keys) out.push(...dict.get(k));
  return out;
}

function scaledSpherHarmDict(xArr, yArr, zArr, orders) {
  const raw = sphericalHarmonics(orders, xArr, yArr, zArr);
  const factors = getScalingFactors(orders);
  const scaled = raw.map((ch, idx) => {
    const f = factors[idx];
    const dst = new Float64Array(ch.length);
    for (let i = 0; i < ch.length; i += 1) dst[i] = ch[i] * f;
    return dst;
  });
  return splitChannelsByOrder(scaled, orders);
}

export function getAxisFlip(shimCs = "RAS") {
  const cs = String(shimCs).toUpperCase();
  if (
    cs.length !== 3 ||
    (cs[0] !== "R" && cs[0] !== "L") ||
    (cs[1] !== "A" && cs[1] !== "P") ||
    (cs[2] !== "S" && cs[2] !== "I")
  ) {
    throw new Error(`Unknown shim coordinate system '${shimCs}'. Expected e.g. RAS, LAI, LPI, RPI.`);
  }
  return [cs[0] === "L" ? -1 : 1, cs[1] === "P" ? -1 : 1, cs[2] === "I" ? -1 : 1];
}

function scaleArray(arr, factor) {
  const out = new Float64Array(arr.length);
  for (let i = 0; i < arr.length; i += 1) out[i] = arr[i] * factor;
  return out;
}

const GE_ORDERS_TO_ORDER2 = [
  [1.8367, -0.0018785, -0.0038081, -0.001403, -0.00029865],
  [-0.0067895, 2.2433, 0.0086222, 0.008697, -0.0091463],
  [-0.0046842, 0.0030595, 2.2174, -0.0073788, 0.013379],
  [7.8099e-5, 0.0041857, -0.0044671, 0.90317, -0.0079819],
  [-0.00060671, -0.0077883, -0.010489, -0.0036487, 2.0056],
  [0.096079, -0.061232, 0.37826, -0.11422, -0.55906],
  [-0.077678, 0.69811, 0.04663, -0.16589, -0.10913],
  [-0.34644, 0.15591, -0.13374, -0.34059, 1.7438],
  [-0.85228, -2.3916, 0.10486, -0.48776, 305.75],
];

export function computeSphericalHarmonicsBasis(
  xArr,
  yArr,
  zArr,
  orders = [0, 1, 2],
  { manufacturer = "SIEMENS", shimCs = null } = {}
) {
  const uniqueSortedOrders = [...new Set(orders)].sort((a, b) => a - b);
  if (!uniqueSortedOrders.length) {
    throw new Error("At least one spherical harmonic order must be selected.");
  }
  const manuf = String(manufacturer || "GENERIC").toUpperCase();

  if (manuf === "SIEMENS") {
    const flip = getAxisFlip(SHIM_CS.SIEMENS);
    const dict = scaledSpherHarmDict(
      scaleArray(xArr, flip[0]),
      scaleArray(yArr, flip[1]),
      scaleArray(zArr, flip[2]),
      uniqueSortedOrders
    );
    return flattenOrderedDict(reorderDictToManufacturer(dict, "SIEMENS"));
  }

  if (manuf === "PHILIPS") {
    const flip = getAxisFlip(SHIM_CS.PHILIPS);
    const dict = scaledSpherHarmDict(
      scaleArray(yArr, flip[0]),
      scaleArray(xArr, flip[1]),
      scaleArray(zArr, flip[2]),
      uniqueSortedOrders
    );
    const reordered = reorderDictToManufacturer(dict, "PHILIPS");
    for (const order of uniqueSortedOrders) {
      if (order === 0) continue;
      const chs = reordered.get(order);
      for (let c = 0; c < chs.length; c += 1) {
        const arr = chs[c];
        const mult = order === 2 && (c === 1 || c === 2) ? 500 : 1000;
        for (let i = 0; i < arr.length; i += 1) arr[i] *= mult;
      }
    }
    return flattenOrderedDict(reordered);
  }

  if (manuf === "GE") {
    const flip = getAxisFlip(SHIM_CS.GE);
    const needOrders = uniqueSortedOrders.includes(2)
      ? [...new Set([...uniqueSortedOrders, 0, 1, 2])].sort((a, b) => a - b)
      : uniqueSortedOrders;
    const dict = scaledSpherHarmDict(
      scaleArray(xArr, flip[0]),
      scaleArray(yArr, flip[1]),
      scaleArray(zArr, flip[2]),
      needOrders
    );
    const reordered = reorderDictToManufacturer(dict, "GE");
    const scaled = new Map();
    for (const order of uniqueSortedOrders) {
      if (order === 0) {
        scaled.set(0, reordered.get(0));
      } else if (order === 1) {
        scaled.set(
          1,
          reordered.get(1).map((arr) => scaleArray(arr, 0.1))
        );
      } else if (order === 2) {
        const o2 = reordered.get(2);
        const o2Scaling = [o2[4], o2[2], o2[1], o2[3], o2[0]];
        const basis012 = [...reordered.get(0), ...reordered.get(1), ...o2Scaling];
        const nVox = xArr.length;
        const hzCm2ToUtM2 = (1e6 * 1e4) / GYROMAGNETIC_RATIO;
        const hzCmToUtM = (1e6 * 1e2) / GYROMAGNETIC_RATIO;
        const scaledCh = [];
        for (let iCh = 0; iCh < 5; iCh += 1) {
          const weights = new Float64Array(9);
          weights[0] = GE_ORDERS_TO_ORDER2[8][iCh];
          for (let k = 0; k < 3; k += 1) weights[1 + k] = GE_ORDERS_TO_ORDER2[5 + k][iCh] * hzCmToUtM;
          for (let k = 0; k < 5; k += 1) weights[4 + k] = GE_ORDERS_TO_ORDER2[k][iCh] * hzCm2ToUtM2;
          const out = new Float64Array(nVox);
          const factor = iCh <= 2 ? 0.0005 : 0.001;
          for (let v = 0; v < nVox; v += 1) {
            let acc = 0;
            for (let b = 0; b < 9; b += 1) acc += basis012[b][v] * weights[b];
            out[v] = acc * factor;
          }
          scaledCh.push(out);
        }
        scaled.set(2, [scaledCh[4], scaledCh[2], scaledCh[1], scaledCh[3], scaledCh[0]]);
      } else {
        scaled.set(order, reordered.get(order));
      }
    }
    return flattenOrderedDict(scaled);
  }

  const flip = getAxisFlip(shimCs || SHIM_CS.GENERIC);
  const dict = scaledSpherHarmDict(
    scaleArray(xArr, flip[0]),
    scaleArray(yArr, flip[1]),
    scaleArray(zArr, flip[2]),
    uniqueSortedOrders
  );
  return flattenOrderedDict(reorderDictToManufacturer(dict, "PHILIPS"));
}

/**
 * Strictly parse a [lo, hi] bound pair (null/undefined means unbounded ±Infinity).
 */
export function parseBoundPair(pair, label) {
  if (pair == null) return [-Infinity, Infinity];
  if (!Array.isArray(pair) || pair.length !== 2) {
    throw new Error(`Invalid bound pair for ${label}: expected [min, max] or null.`);
  }
  const parseEnd = (raw, fallback) => {
    if (raw === null || raw === undefined) return fallback;
    if (typeof raw !== "number" || Number.isNaN(raw)) {
      throw new Error(`Invalid bound value for ${label}: expected a number or null, got ${JSON.stringify(raw)}.`);
    }
    return raw;
  };
  const lo = parseEnd(pair[0], -Infinity);
  const hi = parseEnd(pair[1], Infinity);
  if (lo > hi) {
    throw new Error(`Invalid bounds for ${label}: lower bound (${lo}) exceeds upper bound (${hi}).`);
  }
  return [lo, hi];
}

/**
 * Strictly parse coef_sum_max (null/undefined means unbounded Infinity; rejects malformed/negative values).
 */
export function parseCoefSumMax(raw, label = "coil") {
  if (raw === null || raw === undefined) return Infinity;
  if (typeof raw !== "number" || Number.isNaN(raw) || raw < 0) {
    throw new Error(`Invalid coef_sum_max for ${label}: expected a non-negative number or null, got ${JSON.stringify(raw)}.`);
  }
  return raw;
}

// All 16 DICOM PatientPosition transforms verbatim from Shimming Toolbox NiftiFile.get_isocenter()
const PATIENT_POSITION_TRANSFORMS = Object.freeze({
  HFS: { indices: [0, 1, 2], signs: [1, 1, 1] },
  HFP: { indices: [0, 1, 2], signs: [-1, -1, 1] },
  FFS: { indices: [0, 1, 2], signs: [-1, 1, -1] },
  FFP: { indices: [0, 1, 2], signs: [1, -1, -1] },
  LFP: { indices: [2, 1, 0], signs: [-1, -1, -1] },
  LFS: { indices: [2, 1, 0], signs: [-1, 1, 1] },
  RFP: { indices: [2, 1, 0], signs: [1, -1, 1] },
  RFS: { indices: [2, 1, 0], signs: [1, 1, -1] },
  HFDR: { indices: [1, 0, 2], signs: [-1, 1, 1] },
  HFDL: { indices: [1, 0, 2], signs: [1, -1, 1] },
  FFDR: { indices: [1, 0, 2], signs: [-1, -1, -1] },
  FFDL: { indices: [1, 0, 2], signs: [1, 1, -1] },
  AFDR: { indices: [1, 2, 0], signs: [-1, 1, -1] },
  AFDL: { indices: [1, 2, 0], signs: [1, 1, 1] },
  PFDR: { indices: [1, 2, 0], signs: [-1, -1, 1] },
  PFDL: { indices: [1, 2, 0], signs: [1, -1, -1] },
});

/**
 * Convert BIDS sidecar metadata (ImagingFrequency in MHz, ShimSetting DAC list, TablePosition, PatientPosition)
 * into Shimming Toolbox isocenter (mm) and UI-unit coefsUsed dictionary when available.
 */
export function extractBidsScannerMetadata(sidecar, presetId = "siemens_prisma_fit") {
  if (!sidecar || typeof sidecar !== "object") {
    return { isocenter: [0, 0, 0], coefsUsed: null, hasTablePosition: false, hasShimSettings: false };
  }
  const preset = SCANNER_PRESETS[presetId] ?? SCANNER_PRESETS.generic_unconstrained;
  let isocenter = [0, 0, 0];
  let hasTablePosition = false;
  if (typeof sidecar.PatientPosition === "string" && sidecar.PatientPosition.trim() !== "") {
    const checkPos = sidecar.PatientPosition.trim().toUpperCase();
    if (!PATIENT_POSITION_TRANSFORMS[checkPos]) {
      throw new Error(`Unsupported BIDS PatientPosition '${sidecar.PatientPosition}'.`);
    }
  }
  if (Array.isArray(sidecar.TablePosition) && sidecar.TablePosition.length === 3) {
    const tp = sidecar.TablePosition.map(Number);
    if (!tp.every(Number.isFinite)) {
      throw new Error(`Invalid BIDS TablePosition: ${JSON.stringify(sidecar.TablePosition)}.`);
    }
    const pos = String(sidecar.PatientPosition || "HFS").trim().toUpperCase();
    const spec = PATIENT_POSITION_TRANSFORMS[pos];
    if (!spec) {
      throw new Error(`Unsupported BIDS PatientPosition '${sidecar.PatientPosition}'.`);
    }
    // Matches NiftiFile.get_isocenter(): table_position_ras[i] = signs[i] * tp[indices[i]], isocenter = -table_position_ras
    isocenter = [0, 1, 2].map((i) => -(spec.signs[i] * tp[spec.indices[i]]) || 0);
    hasTablePosition = true;
  }

  const coefsUsed = {};
  let hasShimSettings = false;
  if (typeof sidecar.ImagingFrequency === "number" && Number.isFinite(sidecar.ImagingFrequency) && sidecar.ImagingFrequency > 0) {
    coefsUsed["0"] = [sidecar.ImagingFrequency * 1e6];
    hasShimSettings = true;
  }
  if (Array.isArray(sidecar.ShimSetting) && preset.dacConstraints) {
    const raw = sidecar.ShimSetting.map(Number);
    if (raw.length >= 3 && raw.slice(0, 3).every(Number.isFinite)) {
      const ui1 = preset.coef_channel_minmax[1];
      const dac1 = preset.dacConstraints[1];
      coefsUsed["1"] = [0, 1, 2].map((i) => (raw[i] * (ui1[i][1] - ui1[i][0])) / (2 * dac1[i]));
      hasShimSettings = true;
    }
    if (raw.length >= 8 && raw.slice(3, 8).every(Number.isFinite)) {
      const ui2 = preset.coef_channel_minmax[2];
      const dac2 = preset.dacConstraints[2];
      coefsUsed["2"] = [0, 1, 2, 3, 4].map((i) => (raw[3 + i] * (ui2[i][1] - ui2[i][0])) / (2 * dac2[i]));
      hasShimSettings = true;
    }
  }

  return {
    isocenter,
    coefsUsed: hasShimSettings ? coefsUsed : null,
    hasTablePosition,
    hasShimSettings,
  };
}

/**
 * Build flattened per-channel [min, max] delta bounds for a scanner preset and selected orders.
 * Strictly validates schemas, channel counts, and absolute-vs-delta order-0 normalization.
 */
export function resolveScannerBounds(presetId, orders, { externalConstraints = null, coefsUsed = null } = {}) {
  const preset = SCANNER_PRESETS[presetId] ?? SCANNER_PRESETS.generic_unconstrained;
  const manuf = preset.manufacturer;
  const sortedOrders = [...new Set(orders)].sort((a, b) => a - b);
  const bounds = [];

  if (externalConstraints != null) {
    if (typeof externalConstraints !== "object" || Array.isArray(externalConstraints)) {
      throw new Error("Scanner constraints JSON must be a JSON object.");
    }
    if (
      externalConstraints.coef_channel_minmax != null &&
      (typeof externalConstraints.coef_channel_minmax !== "object" ||
        Array.isArray(externalConstraints.coef_channel_minmax))
    ) {
      throw new Error("Scanner constraints coef_channel_minmax must be a JSON object.");
    }
    if (
      externalConstraints.coefs_used != null &&
      (typeof externalConstraints.coefs_used !== "object" || Array.isArray(externalConstraints.coefs_used))
    ) {
      throw new Error("Scanner constraints coefs_used must be a JSON object.");
    }
  }
  if (coefsUsed != null && (typeof coefsUsed !== "object" || Array.isArray(coefsUsed))) {
    throw new Error("Scanner coefsUsed must be an object keyed by spherical harmonic order.");
  }

  for (const order of sortedOrders) {
    const key = String(order);
    const nCh = channelsPerOrder(order, manuf);
    const ext = externalConstraints?.coef_channel_minmax?.[key];
    if (ext != null) {
      if (!Array.isArray(ext) || ext.length !== nCh) {
        throw new Error(
          `Scanner constraints for order ${order} (${manuf}) must specify ${nCh} channel bound pairs, got ${Array.isArray(ext) ? ext.length : typeof ext}.`
        );
      }
    }

    const extUsed = externalConstraints?.coefs_used?.[key];
    if (extUsed != null && (!Array.isArray(extUsed) || extUsed.length !== nCh)) {
      throw new Error(
        `Scanner coefs_used for order ${order} must specify ${nCh} values, got ${Array.isArray(extUsed) ? extUsed.length : typeof extUsed}.`
      );
    }
    const sidecarUsed = coefsUsed?.[key] ?? null;
    if (sidecarUsed != null && (!Array.isArray(sidecarUsed) || sidecarUsed.length !== nCh)) {
      throw new Error(
        `Scanner baseline coefsUsed for order ${order} must specify ${nCh} values, got ${Array.isArray(sidecarUsed) ? sidecarUsed.length : typeof sidecarUsed}.`
      );
    }
    const fromExternalUsed = extUsed != null;
    const usedArr = extUsed ?? sidecarUsed;

    for (let i = 0; i < nCh; i += 1) {
      const usedRaw = usedArr?.[i];
      if (usedRaw !== null && usedRaw !== undefined && (typeof usedRaw !== "number" || !Number.isFinite(usedRaw))) {
        throw new Error(`Invalid scanner coefs_used value for order ${order}, channel ${i}: ${JSON.stringify(usedRaw)}.`);
      }
      const hasUsed = typeof usedRaw === "number" && Number.isFinite(usedRaw);

      let lo;
      let hi;
      if (ext != null) {
        [lo, hi] = parseBoundPair(ext[i], `scanner order ${order} channel ${i}`);
        if (order === 0) {
          const loFinite = Number.isFinite(lo);
          const hiFinite = Number.isFinite(hi);
          const loAbs = loFinite && lo > 1e6;
          const hiAbs = hiFinite && hi > 1e6;
          if ((loAbs && hiFinite && !hiAbs) || (hiAbs && loFinite && !loAbs)) {
            throw new Error(
              `Ambiguous order-0 scanner bounds [${lo}, ${hi}] Hz mix absolute Larmor and delta frequency units.`
            );
          }
          const isAbsBounds = loAbs || hiAbs;
          const isAbsUsed = hasUsed && usedRaw > 1e6;
          if (isAbsBounds) {
            if (!isAbsUsed) {
              throw new Error(
                `Order-0 scanner bounds [${lo}, ${hi}] Hz are absolute Larmor frequencies and require an absolute center frequency in coefs_used["0"] (or BIDS ImagingFrequency).`
              );
            }
            if (loFinite) lo -= usedRaw;
            if (hiFinite) hi -= usedRaw;
          } else if (isAbsUsed) {
            // External order-0 bounds are delta Hz (e.g. [-100, 100]), whereas usedRaw is an absolute Larmor frequency (> 1 MHz).
            // Reject if explicitly paired inside the same JSON; if ImagingFrequency came from BIDS sidecar, keep delta bounds unshifted!
            if (fromExternalUsed) {
              throw new Error(
                `Incompatible order-0 constraint units: delta bounds [${lo}, ${hi}] Hz cannot be shifted by absolute coefs_used["0"] (${usedRaw} Hz).`
              );
            }
          } else if (hasUsed) {
            if (loFinite) lo -= usedRaw;
            if (hiFinite) hi -= usedRaw;
          }
        } else if (hasUsed) {
          if (Number.isFinite(lo)) lo -= usedRaw;
          if (Number.isFinite(hi)) hi -= usedRaw;
        }
      } else if (order === 0 && hasUsed && usedRaw > 1e6 && preset.absoluteF0Bounds) {
        // Normalize absolute preset f0 bounds around the scanner's actual ImagingFrequency
        lo = preset.absoluteF0Bounds[0] - usedRaw;
        hi = preset.absoluteF0Bounds[1] - usedRaw;
      } else {
        [lo, hi] = parseBoundPair(preset.coef_channel_minmax[order]?.[i] ?? null, `preset order ${order} channel ${i}`);
        if (hasUsed) {
          if (order === 0 && usedRaw > 1e6) {
            // Preset has no absoluteF0Bounds (e.g. Philips/Generic): keep delta bounds centered at 0
          } else {
            if (Number.isFinite(lo)) lo -= usedRaw;
            if (Number.isFinite(hi)) hi -= usedRaw;
          }
        }
      }

      if (lo > hi) {
        throw new Error(`Invalid shifted bounds for scanner order ${order} channel ${i}: [${lo}, ${hi}].`);
      }
      bounds.push([lo, hi]);
    }
  }

  const coefSumMax =
    externalConstraints && Object.hasOwn(externalConstraints, "coef_sum_max")
      ? parseCoefSumMax(externalConstraints.coef_sum_max, externalConstraints.name || preset.name)
      : preset.coef_sum_max ?? Infinity;

  return {
    bounds,
    coefSumMax,
    preset,
  };
}
