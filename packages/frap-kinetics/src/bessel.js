// Exponentially scaled modified Bessel functions I0e(z) = exp(-|z|) * I0(z) and
// I1e(z) = exp(-|z|) * I1(z), plus the Soumpasis (1983) uniform-disk 2D diffusion
// FRAP recovery function and its exact analytic derivative.
//
// Chebyshev polynomial expansions for I0e / I1e follow the Cephes Math Library
// (Stephen L. Moshier, Release 2.8, 1984/2000; split at |z| = 8.0, double precision
// ~1e-15 relative accuracy across z in [0, 1e8]), matching scipy.special.i0e / i1e.

// Cephes i0e coefficients: A for |x| <= 8 (in variable t = x/2 - 2 on [-2, 2]),
// B for |x| > 8 (in variable t = 32/x - 2 on [-2, 2]).
const I0_A = [
  -4.4153416464793395e-18,
  3.3307945188222384e-17,
  -2.431279846547955e-16,
  1.715391285555133e-15,
  -1.1685332877993451e-14,
  7.676185498604936e-14,
  -4.856446783111929e-13,
  2.95505266312964e-12,
  -1.726826291441556e-11,
  9.675809035373237e-11,
  -5.189795601635263e-10,
  2.6598237246823866e-9,
  -1.300025009986248e-8,
  6.046995022541919e-8,
  -2.670793853940612e-7,
  0.0000011173875391201037,
  -0.0000044167383584587505,
  0.000016448448070728896,
  -0.00005754195010082104,
  0.00018850288509584165,
  -0.0005763755745385824,
  0.0016394756169413357,
  -0.004324309995050576,
  0.010546460394594998,
  -0.02373741480589947,
  0.04930528423967071,
  -0.09490109704804764,
  0.17162090152220877,
  -0.3046826723431984,
  0.6767952744094761,
];

const I0_B = [
  -7.233180487874754e-18,
  -4.830504485944182e-18,
  4.46562142029676e-17,
  3.461222867697461e-17,
  -2.8276239805165866e-16,
  -3.425485619677219e-16,
  1.7725601330565263e-15,
  3.8116806693526224e-15,
  -9.554846698828307e-15,
  -4.150569347287222e-14,
  1.54008621752141e-14,
  3.8527783827421426e-13,
  7.180124451383666e-13,
  -1.7941785315068062e-12,
  -1.3215811840447713e-11,
  -3.1499165279632416e-11,
  1.1889147107846439e-11,
  4.94060238824497e-10,
  3.3962320257083865e-9,
  2.266668990498178e-8,
  2.0489185894690638e-7,
  0.0000028913705208347567,
  0.00006889758346916825,
  0.0033691164782556943,
  0.8044904110141088,
];

// Cephes i1e coefficients: A for |x| <= 8, B for |x| > 8.
const I1_A = [
  2.7779141127610464e-18,
  -2.111421214358166e-17,
  1.5536319577362005e-16,
  -1.1055969477353862e-15,
  7.600684294735408e-15,
  -5.042185504727912e-14,
  3.223793365945575e-13,
  -1.9839743977649436e-12,
  1.1736186298890901e-11,
  -6.663489723502027e-11,
  3.625590281552117e-10,
  -1.8872497517228294e-9,
  9.381537386495773e-9,
  -4.445059128796328e-8,
  2.0032947535521353e-7,
  -8.568720264695455e-7,
  0.0000034702513081376785,
  -0.000013273163656039436,
  0.00004781565107550054,
  -0.00016176081582589674,
  0.0005122859561685758,
  -0.0015135724506312532,
  0.004156422944312888,
  -0.010564084894626197,
  0.024726449030626516,
  -0.05294598120809499,
  0.1026436586898471,
  -0.17641651835783406,
  0.25258718644363365,
];

const I1_B = [
  7.517296310842105e-18,
  4.414348323071708e-18,
  -4.650305368489354e-17,
  -3.209525921993424e-17,
  2.96262899764595e-16,
  3.3082023109209285e-16,
  -1.8803547755107825e-15,
  -3.8144030724370075e-15,
  1.0420276984128802e-14,
  4.272440016711951e-14,
  -2.1015418427726643e-14,
  -4.0835511110921974e-13,
  -7.198551776245908e-13,
  2.0356285441470896e-12,
  1.4125807436613782e-11,
  3.2526035830154884e-11,
  -1.8974958123505413e-11,
  -5.589743462196584e-10,
  -3.835380385964237e-9,
  -2.6314688468895196e-8,
  -2.512236237870209e-7,
  -0.000003882564808877691,
  -0.00011058893876262371,
  -0.009761097491361469,
  0.7785762350182801,
];

