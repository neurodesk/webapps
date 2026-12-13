import { prepareCanvas, readGenomicsPalette, setCanvasHitRegions } from './plots.js';
import { packIntervalRows } from './intervals.js';
import { sameChromName } from './indexed.js';

function seriesColors(palette) {
  return [
    palette.strandFwd,
    palette.sigUp,
    palette.qualityHigh,
    palette.strandRev,
    palette.qualityMid,
    palette.primary,
    palette.baseC,
    palette.baseT,
  ];
}

function drawShape(ctx, shapeIdx, cx, cy, r) {
  ctx.beginPath();
  const s = shapeIdx % 4;
  if (s === 0) {
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
  } else if (s === 1) {
    ctx.rect(cx - r, cy - r, r * 2, r * 2);
  } else if (s === 2) {
    ctx.moveTo(cx, cy - r * 1.15);
    ctx.lineTo(cx + r * 1.1, cy + r);
    ctx.lineTo(cx - r * 1.1, cy + r);
    ctx.closePath();
  } else {
    ctx.moveTo(cx, cy - r * 1.15);
    ctx.lineTo(cx + r * 1.15, cy);
    ctx.lineTo(cx, cy + r * 1.15);
    ctx.lineTo(cx - r * 1.15, cy);
    ctx.closePath();
  }
  ctx.fill();
  ctx.stroke();
}

