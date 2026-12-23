import { drawSpecial } from './figures.js';
import { formatTick, niceScale, projectRatio } from './ticks.js';
import { prepareCanvas, readGenomicsPalette, setCanvasHitRegions } from '@neurodesk/genomics-core/plots';

export function buildKeyboardSteps(regions) {
  const grids = regions
    .filter(region => region?.kind === 'grid' && region.rows > 0 && region.cols > 0 && typeof region.getLabel === 'function')
    .sort((a, b) => b.rows * b.cols - a.rows * a.cols);
  const labeled = regions.filter(
    region => region?.kind !== 'grid' && typeof region?.label === 'string' && region.label.length > 0,
  );
  let total = 0;
  const segments = [];
  for (const grid of grids) {
    const start = total;
    total += grid.rows * grid.cols;
    segments.push({ kind: 'grid', grid, start, end: total });
  }
  if (labeled.length) {
    const start = total;
    total += labeled.length;
    segments.push({ kind: 'labeled', items: labeled, start, end: total });
  }
  if (!total) return null;
  return {
    count: total,
    labelAt(index) {
      const seg = segments.find(item => index >= item.start && index < item.end);
      if (!seg) return '';
      const offset = index - seg.start;
      if (seg.kind === 'labeled') return seg.items[offset].label;
      const row = Math.floor(offset / seg.grid.cols);
      const col = offset % seg.grid.cols;
      return seg.grid.getLabel(row, col) ?? '';
    },
  };
}

function formatBinEdge(value, binWidth) {
  if (value == null || !Number.isFinite(value)) return format(value, 4);
  if (value === 0) return '0';
  if (!Number.isFinite(binWidth) || binWidth <= 0) return format(value, 4);
  const abs = Math.abs(value);
  const neededSig = Math.max(4, Math.ceil(Math.log10(abs / binWidth)) + 2);
  if (abs >= 1e7 || abs < 1e-4) {
    const sig = Math.min(17, neededSig);
    return value.toExponential(Math.max(1, sig - 1)).replace(/(\.\d*?[1-9])0+e/, '$1e').replace(/\.0+e/, 'e');
  }
  if (neededSig <= 15) {
    const fromSig = Number(value.toPrecision(neededSig));
    if (Math.abs(fromSig - value) <= binWidth * 1e-3) {
      return String(fromSig);
    }
  }
  const decimals = Math.max(0, Math.ceil(-Math.log10(binWidth)) + 1);
  if (decimals <= 20) {
    return value.toFixed(decimals).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  }
  return String(value);
}

function formatHistogramEdges(edges, fallbackStep) {
  let minGap = Infinity;
  for (let i = 0; i + 1 < edges.length; i++) {
    const gap = Math.abs(edges[i + 1] - edges[i]);
    if (Number.isFinite(gap) && gap > 0 && gap < minGap) {
      minGap = gap;
    }
  }
  const refWidth = Number.isFinite(minGap) ? minGap : fallbackStep;
  const labels = edges.map(edge => formatBinEdge(edge, refWidth));
  for (let i = 0; i + 1 < edges.length; i++) {
    if (edges[i] !== edges[i + 1] && labels[i] === labels[i + 1]) {
      labels[i] = String(edges[i]);
      labels[i + 1] = String(edges[i + 1]);
    }
  }
  return labels;
}

export function format(value, precision = 6) {
  if (value == null) return '—';
  if (typeof value !== 'number') return String(value);
  if (value === 0) return '0';
  if (Math.abs(value) >= 1e6 || Math.abs(value) < 1e-4) return value.toExponential(precision - 1);
  return String(Number(value.toPrecision(precision)));
}

function heatmap(ctx, width, height, { features, matrix }, palette) {
  const regions = [];
  if (!features.length) return regions;
  const left = Math.min(116, width * 0.26);
  const cell = Math.min((width - left - 12) / features.length, (height - 60) / features.length);
  const start = left + (width - left - 12 - cell * features.length) / 2;
  const top = 28;
  ctx.fillStyle = palette.text;
  ctx.textAlign = 'center';
  ctx.fillText('Negative (blue)   ·   Zero   ·   Positive (orange)', width / 2, height - 12, width - 24);
  features.forEach((name, i) => {
    const y = top + i * cell;
    ctx.fillStyle = palette.text;
    if (cell >= 12) {
      ctx.textAlign = 'right';
      ctx.fillText(name, start - 8, y + cell / 2, left - 14);
      ctx.textAlign = 'center';
      ctx.fillText(cell >= 40 ? name : i + 1, start + (i + 0.5) * cell, top - 12, cell - 3);
    }
    matrix[i].forEach((value, j) => {
      const x = start + j * cell;
      ctx.fillStyle = value == null ? palette.border : value < 0 ? palette.baseC : palette.baseG;
      ctx.globalAlpha = value == null ? 1 : 0.06 + Math.abs(value) * 0.65;
      ctx.fillRect(x, y, cell - 1, cell - 1);
      ctx.globalAlpha = 1;
      if (cell >= 30) {
        ctx.fillStyle = palette.text;
        ctx.textAlign = 'center';
        ctx.fillText(value == null ? '—' : value.toFixed(2), x + cell / 2, y + cell / 2, cell - 6);
      }
      regions.push({
        kind: 'rect',
        x,
        y,
        w: cell,
        h: cell,
        label: `${features[i]} × ${features[j]} · ${value == null ? '—' : format(value, 4)}`,
      });
    });
  });
  return regions;
}

