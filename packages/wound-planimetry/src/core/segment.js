// Pure DOM-free wound-bed segmentation in CIE L*a*b* colour space:
// border-connected non-skin clutter exclusion -> robust intact periwound skin
// reference -> pure contrast gate -> spatial prominence score -> Otsu +
// sensitivity bias -> border-aware 3x3 morphological closing & guarded
// opening -> transparency-aware hole filling -> component selection.

const MIN_CONTRAST_PEAK = 0.15;
const MIN_CONTRAST_SEPARATION = 0.12;
const CLUTTER_FRACTION_THRESHOLD = 0.05;

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

function countForeground(mask) {
  let total = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]) total++;
  }
  return total;
}

function medianOf(values) {
  if (!values.length) return null;
  values.sort((u, v) => u - v);
  return values[values.length >> 1];
}

function normalizeSeed(seed, width, height) {
  if (!Array.isArray(seed) || seed.length !== 2) return null;
  if (!Number.isFinite(seed[0]) || !Number.isFinite(seed[1])) return null;
  return [
    clamp(Math.round(seed[0]), 0, width - 1),
    clamp(Math.round(seed[1]), 0, height - 1),
  ];
}

/**
 * Identify non-skin background/clutter pixels (pitch-black room void, dim low-redness
 * room shadow, cool green/cyan/blue surgical gloves or drapes, achromatic white/grey
 * gauze or sheets, and yellow-olive non-skin cushions). Used strictly with a
 * border-seeded flood-fill so intact Fitzpatrick I–VI human skin and interior black
 * eschar / yellow slough inside a wound bed are never classified as background.
 */
export function isNonSkinBackgroundPixel(L, a, b) {
  const chroma = Math.hypot(a, b);
  // Protect warm high-chroma yellow slough so it is never flood-filled away even if
  // adjacent to gauze, gloves, or drapes.
  if (L >= 42 && a >= -12 && b >= 40 && chroma >= 40) return false;
  if (L < 14) return true;
  if (L < 28 && a < 5 && chroma < 16) return true;
  if (a < 3.0) return true;
  if (b < 1.0 && a < 10) return true;
  if (chroma < 7.0 && a < 5.0) return true;
  if (L > 88 && a < 4.0 && chroma < 12) return true;
  if (a < 9.0 && b > 28 && b < 40 && a < 0.28 * b) return true;
  return false;
}

function canFloodStep(L, a, b, fromIdx, toIdx) {
  // Never cross a sharp lightness cliff from bright/medium cloth or glove into dark eschar
  // (still allowing pitch-black cool room voids trapped behind drapes to flood-fill).
  if (L[fromIdx] >= 32 && L[toIdx] < 20 && (L[toIdx] >= 4.5 || a[toIdx] > 0.2)) return false;
  // Never cross from achromatic/cool/dark clutter into warm yellow slough.
  if (b[fromIdx] < 18 && b[toIdx] > 32 && a[toIdx] > -10) return false;
  return true;
}

/**
 * Detect border-connected non-skin room background, surgical gloves, hospital drapes
 * and gauze via 4-connected flood-fill from the image frame border. Also marks a
 * narrow foreground rim adjacent to dark room background (L* < 24) where 3D limb
 * silhouette falloff can otherwise mimic dark eschar.
 */