function hexToRgb(hex) {
  const m = String(hex ?? '').trim().match(/^#([0-9a-f]{6})$/i);
  if (!m) return [120, 140, 160];
  const n = Number.parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mixColor(hexA, hexB, t) {
  const [r1, g1, b1] = hexToRgb(hexA);
  const [r2, g2, b2] = hexToRgb(hexB);
  const clamped = Math.max(0, Math.min(1, t));
  const r = Math.round(r1 + (r2 - r1) * clamped);
  const g = Math.round(g1 + (g2 - g1) * clamped);
  const b = Math.round(b1 + (b2 - b1) * clamped);
  return `rgb(${r} ${g} ${b})`;
}

/**
 * Draw multi-track genome browser (ruler, FASTA sequence if zoomed in, GFF3 gene/exon/CDS models,
 * BED intervals, and bedGraph signal tracks).
 */
export function drawGenomeTracks(canvas, { tracks, region, palette = readGenomicsPalette(), width, height } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas, { width, height });
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  if (!tracks?.length || !region) return;
  const { chrom, start, end } = region;
  const span = Math.max(1, end - start);
  const pad = { left: 96, right: 20, top: 44, bottom: 24 };
  const plotW = Math.max(80, w - pad.left - pad.right);
  const xOf = (pos) => pad.left + ((pos - start) / span) * plotW;

  // Header & coordinate ruler
  ctx.fillStyle = palette.text;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(`${chrom}:${(start + 1).toLocaleString()}-${end.toLocaleString()} (${span.toLocaleString()} bp)`, pad.left, 18);

  const rulerY = 34;
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(pad.left, rulerY);
  ctx.lineTo(pad.left + plotW, rulerY);
  ctx.stroke();

  const tickCount = Math.min(8, Math.max(4, Math.floor(plotW / 110)));
  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px ui-monospace, monospace';
  ctx.textAlign = 'center';
  for (let i = 0; i <= tickCount; i++) {
    const bp = Math.round(start + (span * i) / tickCount);
    const tx = xOf(bp);
    ctx.beginPath();
    ctx.moveTo(tx, rulerY - 4);
    ctx.lineTo(tx, rulerY + 4);
    ctx.stroke();
    ctx.fillText((bp + 1).toLocaleString(), tx, rulerY - 7);
  }

  const availH = Math.max(80, h - pad.top - pad.bottom);
  const perTrackH = Math.max(44, Math.floor(availH / tracks.length));
  const hitRegions = [];
  const perTrackBudget = Math.max(400, Math.floor(4000 / Math.max(1, tracks.length)));

  tracks.forEach((track, idx) => {
    let trackHitCount = 0;
    const top = pad.top + idx * perTrackH;
    const bodyH = Math.max(26, perTrackH - 8);
    ctx.fillStyle = idx % 2 === 0 ? palette.surface : palette.bg;
    ctx.fillRect(pad.left, top, plotW, bodyH);
    ctx.strokeStyle = palette.border;
    ctx.strokeRect(pad.left, top, plotW, bodyH);

    // Track label on left gutter
    ctx.fillStyle = palette.text;
    ctx.font = '600 11px system-ui, sans-serif';
    ctx.textAlign = 'right';
    const shortName = track.name.length > 14 ? `${track.name.slice(0, 12)}…` : track.name;
    ctx.fillText(shortName, pad.left - 8, top + 16);
    ctx.fillStyle = palette.textDim;
    ctx.font = '10px ui-monospace, monospace';
    ctx.fillText(track.format.toUpperCase(), pad.left - 8, top + 30);

    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.left + 1, top + 1, plotW - 2, bodyH - 2);
    ctx.clip();

    if (track.format === 'bedgraph' || track.format === 'bigwig') {
      const visible = (track.bins || []).filter((b) => sameChromName(b.chrom, chrom) && b.end > start && b.start < end);
      let lo = 0;
      let hi = 1;
      for (const b of visible) {
        if (b.value < lo) lo = b.value;
        if (b.value > hi) hi = b.value;
      }
      if (hi === lo) hi = lo + 1;
      const yOf = (val) => top + bodyH - 4 - ((val - lo) / (hi - lo)) * (bodyH - 12);
      const yZero = yOf(0);
      ctx.strokeStyle = palette.border;
      ctx.beginPath();
      ctx.moveTo(pad.left, yZero);
      ctx.lineTo(pad.left + plotW, yZero);
      ctx.stroke();

      const binStride = Math.max(1, Math.ceil(visible.length / perTrackBudget));
      for (let bi = 0; bi < visible.length; bi++) {
        const b = visible[bi];
        const x1 = xOf(Math.max(start, b.start));
        const x2 = Math.max(x1 + 1.5, xOf(Math.min(end, b.end)));
        const yv = yOf(b.value);
        ctx.fillStyle = b.value >= 0 ? palette.strandFwd : palette.sigUp;
        ctx.fillRect(x1, Math.min(yv, yZero), x2 - x1, Math.max(1.5, Math.abs(yZero - yv)));
        if (bi % binStride === 0 && trackHitCount < perTrackBudget) {
          trackHitCount += 1;
          hitRegions.push({
            kind: 'rect',
            x: x1,
            y: top,
            w: Math.max(3, x2 - x1),
            h: bodyH,
            label: `${track.name} · ${b.chrom}:${(b.start + 1).toLocaleString()}-${b.end.toLocaleString()} · value ${b.value.toFixed(2)}`,
          });
        }
      }
      ctx.fillStyle = palette.textMuted;
      ctx.font = '10px ui-monospace, monospace';
      ctx.textAlign = 'left';
      ctx.fillText(`[${lo.toFixed(1)}, ${hi.toFixed(1)}]`, pad.left + 6, top + 12);
    } else if (track.format === 'fasta') {
      const rec = (track.records || []).find((r) => sameChromName(r.chrom, chrom));
      if (rec) {
        const sub = rec.sequence.slice(start, Math.min(rec.length, end));
        if (span <= 140) {
          const baseW = plotW / span;
          const colorFor = { A: palette.baseA, C: palette.baseC, G: palette.baseG, T: palette.baseT };
          for (let i = 0; i < sub.length; i++) {
            const ch = sub[i];
            const bx = xOf(start + i);
            ctx.fillStyle = colorFor[ch] || palette.textDim;
            ctx.fillRect(bx, top + 6, Math.max(1, baseW - 0.5), bodyH - 12);
            if (baseW >= 8) {
              ctx.fillStyle = palette.bg;
              ctx.font = '700 10px ui-monospace, monospace';
              ctx.textAlign = 'center';
              ctx.fillText(ch, bx + baseW / 2, top + bodyH / 2 + 4);
            }
          }
        } else {
          ctx.fillStyle = palette.textMuted;
          ctx.font = '11px system-ui, sans-serif';
          ctx.textAlign = 'left';
          ctx.fillText(`FASTA ${chrom}: ${rec.length.toLocaleString()} bp (zoom to ≤140 bp for base tiles)`, pad.left + 8, top + bodyH / 2 + 4);
        }
      }
    } else if (track.format === 'vcf') {
      const visible = (track.variants || []).filter((v) => sameChromName(v.chrom, chrom) && v.end > start && v.start < end);
      const midY = top + bodyH * 0.65;
      ctx.strokeStyle = palette.border;
      ctx.beginPath();
      ctx.moveTo(pad.left, midY);
      ctx.lineTo(pad.left + plotW, midY);
      ctx.stroke();
      let lastLabelX = -1e9;
      for (const v of visible) {
        const vx = xOf(Math.max(start, v.start));
        const isPass = !v.filter || v.filter === 'PASS' || v.filter === '.';
        ctx.strokeStyle = isPass ? palette.sigUp : palette.textDim;
        ctx.fillStyle = isPass ? palette.sigUp : palette.textDim;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(vx, midY);
        ctx.lineTo(vx, top + 14);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(vx, top + 14, 3.5, 0, Math.PI * 2);
        ctx.fill();
        if (trackHitCount < perTrackBudget) {
          trackHitCount += 1;
          const refAlt = v.ref && v.alt ? ` ${v.ref}>${v.alt}` : '';
          hitRegions.push({
            kind: 'point',
            x: vx,
            y: top + 14,
            r: 4,
            priority: 2,
            label: `${v.name || 'variant'}${refAlt} · ${v.chrom}:${(v.start + 1).toLocaleString()} (${v.filter || '.'})`,
          });
        }
        if (vx - lastLabelX >= 48 && v.name) {
          ctx.fillStyle = palette.text;
          ctx.font = '9px ui-monospace, monospace';
          ctx.textAlign = 'center';
          ctx.fillText(v.name.slice(0, 14), vx, midY + 11);
          lastLabelX = vx;
        }
      }
      if (!visible.length) {
        ctx.fillStyle = palette.textDim;
        ctx.font = '11px system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText('No variants in this window.', pad.left + 8, top + bodyH / 2 + 4);
      }
    } else if (track.format === 'bam') {
      const visible = (track.reads || []).filter((r) => sameChromName(r.chrom, chrom) && r.end > start && r.start < end);
      const packed = packIntervalRows(visible, { minGapBp: Math.max(1, Math.ceil(span * 0.004)), maxRows: Math.max(3, Math.floor((bodyH - 8) / 8)) });
      const rowH = Math.min(8, Math.max(3, Math.floor((bodyH - 8) / Math.max(1, packed.rows))));
      for (const r of packed.placed) {
        const x1 = xOf(Math.max(start, r.start));
        const x2 = Math.max(x1 + 2, xOf(Math.min(end, r.end)));
        const y = top + 4 + r.row * (rowH + 1);
        ctx.fillStyle = r.strand === '-' ? palette.strandRev : palette.strandFwd;
        ctx.fillRect(x1, y, x2 - x1, Math.max(2, rowH - 1));
        if (trackHitCount < perTrackBudget) {
          trackHitCount += 1;
          const mq = Number.isFinite(r.mapq) ? ` · MAPQ ${r.mapq}` : '';
          hitRegions.push({
            kind: 'rect',
            x: x1,
            y,
            w: Math.max(4, x2 - x1),
            h: Math.max(4, rowH),
            label: `${r.name || 'read'} (${r.strand || '+'})${mq} · ${r.chrom}:${(r.start + 1).toLocaleString()}-${r.end.toLocaleString()}`,
          });
        }
      }
      if (!visible.length) {
        ctx.fillStyle = palette.textDim;
        ctx.font = '11px system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText('No aligned reads in this window.', pad.left + 8, top + bodyH / 2 + 4);
      } else if (packed.overflow > 0) {
        ctx.fillStyle = palette.textDim;
        ctx.font = '10px ui-monospace, monospace';
        ctx.textAlign = 'right';
        ctx.fillText(`+${packed.overflow} more reads`, pad.left + plotW - 6, top + bodyH - 4);
      }
    } else {
      const rawItems = (track.format === 'gff' ? track.features : track.intervals) || [];
      const visible = rawItems.filter((iv) => sameChromName(iv.chrom, chrom) && iv.end > start && iv.start < end);
      const packed = packIntervalRows(visible, { minGapBp: Math.ceil(span * 0.01), maxRows: Math.max(2, Math.floor((bodyH - 8) / 16)) });
      const rowH = Math.min(16, Math.max(8, Math.floor((bodyH - 8) / Math.max(1, packed.rows))));
      for (const iv of packed.placed) {
        const x1 = xOf(Math.max(start, iv.start));
        const x2 = Math.max(x1 + 3, xOf(Math.min(end, iv.end)));
        const y = top + 5 + iv.row * (rowH + 2);
        const color = iv.strand === '-' ? palette.strandRev : iv.strand === '+' ? palette.strandFwd : palette.primary;
        ctx.fillStyle = color;
        if (iv.type === 'gene' || iv.type === 'mRNA' || iv.type === 'transcript') {
          ctx.fillRect(x1, y + rowH * 0.35, x2 - x1, Math.max(2, rowH * 0.3));
        } else {
          ctx.fillRect(x1, y, x2 - x1, Math.max(4, rowH - 2));
        }
        if (trackHitCount < perTrackBudget) {
          trackHitCount += 1;
          const kindLbl = iv.type || track.format.toUpperCase();
          const strandLbl = iv.strand ? `, ${iv.strand}` : '';
          hitRegions.push({
            kind: 'rect',
            x: x1,
            y,
            w: Math.max(4, x2 - x1),
            h: Math.max(6, rowH),
            label: `${iv.name || kindLbl} (${kindLbl}${strandLbl}) · ${iv.chrom}:${(iv.start + 1).toLocaleString()}-${iv.end.toLocaleString()}`,
          });
        }
        if (x2 - x1 >= 34 && iv.name) {
          ctx.fillStyle = palette.text;
          ctx.font = '10px system-ui, sans-serif';
          ctx.textAlign = 'left';
          const lbl = `${iv.name}${iv.strand === '+' ? ' →' : iv.strand === '-' ? ' ←' : ''}`;
          ctx.fillText(lbl.slice(0, Math.floor((x2 - x1) / 6)), x1 + 3, y + rowH - 3);
        }
      }
      if (!visible.length) {
        ctx.fillStyle = palette.textDim;
        ctx.font = '11px system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText('No features in this window.', pad.left + 8, top + bodyH / 2 + 4);
      } else if (packed.overflow > 0) {
        ctx.fillStyle = palette.textDim;
        ctx.font = '10px ui-monospace, monospace';
        ctx.textAlign = 'right';
        ctx.fillText(`+${packed.overflow} more`, pad.left + plotW - 6, top + bodyH - 4);
      }
    }
    ctx.restore();
  });
  setCanvasHitRegions(canvas, hitRegions, { width: w, height: h });
}

