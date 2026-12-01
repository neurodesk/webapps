/**
 * Simple-point test equivalent to Nighres' critical186LUT (used by
 * SimCortex's Bazin topology correction), computed on the fly instead of
 * shipping the 64 MiB table.
 *
 * Key layout (SimCortex bit_map): the 3×3×3 cube in C order (i·9 + j·3 + k),
 * centre (13) excluded; positions 0..12 → bits 0..12, 14..26 → bits 13..25.
 * A point is non-critical iff
 *   - the set voxels of the 26-neighbourhood form exactly one 18-connected
 *     component, and
 *   - the unset voxels of the 18-neighbourhood have exactly one 6-connected
 *     component that is 6-adjacent to the centre.
 * These rules reproduce all 2^26 LUT entries except 136 configurations that
 * the LUT marks critical; they are listed in LUT_CRITICAL_EXCEPTIONS, so the
 * function equals the LUT exactly (verified exhaustively, see the tests).
 */

const POS: [number, number, number][] = [];
for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) if (i * 9 + j * 3 + k !== 13) POS.push([i - 1, j - 1, k - 1]);

const N18 = new Uint32Array(26); // 18-adjacency between the 26 positions (bitmasks)
const N6 = new Uint32Array(26); // 6-adjacency
let IN18 = 0; // positions within the 18-neighbourhood of the centre
let FACE = 0; // the 6 face neighbours of the centre
for (let a = 0; a < 26; a++) {
  const p = POS[a];
  const s = Math.abs(p[0]) + Math.abs(p[1]) + Math.abs(p[2]);
  if (s <= 2) IN18 |= 1 << a;
  if (s === 1) FACE |= 1 << a;
  for (let b = 0; b < 26; b++) {
    if (a === b) continue;
    const q = POS[b];
    const d = [Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]), Math.abs(p[2] - q[2])];
    if (Math.max(d[0], d[1], d[2]) > 1) continue;
    const t = d[0] + d[1] + d[2];
    if (t <= 2) N18[a] |= 1 << b;
    if (t === 1) N6[a] |= 1 << b;
  }
}

function lowBit(m: number): number {
  return 31 - Math.clz32(m & -m);
}

/** Flood the component of `seed` within `set` using adjacency table `adj`. */
function flood(set: number, seed: number, adj: Uint32Array): number {
  let comp = 1 << seed;
  let frontier = comp;
  while (frontier) {
    let next = 0;
    let f = frontier;
    while (f) {
      const b = lowBit(f);
      f &= f - 1;
      next |= adj[b];
    }
    next &= set & ~comp;
    comp |= next;
    frontier = next;
  }
  return comp >>> 0;
}

/** Keys the Nighres LUT marks critical although the rules above call them simple. */
const LUT_CRITICAL_EXCEPTIONS = new Set<number>([
  305985, 322369, 371521, 387905, 437057, 453441, 502593, 518977, 830273, 846657,
  895809, 912193, 961345, 977729, 1026881, 1043265, 1349764, 1349892, 1350020, 1415300,
  1415428, 1415556, 1874052, 1874180, 1874308, 1939588, 1939716, 1939844, 4497985, 4498049,
  4498113, 4498241, 4500289, 4514369, 4514433, 4514497, 4514625, 4516673, 4629057, 4629121,
  4629185, 4629313, 4631361, 4645441, 4645505, 4645569, 4645697, 4647745, 5024577, 5040961,
  5155649, 5172033, 8694593, 8710977, 8760129, 8776513, 8825665, 8842049, 8891201, 8907585,
  9218881, 9235265, 9284417, 9300801, 9349953, 9366337, 9415489, 9431873, 12886593, 12886657,
  12886721, 12886849, 12888897, 12902977, 12903041, 12903105, 12903233, 12905281, 13017665, 13017729,
  13017793, 13017921, 13019969, 13034049, 13034113, 13034177, 13034305, 13036353, 13413185, 13429569,
  13544257, 13560641, 17083201, 17099585, 17148737, 17165121, 17214273, 17230657, 17279809, 17296193,
  17607489, 17623873, 17673025, 17689409, 17738561, 17754945, 17804097, 17820481, 25471809, 25488193,
  25537345, 25553729, 25602881, 25619265, 25668417, 25684801, 25996097, 26012481, 26061633, 26078017,
  26127169, 26143553, 26192705, 26209089, 34904196, 34904324, 34904452, 34969732, 34969860, 34969988,
  35428484, 35428612, 35428740, 35494020, 35494148, 35494276,
]);

/** True when adding the centre to the set encoded by `key` preserves topology. */
export function isNonCritical(key: number): boolean {
  const X = key >>> 0;
  if (X === 0) return false;
  // exactly one 18-component of X in N26*
  if (flood(X, lowBit(X), N18) !== X) return false;
  // exactly one 6-component of the complement in N18*, 6-adjacent to the centre
  const B = ~X & IN18 & 0x3ffffff;
  let faces = B & FACE;
  if (!faces) return false;
  const comp = flood(B, lowBit(faces), N6);
  faces &= ~comp;
  return faces === 0 && !LUT_CRITICAL_EXCEPTIONS.has(X);
}