export function detectBorderBackground(L, a, b, width, height, opaque = null) {
  const count = width * height;
  const bg = new Uint8Array(count);
  let opaqueCount = 0;
  for (let i = 0; i < count; i++) {
    if (!opaque || opaque[i]) opaqueCount++;
  }
  if (opaqueCount === 0) {
    return {
      bg,
      bgCount: 0,
      fgMask: new Uint8Array(count),
      darkBgEdge: new Uint8Array(count),
      hasClutter: false,
    };
  }

  const stack = new Int32Array(count);
  let sp = 0;
  let bgCount = 0;
  const trySeed = (idx, fromIdx = -1) => {
    if (bg[idx]) return;
    if (opaque && !opaque[idx]) return;
    if (!isNonSkinBackgroundPixel(L[idx], a[idx], b[idx])) return;
    if (fromIdx >= 0 && !canFloodStep(L, a, b, fromIdx, idx)) return;
    bg[idx] = 1;
    stack[sp++] = idx;
    bgCount++;
  };

  for (let x = 0; x < width; x++) {
    trySeed(x);
    trySeed((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    trySeed(y * width);
    trySeed(y * width + (width - 1));
  }

  while (sp > 0) {
    const idx = stack[--sp];
    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) trySeed(idx - 1, idx);
    if (x + 1 < width) trySeed(idx + 1, idx);
    if (y > 0) trySeed(idx - width, idx);
    if (y + 1 < height) trySeed(idx + width, idx);
  }

  // Safety guard: never wipe uniformly dark/achromatic images (e.g. uniform black field).
  if (bgCount >= opaqueCount * 0.92) {
    bg.fill(0);
    bgCount = 0;
  }

  const fgMask = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    if ((!opaque || opaque[i]) && !bg[i]) fgMask[i] = 1;
  }

  const darkBgEdge = new Uint8Array(count);
  if (bgCount > 0) {
    const margin = Math.max(4, Math.min(12, Math.round(Math.min(width, height) * 0.015)));
    const dist = new Uint8Array(count);
    dist.fill(255);
    let head = 0;
    let tail = 0;
    for (let i = 0; i < count; i++) {
      if (bg[i] && L[i] < 24) {
        dist[i] = 0;
        stack[tail++] = i;
      }
    }
    while (head < tail) {
      const idx = stack[head++];
      const nextDist = dist[idx] + 1;
      if (nextDist > margin) continue;
      const x = idx % width;
      const y = (idx - x) / width;
      const push = (n) => {
        if (dist[n] === 255) {
          dist[n] = nextDist;
          if (fgMask[n]) darkBgEdge[n] = 1;
          stack[tail++] = n;
        }
      };
      if (x > 0) push(idx - 1);
      if (x + 1 < width) push(idx + 1);
      if (y > 0) push(idx - width);
      if (y + 1 < height) push(idx + width);
    }
  }

  const hasClutter = bgCount > opaqueCount * CLUTTER_FRACTION_THRESHOLD;
  return { bg, bgCount, fgMask, darkBgEdge, hasClutter };
}

function estimateLocalSkinLab(
  L,
  a,
  b,
  width,
  height,
  fgMask,
  darkBgEdge,
  cx,
  cy,
  rMin,
  rMax,
  excludeMask = null,
) {
  const stride = Math.max(1, Math.floor(Math.sqrt((width * height) / 40000)));
  const rMin2 = rMin * rMin;
  const rMax2 = rMax * rMax;
  const sampleL = [];
  const sampleA = [];
  const sampleB = [];
  const y0 = Math.max(0, Math.floor(cy - rMax));
  const y1 = Math.min(height - 1, Math.ceil(cy + rMax));
  const x0 = Math.max(0, Math.floor(cx - rMax));
  const x1 = Math.min(width - 1, Math.ceil(cx + rMax));

  for (let y = y0; y <= y1; y += stride) {
    const dy = y - cy;
    const dy2 = dy * dy;
    const row = y * width;
    for (let x = x0; x <= x1; x += stride) {
      const dx = x - cx;
      const d2 = dx * dx + dy2;
      if (d2 < rMin2 || d2 > rMax2) continue;
      const idx = row + x;
      if (!fgMask[idx] || (darkBgEdge && darkBgEdge[idx])) continue;
      if (excludeMask && excludeMask[idx]) continue;
      // Exclude obvious wound-bed pixels (intense granulation, black eschar, intense slough).
      if (a[idx] > 32 || L[idx] < 16 || b[idx] > 45) continue;
      sampleL.push(L[idx]);
      sampleA.push(a[idx]);
      sampleB.push(b[idx]);
    }
  }

  if (sampleL.length < 25) return null;
  return [medianOf(sampleL), medianOf(sampleA), medianOf(sampleB)];
}