/**
 * Draw clustered gene-by-sample expression heatmap with dendrograms, sample group bar, and legend.
 */
export function drawExpressionHeatmap(canvas, result, { colorScale = 'diverging', palette = readGenomicsPalette() } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const hm = result?.heatmap;
  if (!hm?.genes?.length || !hm?.samples?.length) return;

  const nRows = hm.genes.length;
  const nCols = hm.samples.length;
  const hasGroups = hm.groups?.some(Boolean);
  const dendroLeft = 36;
  const dendroTop = 30;
  const groupBarH = hasGroups ? 12 : 0;
  const pad = { left: dendroLeft + 8, right: 112, top: dendroTop + groupBarH + 22, bottom: 72 };
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = Math.max(80, h - pad.top - pad.bottom);
  const cellW = plotW / nCols;
  const cellH = plotH / nRows;

  // Title
  ctx.fillStyle = palette.text;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(
    `Expression Heatmap (${nRows} genes × ${nCols} samples · ${result.normalization} · ${result.scaleRows === 'zscore' ? 'row Z-score' : 'unscaled'})`,
    pad.left,
    16,
  );

  // Sample group color bar
  const colors = seriesColors(palette);
  const groupNames = [...new Set((hm.groups || []).filter(Boolean))];
  const groupColorMap = new Map(groupNames.map((g, i) => [g, colors[i % colors.length]]));
  if (hasGroups) {
    const barY = pad.top - groupBarH - 4;
    for (let c = 0; c < nCols; c++) {
      ctx.fillStyle = groupColorMap.get(hm.groups[c]) || palette.border;
      ctx.fillRect(pad.left + c * cellW, barY, Math.max(1, cellW - 0.5), groupBarH);
    }
  }

  // Column dendrogram (simplified bracket arcs using cluster merge heights)
  const colPos = new Map();
  hm.colCluster.order.forEach((origIdx, posIdx) => colPos.set(origIdx, pad.left + (posIdx + 0.5) * cellW));
  const maxColH = Math.max(1e-9, ...hm.colCluster.merges.map((m) => m.height));
  ctx.strokeStyle = palette.textDim;
  ctx.lineWidth = 1;
  for (const m of hm.colCluster.merges) {
    const xL = colPos.get(m.left);
    const xR = colPos.get(m.right);
    if (xL === undefined || xR === undefined) continue;
    const yBase = pad.top - groupBarH - 6;
    const yTop = Math.max(22, yBase - (m.height / maxColH) * (dendroTop - 10));
    ctx.beginPath();
    ctx.moveTo(xL, yBase);
    ctx.lineTo(xL, yTop);
    ctx.lineTo(xR, yTop);
    ctx.lineTo(xR, yBase);
    ctx.stroke();
    colPos.set(m.nodeId, (xL + xR) / 2);
  }

  // Row dendrogram
  const rowPos = new Map();
  hm.rowCluster.order.forEach((origIdx, posIdx) => rowPos.set(origIdx, pad.top + (posIdx + 0.5) * cellH));
  const maxRowH = Math.max(1e-9, ...hm.rowCluster.merges.map((m) => m.height));
  for (const m of hm.rowCluster.merges) {
    const yL = rowPos.get(m.left);
    const yR = rowPos.get(m.right);
    if (yL === undefined || yR === undefined) continue;
    const xBase = pad.left - 4;
    const xLeft = Math.max(6, xBase - (m.height / maxRowH) * (dendroLeft - 8));
    ctx.beginPath();
    ctx.moveTo(xBase, yL);
    ctx.lineTo(xLeft, yL);
    ctx.lineTo(xLeft, yR);
    ctx.lineTo(xBase, yR);
    ctx.stroke();
    rowPos.set(m.nodeId, (yL + yR) / 2);
  }

  // Heatmap cells
  const lo = result.scaleRows === 'zscore' ? -2.5 : hm.minValue;
  const hi = result.scaleRows === 'zscore' ? 2.5 : Math.max(hm.maxValue, lo + 1e-6);
  const mid = (lo + hi) / 2;

  function cellFill(v) {
    if (colorScale === 'sequential') {
      const t = (v - lo) / Math.max(1e-9, hi - lo);
      return mixColor(palette.surface, palette.primary, t);
    }
    if (v >= mid) {
      return mixColor(palette.surface, palette.sigUp, (v - mid) / Math.max(1e-9, hi - mid));
    }
    return mixColor(palette.surface, palette.sigDown, (mid - v) / Math.max(1e-9, mid - lo));
  }

  for (let r = 0; r < nRows; r++) {
    const row = hm.values[r];
    for (let c = 0; c < nCols; c++) {
      ctx.fillStyle = cellFill(row[c]);
      ctx.fillRect(pad.left + c * cellW, pad.top + r * cellH, Math.ceil(cellW), Math.ceil(cellH));
    }
  }
  ctx.strokeStyle = palette.border;
  ctx.strokeRect(pad.left, pad.top, plotW, plotH);

  const scaleLabel = result.scaleRows === 'zscore' ? 'z' : 'val';
  setCanvasHitRegions(canvas, [{
    kind: 'grid',
    x: pad.left,
    y: pad.top,
    w: plotW,
    h: plotH,
    rows: nRows,
    cols: nCols,
    getLabel: (r, c) => {
      const gene = hm.genes[r] ?? `Gene ${r + 1}`;
      const sample = hm.samples[c] ?? `Sample ${c + 1}`;
      const val = hm.values[r]?.[c];
      return `${gene} · ${sample} · ${scaleLabel} = ${Number.isFinite(val) ? val.toFixed(2) : '—'}`;
    },
  }], { width: w, height: h });

  // Gene labels on right (show readable stride when many genes)
  const geneStride = Math.max(1, Math.ceil(11 / Math.max(1, cellH)));
  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px ui-monospace, monospace';
  ctx.textAlign = 'left';
  for (let r = 0; r < nRows; r += geneStride) {
    ctx.fillText(hm.genes[r].slice(0, 14), pad.left + plotW + 6, pad.top + (r + 0.7) * cellH);
  }

  // Sample labels along bottom (rotated 45 deg)
  const sampleStride = Math.max(1, Math.ceil(14 / Math.max(1, cellW)));
  for (let c = 0; c < nCols; c += sampleStride) {
    ctx.save();
    ctx.translate(pad.left + (c + 0.5) * cellW, pad.top + plotH + 8);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = palette.textMuted;
    ctx.textAlign = 'left';
    ctx.fillText(hm.samples[c].slice(0, 14), 0, 0);
    ctx.restore();
  }

  // Legend colorbar at bottom-right
  const cbW = 84;
  const cbH = 8;
  const cbX = w - cbW - 14;
  const cbY = h - 22;
  for (let i = 0; i < cbW; i++) {
    const v = lo + (i / (cbW - 1)) * (hi - lo);
    ctx.fillStyle = cellFill(v);
    ctx.fillRect(cbX + i, cbY, 1.5, cbH);
  }
  ctx.strokeStyle = palette.border;
  ctx.strokeRect(cbX, cbY, cbW, cbH);
  ctx.fillStyle = palette.textDim;
  ctx.font = '9px ui-monospace, monospace';
  ctx.textAlign = 'left';
  ctx.fillText(lo.toFixed(1), cbX, cbY - 3);
  ctx.textAlign = 'right';
  ctx.fillText(hi.toFixed(1), cbX + cbW, cbY - 3);
}

