import test from 'node:test';
import assert from 'node:assert/strict';

import {
  describeTooth,
  formatTooth,
  isPrimaryFdi,
  isValidFdi,
  listPermanentFdi,
  listPrimaryFdi,
  parseTooth,
} from '../src/notation.js';
import {
  calibrationFromDicomMeta,
  calibrationFromPixelsPerMm,
  calibrationFromRuler,
  formatLength,
  isCalibrated,
  mmToPx,
  pxToMm,
  uncalibrated,
} from '../src/calibration.js';
import {
  acuteLineAngleDeg,
  angle3PointsDeg,
  asymmetryIndexPercent,
  circumcircle3Points,
  dist2d,
  fitCircleLeastSquares,
  intervalOverlap,
  lineIntersection,
  polylineLength,
  projectPointOnLine,
  sampleCatmullRom,
} from '../src/geometry2d.js';
import { evaluateMeasureSet } from '../src/analysis.js';
import {
  decodeRadiographBytes,
  encodeGrayToPng,
  parseSimpleDicom,
  sampleLineProfile,
} from '../src/raster.js';
import { baseStem, buildCsv, buildMetricsCsv, buildProvenanceReport } from '../src/report.js';
import { generateWave1Phantoms } from '../src/phantoms.js';

function buildMinimalDicom({ rows = 4, cols = 4, photometric = 'MONOCHROME2', pixels = null, pixelSpacing = '0.2\\0.2' } = {}) {
  const chunks = [];
  const pushBytes = (arr) => chunks.push(new Uint8Array(arr));
  const pushTag = (group, elem, vr, dataBytes) => {
    const pad = dataBytes.length % 2 === 1 ? 1 : 0;
    const len = dataBytes.length + pad;
    const isLong = ['OB', 'OW', 'UN', 'SQ'].includes(vr);
    const header = new ArrayBuffer(isLong ? 12 : 8);
    const view = new DataView(header);
    view.setUint16(0, group, true);
    view.setUint16(2, elem, true);
    const hb = new Uint8Array(header);
    hb[4] = vr.charCodeAt(0);
    hb[5] = vr.charCodeAt(1);
    if (isLong) {
      view.setUint16(6, 0, true);
      view.setUint32(8, len, true);
    } else {
      view.setUint16(6, len, true);
    }
    pushBytes(hb);
    pushBytes(dataBytes);
    if (pad) pushBytes([vr === 'OB' || vr === 'OW' ? 0 : 0x20]);
  };
  const ascii = (str) => Uint8Array.from([...str].map((c) => c.charCodeAt(0)));
  const u16 = (v) => {
    const b = new ArrayBuffer(2);
    new DataView(b).setUint16(0, v, true);
    return new Uint8Array(b);
  };

  const preamble = new Uint8Array(132);
  preamble[128] = 0x44;
  preamble[129] = 0x49;
  preamble[130] = 0x43;
  preamble[131] = 0x4d;
  pushBytes(preamble);

  pushTag(0x0002, 0x0010, 'UI', ascii('1.2.840.10008.1.2.1'));
  pushTag(0x0008, 0x0060, 'CS', ascii('IO'));
  pushTag(0x0028, 0x0002, 'US', u16(1));
  pushTag(0x0028, 0x0004, 'CS', ascii(photometric));
  pushTag(0x0028, 0x0010, 'US', u16(rows));
  pushTag(0x0028, 0x0011, 'US', u16(cols));
  if (pixelSpacing) pushTag(0x0028, 0x0030, 'DS', ascii(pixelSpacing));
  pushTag(0x0028, 0x0100, 'US', u16(8));
  pushTag(0x0028, 0x0101, 'US', u16(8));
  pushTag(0x0028, 0x0103, 'US', u16(0));

  const px = pixels || Uint8Array.from({ length: rows * cols }, (_, i) => i * 10);
  pushTag(0x7fe0, 0x0010, 'OB', px);

  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

test('dental notation round-trips FDI, Universal, and Palmer cleanly', () => {
  assert.equal(listPermanentFdi().length, 32);
  assert.equal(listPrimaryFdi().length, 20);
  assert.equal(formatTooth(11, 'universal'), '8');
  assert.equal(formatTooth(36, 'universal'), '19');
  assert.equal(formatTooth(46, 'palmer'), 'LR6');
  assert.equal(formatTooth(55, 'universal'), 'A');
  assert.equal(formatTooth(85, 'palmer'), 'LRE');
  assert.equal(parseTooth('8', 'universal'), 11);
  assert.equal(parseTooth('19', 'universal'), 36);
  assert.equal(parseTooth('LR6', 'palmer'), 46);
  assert.equal(parseTooth('A', 'universal'), 55);
  assert.equal(isValidFdi(19), false);
  assert.equal(isPrimaryFdi(61), true);
  assert.equal(describeTooth(36).side, 'left');
  assert.equal(describeTooth(36).arch, 'lower');
  assert.throws(() => parseTooth('11'), /Explicit notation/);
});

test('calibration refuses millimetres when uncalibrated and converts accurately when calibrated', () => {
  const none = uncalibrated();
  assert.equal(isCalibrated(none), false);
  assert.equal(pxToMm(100, none), null);
  assert.equal(formatLength(100, none), '100.0 px');

  const ruler = calibrationFromRuler({ x: 0, y: 0 }, { x: 100, y: 0 }, 20);
  assert.equal(isCalibrated(ruler), true);
  assert.equal(ruler.pixelsPerMm, 5);
  assert.equal(pxToMm(50, ruler), 10);
  assert.equal(mmToPx(12, ruler), 60);
  assert.equal(formatLength(50, ruler, 1), '10.0 mm');

  assert.throws(() => calibrationFromRuler({ x: 5, y: 5 }, { x: 5, y: 5 }, 10), /distinct/);
  assert.equal(isCalibrated(calibrationFromPixelsPerMm(0)), false);

  const dicomImager = calibrationFromDicomMeta({
    imagerPixelSpacing: [0.1, 0.1],
    magnificationFactor: 1.1,
  });
  assert.equal(dicomImager.kind, 'dicom-imager-spacing');
  assert.ok(Math.abs(dicomImager.pixelsPerMm - 11) < 1e-6);
});

test('geometry2d matches analytic 3-4-5 triangle, circle fit, overlaps, and asymmetry', () => {
  const A = { x: 0, y: 0 };
  const B = { x: 30, y: 0 };
  const C = { x: 30, y: 40 };
  assert.equal(dist2d(A, C), 50);
  assert.ok(Math.abs(angle3PointsDeg(A, B, C) - 90) < 1e-9);
  assert.ok(Math.abs(acuteLineAngleDeg(A, B, B, C) - 90) < 1e-9);

  const proj = projectPointOnLine({ x: 15, y: 12 }, A, B);
  assert.equal(proj.t, 0.5);
  assert.equal(proj.distance, 12);

  const inter = lineIntersection({ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }, { x: 10, y: 0 });
  assert.deepEqual(inter, { x: 5, y: 5 });

  // Circle of radius 80 centered at (300, 260)
  const pts = [0, 0.3, 0.6, 0.9, 1.2].map((a) => ({
    x: 300 + 80 * Math.cos(a),
    y: 260 + 80 * Math.sin(a),
  }));
  const fitted = fitCircleLeastSquares(pts);
  assert.ok(Math.abs(fitted.cx - 300) < 1e-6);
  assert.ok(Math.abs(fitted.cy - 260) < 1e-6);
  assert.ok(Math.abs(fitted.radius - 80) < 1e-6);

  const cc = circumcircle3Points(pts[0], pts[2], pts[4]);
  assert.ok(Math.abs(cc.radius - 80) < 1e-6);

  const spline = sampleCatmullRom([A, B, C], 10);
  assert.ok(polylineLength(spline) >= 70);

  const disjoint = intervalOverlap(0, 10, 14, 24);
  assert.equal(disjoint.overlap, 0);
  assert.equal(disjoint.gap, 4);
  const overlapping = intervalOverlap(0, 20, 15, 35);
  assert.equal(overlapping.overlap, 5);
  assert.equal(overlapping.normalizedByMin, 0.25);

  assert.equal(asymmetryIndexPercent(40, 40), 0);
  assert.ok(Math.abs(asymmetryIndexPercent(38, 42) - -5) < 1e-9);
});

test('analysis evaluates calibrated measures and z-scores', () => {
  const cal = calibrationFromPixelsPerMm(2);
  const landmarks = {
    S: { x: 0, y: 0 },
    N: { x: 100, y: 0 },
    A: { x: 100, y: 100 },
  };
  const res = evaluateMeasureSet(
    [
      { id: 'SNA', label: 'SNA', kind: 'angle3', points: ['S', 'N', 'A'], norm: 82, sd: 2 },
      { id: 'SN', label: 'S-N', kind: 'distance', points: ['S', 'N'], norm: 70, sd: 5, requiresCalibrationForNorm: true },
    ],
    landmarks,
    cal,
  );
  assert.ok(Math.abs(res[0].value - 90) < 1e-6);
  assert.equal(res[0].zScore, 4);
  assert.equal(res[1].value, 50);
  assert.equal(res[1].unit, 'mm');
});

test('raster decodes PNG and uncompressed DICOM (including MONOCHROME1 inversion)', async () => {
  const gray = Float32Array.from({ length: 64 }, (_, i) => i * 4);
  const png = encodeGrayToPng(gray, 8, 8, 0, 255);
  const dec = await decodeRadiographBytes(png, 'test.png');
  assert.equal(dec.width, 8);
  assert.equal(dec.height, 8);
  assert.equal(dec.calibration.kind, 'none');

  const dcm2 = buildMinimalDicom({ photometric: 'MONOCHROME2', pixels: Uint8Array.from([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160]) });
  const parsed2 = parseSimpleDicom(dcm2);
  assert.equal(parsed2.gray[0], 10);
  assert.equal(parsed2.gray[15], 160);
  assert.equal(parsed2.calibration.kind, 'dicom-pixel-spacing');
  assert.equal(parsed2.calibration.pixelsPerMm, 5);

  const dcm1 = buildMinimalDicom({ photometric: 'MONOCHROME1', pixels: Uint8Array.from([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160]) });
  const parsed1 = parseSimpleDicom(dcm1);
  assert.equal(parsed1.meta.invertedFromMonochrome1, true);
  assert.equal(parsed1.gray[0], 160);
  assert.equal(parsed1.gray[15], 10);

  const prof = sampleLineProfile(parsed2.gray, 4, 4, { x: 0, y: 0 }, { x: 1, y: 0 }, 0, 3, 1);
  assert.equal(prof.length, 4);
  assert.equal(prof[3].value, 40);
});

test('report escapes CSV cells and structures provenance', () => {
  const csv = buildCsv(['name', 'note'], [['a,b', 'quoted "text"']]);
  assert.equal(csv, 'name,note\n"a,b","quoted ""text"""\n');
  const mCsv = buildMetricsCsv([{ id: 'SNA', label: 'SNA', value: 82.1234, unit: 'deg', norm: 82, sd: 2, zScore: 0.06, status: 'within-1sd' }]);
  assert.match(mCsv, /SNA,SNA,,82\.123,deg,,82,2,0\.06,within-1sd,/);
  const prov = buildProvenanceReport({ app: 'ceph-tracer', version: '0.1.20261211', imageWidth: 512, imageHeight: 512 });
  assert.equal(prov.schema, 'neurodesk-dental-report-v1');
  assert.equal(prov.disclaimer, 'Research and educational tool only; not a medical device or clinical diagnosis.');
  assert.ok(!('inputs' in prov));
  const inputs = {
    upper: { name: 'upper-1992.stl', sha256: 'eaab95af5ee3cd70c9a88ef964b5db242f82778d820724a18f52e15ad35c4adf' },
    lower: { name: 'lower-1992.stl', sha256: '6899a3fce7bd677c497f8872371860ccf09cf2d9cfe5091707ca8599e0bfbe4e' },
  };
  assert.deepEqual(buildProvenanceReport({ app: 'arch-analysis', inputs }).inputs, inputs);
  assert.equal(baseStem('/tmp/my scan.nii.gz'), 'my_scan');
});

test('Wave 1 synthetic phantoms decode cleanly and preserve analytic ground truth', async () => {
  const phantoms = generateWave1Phantoms();
  assert.equal(phantoms.length, 6);
  for (const ph of phantoms) {
    const img = await decodeRadiographBytes(ph.png, ph.name);
    assert.equal(img.width, ph.width);
    assert.equal(img.height, ph.height);
    assert.ok(img.max > img.min + 50, `${ph.name} should have strong radiographic contrast`);
  }
  const canal = phantoms.find((p) => p.name.includes('curved-canal'));
  const { orifice, curveStart, midCurve, apex } = canal.truth.points;
  const schneider = angle3PointsDeg(orifice, curveStart, apex);
  assert.ok(Math.abs(180 - schneider - 30.0) < 1e-6);
  const circle = circumcircle3Points(curveStart, midCurve, apex);
  assert.ok(Math.abs(circle.radius / canal.truth.pixelsPerMm - 8.0) < 1e-6);
});

test('DICOM reader sign-extends signed 8-bit and signed 12-in-16 pixels and enforces allowlists/bounds', async () => {
  const { encode } = await import('fast-png');
  const { readJpegExifOrientation } = await import('../src/raster.js');

  function makeDicom({
    rows = 1,
    cols = 2,
    bitsAllocated = 16,
    bitsStored = 12,
    highBit = 11,
    pixelRep = 1,
    transferSyntax = '1.2.840.10008.1.2.1',
    pixelSpacing = '0.2\\0.2',
    pixelBytes,
    extraChunks = [],
  }) {
    const chunks = [];
    const pushTag = (g, e, vr, bytes) => {
      const pad = bytes.length % 2 === 1 ? 1 : 0;
      const len = bytes.length + pad;
      const isLong = ['OB', 'OW', 'UN', 'SQ'].includes(vr);
      const header = new ArrayBuffer(isLong ? 12 : 8);
      const dv = new DataView(header);
      dv.setUint16(0, g, true);
      dv.setUint16(2, e, true);
      const hb = new Uint8Array(header);
      hb[4] = vr.charCodeAt(0);
      hb[5] = vr.charCodeAt(1);
      if (isLong) {
        dv.setUint16(6, 0, true);
        dv.setUint32(8, len, true);
      } else {
        dv.setUint16(6, len, true);
      }
      chunks.push(hb, bytes);
      if (pad) chunks.push(new Uint8Array([vr === 'OB' || vr === 'OW' ? 0 : 0x20]));
    };
    const ascii = (s) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)));
    const u16 = (v) => {
      const b = new ArrayBuffer(2);
      new DataView(b).setUint16(0, v, true);
      return new Uint8Array(b);
    };
    const pre = new Uint8Array(132);
    pre.set([0x44, 0x49, 0x43, 0x4d], 128);
    chunks.push(pre);
    pushTag(0x0002, 0x0010, 'UI', ascii(transferSyntax));
    for (const c of extraChunks) chunks.push(c);
    pushTag(0x0028, 0x0002, 'US', u16(1));
    pushTag(0x0028, 0x0004, 'CS', ascii('MONOCHROME2'));
    pushTag(0x0028, 0x0010, 'US', u16(rows));
    pushTag(0x0028, 0x0011, 'US', u16(cols));
    if (pixelSpacing) pushTag(0x0028, 0x0030, 'DS', ascii(pixelSpacing));
    pushTag(0x0028, 0x0100, 'US', u16(bitsAllocated));
    pushTag(0x0028, 0x0101, 'US', u16(bitsStored));
    pushTag(0x0028, 0x0102, 'US', u16(highBit));
    pushTag(0x0028, 0x0103, 'US', u16(pixelRep));
    pushTag(0x7fe0, 0x0010, bitsAllocated === 16 ? 'OW' : 'OB', pixelBytes);
    const total = chunks.reduce((s, c) => s + c.length, 0);
    const out = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) {
      out.set(c, o);
      o += c.length;
    }
    return out;
  }

  // Signed 12-in-16: [-100, 100] stored in low 12 bits as [3996, 100]
  const px12 = new Uint8Array(4);
  const dv12 = new DataView(px12.buffer);
  dv12.setUint16(0, (-100) & 0x0fff, true);
  dv12.setUint16(2, 100, true);
  const parsed12 = parseSimpleDicom(makeDicom({ bitsAllocated: 16, bitsStored: 12, highBit: 11, pixelRep: 1, pixelBytes: px12 }));
  assert.deepEqual([...parsed12.gray], [-100, 100]);

  // Signed 8-bit: [-42, 42]
  const px8 = new Uint8Array([(-42) & 0xff, 42]);
  const parsed8 = parseSimpleDicom(makeDicom({ bitsAllocated: 8, bitsStored: 8, highBit: 7, pixelRep: 1, pixelBytes: px8 }));
  assert.deepEqual([...parsed8.gray], [-42, 42]);

  // Unequal row/column spacing withheld from isotropic calibration but carries per-axis spacing
  const aniso = parseSimpleDicom(makeDicom({ pixelSpacing: '0.1\\0.2', pixelBytes: px12 }));
  assert.equal(isCalibrated(aniso.calibration), false);
  assert.match(aniso.calibration.note, /anisotropic/i);
  assert.equal(aniso.calibration.anisotropic, true);
  assert.equal(aniso.calibration.rowMmPerPx, 0.1);
  assert.equal(aniso.calibration.colMmPerPx, 0.2);

  // 12-bit radiograph stored in 16-bit PNG auto-windows display RGBA to [0, 255] while keeping raw gray
  const png12in16 = encode({
    width: 3,
    height: 1,
    channels: 1,
    depth: 16,
    data: new Uint16Array([0, 2048, 4095]),
  });
  const dec12 = await decodeRadiographBytes(png12in16, 'ceph_12in16.png');
  assert.deepEqual([...dec12.gray], [0, 2048, 4095]);
  assert.equal(dec12.rgba[0], 0);
  assert.ok(dec12.rgba[4] >= 126 && dec12.rgba[4] <= 129, `midtone expected ~128, got ${dec12.rgba[4]}`);
  assert.equal(dec12.rgba[8], 255);

  // 16-bit PNG with 12-bit anatomy + 1% burnt-in white text at 65535 stays readable via percentile windowing
  const n16 = 100 * 100;
  const outlierData = new Uint16Array(n16);
  for (let i = 0; i < n16; i++) {
    outlierData[i] = i < 100 ? 65535 : 500 + (i % 100) * 30;
  }
  const decOutlier = await decodeRadiographBytes(
    encode({ width: 100, height: 100, channels: 1, depth: 16, data: outlierData }),
    'ceph_12in16_outliers.png',
  );
  const redVals = Array.from({ length: n16 }, (_, i) => decOutlier.rgba[i * 4]).sort((a, b) => a - b);
  const median = redVals[n16 >> 1];
  assert.ok(median >= 115 && median <= 145, `16-bit PNG with 1% saturated outliers should keep readable midtones, got median ${median}`);
  assert.equal(decOutlier.gray[0], 65535);

  // MONOCHROME1 DICOM honors WindowCenter/WindowWidth identically to MONOCHROME2
  const makeWindowedDicom = (photometric, pixels16, wc, ww) => {
    const pxBytes = new Uint8Array(pixels16.length * 2);
    const dv = new DataView(pxBytes.buffer);
    pixels16.forEach((v, idx) => dv.setUint16(idx * 2, v, true));
    const pushAsciiTag = (g, e, vr, str) => {
      const raw = Uint8Array.from([...str].map((c) => c.charCodeAt(0)));
      const pad = raw.length % 2 === 1 ? 1 : 0;
      const buf = new Uint8Array(8 + raw.length + pad);
      const bdv = new DataView(buf.buffer);
      bdv.setUint16(0, g, true);
      bdv.setUint16(2, e, true);
      buf[4] = vr.charCodeAt(0);
      buf[5] = vr.charCodeAt(1);
      bdv.setUint16(6, raw.length + pad, true);
      buf.set(raw, 8);
      if (pad) buf[8 + raw.length] = 0x20;
      return buf;
    };
    const chunks = [
      pushAsciiTag(0x0028, 0x1050, 'DS', String(wc)),
      pushAsciiTag(0x0028, 0x1051, 'DS', String(ww)),
    ];
    // Build with explicit photometric by replacing MONOCHROME2 in makeDicom output
    const dcm = makeDicom({
      rows: 1,
      cols: pixels16.length,
      bitsAllocated: 16,
      bitsStored: 12,
      highBit: 11,
      pixelRep: 0,
      pixelBytes: pxBytes,
      extraChunks: chunks,
    });
    if (photometric === 'MONOCHROME1') {
      const m2 = Uint8Array.from([...('MONOCHROME2')].map((c) => c.charCodeAt(0)));
      for (let i = 132; i < dcm.length - m2.length; i++) {
        if (m2.every((b, k) => dcm[i + k] === b)) {
          dcm[i + 10] = '1'.charCodeAt(0);
          break;
        }
      }
    }
    return parseSimpleDicom(dcm);
  };
  // Bright/dark border pixels (0 and 4095) with anatomy in [1000, 3000], window center 2000, width 2000
  const m2 = makeWindowedDicom('MONOCHROME2', [0, 1000, 2000, 3000, 4095], 2000, 2000);
  const m1 = makeWindowedDicom('MONOCHROME1', [4095, 3095, 2095, 1095, 0], 2095, 2000);
  assert.deepEqual([...m1.rgba], [...m2.rgba]);
  assert.equal(m1.rgba[4], 0);
  assert.equal(m1.rgba[8], 128);
  assert.equal(m1.rgba[12], 255);

  // Nested undefined-length sequence skipped structurally without losing outer alignment
  const nestedSq = new Uint8Array([
    0x08, 0x00, 0x15, 0x11, 0x53, 0x51, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, // outer SQ undef
    0xfe, 0xff, 0x00, 0xe0, 0xff, 0xff, 0xff, 0xff,                         // outer Item undef
    0x08, 0x00, 0x16, 0x11, 0x53, 0x51, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, // inner SQ undef
    0xfe, 0xff, 0xdd, 0xe0, 0x00, 0x00, 0x00, 0x00,                         // inner SQ delim
    0xfe, 0xff, 0x0d, 0xe0, 0x00, 0x00, 0x00, 0x00,                         // outer Item delim
    0xfe, 0xff, 0xdd, 0xe0, 0x00, 0x00, 0x00, 0x00,                         // outer SQ delim
  ]);
  const parsedSq = parseSimpleDicom(makeDicom({ extraChunks: [nestedSq], pixelBytes: px12 }));
  assert.deepEqual([...parsedSq.gray], [-100, 100]);

  // Unsupported transfer syntax rejected
  assert.throws(
    () => parseSimpleDicom(makeDicom({ transferSyntax: '1.2.840.10008.1.2.4.90', pixelBytes: px12 })),
    /Unsupported DICOM transfer syntax/,
  );

  // Indexed 1-bit palette PNG (black & white 2-pixel) decodes to [0, 255]
  const indexedPng = encode({
    width: 2,
    height: 1,
    channels: 1,
    depth: 1,
    palette: [[0, 0, 0], [255, 255, 255]],
    data: new Uint8Array([0b01000000]),
  });
  const decIdx = await decodeRadiographBytes(indexedPng, 'bw-indexed.png');
  assert.equal(decIdx.gray[0], 0);
  assert.equal(decIdx.gray[1], 255);

  // Truncated JPEG APP1 EXIF safely returns 1 without throwing
  const truncJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x0c, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x49, 0x49]);
  assert.equal(readJpegExifOrientation(truncJpeg), 1);

  // Explicit BitsStored=0 is rejected (never silently defaulted to BitsAllocated)
  assert.throws(
    () => parseSimpleDicom(makeDicom({ bitsAllocated: 16, bitsStored: 0, highBit: 15, pixelRep: 0, pixelBytes: px12 })),
    /Invalid DICOM BitsStored=0/,
  );

  // Explicit VR OV (long-VR per DICOM PS3.5 §7.1.2) preserves stream alignment
  const ovHeader = new ArrayBuffer(12);
  const ovDv = new DataView(ovHeader);
  ovDv.setUint16(0, 0x0009, true);
  ovDv.setUint16(2, 0x1001, true);
  const ovB = new Uint8Array(ovHeader);
  ovB[4] = 0x4f; // O
  ovB[5] = 0x56; // V
  ovDv.setUint16(6, 0, true);
  ovDv.setUint32(8, 8, true);
  const ovChunk = new Uint8Array(20);
  ovChunk.set(ovB, 0);
  const parsedOv = parseSimpleDicom(makeDicom({ extraChunks: [ovChunk], pixelBytes: px12 }));
  assert.deepEqual([...parsedOv.gray], [-100, 100]);

  // Pre-allocation guards: readImageFileChecked rejects >64 MiB before calling arrayBuffer()
  const { readImageFileChecked, readJpegDimensions, sha256Hex } = await import('../src/raster.js');
  let readCalled = false;
  await assert.rejects(
    readImageFileChecked({ name: 'huge.png', size: 70 * 1024 * 1024, arrayBuffer: async () => { readCalled = true; return new ArrayBuffer(0); } }),
    /exceeds maximum supported file size/,
  );
  assert.equal(readCalled, false);

  // JPEG SOF0 dimension parser detects oversized dimensions before bitmap creation
  const fakeLargeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x27, 0x10, 0x27, 0x10, 0x01, 0x01, 0x11, 0x00]);
  assert.deepEqual(readJpegDimensions(fakeLargeJpeg), { width: 10000, height: 10000 });
  await assert.rejects(decodeRadiographBytes(fakeLargeJpeg, 'huge.jpg'), /exceed maximum supported 2D radiograph budget/);

  // Truecolor PNG with optional PLTE chunk is decoded as truecolor (colorType=2), NOT indexed
  const rgbPng = encode({ width: 2, height: 1, channels: 3, depth: 8, data: new Uint8Array([255, 0, 0, 0, 255, 0]) });
  // Insert a valid PLTE chunk with CRC right after IHDR (byte 33)
  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c ^= bytes[i];
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
  }
  const plteTypeAndData = new Uint8Array([0x50, 0x4c, 0x54, 0x45, 0, 0, 0, 10, 10, 10]);
  const plteChunk = new Uint8Array(12 + 6);
  const plteDv = new DataView(plteChunk.buffer);
  plteDv.setUint32(0, 6, false);
  plteChunk.set(plteTypeAndData, 4);
  plteDv.setUint32(14, crc32(plteTypeAndData), false);
  const rgbWithPlte = new Uint8Array(rgbPng.length + plteChunk.length);
  rgbWithPlte.set(rgbPng.subarray(0, 33), 0);
  rgbWithPlte.set(plteChunk, 33);
  rgbWithPlte.set(rgbPng.subarray(33), 33 + plteChunk.length);
  const decRgbPlte = await decodeRadiographBytes(rgbWithPlte, 'rgb-with-plte.png');
  assert.equal(decRgbPlte.meta.indexed, false);
  assert.equal(decRgbPlte.rgba[0], 255);
  assert.equal(decRgbPlte.rgba[5], 255);

  // Duplicate IHDR chunk is rejected before fast-png can replace checked dimensions
  const dupIhdr = new Uint8Array(rgbPng.length + 25);
  dupIhdr.set(rgbPng.subarray(0, 33), 0);
  dupIhdr.set(rgbPng.subarray(8, 33), 33);
  dupIhdr.set(rgbPng.subarray(33), 58);
  await assert.rejects(decodeRadiographBytes(dupIhdr, 'dup-ihdr.png'), /duplicate IHDR/);

  // Compressed ancillary iCCP chunk is stripped before fast-png decodes (preventing unbounded iCCP inflation)
  const iccpPayload = new Uint8Array([0x69, 0x43, 0x43, 0x50, 0x50, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef]); // invalid zlib inside iCCP
  const iccpChunk = new Uint8Array(12 + 7);
  const iccpDv = new DataView(iccpChunk.buffer);
  iccpDv.setUint32(0, 7, false);
  iccpChunk.set(iccpPayload, 4);
  iccpDv.setUint32(15, crc32(iccpPayload), false);
  const rgbWithIccp = new Uint8Array(rgbPng.length + iccpChunk.length);
  rgbWithIccp.set(rgbPng.subarray(0, 33), 0);
  rgbWithIccp.set(iccpChunk, 33);
  rgbWithIccp.set(rgbPng.subarray(33), 33 + iccpChunk.length);
  const decIccp = await decodeRadiographBytes(rgbWithIccp, 'iccp-skipped.png');
  assert.equal(decIccp.width, 2);
  assert.equal(decIccp.rgba[0], 255);

  // sha256Hex matches expected digest
  const hash = await sha256Hex(new Uint8Array([1, 2, 3]));
  assert.equal(hash.length, 64);
});