function estimateForegroundSkinLab(L, a, b, width, height, opaque, fgMask, darkBgEdge) {
  const marginX = Math.max(1, Math.round(width * 0.08));
  const marginY = Math.max(1, Math.round(height * 0.08));
  const stride = Math.max(1, Math.floor(Math.sqrt((width * height) / 40000)));
  const borderL = [];
  const borderA = [];
  const borderB = [];
  let borderOpaque = 0;

  for (let y = 0; y < height; y += stride) {
    const inYBand = y < marginY || y >= height - marginY;
    for (let x = 0; x < width; x += stride) {
      if (!inYBand && x >= marginX && x < width - marginX) continue;
      const idx = y * width + x;
      if (opaque && !opaque[idx]) continue;
      borderOpaque++;
      if (!fgMask[idx]) continue;
      borderL.push(L[idx]);
      borderA.push(a[idx]);
      borderB.push(b[idx]);
    }
  }

  // Tightly cropped / synthetic wound image where the outer border is intact skin.
  if (borderOpaque > 0 && borderL.length >= borderOpaque * 0.65 && borderL.length >= 20) {
    return [medianOf(borderL), medianOf(borderA), medianOf(borderB)];
  }

  // Clinical photo with non-skin border clutter: sample intact-skin-like foreground pixels.
  const skinL = [];
  const skinA = [];
  const skinB = [];
  const allL = [];
  const allA = [];
  const allB = [];
  for (let y = 0; y < height; y += stride) {
    for (let x = 0; x < width; x += stride) {
      const idx = y * width + x;
      if (!fgMask[idx]) continue;
      allL.push(L[idx]);
      allA.push(a[idx]);
      allB.push(b[idx]);
      if ((!darkBgEdge || !darkBgEdge[idx]) && a[idx] <= 32 && L[idx] >= 16 && b[idx] <= 45) {
        skinL.push(L[idx]);
        skinA.push(a[idx]);
        skinB.push(b[idx]);
      }
    }
  }

  if (skinL.length >= 30) return [medianOf(skinL), medianOf(skinA), medianOf(skinB)];
  if (allL.length) return [medianOf(allL), medianOf(allA), medianOf(allB)];
  return null;
}

/**
 * Estimate surrounding intact skin CIE L*a*b* colour while excluding border-connected
 * non-skin clutter (dark room backgrounds, surgical gloves, hospital drapes and gauze).
 * Falls back cleanly to all opaque pixels when no separate foreground skin exists.
 * Returns null when the image has no opaque pixels.
 */
export function estimateBorderLab(L, a, b, width, height, opaque = null) {
  const { fgMask, darkBgEdge } = detectBorderBackground(L, a, b, width, height, opaque);
  return estimateForegroundSkinLab(L, a, b, width, height, opaque, fgMask, darkBgEdge);
}

/**
 * Compute Otsu threshold on a Float32Array with values in [0, 1], considering
 * only opaque pixels when an opacity mask is supplied. Uses midpoint tie-breaking
 * across equally optimal bins so clean bimodal fields split at their midpoint.
 * @param {Float32Array} values
 * @param {Uint8Array | null} [opaque]
 * @returns {number} threshold in [0, 1]
 */
export function otsuThreshold(values, opaque = null) {
  const bins = 256;
  const hist = new Uint32Array(bins);
  const len = values.length;
  let n = 0;

  for (let i = 0; i < len; i++) {
    if (opaque && !opaque[i]) continue;
    const bin = clamp(Math.floor(values[i] * 255 + 0.5), 0, 255);
    hist[bin]++;
    n++;
  }
  if (n === 0) return 0.5;

  let totalSum = 0;
  for (let i = 0; i < bins; i++) totalSum += i * hist[i];

  let sumB = 0;
  let wB = 0;
  let maxVariance = -1;
  let bestStart = 128;
  let bestEnd = 128;

  for (let i = 0; i < bins - 1; i++) {
    wB += hist[i];
    if (wB === 0) continue;
    const wF = n - wB;
    if (wF === 0) break;
    sumB += i * hist[i];
    const mB = sumB / wB;
    const mF = (totalSum - sumB) / wF;
    const diff = mB - mF;
    const variance = wB * wF * diff * diff;
    if (variance > maxVariance * (1 + 1e-12)) {
      maxVariance = variance;
      bestStart = i;
      bestEnd = i;
    } else if (maxVariance > 0 && variance >= maxVariance * (1 - 1e-12)) {
      bestEnd = i;
    }
  }
  if (maxVariance <= 0) return 1;
  return (0.5 * (bestStart + bestEnd) + 0.5) / 255;
}

function computeSeparation(values, mask, threshold) {
  let fgSum = 0;
  let fgCount = 0;
  let bgSum = 0;
  let bgCount = 0;
  for (let i = 0; i < values.length; i++) {
    if (mask && !mask[i]) continue;
    const v = values[i];
    if (v >= threshold) {
      fgSum += v;
      fgCount++;
    } else {
      bgSum += v;
      bgCount++;
    }
  }
  return fgCount > 0 && bgCount > 0 ? fgSum / fgCount - bgSum / bgCount : 0;
}