/** Draw PC1 vs PC2 sample PCA plot with group shapes + colors and variance explained axes. */
export function drawSamplePca(canvas, result, { palette = readGenomicsPalette() } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const scores = result?.pca?.scores || [];
  if (!scores.length) return;

  const pad = { left: 60, right: 120, top: 36, bottom: 44 };
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = Math.max(80, h - pad.top - pad.bottom);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const s of scores) {
    if (s.pc1 < minX) minX = s.pc1;
    if (s.pc1 > maxX) maxX = s.pc1;
    if (s.pc2 < minY) minY = s.pc2;
    if (s.pc2 > maxY) maxY = s.pc2;
  }
  const padX = Math.max(1e-6, (maxX - minX) * 0.14 || 1);
  const padY = Math.max(1e-6, (maxY - minY) * 0.14 || 1);
  minX -= padX;
  maxX += padX;
  minY -= padY;
  maxY += padY;

  const xOf = (x) => pad.left + ((x - minX) / (maxX - minX)) * plotW;
  const yOf = (y) => pad.top + plotH - ((y - minY) / (maxY - minY)) * plotH;

  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(pad.left, pad.top, plotW, plotH);

  // Zero reference crosshairs
  ctx.save();
  ctx.setLineDash([4, 4]);
  if (minX < 0 && maxX > 0) {
    ctx.beginPath();
    ctx.moveTo(xOf(0), pad.top);
    ctx.lineTo(xOf(0), pad.top + plotH);
    ctx.stroke();
  }
  if (minY < 0 && maxY > 0) {
    ctx.beginPath();
    ctx.moveTo(pad.left, yOf(0));
    ctx.lineTo(pad.left + plotW, yOf(0));
    ctx.stroke();
  }
  ctx.restore();

  const colors = seriesColors(palette);
  const groups = [...new Set(scores.map((s) => s.group || 'All samples'))];
  const groupIdx = new Map(groups.map((g, i) => [g, i]));

  const pcaHits = [];
  for (const s of scores) {
    const idx = groupIdx.get(s.group || 'All samples') ?? 0;
    const cx = xOf(s.pc1);
    const cy = yOf(s.pc2);
    ctx.fillStyle = colors[idx % colors.length];
    ctx.strokeStyle = palette.bg;
    ctx.lineWidth = 1.2;
    drawShape(ctx, idx, cx, cy, 5.5);
    ctx.fillStyle = palette.text;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(s.sample.slice(0, 14), cx + 8, cy + 3);
    const grp = s.group ? ` (${s.group})` : '';
    pcaHits.push({
      kind: 'point',
      x: cx,
      y: cy,
      r: 6,
      priority: 1,
      label: `${s.sample}${grp} · PC1 ${s.pc1.toFixed(2)} · PC2 ${s.pc2.toFixed(2)}`,
    });
  }
  setCanvasHitRegions(canvas, pcaHits, { width: w, height: h });

  // Labels & legend
  const v1 = (result.pca.varianceExplained[0] ?? 0).toFixed(1);
  const v2 = (result.pca.varianceExplained[1] ?? 0).toFixed(1);
  ctx.fillStyle = palette.text;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(`Sample PCA (${scores.length} samples)`, pad.left, 20);
  ctx.fillStyle = palette.textMuted;
  ctx.font = '11px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(`PC1 (${v1}% variance)`, pad.left + plotW / 2, h - 10);
  ctx.save();
  ctx.translate(16, pad.top + plotH / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText(`PC2 (${v2}% variance)`, 0, 0);
  ctx.restore();

  groups.slice(0, 10).forEach((g, idx) => {
    const lx = pad.left + plotW + 14;
    const ly = pad.top + 12 + idx * 18;
    ctx.fillStyle = colors[idx % colors.length];
    ctx.strokeStyle = palette.bg;
    drawShape(ctx, idx, lx, ly, 4.5);
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(String(g).slice(0, 14), lx + 10, ly + 3);
  });
}

