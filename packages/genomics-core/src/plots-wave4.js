import { prepareCanvas, readGenomicsPalette, setCanvasHitRegions } from './plots.js';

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

    let rawMinId = 100;
    for (let i = 0; i < mapped.length; i++) {
      const pct = mapped[i].identity * 100;
      if (pct < rawMinId) rawMinId = pct;
    }
    const minId = Math.max(50, Math.floor(rawMinId / 5) * 5 - 5);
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

  // Annotated GenBank feature arcs (handles compound & origin-spanning segments cleanly)
  const colors = seriesPalette(palette);
  (result.features || []).forEach((f, idx) => {
    const segs = Array.isArray(f.segments) && f.segments.length
      ? f.segments
      : [{ start: f.start, end: f.end }];
    ctx.strokeStyle = colors[idx % colors.length];
    ctx.lineWidth = 8;
    let sumCos = 0;
    let sumSin = 0;
    for (const seg of segs) {
      const a1 = angleOf(seg.start);
      const a2 = angleOf(seg.end);
      ctx.beginPath();
      ctx.arc(cx, cy, featR, a1, a2);
      ctx.stroke();
      const segLen = Math.max(1, seg.end - seg.start);
      const segMid = (a1 + a2) / 2;
      sumCos += Math.cos(segMid) * segLen;
      sumSin += Math.sin(segMid) * segLen;
    }
    const mid = (sumCos === 0 && sumSin === 0)
      ? angleOf(segs[0].start)
      : Math.atan2(sumSin, sumCos);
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
    const xs = new Float64Array(genes.length);
    const ys = new Float64Array(genes.length);
    let minX = Infinity;
    let maxX = -Infinity;
    let maxAbsY = 2;
    for (let i = 0; i < genes.length; i++) {
      const x = Math.log10(Math.max(0.1, genes[i].baseMean + 1));
      const y = genes[i].log2FoldChange;
      xs[i] = x;
      ys[i] = y;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      const ay = Math.abs(y);
      if (ay > maxAbsY) maxAbsY = ay;
    }
    if (!Number.isFinite(minX)) minX = 0;
    maxX = Math.max(minX + 0.5, maxX);
    maxAbsY *= 1.1;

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

    // Threshold lines (respect lfcThreshold === 0)
    const lfc = result.lfcThreshold ?? 1;
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = palette.textDim;
    const lfcGuides = lfc > 0 ? [-lfc, lfc] : [0];
    for (const v of lfcGuides) {
      const ty = yOf(v);
      ctx.beginPath(); ctx.moveTo(pad.left, ty); ctx.lineTo(pad.left + plotW, ty); ctx.stroke();
    }
    ctx.restore();

    const maHits = [];
    const nsStride = Math.max(1, Math.ceil(genes.length / 3000));
    for (let i = genes.length - 1; i >= 0; i--) {
      const g = genes[i];
      const px = xOf(xs[i]);
      const py = yOf(ys[i]);
      ctx.fillStyle = g.direction === 'UP'
        ? palette.sigUp
        : g.direction === 'DOWN'
          ? palette.strandFwd
          : palette.textDim;
      ctx.save();
      ctx.globalAlpha = g.direction === 'NS' ? 0.35 : 0.85;
      ctx.beginPath();
      ctx.arc(px, py, g.direction === 'NS' ? 2.2 : 3.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      if ((g.direction !== 'NS' && maHits.length < 4500) || (i % nsStride === 0 && maHits.length < 4000)) {
        const fcStr = `${g.log2FoldChange >= 0 ? '+' : ''}${g.log2FoldChange.toFixed(2)}`;
        maHits.push({
          kind: 'point',
          x: px,
          y: py,
          r: g.direction === 'NS' ? 3 : 4,
          priority: g.direction === 'NS' ? 0 : 2,
          label: `${g.gene} · baseMean ${g.baseMean.toFixed(1)} · log2FC ${fcStr} · FDR ${g.padj.toExponential(2)} · ${g.direction}`,
        });
      }
    }
    setCanvasHitRegions(canvas, maHits, { width: w, height: h });

    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('log10(baseMean + 1)', pad.left + plotW / 2, h - 8);
    return;
  }

  // Volcano plot (iterative bounds so 150k+ genes never overflow call stack)
  ctx.fillText(`Volcano Plot · ${result.contrastLabel} (FDR ≤ ${result.fdrThreshold}, |log2FC| ≥ ${result.lfcThreshold})`, pad.left, 20);
  const negLogs = new Float64Array(genes.length);
  let maxAbsX = 2;
  let maxY = 3;
  for (let i = 0; i < genes.length; i++) {
    const nl = -Math.log10(Math.max(1e-300, genes[i].padj));
    negLogs[i] = nl;
    const ax = Math.abs(genes[i].log2FoldChange);
    if (ax > maxAbsX) maxAbsX = ax;
    if (nl > maxY) maxY = nl;
  }
  maxAbsX *= 1.1;
  maxY *= 1.08;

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

  // Threshold dashed guides (respect lfcThreshold === 0)
  const fdrY = yOf(-Math.log10(Math.max(1e-300, result.fdrThreshold || 0.05)));
  const lfc = result.lfcThreshold ?? 1;
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = palette.textDim;
  ctx.beginPath(); ctx.moveTo(pad.left, fdrY); ctx.lineTo(pad.left + plotW, fdrY); ctx.stroke();
  const lfcGuides = lfc > 0 ? [-lfc, lfc] : [0];
  for (const v of lfcGuides) {
    const lx = xOf(v);
    ctx.beginPath(); ctx.moveTo(lx, pad.top); ctx.lineTo(lx, pad.top + plotH); ctx.stroke();
  }
  ctx.restore();

  const volHits = [];
  const nsStride = Math.max(1, Math.ceil(genes.length / 3000));
  for (let i = genes.length - 1; i >= 0; i--) {
    const g = genes[i];
    const px = xOf(g.log2FoldChange);
    const py = yOf(negLogs[i]);
    ctx.fillStyle = g.direction === 'UP'
      ? palette.sigUp
      : g.direction === 'DOWN'
        ? palette.strandFwd
        : palette.textDim;
    ctx.save();
    ctx.globalAlpha = g.direction === 'NS' ? 0.35 : 0.85;
    ctx.beginPath();
    ctx.arc(px, py, g.direction === 'NS' ? 2.2 : 3.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    if ((g.direction !== 'NS' && volHits.length < 4500) || (i % nsStride === 0 && volHits.length < 4000)) {
      const fcStr = `${g.log2FoldChange >= 0 ? '+' : ''}${g.log2FoldChange.toFixed(2)}`;
      volHits.push({
        kind: 'point',
        x: px,
        y: py,
        r: g.direction === 'NS' ? 3 : 4,
        priority: g.direction === 'NS' ? 0 : 2,
        label: `${g.gene} · log2FC ${fcStr} · FDR ${g.padj.toExponential(2)} · ${g.direction}`,
      });
    }
  }
  setCanvasHitRegions(canvas, volHits, { width: w, height: h });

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