function pixelTissueEvidence(L, a, b, L0, a0, b0, hasClutter, onDarkBgEdge) {
  const dL = L - L0;
  const da = a - a0;
  const db = b - b0;

  if (!hasClutter) {
    const redRelative = clamp(da / 28, 0, 1);
    const contrast = clamp(Math.hypot(0.65 * dL, da, db) / 30, 0, 1);
    return Math.max(contrast, 0.7 * redRelative + 0.3 * contrast);
  }

  // Clinical photo with non-skin background clutter:
  // emphasize granulation redness, warm yellow slough, and interior black eschar while
  // suppressing 3D skin shading/glare and dark limb silhouette falloff along background borders.
  const redRelative = clamp(da / 24, 0, 1);
  const yellowRelative = b > 20 && a > -8 ? clamp(db / 28, 0, 1) : 0;
  const escharScale = Math.min(26, Math.max(12, L0 * 0.7));
  const escharDark = !onDarkBgEdge && L < 32
    ? clamp((L0 - L) / escharScale, 0, 1) * clamp((34 - L) / 14, 0, 1)
    : 0;

  const dLTerm = onDarkBgEdge ? 0 : dL < 0 ? 0.28 * (-dL) : 0.08 * dL;
  const daTerm = da > 0 ? da : 0;
  const dbTerm = db > 0 ? db : 0;
  const contrast = clamp(Math.hypot(dLTerm, daTerm, dbTerm) / 26, 0, 1);
  const tissueEvidence = Math.max(contrast, redRelative, 0.9 * yellowRelative, 0.95 * escharDark);
  return onDarkBgEdge ? tissueEvidence * 0.45 : tissueEvidence;
}

/**
 * Compute pure colour/intensity contrast evidence relative to surrounding intact skin
 * WITHOUT any spatial weighting or absolute-redness bias, excluding border-connected
 * non-skin room/glove/drape/gauze clutter, and verify genuine foreground-background
 * separation before spatial weighting is ever applied.
 */
export function computeContrastEvidence(colors, width, height, backgroundInfo = null) {
  const { L, a, b, opaque = null } = colors;
  const count = width * height;
  const evidence = new Float32Array(count);
  const bgInfo = backgroundInfo ?? detectBorderBackground(L, a, b, width, height, opaque);
  const { fgMask, darkBgEdge, hasClutter } = bgInfo;
  const borderLab = estimateForegroundSkinLab(L, a, b, width, height, opaque, fgMask, darkBgEdge);

  if (!borderLab) {
    return {
      evidence,
      borderLab: null,
      hasContrast: false,
      peakEvidence: 0,
      separation: 0,
      backgroundInfo: bgInfo,
    };
  }

  const [L0, a0, b0] = borderLab;
  let peakEvidence = 0;

  for (let i = 0; i < count; i++) {
    if (!fgMask[i]) continue;
    const ev = pixelTissueEvidence(L[i], a[i], b[i], L0, a0, b0, hasClutter, Boolean(darkBgEdge[i]));
    evidence[i] = ev;
    if (ev > peakEvidence) peakEvidence = ev;
  }

  if (peakEvidence < MIN_CONTRAST_PEAK) {
    return {
      evidence,
      borderLab,
      hasContrast: false,
      peakEvidence,
      separation: 0,
      backgroundInfo: bgInfo,
    };
  }

  const pureOtsu = otsuThreshold(evidence, fgMask);
  const separation = computeSeparation(evidence, fgMask, pureOtsu);
  const hasContrast = separation >= MIN_CONTRAST_SEPARATION;
  return { evidence, borderLab, hasContrast, peakEvidence, separation, backgroundInfo: bgInfo };
}