/** Draw rectangular or radial phylogenetic tree with scale bar, support labels, and tip groups. */
export function drawPhylogeneticTree(canvas, result, {
  layoutMode = 'rectangular',
  showSupport = true,
  palette = readGenomicsPalette(),
} = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const layout = result?.layout;
  if (!layout?.nodes?.length) return;

  const colors = seriesColors(palette);
  const groups = result.groups || [];
  const tipGroupMap = new Map((result.tips || []).map((t) => [t.name, t.group]));
  const groupColor = new Map(groups.map((g, i) => [g, colors[i % colors.length]]));

  ctx.fillStyle = palette.text;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(
    `Phylogenetic Tree (${result.tipCount} tips · ${result.rooting} rooting · ${layoutMode})`,
    16,
    20,
  );

  if (layoutMode === 'radial') {
    const cx = w / 2 - (groups.length ? 36 : 0);
    const cy = h / 2 + 8;
    const radius = Math.max(40, Math.min(w - 170, h - 100) / 2);

    ctx.strokeStyle = palette.textMuted;
    ctx.lineWidth = 1.4;
    for (const edge of layout.edges) {
      const r1 = edge.from.normX * radius;
      const r2 = edge.to.normX * radius;
      const a1 = edge.from.angle;
      const a2 = edge.to.angle;
      ctx.beginPath();
      ctx.moveTo(cx + r1 * Math.cos(a1), cy + r1 * Math.sin(a1));
      ctx.lineTo(cx + r1 * Math.cos(a2), cy + r1 * Math.sin(a2));
      ctx.lineTo(cx + r2 * Math.cos(a2), cy + r2 * Math.sin(a2));
      ctx.stroke();
    }

    for (const node of layout.nodes) {
      if (!node.isTip) continue;
      const r = node.normX * radius;
      const a = node.angle;
      const tx = cx + r * Math.cos(a);
      const ty = cy + r * Math.sin(a);
      const grp = tipGroupMap.get(node.name);
      ctx.fillStyle = grp ? (groupColor.get(grp) || palette.primary) : palette.primary;
      ctx.beginPath();
      ctx.arc(tx, ty, 3.5, 0, Math.PI * 2);
      ctx.fill();

      ctx.save();
      ctx.translate(cx + (r + 8) * Math.cos(a), cy + (r + 8) * Math.sin(a));
      const flip = Math.cos(a) < 0;
      ctx.rotate(flip ? a + Math.PI : a);
      ctx.fillStyle = palette.text;
      ctx.font = '10px ui-monospace, monospace';
      ctx.textAlign = flip ? 'right' : 'left';
      ctx.fillText(node.name.slice(0, 22), 0, 3);
      ctx.restore();
    }
  } else {
    const pad = { left: 24, right: 165, top: 38, bottom: 38 };
    const plotW = Math.max(80, w - pad.left - pad.right);
    const plotH = Math.max(80, h - pad.top - pad.bottom);
    const xOf = (n) => pad.left + n.normX * plotW;
    const yOf = (n) => pad.top + n.normY * plotH;

    ctx.strokeStyle = palette.textMuted;
    ctx.lineWidth = 1.5;
    for (const edge of layout.edges) {
      const x1 = xOf(edge.from);
      const y1 = yOf(edge.from);
      const x2 = xOf(edge.to);
      const y2 = yOf(edge.to);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x1, y2);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }

    const labelStride = Math.max(1, Math.ceil((layout.tipCount * 12) / plotH));
    let tipIdx = 0;
    for (const node of layout.nodes) {
      const nx = xOf(node);
      const ny = yOf(node);
      if (node.isTip) {
        const grp = tipGroupMap.get(node.name);
        ctx.fillStyle = grp ? (groupColor.get(grp) || palette.primary) : palette.primary;
        ctx.beginPath();
        ctx.arc(nx, ny, 3.5, 0, Math.PI * 2);
        ctx.fill();
        if (tipIdx % labelStride === 0) {
          ctx.fillStyle = palette.text;
          ctx.font = '11px ui-monospace, monospace';
          ctx.textAlign = 'left';
          ctx.fillText(node.name.slice(0, 22), nx + 8, ny + 4);
        }
        tipIdx += 1;
      } else if (showSupport && node.support !== null && node.support !== undefined) {
        ctx.fillStyle = palette.textDim;
        ctx.font = '9px ui-monospace, monospace';
        ctx.textAlign = 'right';
        ctx.fillText(String(node.support), nx - 4, ny - 3);
      }
    }

    // Branch length scale bar (only when scaled by branch lengths, never in cladogram display)
    const scaleMax = result.displayMaxDepth > 0 ? result.displayMaxDepth : result.maxDepth;
    if (result.hasBranchLengths && result.useBranchLengths !== false && scaleMax > 0) {
      const barLen = Number((scaleMax * 0.2).toPrecision(1));
      const barPx = (barLen / scaleMax) * plotW;
      const yBar = h - 16;
      ctx.strokeStyle = palette.text;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(pad.left, yBar);
      ctx.lineTo(pad.left + barPx, yBar);
      ctx.stroke();
      ctx.fillStyle = palette.textMuted;
      ctx.font = '10px ui-monospace, monospace';
      ctx.textAlign = 'left';
      ctx.fillText(`${barLen} subs/site`, pad.left + barPx + 8, yBar + 3);
    }
  }

  // Group legend
  groups.slice(0, 8).forEach((g, idx) => {
    const lx = w - 108;
    const ly = 36 + idx * 16;
    ctx.fillStyle = groupColor.get(g) || palette.primary;
    ctx.beginPath();
    ctx.arc(lx, ly, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(String(g).slice(0, 14), lx + 8, ly + 3);
  });
}

