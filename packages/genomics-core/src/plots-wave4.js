import {
  prepareCanvas,
  readGenomicsPalette,
  setCanvasHitRegions,
  placeLabelsWithoutOverlap,
  repelVerticalLabels,
  truncateTextToWidth,
} from './plots.js';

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

function drawDirectionMarker(ctx, direction, px, py) {
  if (direction === 'UP') {
    ctx.beginPath();
    ctx.moveTo(px, py - 3.6);
    ctx.lineTo(px + 3.2, py + 2.8);
    ctx.lineTo(px - 3.2, py + 2.8);
    ctx.closePath();
    ctx.fill();
  } else if (direction === 'DOWN') {
    ctx.beginPath();
    ctx.moveTo(px, py + 3.6);
    ctx.lineTo(px + 3.2, py - 2.8);
    ctx.lineTo(px - 3.2, py - 2.8);
    ctx.closePath();
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.arc(px, py, 2.2, 0, Math.PI * 2);
    ctx.fill();
  }
}

/**
 * Draw Read Mapper plot: binned reference depth profile OR read identity vs MAPQ scatter.
 */
export function drawReadMapperPlot(canvas, result, { mode = 'coverage', palette = readGenomicsPalette() } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const pad = { top: 36, right: 34, bottom: 44, left: 60 };
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = Math.max(80, h - pad.top - pad.bottom);
  const gridColor = palette.grid || palette.border;

  ctx.fillStyle = palette.text;
  ctx.font = '600 13px Inter, system-ui, sans-serif';
  ctx.textAlign = 'left';

  if (mode === 'identity') {
    const titleMaxW = Math.max(120, plotW - 180);
    ctx.fillText(truncateTextToWidth(ctx, 'Mapped Read Identity (%) vs Mapping Quality (MAPQ)', titleMaxW), pad.left, 20);

    // Clear + Forward / − Reverse strand legend at top-right
    const legFwdX = Math.max(pad.left + titleMaxW + 10, w - 188);
    ctx.fillStyle = palette.strandFwd;
    ctx.beginPath();
    ctx.arc(legFwdX, 16, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px Inter, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('+ Forward', legFwdX + 8, 19);

    const legRevX = legFwdX + 76;
    ctx.fillStyle = palette.strandRev;
    ctx.beginPath();
    ctx.arc(legRevX, 16, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = palette.textMuted;
    ctx.fillText('− Reverse', legRevX + 8, 19);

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

    // Inner x/y inset so points at MAPQ=0/60 or 100% identity never clip half-off the border
    const xInset = 6;
    const yInset = 5;
    const xSpan = Math.max(1, plotW - xInset * 2);
    const ySpan = Math.max(1, plotH - yInset * 2);
    const xOfMq = (mq) => pad.left + xInset + (Math.min(60, Math.max(0, mq)) / 60) * xSpan;
    const yOfId = (idPct) => pad.top + plotH - yInset - ((Math.min(maxId, Math.max(minId, idPct)) - minId) / spanId) * ySpan;

    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    for (let t = 0; t <= 4; t++) {
      const val = minId + (t / 4) * spanId;
      const y = yOfId(val);
      ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(pad.left + plotW, y); ctx.stroke();
      ctx.fillStyle = palette.textMuted;
      ctx.font = '10px ui-monospace, monospace';
      ctx.textAlign = 'right';
      ctx.fillText(`${val.toFixed(0)}%`, pad.left - 8, y + 3);
    }
    for (let mq = 0; mq <= 60; mq += 15) {
      const x = xOfMq(mq);
      ctx.strokeStyle = gridColor;
      ctx.beginPath(); ctx.moveTo(x, pad.top); ctx.lineTo(x, pad.top + plotH); ctx.stroke();
      ctx.fillStyle = palette.textMuted;
      ctx.textAlign = 'center';
      ctx.fillText(String(mq), x, pad.top + plotH + 16);
    }

    ctx.strokeStyle = palette.border;
    ctx.strokeRect(pad.left, pad.top, plotW, plotH);

    const step = Math.max(1, Math.floor(mapped.length / 4000));
    const hitRegions = [];
    for (let i = 0; i < mapped.length; i += step) {
      const a = mapped[i];
      const x = xOfMq(a.mapq);
      const idPct = a.identity * 100;
      const y = yOfId(idPct);
      ctx.save();
      ctx.globalAlpha = 0.65;
      ctx.fillStyle = a.strand === '-' ? palette.strandRev : palette.strandFwd;
      ctx.beginPath();
      ctx.arc(x, y, 2.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      hitRegions.push({
        kind: 'point',
        x,
        y,
        r: 3.4,
        priority: 1,
        label: `${a.name || `Read ${i + 1}`} (${a.strand || '+'}) · identity ${idPct.toFixed(1)}% · MAPQ ${a.mapq}`,
      });
    }
    setCanvasHitRegions(canvas, hitRegions, { width: w, height: h });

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

  ctx.strokeStyle = gridColor;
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
  ctx.strokeStyle = palette.border;
  ctx.strokeRect(pad.left, pad.top, plotW, plotH);

  const covHits = [];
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
    covHits.push({
      kind: 'rect',
      x: x1,
      y: pad.top,
      w: Math.max(2, x2 - x1),
      h: plotH,
      label: `${contig}:${(b.start + 1).toLocaleString()}-${b.end.toLocaleString()} · mean ${b.meanDepth.toFixed(1)}× · max ${b.maxDepth}×`,
    });
  }
  setCanvasHitRegions(canvas, covHits, { width: w, height: h });

  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px ui-monospace, monospace';
  for (let t = 0; t <= 4; t++) {
    const bp = Math.round((t / 4) * len);
    ctx.textAlign = t === 0 ? 'left' : (t === 4 ? 'right' : 'center');
    ctx.fillText(`${bp.toLocaleString()} bp`, pad.left + (t / 4) * plotW, pad.top + plotH + 16);
  }
}

function formatVerifyVariantHover(v) {
  const posVal = v.pos ?? ((v.start ?? 0) + 1);
  const allele = v.ref && v.alt ? ` ${v.ref}>${v.alt}` : '';
  const dp = Number.isFinite(v.depth) ? ` · DP ${v.depth}×` : '';
  const af = Number.isFinite(v.altFraction) ? ` · AF ${(v.altFraction * 100).toFixed(1)}%` : '';
  const feats = Array.isArray(v.features) && v.features.length ? ` · ${v.features.join(', ')}` : '';
  return `Pos ${Number(posVal).toLocaleString()} · ${v.type || 'VAR'}${allele}${dp}${af}${feats}`;
}

/**
 * Draw Plasmid Verification plot: circular feature + depth + discrepancy ring OR linear depth/variant view.
 */
export function drawPlasmidVerifyPlot(canvas, result, { mode = 'circle', palette = readGenomicsPalette() } = {}) {
  const { ctx, width: w, height: h } = prepareCanvas(canvas);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  const L = Math.max(1, result.length || 1);
  const gridColor = palette.grid || palette.border;

  if (mode === 'coverage') {
    const pad = { top: 36, right: 34, bottom: 44, left: 60 };
    const plotW = Math.max(80, w - pad.left - pad.right);
    const plotH = Math.max(80, h - pad.top - pad.bottom);

    ctx.fillStyle = palette.text;
    ctx.font = '600 13px Inter, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(`Plasmid Verification Depth · ${result.plasmidName} (${L.toLocaleString()} bp)`, pad.left, 20);

    const profile = result.profile || [];
    const maxD = Math.max(result.minDepth || 3, ...profile.map((b) => b.maxDepth), 1);

    ctx.strokeStyle = gridColor;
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
    ctx.strokeStyle = palette.border;
    ctx.strokeRect(pad.left, pad.top, plotW, plotH);

    const hitRegions = [];

    // Highlight low-coverage dropout spans
    for (const d of result.dropoutRegions || []) {
      const x1 = pad.left + (d.start / L) * plotW;
      const x2 = pad.left + (d.end / L) * plotW;
      const dw = Math.max(2, x2 - x1);
      ctx.save();
      ctx.globalAlpha = 0.2;
      ctx.fillStyle = palette.sigUp;
      ctx.fillRect(x1, pad.top, dw, plotH);
      ctx.restore();
      const feats = Array.isArray(d.features) && d.features.length ? ` · ${d.features.join(', ')}` : '';
      hitRegions.push({
        kind: 'rect',
        x: x1,
        y: pad.top,
        w: Math.max(4, dw),
        h: plotH,
        label: `Low-depth dropout · ${(d.start + 1).toLocaleString()}-${d.end.toLocaleString()} bp (${d.length ?? (d.end - d.start)} bp)${feats}`,
      });
    }

    for (const b of profile) {
      const x1 = pad.left + (b.start / L) * plotW;
      const x2 = pad.left + (b.end / L) * plotW;
      const bh = (b.meanDepth / maxD) * plotH;
      ctx.fillStyle = b.meanDepth >= (result.minDepth || 3) ? palette.qualityHigh : palette.sigUp;
      ctx.fillRect(x1, pad.top + plotH - bh, Math.max(1, x2 - x1 - 0.3), bh);
      hitRegions.push({
        kind: 'rect',
        x: x1,
        y: pad.top + plotH - Math.max(8, bh),
        w: Math.max(2, x2 - x1),
        h: Math.max(8, bh),
        label: `${(b.start + 1).toLocaleString()}-${b.end.toLocaleString()} bp · mean ${b.meanDepth.toFixed(1)}×`,
      });
    }

    // Variant markers
    for (const v of result.variants || []) {
      const vx = pad.left + (v.start / L) * plotW;
      ctx.strokeStyle = palette.sigUp;
      ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.moveTo(vx, pad.top); ctx.lineTo(vx, pad.top + plotH); ctx.stroke();
      ctx.fillStyle = palette.sigUp;
      ctx.beginPath(); ctx.arc(vx, pad.top + 8, 3.8, 0, Math.PI * 2); ctx.fill();
      hitRegions.push({
        kind: 'point',
        x: vx,
        y: pad.top + 8,
        r: 5,
        priority: 2,
        label: formatVerifyVariantHover(v),
      });
    }

    setCanvasHitRegions(canvas, hitRegions, { width: w, height: h });

    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px ui-monospace, monospace';
    for (let t = 0; t <= 4; t++) {
      const bp = Math.round((t / 4) * L);
      ctx.textAlign = t === 0 ? 'left' : (t === 4 ? 'right' : 'center');
      ctx.fillText(`${bp.toLocaleString()} bp`, pad.left + (t / 4) * plotW, pad.top + plotH + 16);
    }
    return;
  }

  // Circular verification ring: inner coverage ring, middle backbone + features, outer discrepancy pins + repelled labels
  const cx = w * 0.5;
  const cy = h * 0.54;
  const outerR = Math.max(48, Math.min(w * 0.25, h * 0.30));
  const featR = outerR * 0.86;
  const covBaseR = outerR * 0.52;
  const covMaxR = outerR * 0.76;
  const angleOf = (bp) => -Math.PI / 2 + (bp / L) * Math.PI * 2;

  ctx.fillStyle = palette.text;
  ctx.font = '600 13px Inter, system-ui, sans-serif';
  ctx.textAlign = 'left';
  const titleMaxW = Math.max(120, w - 250);
  ctx.fillText(truncateTextToWidth(ctx, `Plasmid Verification · ${result.plasmidName}`, titleMaxW), 18, 22);

  // Compact inline legend on top-right header row so left & right margins stay completely free for ring labels
  const legItems = [
    { color: palette.qualityHigh, label: `Depth ≥ ${result.minDepth}×` },
    { color: palette.sigUp, label: `Discrepancies (${(result.variants || []).length})` },
  ];
  ctx.font = '10px Inter, system-ui, sans-serif';
  let legCursor = w - 16;
  for (let i = legItems.length - 1; i >= 0; i--) {
    const item = legItems[i];
    const lblW = typeof ctx.measureText === 'function' ? (ctx.measureText(item.label)?.width || item.label.length * 6) : item.label.length * 6;
    const xStart = legCursor - lblW - 14;
    ctx.fillStyle = item.color;
    ctx.fillRect(xStart, 13, 9, 9);
    ctx.fillStyle = palette.text;
    ctx.textAlign = 'left';
    ctx.fillText(item.label, xStart + 13, 21);
    legCursor = xStart - 12;
  }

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

  const colors = seriesPalette(palette);
  const ringLabels = [];
  const hitRegions = [];

  // Annotated GenBank feature arcs (handles compound & origin-spanning segments cleanly)
  (result.features || []).forEach((f, idx) => {
    const segs = Array.isArray(f.segments) && f.segments.length
      ? f.segments
      : [{ start: f.start, end: f.end }];
    ctx.strokeStyle = colors[idx % colors.length];
    ctx.lineWidth = 8;
    let sumCos = 0;
    let sumSin = 0;
    const featHover = `${f.name || f.type || 'feature'} (${f.type || 'feature'}) · ${((f.start ?? segs[0].start) + 1).toLocaleString()}-${(f.end ?? segs[segs.length - 1].end).toLocaleString()} bp`;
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
      const samples = Math.max(2, Math.min(8, Math.ceil(((a2 - a1) * featR) / 14)));
      for (let s = 0; s <= samples; s++) {
        const angS = a1 + ((a2 - a1) * s) / samples;
        hitRegions.push({
          kind: 'point',
          x: cx + Math.cos(angS) * featR,
          y: cy + Math.sin(angS) * featR,
          r: 6,
          priority: 0,
          label: featHover,
        });
      }
    }
    const mid = (sumCos === 0 && sumSin === 0)
      ? angleOf(segs[0].start)
      : Math.atan2(sumSin, sumCos);
    const elbowR = outerR + 16;
    ringLabels.push({
      ang: mid,
      ax: cx + Math.cos(mid) * (featR + 4),
      ay: cy + Math.sin(mid) * (featR + 4),
      ex: cx + Math.cos(mid) * elbowR,
      ey: cy + Math.sin(mid) * elbowR,
      y: cy + Math.sin(mid) * elbowR,
      text: f.name || f.type || 'feature',
      color: palette.text,
      font: '10px Inter, system-ui, sans-serif',
      kind: 'feature',
    });
  });

  // Discrepancy pins outside the ring + repelled labels + priority-2 hit regions
  for (const v of result.variants || []) {
    const posVal = v.pos ?? ((v.start ?? 0) + 1);
    const a = angleOf(v.start ?? Math.max(0, posVal - 1));
    const x1 = cx + Math.cos(a) * (featR - 6);
    const y1 = cy + Math.sin(a) * (featR - 6);
    const x2 = cx + Math.cos(a) * (outerR + 8);
    const y2 = cy + Math.sin(a) * (outerR + 8);
    ctx.strokeStyle = palette.sigUp;
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    ctx.fillStyle = palette.sigUp;
    ctx.beginPath(); ctx.arc(x2, y2, 3.6, 0, Math.PI * 2); ctx.fill();

    const mutStr = v.type === 'SNP' && v.ref && v.alt ? `${v.ref}>${v.alt}` : (v.type || 'VAR');
    const pinLabel = `${Number(posVal).toLocaleString()} ${mutStr}`;
    const elbowR = outerR + 18;
    ringLabels.push({
      ang: a,
      ax: x2,
      ay: y2,
      ex: cx + Math.cos(a) * elbowR,
      ey: cy + Math.sin(a) * elbowR,
      y: cy + Math.sin(a) * elbowR,
      text: pinLabel,
      color: palette.sigUp,
      font: '600 9.5px ui-monospace, monospace',
      kind: 'variant',
    });

    hitRegions.push({
      kind: 'point',
      x: x2,
      y: y2,
      r: 5.5,
      priority: 2,
      label: formatVerifyVariantHover(v),
    });
  }

  // Repel left & right columns of combined feature + discrepancy labels with leader lines
  const rightPlaced = repelVerticalLabels(
    ringLabels.filter((l) => Math.cos(l.ang) >= 0),
    { minY: 36, maxY: h - 14, minGap: 13 },
  );
  const leftPlaced = repelVerticalLabels(
    ringLabels.filter((l) => Math.cos(l.ang) < 0),
    { minY: 36, maxY: h - 14, minGap: 13 },
  );

  const ringClearR = outerR + 18;
  const drawSide = (items, isRight) => {
    for (const item of items) {
      const dy = item.y - cy;
      const dxRing = Math.abs(dy) < ringClearR ? Math.sqrt(Math.max(0, ringClearR * ringClearR - dy * dy)) : 12;
      const labelX = isRight
        ? Math.min(w - 42, Math.max(item.ex + 4, cx + dxRing + 8))
        : Math.max(42, Math.min(item.ex - 4, cx - dxRing - 8));
      const availW = isRight ? Math.max(24, w - 8 - labelX) : Math.max(24, labelX - 8);

      ctx.save();
      ctx.strokeStyle = item.kind === 'variant' ? palette.sigUp : palette.textDim;
      ctx.globalAlpha = 0.6;
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.moveTo(item.ax, item.ay);
      ctx.lineTo(item.ex, item.ey);
      ctx.lineTo(isRight ? labelX - 3 : labelX + 3, item.y);
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = item.color;
      ctx.font = item.font;
      ctx.textAlign = isRight ? 'left' : 'right';
      ctx.fillText(truncateTextToWidth(ctx, item.text, availW), labelX, item.y + 3);
    }
  };

  drawSide(rightPlaced, true);
  drawSide(leftPlaced, false);

  // Center label
  ctx.fillStyle = palette.text;
  ctx.font = '600 12px Inter, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(`${L.toLocaleString()} bp`, cx, cy - 4);
  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px ui-monospace, monospace';
  ctx.fillText(`${result.meanDepth.toFixed(1)}× mean`, cx, cy + 12);

  setCanvasHitRegions(canvas, hitRegions, { width: w, height: h });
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

  const pad = { top: 38, right: 28, bottom: 48, left: 60 };
  const plotW = Math.max(80, w - pad.left - pad.right);
  const plotH = Math.max(80, h - pad.top - pad.bottom);
  const gridColor = palette.grid || palette.border;
  const downColor = palette.sigDown || palette.strandFwd;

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

    ctx.strokeStyle = gridColor;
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
    for (let t = 0; t <= 4; t++) {
      const val = minX + (t / 4) * (maxX - minX);
      const x = xOf(val);
      ctx.strokeStyle = gridColor;
      ctx.beginPath(); ctx.moveTo(x, pad.top); ctx.lineTo(x, pad.top + plotH); ctx.stroke();
      ctx.fillStyle = palette.textMuted;
      ctx.font = '10px ui-monospace, monospace';
      ctx.textAlign = t === 0 ? 'left' : (t === 4 ? 'right' : 'center');
      ctx.fillText(val.toFixed(1), x, pad.top + plotH + 15);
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
    for (let i = genes.length - 1; i >= 0; i--) {
      const g = genes[i];
      const px = xOf(xs[i]);
      const py = yOf(ys[i]);
      ctx.fillStyle = g.direction === 'UP'
        ? palette.sigUp
        : g.direction === 'DOWN'
          ? downColor
          : palette.textDim;
      ctx.save();
      ctx.globalAlpha = g.direction === 'NS' ? 0.35 : 0.88;
      drawDirectionMarker(ctx, g.direction, px, py);
      ctx.restore();
    }
    for (let i = 0; i < genes.length; i++) {
      const g = genes[i];
      const fcStr = `${g.log2FoldChange >= 0 ? '+' : ''}${g.log2FoldChange.toFixed(2)}`;
      maHits.push({
        kind: 'point',
        x: xOf(xs[i]),
        y: yOf(ys[i]),
        r: g.direction === 'NS' ? 2.5 : 3.5,
        priority: g.direction === 'NS' ? 0 : 2,
        label: `${g.gene} · baseMean ${g.baseMean.toFixed(1)} · log2FC ${fcStr} · FDR ${g.padj.toExponential(2)} · ${g.direction}`,
      });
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

  ctx.strokeStyle = gridColor;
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
  for (let t = 0; t <= 4; t++) {
    const val = -maxAbsX + (t / 4) * (2 * maxAbsX);
    const x = xOf(val);
    ctx.strokeStyle = gridColor;
    ctx.beginPath(); ctx.moveTo(x, pad.top); ctx.lineTo(x, pad.top + plotH); ctx.stroke();
    ctx.fillStyle = palette.textMuted;
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = t === 0 ? 'left' : (t === 4 ? 'right' : 'center');
    ctx.fillText(val.toFixed(1), x, pad.top + plotH + 15);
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
  for (let i = genes.length - 1; i >= 0; i--) {
    const g = genes[i];
    const px = xOf(g.log2FoldChange);
    const py = yOf(negLogs[i]);
    ctx.fillStyle = g.direction === 'UP'
      ? palette.sigUp
      : g.direction === 'DOWN'
        ? downColor
        : palette.textDim;
    ctx.save();
    ctx.globalAlpha = g.direction === 'NS' ? 0.35 : 0.88;
    drawDirectionMarker(ctx, g.direction, px, py);
    ctx.restore();
  }
  for (let i = 0; i < genes.length; i++) {
    const g = genes[i];
    const fcStr = `${g.log2FoldChange >= 0 ? '+' : ''}${g.log2FoldChange.toFixed(2)}`;
    volHits.push({
      kind: 'point',
      x: xOf(g.log2FoldChange),
      y: yOf(negLogs[i]),
      r: g.direction === 'NS' ? 2.5 : 3.6,
      priority: g.direction === 'NS' ? 0 : 2,
      label: `${g.gene} · log2FC ${fcStr} · FDR ${g.padj.toExponential(2)} · ${g.direction}`,
    });
  }
  setCanvasHitRegions(canvas, volHits, { width: w, height: h });

  // Label top 8 significant genes with collision-free placement + subtle leader lines
  ctx.font = '10px ui-monospace, monospace';
  const labelCandidates = [];
  for (let i = 0; i < genes.length && labelCandidates.length < 8; i++) {
    if (genes[i].direction === 'NS') continue;
    const text = String(genes[i].gene ?? '').slice(0, 14);
    if (!text) continue;
    const measuredW = typeof ctx.measureText === 'function' ? (ctx.measureText(text)?.width || text.length * 6) : text.length * 6;
    labelCandidates.push({
      x: xOf(genes[i].log2FoldChange),
      y: yOf(negLogs[i]),
      text,
      width: measuredW,
      height: 11,
      offset: 5,
    });
  }
  const placedLabels = placeLabelsWithoutOverlap(labelCandidates, {
    minX: pad.left + 4,
    maxX: pad.left + plotW - 4,
    minY: pad.top + 4,
    maxY: pad.top + plotH - 4,
    pad: 2,
  });
  for (const p of placedLabels) {
    if (p.displaced) {
      ctx.save();
      ctx.strokeStyle = palette.textDim;
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.leaderX, p.leaderY);
      ctx.stroke();
      ctx.restore();
    }
    ctx.fillStyle = palette.text;
    ctx.textAlign = p.align;
    ctx.fillText(p.text, p.lx, p.ly);
  }

  ctx.fillStyle = palette.textMuted;
  ctx.font = '10px Inter, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(`log2 Fold Change (${result.contrastLabel})`, pad.left + plotW / 2, h - 8);
}