function buildProminenceScore(
  colors,
  width,
  height,
  skinLab,
  { fgMask, darkBgEdge, hasClutter },
  focus = null,
  isSeeded = false,
) {
  const { L, a, b } = colors;
  const count = width * height;
  const score = new Float32Array(count);
  if (!skinLab) return score;
  const [L0, a0, b0] = skinLab;

  const focusPt = normalizeSeed(focus, width, height);
  const hasFocus = focusPt !== null;
  const cx = hasFocus ? focusPt[0] : (width - 1) * 0.5;
  const cy = hasFocus ? focusPt[1] : (height - 1) * 0.5;
  const invHalfW = 2 / Math.max(1, width);
  const invHalfH = 2 / Math.max(1, height);
  const sigma = isSeeded ? (hasClutter ? 0.45 : 0.75) : (hasFocus && hasClutter ? 0.55 : 0.9);
  const invTwoSigmaSq = 0.5 / (sigma * sigma);
  const spatialBase = isSeeded ? 0.30 : (hasFocus && hasClutter ? 0.40 : 0.55);
  const spatialGain = 1 - spatialBase;

  for (let y = 0; y < height; y++) {
    const dy = (y - cy) * invHalfH;
    const dy2 = dy * dy;
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (!fgMask[idx]) continue;
      const dx = (x - cx) * invHalfW;
      const spatial = spatialBase + spatialGain * Math.exp(-(dx * dx + dy2) * invTwoSigmaSq);
      const tissueEvidence = pixelTissueEvidence(
        L[idx],
        a[idx],
        b[idx],
        L0,
        a0,
        b0,
        hasClutter,
        Boolean(darkBgEdge[idx]),
      );
      score[idx] = spatial * tissueEvidence;
    }
  }
  return score;
}

/**
 * Compute normalized [0, 1] wound-bed prominence score combining elevated redness (a*),
 * chromatic/lightness contrast against surrounding intact skin, and central (or seed)
 * spatial weighting. Transparent and border-connected non-skin clutter pixels score 0.
 */
export function woundProminenceMap(
  colors,
  width,
  height,
  seed = null,
  borderLabOverride = undefined,
  backgroundInfo = null,
) {
  const { L, a, b, opaque = null } = colors;
  const bgInfo = backgroundInfo ?? detectBorderBackground(L, a, b, width, height, opaque);
  const skinLab = borderLabOverride !== undefined
    ? borderLabOverride
    : estimateForegroundSkinLab(L, a, b, width, height, opaque, bgInfo.fgMask, bgInfo.darkBgEdge);
  if (!skinLab) return new Float32Array(width * height);
  return buildProminenceScore(colors, width, height, skinLab, bgInfo, seed, normalizeSeed(seed, width, height) !== null);
}

/** 3x3 binary dilation (never expands into transparent pixels). */
export function dilate3x3(mask, width, height, opaque = null) {
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(height - 1, y + 1);
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (opaque && !opaque[idx]) continue;
      if (mask[idx]) {
        out[idx] = 1;
        continue;
      }
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(width - 1, x + 1);
      let hit = 0;
      for (let ny = y0; ny <= y1 && !hit; ny++) {
        const nRow = ny * width;
        for (let nx = x0; nx <= x1; nx++) {
          if (mask[nRow + nx]) {
            hit = 1;
            break;
          }
        }
      }
      out[idx] = hit;
    }
  }
  return out;
}

/**
 * Border-aware 3x3 binary erosion: out-of-bounds and transparent neighbours are
 * clamped/ignored rather than treated as 0, so foreground masks touching the
 * image frame are never clipped.
 */
export function erode3x3(mask, width, height, opaque = null) {
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(height - 1, y + 1);
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (!mask[idx] || (opaque && !opaque[idx])) continue;
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(width - 1, x + 1);
      let allSet = 1;
      for (let ny = y0; ny <= y1 && allSet; ny++) {
        const nRow = ny * width;
        for (let nx = x0; nx <= x1; nx++) {
          const nIdx = nRow + nx;
          if (opaque && !opaque[nIdx]) continue;
          if (!mask[nIdx]) {
            allSet = 0;
            break;
          }
        }
      }
      out[idx] = allSet;
    }
  }
  return out;
}

/**
 * Border-aware 3x3 morphological closing (dilate then erode).
 * Border pixels that were foreground in `mask` clamp out-of-bounds neighbours
 * to 1 (no border clipping), while border pixels that were background in `mask`
 * clamp out-of-bounds neighbours to 0 so near-border noise specks are never
 * fused onto the image frame.
 */
export function morphClose3x3(mask, width, height, opaque = null) {
  const dilated = dilate3x3(mask, width, height, opaque);
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const onYBorder = y === 0 || y === height - 1;
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(height - 1, y + 1);
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (!dilated[idx] || (opaque && !opaque[idx])) continue;
      if ((onYBorder || x === 0 || x === width - 1) && !mask[idx]) continue;
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(width - 1, x + 1);
      let allSet = 1;
      for (let ny = y0; ny <= y1 && allSet; ny++) {
        const nRow = ny * width;
        for (let nx = x0; nx <= x1; nx++) {
          const nIdx = nRow + nx;
          if (opaque && !opaque[nIdx]) continue;
          if (!dilated[nIdx]) {
            allSet = 0;
            break;
          }
        }
      }
      out[idx] = allSet;
    }
  }
  return out;
}