/** Draw per-chromosome interval coverage comparison or output interval length distribution. */
export function drawIntervalSummary(canvas, result, { mode = 'chroms', palette = readGenomicsPalette() } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const pad = { left: 68, right: 24, top: 38, bottom: 48 };
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = Math.max(80, h - pad.top - pad.bottom);

  ctx.strokeStyle = palette.border;
  ctx.strokeRect(pad.left, pad.top, plotW, plotH);

  if (mode === 'lengths') {
    const hist = result?.lengthHistogram;
    const intervals = result?.intervals || [];
    const totalCount = result?.resultCount ?? intervals.length;
    ctx.fillStyle = palette.text;
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(`Output Interval Length Distribution (${totalCount.toLocaleString()} intervals)`, pad.left, 20);
    if (!totalCount) return;

    let minL;
    let maxL;
    let counts;
    if (hist?.counts?.length) {
      minL = hist.minLen;
      maxL = hist.maxLen;
      counts = hist.counts;
    } else {
      const lengths = intervals.map((iv) => Math.max(1, iv.end - iv.start));
      minL = Infinity;
      maxL = 0;
      for (const l of lengths) {
        if (l < minL) minL = l;
        if (l > maxL) maxL = l;
      }
      const bins = 16;
      const span = Math.max(1, maxL - minL + 1);
      counts = new Array(bins).fill(0);
      for (const l of lengths) {
        const b = Math.min(bins - 1, Math.floor(((l - minL) / span) * bins));
        counts[b] += 1;
      }
    }
    const bins = counts.length;
    const maxC = Math.max(1, ...counts);
    const barW = plotW / bins;
    for (let i = 0; i < bins; i++) {
      const bh = (counts[i] / maxC) * (plotH - 8);
      ctx.fillStyle = palette.strandFwd;
      ctx.fillRect(pad.left + i * barW + 2, pad.top + plotH - bh, Math.max(2, barW - 4), bh);
    }
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(`${minL} bp`, pad.left + 12, h - 18);
    ctx.fillText(`${Math.round((minL + maxL) / 2)} bp`, pad.left + plotW / 2, h - 18);
    ctx.fillText(`${maxL} bp`, pad.left + plotW - 14, h - 18);
    return;
  }

  const rows = (result?.byChrom || []).slice(0, 24);
  ctx.fillStyle = palette.text;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(`Per-Chromosome Coverage (${result.operation.toUpperCase()})`, pad.left, 20);
  if (!rows.length) return;

  const hasB = rows.some((r) => r.bpB > 0);
  let maxBp = 1;
  for (const r of rows) {
    if (r.bpA > maxBp) maxBp = r.bpA;
    if (r.bpB > maxBp) maxBp = r.bpB;
    if (r.bpResult > maxBp) maxBp = r.bpResult;
  }
  const groupW = plotW / rows.length;
  const nBars = hasB ? 3 : 2;
  const barW = Math.max(3, (groupW * 0.78) / nBars);

  rows.forEach((r, idx) => {
    const gx = pad.left + idx * groupW + groupW * 0.11;
    const series = hasB
      ? [[r.bpA, palette.strandFwd], [r.bpB, palette.strandRev], [r.bpResult, palette.primary]]
      : [[r.bpA, palette.strandFwd], [r.bpResult, palette.primary]];
    series.forEach(([bp, color], si) => {
      const bh = (bp / maxBp) * (plotH - 12);
      ctx.fillStyle = color;
      ctx.fillRect(gx + si * barW, pad.top + plotH - bh, Math.max(2, barW - 1.5), bh);
    });
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(r.chrom.slice(0, 8), pad.left + (idx + 0.5) * groupW, pad.top + plotH + 16);
  });

  // Legend
  const items = hasB
    ? [['Track A', palette.strandFwd], ['Track B', palette.strandRev], ['Result', palette.primary]]
    : [['Track A', palette.strandFwd], ['Result', palette.primary]];
  let lx = pad.left + plotW - 190;
  for (const [label, color] of items) {
    ctx.fillStyle = color;
    ctx.fillRect(lx, 12, 10, 10);
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(label, lx + 14, 21);
    lx += 64;
  }
}