export function drawChart(canvas, plot) {
  const available = canvas.parentElement.clientWidth;
  if (!available) return;
  const aspect = plot.type === 'matrix' || plot.type === 'confusion' ? 0.8 : 0.44;
  const height = Math.min(480, Math.max(250, Math.round(available * aspect)));
  const { ctx, width } = prepareCanvas(canvas, { width: available, height });
  const regions = paintChart(ctx, width, height, plot, readGenomicsPalette());
  if (regions) setCanvasHitRegions(canvas, regions, { width, height });
}

export function paintChart(ctx, width, height, plot, palette) {
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, width, height);
  ctx.font = '12px system-ui';
  ctx.textBaseline = 'middle';
  if (plot.type === 'matrix') {
    return heatmap(ctx, width, height, plot, palette);
  }

  const colors = [
    palette.baseC,
    palette.baseT,
    palette.baseA,
    palette.strandRev,
    palette.baseG,
    palette.strandFwd,
    palette.text,
    palette.textDim,
    palette.primary,
    palette.sigNs,
  ];
  const color = i => colors[((i % colors.length) + colors.length) % colors.length];
  const special = drawSpecial(ctx, width, height, plot, palette, colors, format);
  if (special) return special;

  const bars = plot.type === 'histogram';
  const left = 78;
  const right = width - 30;
  const top = 28;
  const bottom = height - (plot.labels ? 74 : 52);
  const span = right - left;
  const xTarget = width < 460 ? 3 : 5;

  let xScale;
  let yScale;
  if (bars) {
    const edgeLo = plot.edges[0];
    const edgeHi = plot.edges.at(-1);
    xScale = edgeLo === edgeHi
      ? { min: edgeLo, max: edgeHi, step: 1, ticks: [edgeLo] }
      : niceScale(edgeLo, edgeHi, xTarget, { bounds: [edgeLo, edgeHi] });
    const maxCount = plot.counts.length ? Math.max(...plot.counts) : 0;
    yScale = niceScale(0, maxCount, 4, { integer: true, minZero: true });
  } else {
    const xs = plot.points.map(p => p[0]).concat((plot.centres ?? []).map(c => c[0]));
    const ys = plot.points.map(p => p[1]).concat(plot.limits ?? [], (plot.centres ?? []).map(c => c[1]));
    xScale = niceScale(
      xs.length ? Math.min(...xs) : 0,
      xs.length ? Math.max(...xs) : 1,
      xTarget,
      { integer: Boolean(plot.integerX), bounds: plot.xRange ?? null },
    );
    yScale = niceScale(
      ys.length ? Math.min(...ys) : 0,
      ys.length ? Math.max(...ys) : 1,
      4,
      { integer: Boolean(plot.integerY), bounds: plot.yRange ?? null },
    );
  }

  const xmin = xScale.min;
  const xmax = xScale.max;
  const ymin = yScale.min;
  const ymax = yScale.max;
  const x = value => left + projectRatio(value, xmin, xmax) * span;
  const y = value => bottom - projectRatio(value, ymin, ymax) * (bottom - top);

  function line(x1, y1, x2, y2, stroke, weight = 1) {
    ctx.beginPath();
    ctx.strokeStyle = stroke;
    ctx.lineWidth = weight;
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  ctx.fillStyle = palette.text;
  ctx.textAlign = 'left';
  ctx.fillText(plot.y, 12, 13, width - 24);
  ctx.textAlign = 'center';
  ctx.fillText(plot.x, (left + right) / 2, bottom + 39, span);

  ctx.fillStyle = palette.textMuted;
  const xSlot = xScale.ticks.length > 1
    ? Math.max(36, span / (xScale.ticks.length - 1) - 4)
    : span;
  xScale.ticks.forEach((value, idx) => {
    const tx = x(value);
    ctx.textAlign = idx === xScale.ticks.length - 1 && tx > right - 20 ? 'right' : 'center';
    ctx.fillText(formatTick(value, xScale.step), tx, bottom + 16, xSlot);
  });

  const limits = bars ? [] : (plot.limits ?? []);
  const hasLimitLabels = !bars && Array.isArray(plot.limitLabels) && plot.limitLabels.length > 0;
  const zeroLimitInDomain = limits.includes(0) && ymin <= 0 && ymax >= 0;
  const zeroAlreadyTick = yScale.ticks.some(t => Math.abs(t) <= yScale.step * 1e-6);

  ctx.textAlign = 'right';
  for (const value of yScale.ticks) {
    const at = y(value);
    line(left, at, right, at, palette.border);
    const clashesWithZeroLimit = zeroLimitInDomain
      && Math.abs(value) > yScale.step * 1e-6
      && Math.abs(at - y(0)) < 10;
    if (!clashesWithZeroLimit) {
      ctx.fillStyle = palette.textMuted;
      ctx.fillText(formatTick(value, yScale.step), left - 8, at, left - 12);
    }
  }
  if (zeroLimitInDomain && !zeroAlreadyTick) {
    ctx.fillStyle = palette.textMuted;
    ctx.fillText('0', left - 8, y(0), left - 12);
  }

  const regions = [];
  if (bars) {
    const step = span / Math.max(1, plot.counts.length);
    const edgeLabels = formatHistogramEdges(plot.edges, xScale.step);
    ctx.fillStyle = palette.baseC;
    plot.counts.forEach((count, i) => {
      const bx = left + step * i;
      const by = y(count);
      const bw = step * 0.96;
      const bh = bottom - by;
      ctx.fillRect(bx, by, bw, bh);
      const hitH = Math.max(8, bh);
      const hitY = bh < 8 ? Math.max(top, by - (hitH - bh)) : by;
      regions.push({
        kind: 'rect',
        x: bx,
        y: hitY,
        w: Math.max(4, bw),
        h: hitH,
        label: `${edgeLabels[i]}–${edgeLabels[i + 1]} · ${plot.y} ${count}`,
      });
    });
    return regions;
  }

  if (plot.labels) {
    const step = (width - 12) / plot.labels.length;
    ctx.textAlign = 'center';
    plot.labels.forEach((name, i) => {
      ctx.fillStyle = color(i);
      ctx.fillText('● ' + name, 6 + step * (i + 0.5), height - 12, step - 3);
    });
  }

  ctx.globalAlpha = 0.78;
  for (const [a, b, group = 0, row] of plot.points) {
    const prefix = row ? 'Record ' + row + ' · ' : '';
    const label = prefix + plot.x + ' ' + format(a) + ' · ' + plot.y + ' ' + format(b) +
      (plot.labels && plot.labels[group] !== undefined ? ' · ' + plot.labels[group] : '');
    regions.push({ kind: 'point', x: x(a), y: y(b), r: 4, label });
    ctx.fillStyle = color(group);
    ctx.beginPath();
    ctx.arc(x(a), y(b), plot.points.length > 1000 ? 1.6 : 3.4, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  if (plot.line) {
    const predict = value => plot.line.y + (value - plot.line.x) * plot.line.slope;
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, span, bottom - top);
    ctx.clip();
    line(left, y(predict(xmin)), right, y(predict(xmax)), palette.text, 2);
    ctx.restore();
  }

  const drawnLimitLabelYs = [];
  limits.forEach((limit, idx) => {
    const ly = y(limit);
    const isSolid = limits.length === 1
      || (limits.length === 3 && idx === 1)
      || (!hasLimitLabels && limit === 0);
    if (typeof ctx.setLineDash === 'function') {
      ctx.setLineDash(isSolid ? [] : [4, 4]);
    }
    line(left, ly, right, ly, palette.text, limit === 0 || isSolid ? 1.5 : 1);
    if (typeof ctx.setLineDash === 'function') {
      ctx.setLineDash([]);
    }
    if (hasLimitLabels && plot.limitLabels[idx]) {
      let labelY = ly - 7 < top + 6 ? ly + 9 : ly - 7;
      for (const prevY of drawnLimitLabelYs) {
        if (Math.abs(labelY - prevY) < 12) {
          labelY = prevY + (labelY >= prevY ? 12 : -12);
        }
      }
      drawnLimitLabelYs.push(labelY);
      ctx.fillStyle = palette.textMuted;
      ctx.textAlign = 'right';
      ctx.fillText(String(plot.limitLabels[idx]), right - 4, labelY, Math.min(120, span * 0.45));
    }
  });

  ctx.textAlign = 'center';
  for (const [i, centre] of (plot.centres ?? []).entries()) {
    const a = x(centre[0]);
    const b = y(centre[1]);
    ctx.fillStyle = palette.bg;
    ctx.beginPath();
    ctx.arc(a, b, 10, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = color(i);
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = palette.text;
    ctx.fillText(i + 1, a, b);
  }
  return regions;
}