/** 3x3 morphological opening (erode then dilate). */
export function morphOpen3x3(mask, width, height, opaque = null) {
  return dilate3x3(erode3x3(mask, width, height, opaque), width, height, opaque);
}

/**
 * Fill interior 4-connected opaque background holes not connected to the image
 * border or to any transparent pixel.
 */
export function fillHoles(mask, width, height, opaque = null) {
  const count = width * height;
  const visited = new Uint8Array(count);
  const queue = new Int32Array(count);
  let head = 0;
  let tail = 0;

  const enqueue = (idx) => {
    if (!visited[idx] && (!mask[idx] || (opaque && !opaque[idx]))) {
      visited[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < width; x++) {
    enqueue(x);
    enqueue((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    enqueue(y * width);
    enqueue(y * width + (width - 1));
  }
  if (opaque) {
    for (let i = 0; i < count; i++) {
      if (!opaque[i]) enqueue(i);
    }
  }

  while (head < tail) {
    const idx = queue[head++];
    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) enqueue(idx - 1);
    if (x + 1 < width) enqueue(idx + 1);
    if (y > 0) enqueue(idx - width);
    if (y + 1 < height) enqueue(idx + width);
  }

  const out = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    if (!visited[i] && (!opaque || opaque[i])) out[i] = 1;
  }
  return out;
}

/**
 * Select the single 4-connected component containing the seed (or closest to it,
 * recording seedFallback = true), or when unseeded the highest-scoring central
 * component.
 */
export function selectWoundComponent(mask, score, width, height, seed = null) {
  const count = width * height;
  const labels = new Int32Array(count);
  const queue = new Int32Array(count);
  const components = [];
  let nextLabel = 0;

  const seedPt = normalizeSeed(seed, width, height);
  const hasSeed = seedPt !== null;
  const sx = hasSeed ? seedPt[0] : (width - 1) * 0.5;
  const sy = hasSeed ? seedPt[1] : (height - 1) * 0.5;

  for (let start = 0; start < count; start++) {
    if (!mask[start] || labels[start]) continue;
    const id = ++nextLabel;
    labels[start] = id;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;

    let area = 0;
    let sumX = 0;
    let sumY = 0;
    let sumScore = 0;
    let borderTouch = 0;
    let minSeedDistSq = Infinity;
    let containsSeed = false;

    while (head < tail) {
      const idx = queue[head++];
      const x = idx % width;
      const y = (idx - x) / width;
      area++;
      sumX += x;
      sumY += y;
      sumScore += score ? score[idx] : 1;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) borderTouch++;
      if (hasSeed) {
        if (x === sx && y === sy) containsSeed = true;
        const d2 = (x - sx) * (x - sx) + (y - sy) * (y - sy);
        if (d2 < minSeedDistSq) minSeedDistSq = d2;
      }

      if (x > 0 && mask[idx - 1] && !labels[idx - 1]) {
        labels[idx - 1] = id;
        queue[tail++] = idx - 1;
      }
      if (x + 1 < width && mask[idx + 1] && !labels[idx + 1]) {
        labels[idx + 1] = id;
        queue[tail++] = idx + 1;
      }
      if (y > 0 && mask[idx - width] && !labels[idx - width]) {
        labels[idx - width] = id;
        queue[tail++] = idx - width;
      }
      if (y + 1 < height && mask[idx + width] && !labels[idx + width]) {
        labels[idx + width] = id;
        queue[tail++] = idx + width;
      }
    }

    components.push({
      id,
      area,
      cx: sumX / area,
      cy: sumY / area,
      meanScore: sumScore / area,
      borderFraction: borderTouch / Math.max(1, 2 * (width + height)),
      containsSeed,
      minSeedDistSq,
    });
  }

  const out = new Uint8Array(count);
  if (!components.length) return { mask: out, seedFallback: false };

  let chosen = null;
  let seedFallback = false;
  if (hasSeed) {
    chosen = components.find((comp) => comp.containsSeed) ?? null;
    if (!chosen) {
      seedFallback = true;
      chosen = components.reduce((best, comp) => (comp.minSeedDistSq < best.minSeedDistSq ? comp : best));
    }
  } else {
    const centerX = (width - 1) * 0.5;
    const centerY = (height - 1) * 0.5;
    const scaleX = Math.max(1, width * 0.42);
    const scaleY = Math.max(1, height * 0.42);
    let bestRank = -Infinity;
    for (const comp of components) {
      const dx = (comp.cx - centerX) / scaleX;
      const dy = (comp.cy - centerY) / scaleY;
      const centerWeight = Math.exp(-0.5 * (dx * dx + dy * dy));
      // Penalise large frame-spanning border regions when an interior wound exists.
      const borderPenalty = comp.borderFraction > 0.35 ? 0.2 : 1;
      const rank = comp.meanScore * Math.sqrt(comp.area) * (0.25 + 0.75 * centerWeight) * borderPenalty;
      if (rank > bestRank) {
        bestRank = rank;
        chosen = comp;
      }
    }
  }

  const targetId = chosen.id;
  for (let i = 0; i < count; i++) {
    if (labels[i] === targetId) out[i] = 1;
  }
  return { mask: out, seedFallback };
}

function buildLocalForegroundMask(fgMask, width, height, cx, cy, radius) {
  const out = new Uint8Array(width * height);
  const r2 = radius * radius;
  const y0 = Math.max(0, Math.floor(cy - radius));
  const y1 = Math.min(height - 1, Math.ceil(cy + radius));
  const x0 = Math.max(0, Math.floor(cx - radius));
  const x1 = Math.min(width - 1, Math.ceil(cx + radius));
  let count = 0;
  for (let y = y0; y <= y1; y++) {
    const dy = y - cy;
    const dy2 = dy * dy;
    const row = y * width;
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx;
      if (dx * dx + dy2 <= r2 && fgMask[row + x]) {
        out[row + x] = 1;
        count++;
      }
    }
  }
  return count >= 40 ? out : null;
}