/** Draw Primer Check dashboard (amplicon map + Tm/GC gauges OR dimer/hairpin structure diagrams). */
export function drawPrimerDashboard(canvas, result, { mode = 'amplicon', palette = readGenomicsPalette() } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);
  if (!result) return;

  if (mode === 'structures') {
    ctx.fillStyle = palette.text;
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('Secondary Structures (37 °C Nearest-Neighbor ΔG)', 18, 22);

    const panels = [
      ['Forward Hairpin', result.forward.hairpin],
      ['Reverse Hairpin', result.reverse.hairpin],
      ['Forward Homodimer', result.forward.homodimer],
      ['F-R Heterodimer', result.heterodimer],
    ];
    const colW = Math.floor((w - 48) / 2);
    const rowH = Math.floor((h - 56) / 2);
    panels.forEach(([title, item], idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const px = 18 + col * (colW + 12);
      const py = 36 + row * (rowH + 10);
      ctx.fillStyle = palette.surface;
      ctx.fillRect(px, py, colW, rowH);
      ctx.strokeStyle = item.involves3Prime && item.dG37 <= -2 ? palette.qualityLow : palette.border;
      ctx.strokeRect(px, py, colW, rowH);

      ctx.fillStyle = palette.text;
      ctx.font = '600 11px system-ui, sans-serif';
      ctx.fillText(`${title} · ΔG = ${item.dG37.toFixed(2)} kcal/mol`, px + 10, py + 18);
      if (item.involves3Prime) {
        ctx.fillStyle = palette.qualityLow;
        ctx.font = '600 10px system-ui, sans-serif';
        ctx.fillText('3′ end involved', px + 10, py + 32);
      }

      ctx.fillStyle = palette.textMuted;
      ctx.font = '11px ui-monospace, monospace';
      const lines = String(item.diagram || '').split('\n');
      lines.forEach((line, li) => {
        ctx.fillText(line.slice(0, Math.floor((colW - 20) / 6.8)), px + 10, py + 52 + li * 16);
      });
    });
    return;
  }

  // Amplicon & Tm overview
  ctx.fillStyle = palette.text;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(
    `Primer QC & In-Silico PCR · F Tm ${result.forward.tmC.toFixed(1)} °C · R Tm ${result.reverse.tmC.toFixed(1)} °C · ΔTm ${result.deltaTmC.toFixed(1)} °C`,
    18,
    22,
  );

  // Template track box
  const tpl = result.templates[0];
  const trackX = 24;
  const trackY = 44;
  const trackW = w - 48;
  const trackH = Math.min(130, Math.floor(h * 0.42));
  ctx.fillStyle = palette.surface;
  ctx.fillRect(trackX, trackY, trackW, trackH);
  ctx.strokeStyle = palette.border;
  ctx.strokeRect(trackX, trackY, trackW, trackH);

  if (tpl && tpl.length > 0) {
    const midY = trackY + trackH * 0.52;
    const xOf = (pos) => trackX + 20 + (pos / tpl.length) * (trackW - 40);
    ctx.strokeStyle = palette.textMuted;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(trackX + 20, midY);
    ctx.lineTo(trackX + trackW - 20, midY);
    ctx.stroke();

    ctx.fillStyle = palette.textMuted;
    ctx.font = '11px ui-monospace, monospace';
    ctx.fillText(`${tpl.chrom} (${tpl.length.toLocaleString()} bp${tpl.isCircular ? ' circular' : ''})`, trackX + 12, trackY + 18);

    result.amplicons.slice(0, 6).forEach((amp, idx) => {
      const x1 = xOf(amp.start);
      const x2 = Math.max(x1 + 8, xOf(Math.min(tpl.length, amp.start + amp.length)));
      const ay = midY - 22 - idx * 14;
      ctx.fillStyle = idx === 0 ? palette.primary : palette.qualityMid;
      ctx.fillRect(x1, ay, x2 - x1, 10);
      ctx.fillStyle = palette.text;
      ctx.font = '10px ui-monospace, monospace';
      ctx.fillText(`${amp.length} bp (${amp.mismatches} mm)`, x1, ay - 3);
    });
    if (!result.amplicons.length) {
      ctx.fillStyle = palette.qualityLow;
      ctx.font = '11px system-ui, sans-serif';
      ctx.fillText('No amplicon predicted on template within mismatch / size limits.', trackX + 20, midY + 24);
    }
  } else {
    ctx.fillStyle = palette.textDim;
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillText('No template loaded (showing primer thermodynamic QC only).', trackX + 16, trackY + trackH / 2);
  }

  // Thermodynamic metric bars below
  const barTop = trackY + trackH + 24;
  const metrics = [
    ['Forward Tm (°C)', result.forward.tmC, 40, 80, palette.strandFwd],
    ['Reverse Tm (°C)', result.reverse.tmC, 40, 80, palette.strandRev],
    ['Forward GC (%)', result.forward.gcPercent, 0, 100, palette.qualityHigh],
    ['Reverse GC (%)', result.reverse.gcPercent, 0, 100, palette.qualityMid],
  ];
  const barX = 156;
  const barW = Math.max(80, w - barX - 72);
  metrics.forEach(([label, val, lo, hi, color], idx) => {
    const y = barTop + idx * 28;
    ctx.fillStyle = palette.textMuted;
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(label, barX - 10, y + 11);
    ctx.fillStyle = palette.surface;
    ctx.fillRect(barX, y, barW, 14);
    const frac = Math.max(0, Math.min(1, (val - lo) / (hi - lo)));
    ctx.fillStyle = color;
    ctx.fillRect(barX, y, frac * barW, 14);
    ctx.fillStyle = palette.text;
    ctx.font = '11px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(val.toFixed(1), barX + barW + 8, y + 11);
  });
}