/**
 * Evaluate Chebyshev expansion sum_{k=0}^{n-1} c[k] T_k(x/2) on x in [-2, 2]
 * using Clenshaw's recurrence (Cephes `chbevl` convention, reversed array).
 */
function chbevl(x, coef) {
  let b0 = coef[0];
  let b1 = 0;
  let b2 = 0;
  for (let i = 1; i < coef.length; i++) {
    b2 = b1;
    b1 = b0;
    b0 = x * b1 - b2 + coef[i];
  }
  return 0.5 * (b0 - b2);
}

/**
 * Exponentially scaled modified Bessel function of the first kind, order 0:
 *   I0e(z) = exp(-|z|) * I0(z).
 * @param {number} z
 * @returns {number}
 */
export function besselI0e(z) {
  if (!Number.isFinite(z)) {
    return Number.isNaN(z) ? Number.NaN : 0;
  }
  const y = Math.abs(z);
  if (y <= 8.0) {
    return chbevl(0.5 * y - 2.0, I0_A);
  }
  return chbevl(32.0 / y - 2.0, I0_B) / Math.sqrt(y);
}

/**
 * Exponentially scaled modified Bessel function of the first kind, order 1:
 *   I1e(z) = exp(-|z|) * I1(z).
 * @param {number} z
 * @returns {number}
 */
export function besselI1e(z) {
  if (!Number.isFinite(z)) {
    return Number.isNaN(z) ? Number.NaN : 0;
  }
  const y = Math.abs(z);
  let ans;
  if (y === 0) {
    return 0;
  }
  if (y <= 8.0) {
    ans = chbevl(0.5 * y - 2.0, I1_A) * y;
  } else {
    ans = chbevl(32.0 / y - 2.0, I1_B) / Math.sqrt(y);
  }
  return z < 0 ? -ans : ans;
}

/**
 * Exact Soumpasis (1983) constants:
 *   phi_S(tau; tauD) = exp(-z) * (I0(z) + I1(z)) = I0e(z) + I1e(z), z = 2*tauD/tau
 *   phi_S = 0.5  <=>  z_half = 2.235658152648222
 *   t_half / tauD = 2 / z_half = 0.8945911509910064
 *   D * t_half / w^2 = 1 / (2 * z_half) = 0.2236477877477516
 */
export const SOUMPASIS_Z_HALF = 2.235658152648222;
export const SOUMPASIS_T_HALF_OVER_TAU_D = 2.0 / SOUMPASIS_Z_HALF;
export const SOUMPASIS_D_COEFF = 1.0 / (2.0 * SOUMPASIS_Z_HALF);

/**
 * Soumpasis (1983) normalized circular-bleach 2D lateral diffusion recovery basis:
 *   phi_S(tau; tauD) = 0 for tau <= 0, else I0e(2*tauD/tau) + I1e(2*tauD/tau).
 * @param {number} tau Post-bleach elapsed time (s)
 * @param {number} tauD Characteristic diffusion time w^2 / (4D) (s)
 * @returns {number}
 */
export function soumpasisPhi(tau, tauD) {
  if (tau <= 0) return 0;
  if (!(tauD > 0)) return 1;
  const z = (2.0 * tauD) / tau;
  if (!Number.isFinite(z)) return 0;
  return besselI0e(z) + besselI1e(z);
}

/**
 * Exact analytic partial derivative of phi_S(tau; tauD) with respect to tauD:
 *   d/dz [exp(-z)(I0(z) + I1(z))] = -I1e(z)/z
 *   => d/d(tauD) phi_S(tau; tauD) = (-I1e(z)/z) * (2/tau) = -I1e(2*tauD/tau) / tauD.
 * Zero at tau <= 0.
 * @param {number} tau
 * @param {number} tauD
 * @returns {number}
 */
export function soumpasisDPhiDTauD(tau, tauD) {
  if (tau <= 0 || !(tauD > 0)) return 0;
  const z = (2.0 * tauD) / tau;
  if (!Number.isFinite(z)) return 0;
  return -besselI1e(z) / tauD;
}
