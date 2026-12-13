import { prepareCanvas, readGenomicsPalette } from './plots.js';

function seriesPalette(palette) {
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

/**
 * Draw Read Mapper plot: binned reference depth profile OR read identity vs MAPQ scatter.
 */
export function drawReadMapperPlot(canvas, result, { mode = 'coverage', palette = readGenomicsPalette() } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const pad = { top: 36, right: 28, bottom: 44, left: 60 };
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = Math.max(80, h - pad.top - pad.bottom);

  ctx.fillStyle = palette.text;
  ctx.font = '600 13px Inter, system-ui, sans-serif';
  ctx.textAlign = 'left';

  if (mode === 'identity') {
    ctx.fillText('Mapped Read Identity (%) vs Mapping Quality (MAPQ)', pad.left, 20);
    const mapped = (result.alignments || []).filter((a) => a.mapped);
    if (!mapped.length) {
      ctx.fillStyle = palette.textMuted;
      ctx.font = '12px Inter, system-ui, sans-serif';
      ctx.fillText('No mapped reads to display.', pad.left, pad.top + 28);
      return;
    }

    const minId = Math.max(50, Math.floor(Math.min(...mapped.map((a) => a.identity * 100)) / 5) * 5 - 5);
    const maxId = 100;
    const spanId = Math.max(5, maxId - minId);

    ctx.strokeStyle = palette.grid;
    ctx.lineWidth = 1;
    for (let t = 0; t <= 4; t++) {
      const val = minId + (t / 4) * spanId;
      const y = pad.top + plotH - ((val - minId) / spanId) * plotH;
      ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(pad.left + plotW, y); ctx.stroke();
      ctx.fillStyle = palette.textMuted;
      ctx.font = '10px ui-monospace, monospace';
      ctx.textAlign = 'right';
      ctx.fillText(`${val.toFixed(0)}%`, pad.left - 8, y + 3);
    }
    for (let mq = 0; mq <= 60; mq += 15) {
      const x = pad.left + (mq / 60) * plotW;
      ctx.beginPath(); ctx.moveTo(x, pad.top); ctx.lineTo(x, pad.top + plotH); ctx.stroke();
      ctx.fillStyle = palette.textMuted;
      ctx.textAlign = 'center';
      ctx.fillText(String(mq), x, pad.top + plotH + 16);
    }

    ctx.strokeStyle = palette.border;
    ctx.strokeRect(pad.left, pad.top, plotW, plotH);

    const step = Math.max(1, Math.floor(mapped.length / 4000));
    for (let i = 0; i < mapped.length; i += step) {
      const a = mapped[i];
      const x = pad.left + (Math.min(60, Math.max(0, a.mapq)) / 60) * plotW;
      const idPct = Math.min(100, Math.max(minId, a.identity * 100));
      const y = pad.top + plotH - ((idPct - minId) / spanId) * plotH;
      ctx.save();
      ctx.globalAlpha = 0.65;
      ctx.fillStyle = a.strand === '-' ? palette.strandRev : palette.strandFwd;
      ctx.beginPath();
      ctx.arc(x, y, 2.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Mapping Quality (MAPQ)', pad.left + plotW / 2, h - 8);
    return;
  }

  // Mapped depth profile
  const contig = result.profileContig || 'reference';
  const len = result.profileLength || 1;
  ctx.fillText(`Mapped Depth Profile · ${contig} (${len.toLocaleString()} bp)`, pad.left, 20);
  const profile = result.profile || [];
  if (!profile.length) return;
  const maxD = Math.max(1, ...profile.map((b) => b.maxDepth));

  ctx.strokeStyle = palette.grid;
  ctx.lineWidth = 1;
  for (let t = 0; t <= 4; t++) {
    const val = (t / 4) * maxD;
    const y = pad.top + plotH - (val / maxD) * plotH;
    ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(pad.left + plotW, y); ctx.stroke();
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(`${val.toFixed(0)}×`, pad.left - 8, y + 3);
  }

  for (let i = 0; i < profile.length; i++) {
    const b = profile[i];
    const x1 = pad.left + (b.start / len) * plotW;
    const x2 = pad.left + (b.end / len) * plotW;
    const bw = Math.max(1, x2 - x1 - 0.4);
    const maxH = (b.maxDepth / maxD) * plotH;
    const meanH = (b.meanDepth / maxD) * plotH;
    ctx.save();
    ctx.globalAlpha = 0.25;
    ctx.fillStyle = palette.strandFwd;
    ctx.fillRect(x1, pad.top + plotH - maxH, bw, maxH);
    ctx.restore();
    ctx.fillStyle = palette.strandFwd;
    ctx.fillRect(x1, pad.top + plotH - meanH, bw, meanH);
  }

  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px ui-monospace, monospace';
  ctx.textAlign = 'center';
  for (let t = 0; t <= 4; t++) {
    const bp = Math.round((t / 4) * len);
    ctx.fillText(`${bp.toLocaleString()} bp`, pad.left + (t / 4) * plotW, pad.top + plotH + 16);
  }
}

/**
 * Draw Plasmid Verification plot: circular feature + depth + discrepancy ring OR linear depth/variant view.
 */
export function drawPlasmidVerifyPlot(canvas, result, { mode = 'circle', palette = readGenomicsPalette() } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const L = Math.max(1, result.length || 1);

  if (mode === 'coverage') {
    const pad = { top: 36, right: 28, bottom: 44, left: 60 };
    const plotW = Math.max(80, w - pad.left - pad.right);
    const plotH = Math.max(80, h - pad.top - pad.bottom);

    ctx.fillStyle = palette.text;
    ctx.font = '600 13px Inter, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(`Plasmid Verification Depth · ${result.plasmidName} (${L.toLocaleString()} bp)`, pad.left, 20);

    const profile = result.profile || [];
    const maxD = Math.max(result.minDepth || 3, ...profile.map((b) => b.maxDepth), 1);

    ctx.strokeStyle = palette.grid;
    ctx.lineWidth = 1;
    for (let t = 0; t <= 4; t++) {
      const val = (t / 4) * maxD;
      const y = pad.top + plotH - (val / maxD) * plotH;
      ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(pad.left + plotW, y); ctx.stroke();
      ctx.fillStyle = palette.textMuted;
      ctx.font = '10px ui-monospace, monospace';
      ctx.textAlign = 'right';
      ctx.fillText(`${val.toFixed(0)}×`, pad.left - 8, y + 3);
    }

    // Highlight low-coverage dropout spans
    for (const d of result.dropoutRegions || []) {
      const x1 = pad.left + (d.start / L) * plotW;
      const x2 = pad.left + (d.end / L) * plotW;
      ctx.save();
      ctx.globalAlpha = 0.2;
      ctx.fillStyle = palette.sigUp;
      ctx.fillRect(x1, pad.top, Math.max(2, x2 - x1), plotH);
      ctx.restore();
    }

    for (const b of profile) {
      const x1 = pad.left + (b.start / L) * plotW;
      const x2 = pad.left + (b.end / L) * plotW;
      const bh = (b.meanDepth / maxD) * plotH;
      ctx.fillStyle = b.meanDepth >= (result.minDepth || 3) ? palette.qualityHigh : palette.sigUp;
      ctx.fillRect(x1, pad.top + plotH - bh, Math.max(1, x2 - x1 - 0.3), bh);
    }

    // Variant markers
    for (const v of result.variants || []) {
      const vx = pad.left + (v.start / L) * plotW;
      ctx.strokeStyle = palette.sigUp;
      ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.moveTo(vx, pad.top); ctx.lineTo(vx, pad.top + plotH); ctx.stroke();
      ctx.fillStyle = palette.sigUp;
      ctx.beginPath(); ctx.arc(vx, pad.top + 8, 3.8, 0, Math.PI * 2); ctx.fill();
    }

    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'center';
    for (let t = 0; t <= 4; t++) {
      const bp = Math.round((t / 4) * L);
      ctx.fillText(`${bp.toLocaleString()} bp`, pad.left + (t / 4) * plotW, pad.top + plotH + 16);
    }
    return;
  }

  // Circular verification ring: inner coverage ring, middle backbone + features, outer discrepancy markers
  const cx = w * 0.44;
  const cy = h * 0.52;
  const outerR = Math.max(55, Math.min(cx - 48, cy - 36));
  const featR = outerR * 0.86;
  const covBaseR = outerR * 0.52;
  const covMaxR = outerR * 0.76;
  const angleOf = (bp) => -Math.PI / 2 + (bp / L) * Math.PI * 2;

  ctx.fillStyle = palette.text;
  ctx.font = '600 13px Inter, system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(`Plasmid Verification · ${result.plasmidName}`, 18, 22);

  // Backbone circle
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(cx, cy, featR, 0, Math.PI * 2);
  ctx.stroke();

  // Radial coverage ring
  const profile = result.profile || [];
  const maxD = Math.max(result.minDepth || 3, ...profile.map((b) => b.meanDepth), 1);
  for (const b of profile) {
    const a1 = angleOf(b.start);
    const a2 = angleOf(b.end);
    const r = covBaseR + (b.meanDepth / maxD) * (covMaxR - covBaseR);
    ctx.beginPath();
    ctx.arc(cx, cy, r, a1, a2);
    ctx.arc(cx, cy, covBaseR, a2, a1, true);
    ctx.closePath();
    ctx.save();
    ctx.globalAlpha = 0.7;
    ctx.fillStyle = b.meanDepth >= (result.minDepth || 3) ? palette.qualityHigh : palette.sigUp;
    ctx.fill();
    ctx.restore();
  }

  // Annotated GenBank feature arcs
  const colors = seriesPalette(palette);
  (result.features || []).forEach((f, idx) => {
    const a1 = angleOf(f.start);
    const a2 = angleOf(f.end);
    ctx.strokeStyle = colors[idx % colors.length];
    ctx.lineWidth = 8;
    ctx.beginPath();
    ctx.arc(cx, cy, featR, a1, a2);
    ctx.stroke();

    const mid = (a1 + a2) / 2;
    const lx = cx + Math.cos(mid) * (featR + 18);
    const ly = cy + Math.sin(mid) * (featR + 18);
    ctx.fillStyle = palette.text;
    ctx.font = '10px Inter, system-ui, sans-serif';
    ctx.textAlign = Math.cos(mid) >= 0 ? 'left' : 'right';
    ctx.fillText(f.name.slice(0, 14), lx, ly + 3);
  });

  // Discrepancy ticks outside the ring
  for (const v of result.variants || []) {
    const a = angleOf(v.start);
    const x1 = cx + Math.cos(a) * (featR - 6);
    const y1 = cy + Math.sin(a) * (featR - 6);
    const x2 = cx + Math.cos(a) * (outerR + 8);
    const y2 = cy + Math.sin(a) * (outerR + 8);
    ctx.strokeStyle = palette.sigUp;
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    ctx.fillStyle = palette.sigUp;
    ctx.beginPath(); ctx.arc(x2, y2, 3.6, 0, Math.PI * 2); ctx.fill();
  }

  // Center label
  ctx.fillStyle = palette.text;
  ctx.font = '600 12px Inter, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(`${L.toLocaleString()} bp`, cx, cy - 4);
  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px ui-monospace, monospace';
  ctx.fillText(`${result.meanDepth.toFixed(1)}× mean`, cx, cy + 12);

  // Legend on right
  const lx = w - 154;
  ctx.textAlign = 'left';
  ctx.font = '10px Inter, system-ui, sans-serif';
  const legendItems = [
    { color: palette.qualityHigh, label: `Depth ≥ ${result.minDepth}×` },
    { color: palette.sigUp, label: `Discrepancies (${(result.variants || []).length})` },
  ];
  legendItems.forEach((item, idx) => {
    const ly = 56 + idx * 20;
    ctx.fillStyle = item.color;
    ctx.fillRect(lx, ly - 8, 10, 10);
    ctx.fillStyle = palette.text;
    ctx.fillText(item.label, lx + 15, ly);
  });
}

/**
 * Draw Differential Expression Volcano or MA plot from `analyzeDifferentialExpression` results.
 */
export function drawDePlot(canvas, result, { mode = 'volcano', palette = readGenomicsPalette() } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const genes = result.genes || [];
  if (!genes.length) return;

  const pad = { top: 38, right: 28, bottom: 44, left: 60 };
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = Math.max(80, h - pad.top - pad.bottom);

  ctx.fillStyle = palette.text;
  ctx.font = '600 13px Inter, system-ui, sans-serif';
  ctx.textAlign = 'left';

  if (mode === 'ma') {
    ctx.fillText(`MA Plot · ${result.contrastLabel} (${result.upRegulated} up · ${result.downRegulated} down)`, pad.left, 20);
    const xs = genes.map((g) => Math.log10(Math.max(0.1, g.baseMean + 1)));
    const ys = genes.map((g) => g.log2FoldChange);
    const minX = Math.min(...xs);
    const maxX = Math.max(minX + 0.5, ...xs);
    const maxAbsY = Math.max(2, ...ys.map((y) => Math.abs(y))) * 1.1;

    const xOf = (x) => pad.left + ((x - minX) / (maxX - minX)) * plotW;
    const yOf = (y) => pad.top + plotH / 2 - (y / maxAbsY) * (plotH / 2);

    ctx.strokeStyle = palette.grid;
    ctx.lineWidth = 1;
    for (let t = -2; t <= 2; t++) {
      const val = (t / 2) * maxAbsY;
      const y = yOf(val);
      ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(pad.left + plotW, y); ctx.stroke();
      ctx.fillStyle = palette.textMuted;
      ctx.font = '10px ui-monospace, monospace';
      ctx.textAlign = 'right';
      ctx.fillText(val.toFixed(1), pad.left - 8, y + 3);
    }
    ctx.strokeStyle = palette.border;
    ctx.strokeRect(pad.left, pad.top, plotW, plotH);

    // Threshold lines
    const lfc = result.lfcThreshold || 1;
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = palette.textDim;
    for (const sign of [-1, 1]) {
      const ty = yOf(sign * lfc);
      ctx.beginPath(); ctx.moveTo(pad.left, ty); ctx.lineTo(pad.left + plotW, ty); ctx.stroke();
    }
    ctx.restore();

    for (let i = genes.length - 1; i >= 0; i--) {
      const g = genes[i];
      ctx.fillStyle = g.direction === 'UP'
        ? palette.sigUp
        : g.direction === 'DOWN'
          ? palette.strandFwd
          : palette.textDim;
      ctx.save();
      ctx.globalAlpha = g.direction === 'NS' ? 0.35 : 0.85;
      ctx.beginPath();
      ctx.arc(xOf(xs[i]), yOf(ys[i]), g.direction === 'NS' ? 2.2 : 3.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('log10(baseMean + 1)', pad.left + plotW / 2, h - 8);
    return;
  }

  // Volcano plot
  ctx.fillText(`Volcano Plot · ${result.contrastLabel} (FDR ≤ ${result.fdrThreshold}, |log2FC| ≥ ${result.lfcThreshold})`, pad.left, 20);
  const negLogs = genes.map((g) => -Math.log10(Math.max(1e-300, g.padj)));
  const maxAbsX = Math.max(2, ...genes.map((g) => Math.abs(g.log2FoldChange))) * 1.1;
  const maxY = Math.max(3, ...negLogs) * 1.08;

  const xOf = (x) => pad.left + ((x + maxAbsX) / (2 * maxAbsX)) * plotW;
  const yOf = (y) => pad.top + plotH - (y / maxY) * plotH;

  ctx.strokeStyle = palette.grid;
  ctx.lineWidth = 1;
  for (let t = 0; t <= 4; t++) {
    const val = (t / 4) * maxY;
    const y = yOf(val);
    ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(pad.left + plotW, y); ctx.stroke();
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(val.toFixed(1), pad.left - 8, y + 3);
  }
  ctx.strokeStyle = palette.border;
  ctx.strokeRect(pad.left, pad.top, plotW, plotH);

  // Threshold dashed guides
  const fdrY = yOf(-Math.log10(Math.max(1e-300, result.fdrThreshold || 0.05)));
  const lfc = result.lfcThreshold || 1;
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = palette.textDim;
  ctx.beginPath(); ctx.moveTo(pad.left, fdrY); ctx.lineTo(pad.left + plotW, fdrY); ctx.stroke();
  for (const sign of [-1, 1]) {
    const lx = xOf(sign * lfc);
    ctx.beginPath(); ctx.moveTo(lx, pad.top); ctx.lineTo(lx, pad.top + plotH); ctx.stroke();
  }
  ctx.restore();

  for (let i = genes.length - 1; i >= 0; i--) {
    const g = genes[i];
    ctx.fillStyle = g.direction === 'UP'
      ? palette.sigUp
      : g.direction === 'DOWN'
        ? palette.strandFwd
        : palette.textDim;
    ctx.save();
    ctx.globalAlpha = g.direction === 'NS' ? 0.35 : 0.85;
    ctx.beginPath();
    ctx.arc(xOf(g.log2FoldChange), yOf(negLogs[i]), g.direction === 'NS' ? 2.2 : 3.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // Label top 8 significant genes
  let labeled = 0;
  ctx.fillStyle = palette.text;
  ctx.font = '10px ui-monospace, monospace';
  ctx.textAlign = 'left';
  for (let i = 0; i < genes.length && labeled < 8; i++) {
    if (genes[i].direction === 'NS') continue;
    const px = xOf(genes[i].log2FoldChange);
    const py = yOf(negLogs[i]);
    ctx.fillText(genes[i].gene.slice(0, 12), Math.min(px + 5, pad.left + plotW - 60), Math.max(pad.top + 10, py - 4));
    labeled += 1;
  }

  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px Inter, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(`log2 Fold Change (${result.contrastLabel})`, pad.left + plotW / 2, h - 8);
}