function residueColor(ch, alphabet, scheme, colInfo, palette) {
  if (ch === '-' || ch === '.') return palette.surface;
  if (scheme === 'conservation') {
    return mixColor(palette.surface, palette.primary, colInfo.conservation);
  }
  if (scheme === 'mismatch') {
    return ch === colInfo.modalChar ? palette.surface : palette.sigUp;
  }
  if (alphabet === 'dna') {
    if (ch === 'A') return palette.baseA;
    if (ch === 'C') return palette.baseC;
    if (ch === 'G') return palette.baseG;
    if (ch === 'T' || ch === 'U') return palette.baseT;
    return palette.textDim;
  }
  // Protein chemistry grouping using semantic theme tokens
  if ('KRH'.includes(ch)) return palette.baseC;
  if ('DE'.includes(ch)) return palette.baseT;
  if ('AILMFWV'.includes(ch)) return palette.baseG;
  if ('STNQ'.includes(ch)) return palette.baseA;
  if ('PGCY'.includes(ch)) return palette.strandRev;
  return palette.textDim;
}

/** Draw windowed Multiple Sequence Alignment with ruler, colored tiles, consensus, and conservation bars. */
export function drawMsaAlignment(canvas, result, {
  windowStart = 1,
  windowWidth = 60,
  colorScheme = 'chemistry',
  palette = readGenomicsPalette(),
} = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);
  if (!result?.sequences?.length) return;

  const startCol = Math.max(0, Math.min(result.columnCount - 1, Math.floor(windowStart) - 1));
  const visCols = Math.max(1, Math.min(result.columnCount - startCol, Math.floor(windowWidth) || 60));
  const pad = { left: 112, right: 16, top: 40, bottom: 52 };
  const plotW = Math.max(100, w - pad.left - pad.right);
  const plotH = Math.max(60, h - pad.top - pad.bottom);
  const colW = plotW / visCols;
  const maxRows = Math.min(result.sequenceCount, Math.max(2, Math.floor(plotH / 16)));
  const rowH = Math.min(20, Math.floor(plotH / maxRows));

  ctx.fillStyle = palette.text;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(
    `MSA (${result.sequenceCount} seqs × ${result.columnCount} cols · ${result.alphabet.toUpperCase()} · cols ${startCol + 1}–${startCol + visCols})`,
    pad.left,
    18,
  );

  // Column ruler
  ctx.fillStyle = palette.textDim;
  ctx.font = '9px ui-monospace, monospace';
  ctx.textAlign = 'center';
  const tickStep = visCols <= 30 ? 5 : 10;
  for (let i = 0; i < visCols; i++) {
    const pos = startCol + i + 1;
    if (pos === 1 || pos % tickStep === 0) {
      ctx.fillText(String(pos), pad.left + (i + 0.5) * colW, pad.top - 6);
    }
  }

  for (let r = 0; r < maxRows; r++) {
    const seqObj = result.sequences[r];
    const y = pad.top + r * rowH;
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(seqObj.id.slice(0, 14), pad.left - 8, y + rowH * 0.72);

    for (let i = 0; i < visCols; i++) {
      const cIdx = startCol + i;
      const ch = seqObj.seq[cIdx];
      const fill = residueColor(ch, result.alphabet, colorScheme, result.columns[cIdx], palette);
      const x = pad.left + i * colW;
      ctx.fillStyle = fill;
      ctx.fillRect(x, y, Math.ceil(colW), rowH - 1);
      if (colW >= 7) {
        ctx.fillStyle = fill === palette.surface ? palette.textMuted : palette.bg;
        ctx.font = '600 10px ui-monospace, monospace';
        ctx.textAlign = 'center';
        ctx.fillText(ch, x + colW / 2, y + rowH * 0.74);
      }
    }
  }

  // Consensus row & conservation sparkline below
  const consY = pad.top + maxRows * rowH + 6;
  ctx.fillStyle = palette.text;
  ctx.font = '600 10px ui-monospace, monospace';
  ctx.textAlign = 'right';
  ctx.fillText('Consensus', pad.left - 8, consY + 10);
  for (let i = 0; i < visCols; i++) {
    const cInfo = result.columns[startCol + i];
    const x = pad.left + i * colW;
    if (colW >= 7) {
      ctx.fillStyle = palette.text;
      ctx.textAlign = 'center';
      ctx.fillText(cInfo.consensus, x + colW / 2, consY + 10);
    }
    const barH = Math.max(1, cInfo.conservation * 20);
    ctx.fillStyle = palette.primary;
    ctx.fillRect(x + 0.5, consY + 34 - barH, Math.max(1, colW - 1), barH);
  }
}

/** Draw pairwise sequence identity heatmap. */
export function drawIdentityMatrix(canvas, result, { palette = readGenomicsPalette() } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const ids = result?.identityMatrix?.ids || [];
  const mat = result?.identityMatrix?.values || [];
  const n = ids.length;
  if (!n) return;

  const pad = { left: 100, right: 24, top: 36, bottom: 72 };
  const side = Math.max(80, Math.min(w - pad.left - pad.right, h - pad.top - pad.bottom));
  const cell = side / n;

  ctx.fillStyle = palette.text;
  ctx.font = '600 12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(`Pairwise Sequence Identity (mean ${result.meanPairwiseIdentity.toFixed(1)}%)`, pad.left, 20);

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const pct = mat[i][j];
      ctx.fillStyle = mixColor(palette.surface, palette.primary, pct / 100);
      ctx.fillRect(pad.left + j * cell, pad.top + i * cell, Math.ceil(cell), Math.ceil(cell));
      if (cell >= 26) {
        ctx.fillStyle = pct > 60 ? palette.bg : palette.text;
        ctx.font = '10px ui-monospace, monospace';
        ctx.textAlign = 'center';
        ctx.fillText(pct.toFixed(0), pad.left + (j + 0.5) * cell, pad.top + (i + 0.65) * cell);
      }
    }
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(ids[i].slice(0, 12), pad.left - 6, pad.top + (i + 0.7) * cell);

    ctx.save();
    ctx.translate(pad.left + (i + 0.5) * cell, pad.top + side + 8);
    ctx.rotate(Math.PI / 4);
    ctx.textAlign = 'left';
    ctx.fillText(ids[i].slice(0, 12), 0, 0);
    ctx.restore();
  }
  ctx.strokeStyle = palette.border;
  ctx.strokeRect(pad.left, pad.top, side, side);
}