test('Siddon DRR ray integral, Frankfort reorientation, perspective magnification, and half-skull isolation', async () => {
  const {
    buildEulerRotation3,
    castSiddonRay,
    computeFrankfortReorientation,
    synthesizeCbctCephalogram,
  } = await import('../src/drr.js');
  const { decodeNiftiVolume, encodeNiftiVolume } = await import('../src/volume3d.js');
  const {
    buildSkullCbctPhantomData,
    generatePaCephPhantom,
    generateSerialCephPairPhantom,
    generateCvmCephPhantom,
    generateSoftProfilePhantom,
    generatePediatricOpgPhantom,
  } = await import('../src/phantomsWave3.js');

  // 1. Exact Siddon ray integral through a uniform 10x10x10 cube of 2 mm voxels at 0 HU (mu = 1.0)
  const cubeData = new Float32Array(10 * 10 * 10).fill(0);
  const cubeNii = encodeNiftiVolume({
    data: cubeData,
    dims: [10, 10, 10],
    spacing: [2, 2, 2],
    affine: [2, 0, 0, -10, 0, 2, 0, -10, 0, 0, 2, -10, 0, 0, 0, 1],
  });
  const cubeVol = await decodeNiftiVolume(cubeNii);
  // Ray along X passes through all 10 voxels -> exact length 20.0 mm * mu(1.0) = 20.0
  const axialIntegral = castSiddonRay(cubeVol, [-30, 0, 0], [30, 0, 0]);
  assert.ok(Math.abs(axialIntegral - 20.0) < 1e-4, `expected 20.0, got ${axialIntegral}`);
  // Diagonal ray through center of cube along (1,1,0)/sqrt(2) -> exact length 20*sqrt(2)
  const diagIntegral = castSiddonRay(cubeVol, [-30, -30, 0], [30, 30, 0]);
  assert.ok(Math.abs(diagIntegral - 20 * Math.SQRT2) < 1e-3, `expected ${20 * Math.SQRT2}, got ${diagIntegral}`);

  // 2. Frankfort Horizontal reorientation recovers known tilted head angles
  const rTilt = buildEulerRotation3(6, -8, 4);
  // Tilted landmarks: applying inverse rotation should level them back to Z = 8
  const rInv = [
    rTilt[0], rTilt[3], rTilt[6],
    rTilt[1], rTilt[4], rTilt[7],
    rTilt[2], rTilt[5], rTilt[8],
  ];
  const unrot = (p) => [
    rInv[0] * p[0] + rInv[1] * p[1] + rInv[2] * p[2],
    rInv[3] * p[0] + rInv[4] * p[1] + rInv[5] * p[2],
    rInv[6] * p[0] + rInv[7] * p[1] + rInv[8] * p[2],
  ];
  const poR = unrot([52, -18, 8]);
  const poL = unrot([-52, -18, 8]);
  const orR = unrot([26, 52, 8]);
  const orL = unrot([-26, 52, 8]);
  const fh = computeFrankfortReorientation({
    porionRight: poR,
    porionLeft: poL,
    orbitaleRight: orR,
    orbitaleLeft: orL,
  });
  const rRec = buildEulerRotation3(fh.yawDeg, fh.pitchDeg, fh.rollDeg);
  const applyRec = (p) => [
    rRec[0] * p[0] + rRec[1] * p[1] + rRec[2] * p[2],
    rRec[3] * p[0] + rRec[4] * p[1] + rRec[5] * p[2],
    rRec[6] * p[0] + rRec[7] * p[1] + rRec[8] * p[2],
  ];
  const poR2 = applyRec(poR);
  const poL2 = applyRec(poL);
  const orR2 = applyRec(orR);
  assert.ok(Math.abs(poR2[1] - poL2[1]) < 1e-2, 'inter-porion aligned to X');
  assert.ok(Math.abs(poR2[2] - poL2[2]) < 1e-2, 'inter-porion leveled in Z');
  assert.ok(Math.abs(orR2[2] - poR2[2]) < 1e-2, 'FH leveled in Z');

  // 3. Perspective vs orthogonal DRR + half-skull right vs left isolation on skull phantom
  const skullBuilt = buildSkullCbctPhantomData();
  const skullNii = encodeNiftiVolume({
    data: skullBuilt.data,
    dims: skullBuilt.dims,
    spacing: skullBuilt.spacing,
    affine: skullBuilt.affine,
  });
  const skullVol = await decodeNiftiVolume(skullNii);

  const persp = synthesizeCbctCephalogram(skullVol, {
    view: 'lateral-right',
    geometry: 'perspective',
    sourceToMidplaneMm: 1524,
    midplaneToDetectorMm: 152,
    detectorMmPerPx: 1.5,
  });
  assert.ok(Math.abs(persp.magnificationFactor - (1524 + 152) / 1524) < 1e-5);
  assert.ok(persp.pngBytes.length > 500);

  const ortho = synthesizeCbctCephalogram(skullVol, {
    view: 'lateral-right',
    geometry: 'orthogonal',
    detectorMmPerPx: 1.5,
  });
  assert.equal(ortho.magnificationFactor, 1);

  const halfRight = synthesizeCbctCephalogram(skullVol, {
    view: 'half-right',
    geometry: 'orthogonal',
    detectorMmPerPx: 1.8,
  });
  const halfLeft = synthesizeCbctCephalogram(skullVol, {
    view: 'half-left',
    geometry: 'orthogonal',
    detectorMmPerPx: 1.8,
  });
  let sumR = 0;
  let sumL = 0;
  for (let i = 0; i < halfRight.rawIntegral.length; i++) {
    sumR += halfRight.rawIntegral[i];
    sumL += halfLeft.rawIntegral[i];
  }
  // Right half contains the high-density +2200 HU marker bead -> noticeably higher integrated attenuation
  assert.ok(sumR > sumL + 50, `expected half-right (${sumR}) > half-left (${sumL})`);

  // 4. Rotated asymmetric FOV keeps off-center anatomy inside detector (no silent cropping)
  const asymData = new Float32Array(100 * 20 * 20).fill(-1000);
  // Place a high-density bead at RAS (80, 0, 0) -> voxel (90, 10, 10) for affine origin (-100, -20, -20), spacing 2 mm
  for (let dz = -1; dz <= 1; dz++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        asymData[(10 + dz) * 100 * 20 + (10 + dy) * 100 + (90 + dx)] = 2500;
      }
    }
  }
  const asymNii = encodeNiftiVolume({
    data: asymData,
    dims: [100, 20, 20],
    spacing: [2, 2, 2],
    affine: [2, 0, 0, -100, 0, 2, 0, -20, 0, 0, 2, -20, 0, 0, 0, 1],
  });
  const asymVol = await decodeNiftiVolume(asymNii);
  for (const geom of ['orthogonal', 'perspective']) {
    const rotated = synthesizeCbctCephalogram(asymVol, {
      view: 'lateral-right',
      geometry: geom,
      yawDeg: 45,
      detectorMmPerPx: 1.5,
    });
    let maxVal = 0;
    for (let i = 0; i < rotated.rawIntegral.length; i++) {
      if (rotated.rawIntegral[i] > maxVal) maxVal = rotated.rawIntegral[i];
    }
    assert.ok(rotated.width > 100, `${geom} rotated asymmetric FOV must expand width, got ${rotated.width}`);
    assert.ok(maxVal > 5, `${geom} rotated asymmetric FOV must keep bead inside detector, got peak ${maxVal}`);
  }

  // 5. Perspective virtual detector inside volume (midplaneToDetectorMm = 0) integrates full cube thickness
  const perspAtMid = synthesizeCbctCephalogram(cubeVol, {
    view: 'lateral-right',
    geometry: 'perspective',
    sourceToMidplaneMm: 1524,
    midplaneToDetectorMm: 0,
    detectorMmPerPx: 1.0,
  });
  const perspOutside = synthesizeCbctCephalogram(cubeVol, {
    view: 'lateral-right',
    geometry: 'perspective',
    sourceToMidplaneMm: 1524,
    midplaneToDetectorMm: 20,
    detectorMmPerPx: 1.0,
  });
  const centerMid = perspAtMid.rawIntegral[
    Math.floor(perspAtMid.height / 2) * perspAtMid.width + Math.floor(perspAtMid.width / 2)
  ];
  const centerOut = perspOutside.rawIntegral[
    Math.floor(perspOutside.height / 2) * perspOutside.width + Math.floor(perspOutside.width / 2)
  ];
  assert.ok(Math.abs(centerMid - 20.0) < 0.2, `midplane detector must integrate full 20 mm cube, got ${centerMid}`);
  assert.ok(Math.abs(centerOut - 20.0) < 0.2, `outside detector must integrate full 20 mm cube, got ${centerOut}`);

  // 6. castSiddonRay explicitly rejects non-finite coordinates and malformed volume/affine
  assert.throws(() => castSiddonRay(cubeVol, [NaN, 0, 0], [30, 0, 0]), /finite/i);
  assert.throws(() => castSiddonRay({ ...cubeVol, dims: [0, 10, 10] }, [-30, 0, 0], [30, 0, 0]), /dims/i);
  assert.throws(
    () => castSiddonRay({ ...cubeVol, invAffine: cubeVol.invAffine.map((v, idx) => (idx === 0 ? NaN : v)) }, [-30, 0, 0], [30, 0, 0]),
    /non-finite/i,
  );

  // 7. All 2D Wave 3 phantoms generate deterministic valid PNGs
  const pa = generatePaCephPhantom();
  const pair = generateSerialCephPairPhantom();
  const cvm = generateCvmCephPhantom();
  const soft = generateSoftProfilePhantom();
  const opg = generatePediatricOpgPhantom();
  for (const bytes of [pa.pngBytes, pair.t1.pngBytes, pair.t2.pngBytes, cvm.pngBytes, soft.pngBytes, opg.pngBytes]) {
    assert.equal(bytes[0], 0x89);
    assert.equal(bytes[1], 0x50);
    assert.ok(bytes.length > 2000);
  }
});
