// Pure pixel painters for the viewer colour-scale legend: visual-field polar angle wheels
// (using the exact same polarWheelFraction mapping as the 3D surface/volume overlay) and
// continuous horizontal colour bars. Zero DOM, unit-tested under Node.
import { polarWheelFraction } from "./display.js";

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Paints an antialiased visual-field polar-angle wheel (`size x size` RGBA pixels ready for
 * `putImageData`), where top = upper vertical meridian (+90°), bottom = lower vertical (-90°),
 * right = right horizontal meridian (0°), and left = left horizontal meridian (±180°).
 *
 * `side === "lh"` (or visual-field unmirrored) paints the LH wheel; `side === "rh"` paints the
 * mirrored RH wheel so contralateral horizontal meridians share the exact same colour.
 */
export function paintPolarWheel(lutRgba, size = 56, { side = "lh" } = {}) {
  const pixels = new Uint8ClampedArray(size * size * 4);
  const cx = size / 2;
  const cy = size / 2;
  const radius = size / 2 - 1;
  const innerRadius = radius * 0.22;

  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      const x = col + 0.5 - cx;
      const y = row + 0.5 - cy;
      const dist = Math.hypot(x, y);
      const outerCov = clamp(radius - dist + 0.5, 0, 1);
      const innerCov = clamp(dist - innerRadius + 0.5, 0, 1);
      const coverage = outerCov * innerCov;
      if (coverage <= 0) continue;

      // Canvas y points down, so atan2(-y, x) puts +90° (upper vertical meridian) at the top.
      const thetaDeg = (Math.atan2(-y, x) * 180) / Math.PI;
      const u = polarWheelFraction(thetaDeg, side);
      const idx = Math.min(255, Math.max(0, Math.round(u * 255)));
      const at = (row * size + col) * 4;
      pixels[at] = lutRgba[idx * 4];
      pixels[at + 1] = lutRgba[idx * 4 + 1];
      pixels[at + 2] = lutRgba[idx * 4 + 2];
      pixels[at + 3] = Math.round(lutRgba[idx * 4 + 3] * coverage);
    }
  }
  return { width: size, height: size, data: pixels };
}

/** Paints a horizontal continuous colour bar (`width x height` RGBA pixels) from a 256-entry LUT. */
export function paintColorRamp(lutRgba, width = 256, height = 10) {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let col = 0; col < width; col += 1) {
    const frac = width > 1 ? col / (width - 1) : 0;
    const idx = Math.min(255, Math.max(0, Math.round(frac * 255)));
    const r = lutRgba[idx * 4];
    const g = lutRgba[idx * 4 + 1];
    const b = lutRgba[idx * 4 + 2];
    const a = lutRgba[idx * 4 + 3];
    for (let row = 0; row < height; row += 1) {
      const at = (row * width + col) * 4;
      pixels[at] = r;
      pixels[at + 1] = g;
      pixels[at + 2] = b;
      pixels[at + 3] = a;
    }
  }
  return { width, height, data: pixels };
}