function maskCentroidAndArea(mask, width, height) {
  let area = 0;
  let sumX = 0;
  let sumY = 0;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (mask[row + x]) {
        area++;
        sumX += x;
        sumY += y;
      }
    }
  }
  return {
    area,
    centroid: area > 0 ? [sumX / area, sumY / area] : null,
  };
}

function thresholdAndClean(score, fgMask, otsuMask, width, height, sensitivity, seedPt) {
  const count = width * height;
  const otsu = otsuThreshold(score, otsuMask);
  const threshold = clamp(otsu - sensitivity, 0.02, 0.98);
  const binary = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    if (fgMask[i] && score[i] >= threshold) binary[i] = 1;
  }

  const closed = morphClose3x3(binary, width, height, fgMask);
  const opened = morphOpen3x3(closed, width, height, fgMask);

  // Preserve small or narrow high-contrast wounds if opening erases the mask or seeded pixel.
  const seedErased = seedPt !== null
    && closed[seedPt[1] * width + seedPt[0]] === 1
    && opened[seedPt[1] * width + seedPt[0]] === 0;
  const cleaned = countForeground(opened) > 0 && !seedErased ? opened : closed;
  const filled = fillHoles(cleaned, width, height, fgMask);
  const { mask, seedFallback } = selectWoundComponent(filled, score, width, height, seedPt);
  return { mask, otsu, threshold, seedFallback };
}

function selectPeakCore(score, fgMask, width, height, pass1Otsu, maxScore) {
  const count = width * height;
  for (const frac of [0.78, 0.62]) {
    const coreThresh = Math.max(pass1Otsu, frac * maxScore);
    const coreBin = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      if (fgMask[i] && score[i] >= coreThresh) coreBin[i] = 1;
    }
    const coreClean = morphOpen3x3(morphClose3x3(coreBin, width, height, fgMask), width, height, fgMask);
    const { mask: coreMask } = selectWoundComponent(coreClean, score, width, height, null);
    const stats = maskCentroidAndArea(coreMask, width, height);
    if (stats.area >= 16 && stats.centroid) {
      return { coreMask, ...stats };
    }
  }
  return null;
}

/**
 * Full wound-bed segmentation pipeline from precomputed CIE L*a*b* + opacity arrays.
 * @param {{ L: Float32Array, a: Float32Array, b: Float32Array, opaque?: Uint8Array }} colors
 * @param {number} width
 * @param {number} height
 * @param {{ sensitivity?: number, seed?: [number, number] | null }} [options]
 */
