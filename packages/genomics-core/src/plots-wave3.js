import { integerTicks, prepareCanvas, readGenomicsPalette, setCanvasHitRegions, truncateTextToWidth } from './plots.js';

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

function hexToRgb(hex) {
  const m = String(hex ?? '').trim().match(/^#([0-9a-f]{6})$/i);
  if (!m) return [120, 140, 160];
  const n = Number.parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function interpColor(hexA, hexB, t) {
  const [r1, g1, b1] = hexToRgb(hexA);
  const [r2, g2, b2] = hexToRgb(hexB);
  const c = Math.max(0, Math.min(1, t));
  return `rgb(${Math.round(r1 + (r2 - r1) * c)} ${Math.round(g1 + (g2 - g1) * c)} ${Math.round(b1 + (b2 - b1) * c)})`;
}

/**
 * Draw BAM coverage profile (binned depth along primary contig with target threshold line)
 * or cumulative breadth-of-coverage curve (`% bases >= depth`).
 */
export function drawCoveragePlot(
  canvas,
  result,
  { mode = 'profile', palette = readGenomicsPalette(), logScale = 'auto' } = {},
) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const pad = { top: 34, right: 34, bottom: 44, left: 64 };
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = Math.max(80, h - pad.top - pad.bottom);
  const gridColor = palette.grid || palette.border;

  ctx.fillStyle = palette.text;
  ctx.font = '600 13px Inter, system-ui, sans-serif';
  ctx.textAlign = 'left';

  if (mode === 'breadth') {
    ctx.fillText('Cumulative Breadth of Coverage (% bases ≥ depth)', pad.left, 20);
    const curve = result.breadthCurve || [];
    if (!curve.length) return;
    const maxD = Math.max(10, curve[curve.length - 1].depth);

    // Grid & axes
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    for (let p = 0; p <= 100; p += 25) {
      const y = pad.top + plotH - (p / 100) * plotH;
      ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(pad.left + plotW, y); ctx.stroke();
      ctx.fillStyle = palette.textMuted;
      ctx.font = '10px ui-monospace, monospace';
      ctx.textAlign = 'right';
      ctx.fillText(`${p}%`, pad.left - 8, y + 3);
    }
    ctx.strokeStyle = palette.border;
    ctx.strokeRect(pad.left, pad.top, plotW, plotH);

    // Fill area under curve
    ctx.beginPath();
    curve.forEach((pt, idx) => {
      const x = pad.left + (pt.depth / maxD) * plotW;
      const y = pad.top + plotH - (pt.pctCovered / 100) * plotH;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    const lastX = pad.left + (curve[curve.length - 1].depth / maxD) * plotW;
    ctx.lineTo(lastX, pad.top + plotH);
    ctx.lineTo(pad.left, pad.top + plotH);
    ctx.closePath();
    ctx.save();
    ctx.globalAlpha = 0.2;
    ctx.fillStyle = palette.strandFwd;
    ctx.fill();
    ctx.restore();

    // Curve stroke
    ctx.strokeStyle = palette.strandFwd;
    ctx.lineWidth = 2;
    ctx.beginPath();
    curve.forEach((pt, idx) => {
      const x = pad.left + (pt.depth / maxD) * plotW;
      const y = pad.top + plotH - (pt.pctCovered / 100) * plotH;
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();

    // Target depth vertical line
    const targetD = Number(result.targetDepth) || 20;
    if (targetD > 0 && targetD <= maxD) {
      const tx = pad.left + (targetD / maxD) * plotW;
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = palette.sigUp;
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(tx, pad.top); ctx.lineTo(tx, pad.top + plotH); ctx.stroke();
      ctx.restore();
      ctx.fillStyle = palette.sigUp;
      ctx.font = '10px ui-monospace, monospace';
      ctx.textAlign = 'left';
      ctx.fillText(`${targetD}× target`, Math.min(tx + 4, pad.left + plotW - 64), pad.top + 14);
    }

    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px ui-monospace, monospace';
    for (let t = 0; t <= 4; t++) {
      const d = Math.round((t / 4) * maxD);
      ctx.textAlign = t === 0 ? 'left' : (t === 4 ? 'right' : 'center');
      ctx.fillText(`${d}×`, pad.left + (t / 4) * plotW, pad.top + plotH + 16);
    }
    ctx.textAlign = 'center';
    ctx.fillText('Depth threshold (×)', pad.left + plotW / 2, h - 8);
    return;
  }

  // Coverage depth profile along primary contig (or concatenated BED targets in targeted .bai mode)
  const profile = result.profile || [];
  const targetD = Number(result.targetDepth) || 20;
  const maxD = Math.max(targetD, ...(profile.length ? profile.map((b) => b.maxDepth) : [0]), 1);
  const useLog = logScale === true || (logScale === 'auto' && maxD > Math.max(200, targetD * 10));
  const scaleTag = useLog ? ' (log10 scale)' : '';

  const contigLabel = result.profileContig || 'contig';
  const profileTitle = result.profileScope === 'targets'
    ? `Target Depth Profile · ${contigLabel} (${(result.profileLength || 0).toLocaleString()} target bp)${scaleTag}`
    : `Depth Profile · ${contigLabel} (${(result.profileLength || 0).toLocaleString()} bp)${scaleTag}`;
  ctx.fillText(profileTitle, pad.left, 20);
  if (!profile.length) return;

  const logDenom = Math.log10(maxD + 1);
  const depthFrac = (d) => {
    const safe = Math.max(0, d);
    return useLog ? (Math.log10(safe + 1) / Math.max(1e-9, logDenom)) : (safe / maxD);
  };

  let yTicks;
  if (useLog) {
    yTicks = [0];
    for (let p = 1; p <= maxD; p *= 10) {
      yTicks.push(p);
    }
    const lastTickY = pad.top + plotH - depthFrac(yTicks[yTicks.length - 1]) * plotH;
    const maxTickY = pad.top + plotH - depthFrac(maxD) * plotH;
    if (Math.abs(lastTickY - maxTickY) >= 12) {
      yTicks.push(Math.round(maxD));
    }
  } else if (maxD <= 10) {
    yTicks = integerTicks(maxD, 5);
  } else {
    yTicks = [0, 1, 2, 3, 4].map((t) => (t / 4) * maxD);
  }

  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 1;
  for (const val of yTicks) {
    const y = pad.top + plotH - depthFrac(val) * plotH;
    ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(pad.left + plotW, y); ctx.stroke();
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(`${Math.round(val).toLocaleString()}×`, pad.left - 8, y + 3);
  }
  ctx.strokeStyle = palette.border;
  ctx.strokeRect(pad.left, pad.top, plotW, plotH);

  const binW = plotW / profile.length;
  for (let i = 0; i < profile.length; i++) {
    const b = profile[i];
    const x = pad.left + i * binW;
    const meanH = depthFrac(b.meanDepth) * plotH;
    const maxH = depthFrac(b.maxDepth) * plotH;
    ctx.save();
    ctx.globalAlpha = 0.27;
    ctx.fillStyle = palette.strandFwd;
    ctx.fillRect(x, pad.top + plotH - maxH, Math.max(1, binW - 0.5), maxH);
    ctx.restore();
    ctx.fillStyle = b.meanDepth >= targetD ? palette.qualityHigh : palette.strandFwd;
    ctx.fillRect(x, pad.top + plotH - meanH, Math.max(1, binW - 0.5), meanH);
  }

  if (targetD > 0 && targetD <= maxD) {
    const ty = pad.top + plotH - depthFrac(targetD) * plotH;
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = palette.sigUp;
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(pad.left, ty); ctx.lineTo(pad.left + plotW, ty); ctx.stroke();
    ctx.restore();
    ctx.fillStyle = palette.sigUp;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(`Target ${targetD}×`, pad.left + plotW - 4, Math.max(pad.top + 11, ty - 4));
  }

  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px ui-monospace, monospace';
  const len = result.profileLength || 1;
  for (let t = 0; t <= 4; t++) {
    const bp = Math.round((t / 4) * len);
    ctx.textAlign = t === 0 ? 'left' : (t === 4 ? 'right' : 'center');
    ctx.fillText(`${bp.toLocaleString()} bp`, pad.left + (t / 4) * plotW, pad.top + plotH + 16);
  }
}

/**
 * Draw single-cell 2D embedding (colored by cluster or selected marker gene expression)
 * or cluster-by-gene marker dotplot (dot size = % expressing, color = mean log1p expression).
 */
export function drawSingleCellPlot(canvas, result, {
  mode = 'embedding',
  colorBy = 'cluster',
  palette = readGenomicsPalette(),
} = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  if (mode === 'dotplot') {
    const dp = result.dotplot;
    if (!dp || !dp.genes.length || !dp.clusters.length) return;
    const pad = { top: 44, right: 110, bottom: 72, left: 108 };
    const plotW = Math.max(80, w - pad.left - pad.right);
    const plotH = Math.max(80, h - pad.top - pad.bottom);

    ctx.fillStyle = palette.text;
    ctx.font = '600 13px Inter, system-ui, sans-serif';
    ctx.textAlign = 'left';
    const units = result.expressionUnits || 'log1p CP10K';
    ctx.fillText(`Marker Gene Dotplot (size = % expressing · color = mean ${units})`, pad.left, 22);

    const nC = dp.clusters.length;
    const nG = dp.genes.length;
    const cellW = plotW / nG;
    const cellH = plotH / nC;
    const maxR = Math.max(3, Math.min(cellW, cellH) * 0.42);
    let maxMean = 0.01;
    for (const row of dp.meanMatrix) {
      for (const v of row) if (v > maxMean) maxMean = v;
    }

    for (let ci = 0; ci < nC; ci++) {
      const cy = pad.top + (ci + 0.5) * cellH;
      ctx.fillStyle = palette.text;
      ctx.font = '11px Inter, system-ui, sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText(dp.clusters[ci].slice(0, 14), pad.left - 8, cy + 4);

      for (let gi = 0; gi < nG; gi++) {
        const cx = pad.left + (gi + 0.5) * cellW;
        const pct = dp.pctMatrix[gi][ci] / 100;
        const mean = dp.meanMatrix[gi][ci];
        const r = Math.max(1.5, Math.sqrt(Math.max(0, pct)) * maxR);
        ctx.fillStyle = interpColor(palette.grid || palette.border, palette.sigUp, mean / maxMean);
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = palette.border;
        ctx.lineWidth = 0.7;
        ctx.stroke();
      }
    }

    // Gene labels rotated on X axis
    ctx.fillStyle = palette.text;
    ctx.font = '10px ui-monospace, monospace';
    for (let gi = 0; gi < nG; gi++) {
      const cx = pad.left + (gi + 0.5) * cellW;
      ctx.save();
      ctx.translate(cx, pad.top + plotH + 8);
      ctx.rotate(-Math.PI / 4);
      ctx.textAlign = 'right';
      ctx.fillText(dp.genes[gi].slice(0, 12), 0, 4);
      ctx.restore();
    }

    // Legend on right
    const lx = w - 94;
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px Inter, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('Expr', lx, pad.top + 8);
    for (let s = 0; s < 5; s++) {
      const t = 1 - s / 4;
      ctx.fillStyle = interpColor(palette.grid || palette.border, palette.sigUp, t);
      ctx.fillRect(lx, pad.top + 14 + s * 14, 14, 12);
      ctx.fillStyle = palette.textMuted;
      ctx.fillText((t * maxMean).toFixed(1), lx + 20, pad.top + 24 + s * 14);
    }
    setCanvasHitRegions(canvas, [{
      kind: 'grid',
      x: pad.left,
      y: pad.top,
      w: plotW,
      h: plotH,
      rows: nC,
      cols: nG,
      getLabel: (ci, gi) => {
        const gene = dp.genes[gi];
        const cluster = dp.clusters[ci];
        const pct = dp.pctMatrix[gi]?.[ci];
        const mean = dp.meanMatrix[gi]?.[ci];
        return `${gene} · ${cluster} · ${Number.isFinite(pct) ? pct.toFixed(1) : '0'}% expressing · mean ${Number.isFinite(mean) ? mean.toFixed(2) : '0.00'}`;
      },
    }], { width: w, height: h });
    return;
  }

  // 2D UMAP / Embedding scatter
  const cells = result.cells || [];
  if (!cells.length) return;
  const hasWarnings = Boolean(result?.warnings?.length);
  const pad = { top: hasWarnings ? 48 : 34, right: 120, bottom: 40, left: 52 };
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = Math.max(80, h - pad.top - pad.bottom);
  const lowColor = palette.grid || palette.border;

  let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity; let maxExpr = 0.01;
  for (const c of cells) {
    if (c.x < minX) minX = c.x;
    if (c.x > maxX) maxX = c.x;
    if (c.y < minY) minY = c.y;
    if (c.y > maxY) maxY = c.y;
    if (c.expr > maxExpr) maxExpr = c.expr;
  }
  const spanX = Math.max(1e-6, maxX - minX);
  const spanY = Math.max(1e-6, maxY - minY);
  const xOf = (x) => pad.left + ((x - minX) / spanX) * plotW;
  const yOf = (y) => pad.top + plotH - ((y - minY) / spanY) * plotH;

  ctx.strokeStyle = palette.border;
  ctx.strokeRect(pad.left, pad.top, plotW, plotH);

  ctx.fillStyle = palette.text;
  ctx.font = '600 13px Inter, system-ui, sans-serif';
  ctx.textAlign = 'left';
  const units = result.expressionUnits || 'log1p CP10K';
  const title = colorBy === 'gene'
    ? `Cell Embedding · ${result.selectedGene} expression (${units})`
    : `Cell Embedding · ${result.clusters.length} cluster(s) (${result.nCells.toLocaleString()} cells)`;
  ctx.fillText(title, pad.left, 20);

  if (hasWarnings) {
    ctx.fillStyle = palette.qualityMid;
    ctx.font = '10px Inter, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(truncateTextToWidth(ctx, result.warnings[0], plotW), pad.left, 36);
  }

  const colors = seriesPalette(palette);
  const clusterColor = new Map(result.clusters.map((cl, i) => [cl.name, colors[i % colors.length]]));
  const r = cells.length > 5000 ? 1.8 : (cells.length > 1000 ? 2.6 : 3.6);

  // Draw zero-expression cells first when coloring by gene so positive cells stand out
  const ordered = colorBy === 'gene' ? [...cells].sort((a, b) => a.expr - b.expr) : cells;
  const cellHits = [];
  for (let i = 0; i < ordered.length; i++) {
    const c = ordered[i];
    const px = xOf(c.x);
    const py = yOf(c.y);
    ctx.fillStyle = colorBy === 'gene'
      ? interpColor(lowColor, palette.sigUp, c.expr / maxExpr)
      : (clusterColor.get(c.cluster) || palette.primary);
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fill();
    const exprPart = result.selectedGene ? ` · ${result.selectedGene} ${c.expr.toFixed(2)}` : '';
    cellHits.push({
      kind: 'point',
      x: px,
      y: py,
      r: Math.max(2.5, r),
      priority: colorBy === 'gene' && c.expr > 0 ? 1 : 0,
      label: `${c.id || c.barcode || `Cell ${i + 1}`} · ${c.cluster}${exprPart} · (${c.x.toFixed(2)}, ${c.y.toFixed(2)})`,
    });
  }
  setCanvasHitRegions(canvas, cellHits, { width: w, height: h });

  // Legend
  const lx = w - 106;
  if (colorBy === 'gene') {
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px Inter, system-ui, sans-serif';
    ctx.fillText(result.selectedGene, lx, pad.top + 10);
    for (let s = 0; s < 6; s++) {
      const t = 1 - s / 5;
      ctx.fillStyle = interpColor(lowColor, palette.sigUp, t);
      ctx.fillRect(lx, pad.top + 18 + s * 14, 14, 12);
      ctx.fillStyle = palette.textMuted;
      ctx.fillText((t * maxExpr).toFixed(2), lx + 20, pad.top + 28 + s * 14);
    }
  } else {
    result.clusters.slice(0, 12).forEach((cl, idx) => {
      const ly = pad.top + 12 + idx * 18;
      ctx.fillStyle = clusterColor.get(cl.name) || palette.primary;
      ctx.beginPath(); ctx.arc(lx + 5, ly, 4, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = palette.text;
      ctx.font = '10px Inter, system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(`${cl.name.slice(0, 11)} (${cl.cellCount})`, lx + 14, ly + 3);
    });
  }

  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px ui-monospace, monospace';
  ctx.textAlign = 'center';
  ctx.fillText('Embedding 1', pad.left + plotW / 2, h - 10);

  ctx.save();
  ctx.translate(16, pad.top + plotH / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px ui-monospace, monospace';
  ctx.textAlign = 'center';
  ctx.fillText('Embedding 2', 0, 0);
  ctx.restore();
}

/**
 * Draw Sequence Ontology consequence breakdown or top affected genes stacked by VEP/SnpEff IMPACT tier.
 */
export function drawVariantEffectsPlot(canvas, result, { mode = 'consequences', palette = readGenomicsPalette() } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const impactColors = {
    HIGH: palette.sigUp,
    MODERATE: palette.qualityMid,
    LOW: palette.strandFwd,
    MODIFIER: palette.textDim,
  };

  const items = mode === 'genes'
    ? (result.topGenes || []).slice(0, 14).map((g) => ({ label: g.gene, ...g }))
    : (result.consequences || []).slice(0, 14).map((c) => ({ label: c.consequence.replace(/_/g, ' '), ...c }));

  ctx.font = '11px Inter, system-ui, sans-serif';
  let maxLabelW = 120;
  for (const it of items) {
    const lw = typeof ctx.measureText === 'function' ? (ctx.measureText(it.label)?.width || it.label.length * 6.5) : it.label.length * 6.5;
    if (lw > maxLabelW) maxLabelW = lw;
  }
  const maxLeft = Math.min(230, Math.round(w * 0.36));
  const padLeft = Math.max(140, Math.min(maxLeft, Math.ceil(maxLabelW) + 20));
  const pad = { top: 44, right: 48, bottom: 42, left: padLeft };
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = Math.max(80, h - pad.top - pad.bottom);
  const gridColor = palette.grid || palette.border;

  ctx.fillStyle = palette.text;
  ctx.font = '600 13px Inter, system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(
    mode === 'genes' ? 'Top Annotated Genes by Impact Tier' : 'Sequence Ontology Consequences by Impact Tier',
    16,
    20,
  );

  // Impact legend across top right
  const tiers = ['HIGH', 'MODERATE', 'LOW', 'MODIFIER'];
  let legX = Math.max(pad.left, w - 285);
  for (const t of tiers) {
    ctx.fillStyle = impactColors[t];
    ctx.fillRect(legX, 11, 10, 10);
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px Inter, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(t, legX + 14, 20);
    legX += 70;
  }

  if (!items.length) {
    ctx.fillStyle = palette.textMuted;
    ctx.font = '12px Inter, system-ui, sans-serif';
    ctx.fillText('No matching functional variant annotations.', pad.left, pad.top + 30);
    return;
  }

  const maxTotal = Math.max(1, ...items.map((it) => it.total));
  const rowH = Math.min(28, plotH / items.length);
  const barH = Math.max(10, rowH * 0.65);

  // Vertical gridlines & unique integer x-axis ticks
  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 1;
  ctx.font = '10px ui-monospace, monospace';
  const xTicks = integerTicks(maxTotal, 5);
  for (let i = 0; i < xTicks.length; i++) {
    const val = xTicks[i];
    const tx = pad.left + (val / maxTotal) * plotW;
    ctx.beginPath();
    ctx.moveTo(tx, pad.top);
    ctx.lineTo(tx, pad.top + plotH);
    ctx.stroke();
    ctx.fillStyle = palette.textMuted;
    ctx.textAlign = i === 0 ? 'left' : (i === xTicks.length - 1 ? 'right' : 'center');
    ctx.fillText(val.toLocaleString(), tx, pad.top + plotH + 14);
  }
  ctx.strokeStyle = palette.border;
  ctx.strokeRect(pad.left, pad.top, plotW, plotH);

  items.forEach((it, idx) => {
    const y = pad.top + idx * rowH + (rowH - barH) / 2;
    ctx.fillStyle = palette.text;
    ctx.font = '11px Inter, system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(truncateTextToWidth(ctx, it.label, pad.left - 18), pad.left - 10, y + barH * 0.72);

    let xCur = pad.left;
    for (const tier of tiers) {
      const cnt = it[tier] || 0;
      if (!cnt) continue;
      const bw = (cnt / maxTotal) * plotW;
      ctx.fillStyle = impactColors[tier];
      ctx.fillRect(xCur, y, bw, barH);
      xCur += bw;
    }

    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(String(it.total), xCur + 6, y + barH * 0.72);
  });

  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px Inter, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('Annotations', pad.left + plotW / 2, h - 8);
}

/**
 * Draw PAF comparative synteny: 2D target-vs-query dotplot OR chromosome-to-chromosome linear ribbons.
 */
export function drawSyntenyPlot(canvas, result, { mode = 'dotplot', palette = readGenomicsPalette() } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const tContigs = result.targetContigs || [];
  const qContigs = result.queryContigs || [];
  const blocks = result.blocks || [];
  if (!tContigs.length || !qContigs.length) return;

  const tMap = new Map(tContigs.map((c) => [c.name, c]));
  const qMap = new Map(qContigs.map((c) => [c.name, c]));
  const totalT = Math.max(1, result.totalTargetLength);
  const totalQ = Math.max(1, result.totalQueryLength);
  const gridColor = palette.grid || palette.border;

  if (mode === 'ribbons') {
    const vPad = Math.min(54, Math.max(36, Math.floor(h * 0.14)));
    const pad = { top: vPad, right: 28, bottom: vPad, left: 28 };
    const plotW = Math.max(80, w - pad.left - pad.right);
    const barOffset = Math.min(20, Math.max(10, Math.floor(h * 0.05)));
    const yTop = pad.top + barOffset;
    const yBot = h - pad.bottom - barOffset;
    const barH = 14;

    ctx.fillStyle = palette.text;
    ctx.font = '600 13px Inter, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('Comparative Synteny Ribbons (Target top → Query bottom · forward vs inverted)', pad.left, 22);

    // Draw ribbons first
    const ribbonHits = [];
    for (const b of blocks.slice(0, 2000)) {
      const tc = tMap.get(b.tName);
      const qc = qMap.get(b.qName);
      if (!tc || !qc) continue;
      const tx1 = pad.left + ((tc.offset + b.tStart) / totalT) * plotW;
      const tx2 = pad.left + ((tc.offset + b.tEnd) / totalT) * plotW;
      const qx1 = pad.left + ((qc.offset + (b.strand === '-' ? b.qEnd : b.qStart)) / totalQ) * plotW;
      const qx2 = pad.left + ((qc.offset + (b.strand === '-' ? b.qStart : b.qEnd)) / totalQ) * plotW;
      const midY = (yTop + barH + yBot) / 2;

      ctx.strokeStyle = b.strand === '-' ? palette.sigUp : palette.strandFwd;
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.moveTo(tx1, yTop + barH);
      ctx.bezierCurveTo(tx1, midY, qx1, midY, qx1, yBot);
      ctx.lineTo(qx2, yBot);
      ctx.bezierCurveTo(qx2, midY, tx2, midY, tx2, yTop + barH);
      ctx.closePath();
      ctx.save();
      ctx.globalAlpha = 0.33;
      ctx.fillStyle = b.strand === '-' ? palette.sigUp : palette.strandFwd;
      ctx.fill();
      ctx.restore();
      ctx.stroke();

      const idPct = Number.isFinite(b.identity) ? `${(b.identity * 100).toFixed(1)}% id` : '';
      ribbonHits.push({
        kind: 'ribbon',
        tx1,
        tx2,
        qx1,
        qx2,
        yTop: yTop + barH,
        yBot,
        label: `${b.qName}:${(b.qStart + 1).toLocaleString()}-${b.qEnd.toLocaleString()} → ${b.tName}:${(b.tStart + 1).toLocaleString()}-${b.tEnd.toLocaleString()} (${b.strand}${idPct ? `, ${idPct}` : ''})`,
      });
    }
    setCanvasHitRegions(canvas, ribbonHits, { width: w, height: h });

    const drawContigBarAndLabels = (contigs, totalLen, yBar, isTop) => {
      const useAngled = contigs.length > 10 || (plotW / Math.max(1, contigs.length)) < 42;
      let lastAngleX = -Infinity;
      const rowRight = [-Infinity, -Infinity];
      ctx.font = '10px ui-monospace, monospace';

      contigs.forEach((c, idx) => {
        const x1 = pad.left + (c.offset / totalLen) * plotW;
        const cw = Math.max(2, (c.length / totalLen) * plotW - 1.5);
        const cx = x1 + cw / 2;
        ctx.fillStyle = idx % 2 === 0 ? palette.textMuted : palette.textDim;
        ctx.fillRect(x1, yBar, cw, barH);

        if (useAngled) {
          if (cx - lastAngleX >= 11) {
            ctx.save();
            ctx.translate(cx, isTop ? yBar - 5 : yBar + barH + 6);
            ctx.rotate(isTop ? -Math.PI / 3 : Math.PI / 3);
            ctx.fillStyle = palette.text;
            ctx.textAlign = 'left';
            ctx.fillText(truncateTextToWidth(ctx, c.name, 46), 0, isTop ? 0 : 4);
            ctx.restore();
            lastAngleX = cx;
          }
        } else {
          const lbl = truncateTextToWidth(ctx, c.name, 78);
          const lblW = typeof ctx.measureText === 'function' ? (ctx.measureText(lbl)?.width || lbl.length * 6) : lbl.length * 6;
          const clampedX = Math.max(pad.left + lblW / 2, Math.min(w - pad.right - lblW / 2, cx));
          const leftEdge = clampedX - lblW / 2;
          const rightEdge = clampedX + lblW / 2;
          let chosenRow = -1;
          for (let r = 0; r < 2; r++) {
            if (leftEdge >= rowRight[r] + 6) {
              chosenRow = r;
              break;
            }
          }
          if (chosenRow >= 0) {
            rowRight[chosenRow] = rightEdge;
            ctx.fillStyle = palette.text;
            ctx.textAlign = 'center';
            const ly = isTop ? (yBar - 6 - chosenRow * 13) : (yBar + barH + 14 + chosenRow * 13);
            ctx.fillText(lbl, clampedX, ly);
          }
        }
      });
    };

    drawContigBarAndLabels(tContigs, totalT, yTop, true);
    drawContigBarAndLabels(qContigs, totalQ, yBot, false);
    return;
  }

  // 2D Synteny Dotplot
  const pad = { top: 34, right: 24, bottom: 64, left: 84 };
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = Math.max(80, h - pad.top - pad.bottom);

  ctx.fillStyle = palette.text;
  ctx.font = '600 13px Inter, system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('Comparative Genomic Dotplot (+ Forward / − Inverted)', pad.left, 20);

  // Legend
  ctx.fillStyle = palette.strandFwd;
  ctx.fillRect(w - 170, 11, 12, 3);
  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px Inter, system-ui, sans-serif';
  ctx.fillText('Forward (+)', w - 154, 16);
  ctx.fillStyle = palette.sigUp;
  ctx.fillRect(w - 92, 11, 12, 3);
  ctx.fillStyle = palette.textMuted;
  ctx.fillText('Inverted (−)', w - 76, 16);

  ctx.strokeStyle = palette.border;
  ctx.strokeRect(pad.left, pad.top, plotW, plotH);

  // Contig boundary gridlines and collision-guarded labels
  ctx.strokeStyle = gridColor;
  ctx.lineWidth = 1;
  const rotateX = tContigs.length > 10 || (plotW / Math.max(1, tContigs.length)) < 46;
  const minXSpacing = rotateX ? 11 : 40;
  let lastLabelX = -Infinity;
  for (const tc of tContigs) {
    const x = pad.left + (tc.offset / totalT) * plotW;
    ctx.strokeStyle = gridColor;
    ctx.beginPath(); ctx.moveTo(x, pad.top); ctx.lineTo(x, pad.top + plotH); ctx.stroke();
    const cx = pad.left + ((tc.offset + tc.length / 2) / totalT) * plotW;
    if (cx - lastLabelX >= minXSpacing) {
      ctx.fillStyle = palette.textMuted;
      ctx.font = '10px ui-monospace, monospace';
      if (rotateX) {
        ctx.save();
        ctx.translate(cx, pad.top + plotH + 6);
        ctx.rotate(-Math.PI / 4);
        ctx.textAlign = 'right';
        ctx.fillText(truncateTextToWidth(ctx, tc.name, 48), 0, 4);
        ctx.restore();
      } else {
        ctx.textAlign = 'center';
        ctx.fillText(truncateTextToWidth(ctx, tc.name, Math.max(24, (tc.length / totalT) * plotW - 2)), cx, pad.top + plotH + 16);
      }
      lastLabelX = cx;
    }
  }

  let lastLabelY = Infinity;
  for (const qc of qContigs) {
    const y = pad.top + plotH - (qc.offset / totalQ) * plotH;
    ctx.strokeStyle = gridColor;
    ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(pad.left + plotW, y); ctx.stroke();
    const cy = pad.top + plotH - ((qc.offset + qc.length / 2) / totalQ) * plotH;
    if (Math.abs(cy - lastLabelY) >= 11) {
      ctx.fillStyle = palette.textMuted;
      ctx.font = '10px ui-monospace, monospace';
      ctx.textAlign = 'right';
      ctx.fillText(truncateTextToWidth(ctx, qc.name, pad.left - 30), pad.left - 8, cy + 3);
      lastLabelY = cy;
    }
  }

  // Alignment diagonals
  ctx.lineWidth = 2.2;
  const dotHits = [];
  for (const b of blocks) {
    const tc = tMap.get(b.tName);
    const qc = qMap.get(b.qName);
    if (!tc || !qc) continue;
    const x1 = pad.left + ((tc.offset + b.tStart) / totalT) * plotW;
    const x2 = pad.left + ((tc.offset + b.tEnd) / totalT) * plotW;
    const q1 = b.strand === '-' ? b.qEnd : b.qStart;
    const q2 = b.strand === '-' ? b.qStart : b.qEnd;
    const y1 = pad.top + plotH - ((qc.offset + q1) / totalQ) * plotH;
    const y2 = pad.top + plotH - ((qc.offset + q2) / totalQ) * plotH;
    ctx.strokeStyle = b.strand === '-' ? palette.sigUp : palette.strandFwd;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    if (dotHits.length < 3000) {
      const idPct = Number.isFinite(b.identity) ? `, ${(b.identity * 100).toFixed(1)}% id` : '';
      dotHits.push({
        kind: 'segment',
        x1,
        y1,
        x2,
        y2,
        label: `${b.qName}:${(b.qStart + 1).toLocaleString()}-${b.qEnd.toLocaleString()} → ${b.tName}:${(b.tStart + 1).toLocaleString()}-${b.tEnd.toLocaleString()} (${b.strand}${idPct})`,
      });
    }
  }
  setCanvasHitRegions(canvas, dotHits, { width: w, height: h });

  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px Inter, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('Target genome coordinates', pad.left + plotW / 2, h - 8);

  ctx.save();
  ctx.translate(16, pad.top + plotH / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px Inter, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('Query genome coordinates', 0, 0);
  ctx.restore();
}

/**
 * Draw spatial transcriptomics 2D tissue map (preserving true physical 1:1 aspect ratio)
 * or per-domain mean expression bar chart.
 */
export function drawSpatialPlot(canvas, result, {
  mode = 'tissue',
  colorBy = 'gene',
  palette = readGenomicsPalette(),
} = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const gridColor = palette.grid || palette.border;

  if (mode === 'domains') {
    const domains = result.domains || [];
    if (!domains.length) return;
    const pad = { top: 38, right: 32, bottom: 52, left: 68 };
    const plotW = Math.max(80, w - pad.left - pad.right);
    const plotH = Math.max(80, h - pad.top - pad.bottom);
    const maxMean = Math.max(0.01, ...domains.map((d) => d.meanExpr));
    const yMax = maxMean * 1.12;
    const yDec = yMax >= 10 ? 1 : 2;

    ctx.fillStyle = palette.text;
    ctx.font = '600 13px Inter, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(`Mean ${result.selectedGene} Expression by Tissue Domain`, pad.left, 20);

    // Horizontal gridlines & numeric y-axis ticks
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    ctx.font = '10px ui-monospace, monospace';
    for (let t = 0; t <= 4; t++) {
      const val = (t / 4) * yMax;
      const y = pad.top + plotH - (t / 4) * plotH;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(pad.left + plotW, y);
      ctx.stroke();
      ctx.fillStyle = palette.textMuted;
      ctx.textAlign = 'right';
      ctx.fillText(val.toFixed(yDec), pad.left - 8, y + 3);
    }

    const colors = seriesPalette(palette);
    const slotW = plotW / domains.length;
    const barW = Math.min(54, slotW * 0.62);
    const domainHits = [];
    domains.forEach((d, idx) => {
      const cx = pad.left + (idx + 0.5) * slotW;
      const bh = (d.meanExpr / yMax) * plotH;
      ctx.fillStyle = colors[idx % colors.length];
      ctx.fillRect(cx - barW / 2, pad.top + plotH - bh, barW, bh);
      ctx.fillStyle = palette.text;
      ctx.font = '10px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(d.meanExpr.toFixed(2), cx, Math.max(pad.top + 11, pad.top + plotH - bh - 6));
      ctx.fillStyle = palette.textMuted;
      ctx.fillText(d.domain.slice(0, 14), cx, pad.top + plotH + 16);
      ctx.fillText(`n=${d.spotCount}`, cx, pad.top + plotH + 30);
      domainHits.push({
        kind: 'rect',
        x: cx - barW / 2,
        y: pad.top,
        w: barW,
        h: plotH,
        label: `${d.domain} · mean ${result.selectedGene} ${d.meanExpr.toFixed(2)} (${d.spotCount} spots)`,
      });
    });

    ctx.strokeStyle = palette.border;
    ctx.strokeRect(pad.left, pad.top, plotW, plotH);

    ctx.save();
    ctx.translate(16, pad.top + plotH / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillStyle = palette.textMuted;
    ctx.font = '11px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Mean expression', 0, 0);
    ctx.restore();

    setCanvasHitRegions(canvas, domainHits, { width: w, height: h });
    return;
  }

  // Tissue 2D coordinate map with 1:1 physical aspect ratio
  const spots = result.spots || [];
  if (!spots.length) return;
  const pad = { top: 36, right: 128, bottom: 32, left: 32 };
  const availW = Math.max(80, w - pad.left - pad.right);
  const availH = Math.max(80, h - pad.top - pad.bottom);

  let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity; let maxExpr = 0.01;
  for (const s of spots) {
    if (s.x < minX) minX = s.x;
    if (s.x > maxX) maxX = s.x;
    if (s.y < minY) minY = s.y;
    if (s.y > maxY) maxY = s.y;
    if (s.expr > maxExpr) maxExpr = s.expr;
  }
  const spanX = Math.max(1e-6, maxX - minX);
  const spanY = Math.max(1e-6, maxY - minY);
  const scale = Math.min(availW / spanX, availH / spanY);
  const offX = pad.left + (availW - spanX * scale) / 2;
  const offY = pad.top + (availH - spanY * scale) / 2;

  ctx.fillStyle = palette.text;
  ctx.font = '600 13px Inter, system-ui, sans-serif';
  ctx.textAlign = 'left';
  const title = colorBy === 'domain'
    ? `Spatial Tissue Domains (${result.nSpots.toLocaleString()} spots)`
    : `Spatial Expression · ${result.selectedGene} (Moran's I = ${Number.isFinite(result.moransI) ? result.moransI.toFixed(3) : '—'})`;
  ctx.fillText(title, pad.left, 22);

  const colors = seriesPalette(palette);
  const domainColor = new Map((result.domains || []).map((d, i) => [d.domain, colors[i % colors.length]]));
  const spotR = Math.max(2.2, Math.min(9, Math.sqrt((availW * availH) / (spots.length * 6))));

  const spotHits = [];
  for (let i = 0; i < spots.length; i++) {
    const s = spots[i];
    const cx = offX + (s.x - minX) * scale;
    const cy = offY + (s.y - minY) * scale;
    ctx.fillStyle = colorBy === 'domain'
      ? (domainColor.get(s.domain) || palette.primary)
      : interpColor(gridColor, palette.sigUp, s.expr / maxExpr);
    ctx.beginPath();
    ctx.arc(cx, cy, spotR, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 0.5;
    ctx.stroke();
    const exprPart = result.selectedGene ? ` · ${result.selectedGene} ${s.expr.toFixed(2)}` : '';
    spotHits.push({
      kind: 'point',
      x: cx,
      y: cy,
      r: spotR,
      priority: 1,
      label: `${s.id || s.barcode || `Spot ${i + 1}`} · ${s.domain || 'Tissue'}${exprPart} · (${s.x.toFixed(1)}, ${s.y.toFixed(1)})`,
    });
  }
  setCanvasHitRegions(canvas, spotHits, { width: w, height: h });

  // Legend
  const lx = w - 114;
  if (colorBy === 'domain') {
    (result.domains || []).slice(0, 12).forEach((d, idx) => {
      const ly = pad.top + 12 + idx * 18;
      ctx.fillStyle = domainColor.get(d.domain) || palette.primary;
      ctx.beginPath(); ctx.arc(lx + 5, ly, 4.5, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = palette.text;
      ctx.font = '10px Inter, system-ui, sans-serif';
      ctx.fillText(`${d.domain.slice(0, 12)} (${d.spotCount})`, lx + 14, ly + 3);
    });
  } else {
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px Inter, system-ui, sans-serif';
    ctx.fillText(result.selectedGene, lx, pad.top + 10);
    for (let s = 0; s < 6; s++) {
      const t = 1 - s / 5;
      ctx.fillStyle = interpColor(gridColor, palette.sigUp, t);
      ctx.fillRect(lx, pad.top + 18 + s * 14, 14, 12);
      ctx.fillStyle = palette.textMuted;
      ctx.fillText((t * maxExpr).toFixed(2), lx + 20, pad.top + 28 + s * 14);
    }
  }
}
