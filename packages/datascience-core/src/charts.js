import { drawSpecial } from './figures.js';
import { prepareCanvas, readGenomicsPalette, setCanvasHitRegions } from '@neurodesk/genomics-core/plots';

export function format(value, precision = 6) {
  if (value == null) return '—';
  if (typeof value !== 'number') return String(value);
  if (value === 0) return '0';
  if (Math.abs(value) >= 1e6 || Math.abs(value) < 1e-4) return value.toExponential(precision - 1);
  return String(Number(value.toPrecision(precision)));
}

function heatmap(ctx, width, height, { features, matrix }, palette) {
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
        ctx.fillText(value == null ? '—' : value.toFixed(2), x + cell / 2, y + cell / 2, cell - 6);
      }
    });
  });
}

function range(values) {
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  const pad = min === max ? Math.abs(min) * 0.05 || 1 : (max - min) * 0.06;
  return [min - pad, max + pad];
}

export function drawChart(canvas, plot) {
  const available = canvas.parentElement.clientWidth;
  if (!available) return;
  const height = Math.min(480, Math.max(250, Math.round(available * (plot.type === 'matrix' ? 0.8 : 0.44))));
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
    heatmap(ctx, width, height, plot, palette);
    return;
  }

  const colors = [palette.baseC, palette.baseT, palette.baseA, palette.strandRev, palette.baseG,
    palette.strandFwd, palette.text, palette.textDim, palette.primary, palette.sigNs];
  if (drawSpecial(ctx, width, height, plot, palette, colors, format)) return;
  const bars = plot.type === 'histogram';
  const [xmin, xmax] = bars ? [plot.edges[0], plot.edges.at(-1)] : range(plot.points.map(p => p[0]));
  const [ymin, ymax] = bars ? [0, Math.max(...plot.counts)] : range(plot.points.map(p => p[1]).concat(plot.limits ?? []));
  const left = 78;
  const right = width - 30;
  const top = 28;
  const bottom = height - (plot.labels ? 74 : 52);
  const span = right - left;
  const x = value => xmin === xmax ? (right + left) / 2 : left + (value - xmin) / (xmax - xmin) * span;
  const y = value => bottom - (value - ymin) / (ymax - ymin) * (bottom - top);
  function line(x1, y1, x2, y2, color, weight = 1) {
    ctx.beginPath();
    ctx.strokeStyle = color;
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
  const ticks = width < 460 ? 2 : 5;
  ctx.fillStyle = palette.textMuted;
  for (let i = 0; i <= ticks; i++) {
    const value = xmin + (xmax - xmin) * (i / ticks);
    ctx.fillText(format(value, 4), x(value), bottom + 16, Math.min(56, span / ticks - 3));
    if (xmax === xmin) break;
  }
  ctx.textAlign = 'right';
  const steps = bars ? Math.min(ymax, 4) : 4;
  for (let i = 0; i <= steps; i++) {
    const tick = ymin + (ymax - ymin) * (i / steps);
    const value = bars ? Math.round(tick) : tick;
    line(left, y(value), right, y(value), palette.border);
    ctx.fillText(format(value, 4), left - 8, y(value), left - 12);
  }
  if (bars) {
    const step = span / plot.counts.length;
    ctx.fillStyle = palette.baseC;
    plot.counts.forEach((count, i) => ctx.fillRect(left + step * i, y(count), step * 0.96, bottom - y(count)));
    return;
  }

  const regions = [];
  if (plot.labels) {
    const step = (width - 12) / plot.labels.length;
    ctx.textAlign = 'center';
    plot.labels.forEach((name, i) => {
      ctx.fillStyle = colors[i];
      ctx.fillText('● ' + name, 6 + step * (i + 0.5), height - 12, step - 3);
    });
  }
  ctx.globalAlpha = 0.78;
  for (const [a, b, group = 0, row] of plot.points) {
    const prefix = row ? 'Record ' + row + ' · ' : '';
    const label = prefix + plot.x + ' ' + format(a) + ' · ' + plot.y + ' ' + format(b) +
      (plot.labels ? ' · ' + plot.labels[group] : '');
    regions.push({ kind: 'point', x: x(a), y: y(b), r: 4, label });
    ctx.fillStyle = colors[group];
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
  for (const limit of plot.limits ?? []) line(left, y(limit), right, y(limit), palette.text);
  ctx.textAlign = 'center';
  for (const [i, centre] of (plot.centres ?? []).entries()) {
    const a = x(centre[0]);
    const b = y(centre[1]);
    ctx.fillStyle = palette.bg;
    ctx.beginPath();
    ctx.arc(a, b, 10, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = colors[i];
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = palette.text;
    ctx.fillText(i + 1, a, b);
  }
  return regions;
}