export function segmentWound(colors, width, height, { sensitivity = 0, seed = null } = {}) {
  const count = width * height;
  const { L, a, b } = colors;
  const { borderLab, hasContrast, backgroundInfo } = computeContrastEvidence(colors, width, height);

  if (!hasContrast) {
    return {
      mask: new Uint8Array(count),
      score: new Float32Array(count),
      otsuThreshold: 0,
      threshold: 0,
      seedFallback: false,
      hasContrast: false,
    };
  }

  const { fgMask, darkBgEdge, hasClutter } = backgroundInfo;
  const seedPt = normalizeSeed(seed, width, height);
  const minDim = Math.min(width, height);

  if (hasClutter && seedPt !== null) {
    const seedIdx = seedPt[1] * width + seedPt[0];
    if (fgMask[seedIdx]) {
      const localSkin = estimateLocalSkinLab(
        L,
        a,
        b,
        width,
        height,
        fgMask,
        darkBgEdge,
        seedPt[0],
        seedPt[1],
        Math.max(12, minDim * 0.08),
        Math.max(40, minDim * 0.34),
      );
      const skinLab = localSkin ?? borderLab;
      const score = buildProminenceScore(colors, width, height, skinLab, backgroundInfo, seedPt, true);
      const localMask = buildLocalForegroundMask(fgMask, width, height, seedPt[0], seedPt[1], Math.max(48, minDim * 0.36));
      let otsuMask = fgMask;
      if (localMask) {
        let localPeak = 0;
        for (let i = 0; i < count; i++) {
          if (localMask[i] && score[i] > localPeak) localPeak = score[i];
        }
        const localOtsu = otsuThreshold(score, localMask);
        const localSep = computeSeparation(score, localMask, localOtsu);
        if (localPeak >= MIN_CONTRAST_PEAK && localSep >= MIN_CONTRAST_SEPARATION) {
          otsuMask = localMask;
        }
      }
      const { mask, otsu, threshold, seedFallback } = thresholdAndClean(
        score,
        fgMask,
        otsuMask,
        width,
        height,
        sensitivity,
        seedPt,
      );
      return { mask, score, otsuThreshold: otsu, threshold, seedFallback, hasContrast: true };
    }
  }

  let score = buildProminenceScore(colors, width, height, borderLab, backgroundInfo, seedPt, seedPt !== null);
  let otsuMask = fgMask;

  // Unseeded clinical photo with border clutter: refine intact periwound skin around the
  // Pass-1 high-confidence wound core so distant shadows/floors never bias the threshold.
  if (hasClutter && seedPt === null) {
    let maxScore = 0;
    for (let i = 0; i < count; i++) {
      if (score[i] > maxScore) maxScore = score[i];
    }
    const pass1Otsu = otsuThreshold(score, fgMask);
    const core = selectPeakCore(score, fgMask, width, height, pass1Otsu, maxScore);
    if (core) {
      const rCore = Math.sqrt(core.area / Math.PI);
      const localSkin = estimateLocalSkinLab(
        L,
        a,
        b,
        width,
        height,
        fgMask,
        darkBgEdge,
        core.centroid[0],
        core.centroid[1],
        Math.max(10, rCore * 0.8),
        Math.max(48, Math.min(minDim * 0.34, rCore * 3.2)),
        core.coreMask,
      );
      if (localSkin) {
        const refinedScore = buildProminenceScore(
          colors,
          width,
          height,
          localSkin,
          backgroundInfo,
          core.centroid,
          false,
        );
        const localMask = buildLocalForegroundMask(
          fgMask,
          width,
          height,
          core.centroid[0],
          core.centroid[1],
          Math.max(48, Math.min(minDim * 0.36, rCore * 3.5)),
        );
        score = refinedScore;
        if (localMask) {
          let localPeak = 0;
          for (let i = 0; i < count; i++) {
            if (localMask[i] && score[i] > localPeak) localPeak = score[i];
          }
          const localOtsu = otsuThreshold(score, localMask);
          const localSep = computeSeparation(score, localMask, localOtsu);
          if (localPeak >= MIN_CONTRAST_PEAK && localSep >= MIN_CONTRAST_SEPARATION) {
            otsuMask = localMask;
          }
        }
      }
    }
  }

  const { mask, otsu, threshold, seedFallback } = thresholdAndClean(
    score,
    fgMask,
    otsuMask,
    width,
    height,
    sensitivity,
    seedPt,
  );
  return { mask, score, otsuThreshold: otsu, threshold, seedFallback, hasContrast: true };
}
