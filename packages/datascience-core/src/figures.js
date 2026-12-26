import { formatTick, niceScale, projectRatio } from './ticks.js';

function sampleIndices(length, limit = 200) {
  if (length <= limit) return Array.from({ length }, (_, i) => i);
  return Array.from({ length: limit }, (_, i) => Math.round(i * (length - 1) / (limit - 1)));
}

// All views paint in logical units, shared by the responsive canvas and file exports.
export function drawSpecial(ctx, width, height, plot, palette, colors, format) {
  const { type } = plot;
  if (type === 'scatter' || type === 'histogram') return null;
  const color = i => colors[((i % colors.length) + colors.length) % colors.length];
  const regions = [];
  const left = 66;
  const right = width - 16;
  const top = 30;
  const bottom = height - 46;
  const w = right - left;
  const h = bottom - top;

  function measureWidth(label) {
    if (!label) return 0;
    if (typeof ctx.measureText === 'function') {
      try {
        const metrics = ctx.measureText(label);
        if (metrics && Number.isFinite(metrics.width) && metrics.width > 0) {
          return metrics.width;
        }
      } catch {
        // Fallback when running in a headless SVG context without DOM canvas metrics.
      }
    }
    return label.length * 6.5;
  }

  function fitLabel(label, max) {
    const limit = Math.max(1, max);
    if (!label || measureWidth(label) <= limit) return label;
    const ellipsis = '…';
    if (measureWidth(ellipsis) > limit) return ellipsis;
    let lo = 0;
    let hi = label.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (measureWidth(label.slice(0, mid) + ellipsis) <= limit) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo > 0 ? label.slice(0, lo) + ellipsis : ellipsis;
  }

  function text(value, x, y, max, align = 'center', ink = palette.text) {
    ctx.fillStyle = ink;
    ctx.textAlign = align;
    const label = fitLabel(String(value), max);
    ctx.fillText(label, x, y, Math.max(1, max));
  }

  function path(points, stroke, weight = 1.5, fill = false) {
    if (!points.length) return;
    ctx.beginPath();
    ctx.moveTo(points[0][0], points[0][1]);
    for (let i = 1; i < points.length; i++) {
      ctx.lineTo(points[i][0], points[i][1]);
    }
    if (fill) {
      ctx.closePath();
      ctx.fillStyle = stroke;
      ctx.fill();
    } else {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = weight;
      ctx.stroke();
    }
  }

  function point(x, y, radius, fill) {
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, 2 * Math.PI);
    ctx.fill();
  }

  function grid(min, max, options = {}) {
    const scale = niceScale(min, max, options.targetCount ?? 4, options);
    const y = value => bottom - h * projectRatio(value, scale.min, scale.max);
    for (const value of scale.ticks) {
      const at = y(value);
      path([[left, at], [right, at]], palette.border, 1);
      text(formatTick(value, scale.step), left - 7, at, left - 10, 'right', palette.textMuted);
    }
    text(plot.y ?? '', 12, 13, width - 24, 'left');
    text(plot.x ?? '', left + w / 2, height - 11, w);
    return { y, scale };
  }

  const ISO_TIMESTAMP = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?/;

  function commonPrefix(items) {
    if (items.length < 2) return '';
    let prefix = items[0];
    for (let i = 1; i < items.length && prefix; i++) {
      let j = 0;
      const limit = Math.min(prefix.length, items[i].length);
      while (j < limit && prefix[j] === items[i][j]) j++;
      prefix = prefix.slice(0, j);
    }
    const boundary = Math.max(
      prefix.lastIndexOf('-'),
      prefix.lastIndexOf('_'),
      prefix.lastIndexOf('/'),
      prefix.lastIndexOf(':'),
      prefix.lastIndexOf(' '),
      prefix.lastIndexOf('.'),
    );
    if (boundary >= 3) return prefix.slice(0, boundary + 1);
    return prefix;
  }

  function compactTickLabels(chosen, maxWidth) {
    const raw = chosen.map(value => String(value));
    if (raw.length < 2) return raw;
    const parsed = raw.map(label => ISO_TIMESTAMP.exec(label));
    if (parsed.every(Boolean)) {
      const dates = parsed.map(match => match[1]);
      const uniqueDates = new Set(dates).size;
      const uniqueRaw = new Set(raw).size;
      if (uniqueDates === 1) {
        const hm = parsed.map(match => match[2]);
        const hms = parsed.map(match => (match[3] ? match[2] + ':' + match[3] : match[2]));
        return new Set(hm).size === new Set(hms).size ? hm : hms;
      }
      if (uniqueDates === uniqueRaw) return dates;
      const uniqueYears = new Set(dates.map(date => date.slice(0, 4))).size;
      if (uniqueYears > 1) {
        const withYear = parsed.map(match => match[1] + ' ' + match[2]);
        return withYear.every(label => measureWidth(label) <= maxWidth) ? withYear : dates;
      }
      return parsed.map(match => match[1].slice(5) + ' ' + match[2]);
    }
    if (raw.every(label => measureWidth(label) <= maxWidth)) return raw;
    const prefix = commonPrefix(raw);
    if (prefix.length >= 4 && raw.every(label => label.length > prefix.length)) {
      const stripped = raw.map(label => '…' + label.slice(prefix.length));
      const beforeDistinct = new Set(raw.map(label => fitLabel(label, maxWidth))).size;
      const afterDistinct = new Set(stripped.map(label => fitLabel(label, maxWidth))).size;
      if (afterDistinct > beforeDistinct) return stripped;
    }
    return raw;
  }

  function tickLabels(labels, toX) {
    if (!labels.length) return;
    const perLabel = w / labels.length;
    let every;
    if (labels.length <= 12 && perLabel >= 52) {
      every = 1;
    } else {
      const sample = sampleIndices(labels.length, 8).map(i => String(labels[i]));
      const isoSample = sample.every(label => ISO_TIMESTAMP.test(label));
      const widest = isoSample
        ? measureWidth('2026-12-23')
        : Math.max(...sample.map(label => measureWidth(label)));
      const desiredPitch = Math.min(Math.max(64, Math.ceil(widest + 20)), Math.max(64, Math.floor(w / 5)));
      every = Math.max(1, Math.ceil(labels.length * desiredPitch / w));
    }
    const slot = w * every / labels.length;
    const maxWidth = Math.max(24, slot - 10);
    const indices = [];
    for (let i = 0; i < labels.length; i += every) indices.push(i);
    const display = compactTickLabels(indices.map(i => labels[i]), maxWidth);
    indices.forEach((index, k) => {
      const pos = toX(index);
      const half = Math.min(maxWidth, measureWidth(display[k])) / 2;
      let align = 'center';
      let limit = maxWidth;
      if (pos + half > width - 4) {
        align = 'right';
        limit = Math.min(maxWidth, Math.max(24, slot * 0.85));
      } else if (pos - half < 4) {
        align = 'left';
        limit = Math.min(maxWidth, Math.max(24, slot * 0.85));
      }
      text(display[k], pos, bottom + 15, limit, align, palette.textMuted);
    });
  }

  function series() {
    const { values, labels } = plot;
    if (!values.length) return;
    const finiteValues = values.filter(v => typeof v === 'number' && Number.isFinite(v));
    const domain = type === 'line' ? [...finiteValues] : [...finiteValues, 0];
    if (type === 'bar' && Array.isArray(plot.errors)) {
      for (const pair of plot.errors) {
        if (Array.isArray(pair)) {
          if (Number.isFinite(pair[0])) domain.push(pair[0]);
          if (Number.isFinite(pair[1])) domain.push(pair[1]);
        }
      }
    }
    const minVal = domain.length ? Math.min(...domain) : 0;
    const maxVal = domain.length ? Math.max(...domain) : 1;
    const allNonNeg = minVal >= 0;
    const minZero = type === 'bar' || type === 'area' ? allNonNeg : false;
    const inferredInt = type === 'bar'
      && !plot.errors
      && maxVal >= 2
      && finiteValues.length > 0
      && finiteValues.every(v => Number.isInteger(v) && v >= 0);
    const integer = plot.integer !== undefined ? Boolean(plot.integer) : inferredInt;
    const { y } = grid(minVal, maxVal, {
      minZero,
      integer,
      bounds: plot.yRange ?? null,
    });
    const step = w / values.length;
    const x = index => left + (index + 0.5) * step;
    tickLabels(labels, x);
    if (type === 'bar') {
      const bw = step * 0.72;
      const cap = Math.min(8, step * 0.14);
      const y0 = y(0);
      values.forEach((value, i) => {
        const cx = x(i);
        const bx = cx - step * 0.36;
        if (value == null || !Number.isFinite(value)) {
          text('—', cx, Math.max(top + 10, y0 - 10), Math.max(16, bw), 'center', palette.textMuted);
          regions.push({
            kind: 'rect',
            x: bx,
            y: Math.max(top, y0 - 18),
            w: Math.max(4, bw),
            h: 18,
            label: `${labels[i]} · ${plot.y} unavailable`,
          });
          return;
        }
        const yv = y(value);
        const by = Math.min(y0, yv);
        const bh = Math.abs(yv - y0);
        ctx.fillStyle = color(0);
        ctx.fillRect(bx, by, bw, bh);
        const err = Array.isArray(plot.errors) ? plot.errors[i] : null;
        let errText = '';
        if (Array.isArray(err) && Number.isFinite(err[0]) && Number.isFinite(err[1])) {
          const yLo = y(err[0]);
          const yHi = y(err[1]);
          path([[cx, yLo], [cx, yHi]], palette.text, 1.5);
          path([[cx - cap, yLo], [cx + cap, yLo]], palette.text, 1.5);
          path([[cx - cap, yHi], [cx + cap, yHi]], palette.text, 1.5);
          errText = ` [${format(err[0])}, ${format(err[1])}]`;
        }
        const hitH = Math.max(8, bh);
        const hitY = bh < 8 ? Math.max(top, by - (hitH - bh)) : by;
        regions.push({
          kind: 'rect',
          x: bx,
          y: hitY,
          w: Math.max(4, bw),
          h: hitH,
          label: `${labels[i]} · ${plot.y} ${format(value)}${errText}`,
        });
      });
    } else {
      const points = values.map((value, i) => [x(i), y(value)]);
      if (type === 'area') {
        ctx.globalAlpha = 0.25;
        path([[x(0), y(0)], ...points, [x(points.length - 1), y(0)]], color(0), 1, true);
        ctx.globalAlpha = 1;
      }
      path(points, color(0), 2);
      if (points.length < 40) {
        for (const [a, b] of points) {
          point(a, b, 3, color(0));
        }
      }
      for (const i of sampleIndices(values.length, 200)) {
        regions.push({
          kind: 'point',
          x: points[i][0],
          y: points[i][1],
          r: 4,
          label: `${plot.x} ${labels[i]} · ${plot.y} ${format(values[i])}`,
        });
      }
    }
  }

  function curve() {
    const basePoints = plot.points ?? [];
    const futurePoints = plot.future ?? [];
    const all = [...basePoints, ...futurePoints];
    if (!all.length) return;
    const band = (plot.band ?? []).filter(
      entry => Array.isArray(entry) && Number.isFinite(entry[0]) && Number.isFinite(entry[1]) && Number.isFinite(entry[2]),
    );
    const censoring = (plot.censoring ?? []).filter(
      entry => Array.isArray(entry) && Number.isFinite(entry[0]) && Number.isFinite(entry[1]),
    );
    const xs = all.map(pair => pair[0]).concat(band.map(b => b[0]), censoring.map(c => c[0]));
    const ys = all.map(pair => pair[1]).concat(
      plot.limits ?? [],
      band.flatMap(b => [b[1], b[2]]),
      censoring.map(c => c[1]),
    );
    const xSteps = w < 400 ? 3 : 6;
    const xScale = niceScale(Math.min(...xs), Math.max(...xs), xSteps, {
      integer: Boolean(plot.integerX),
      bounds: plot.xRange ?? null,
    });
    const x = value => left + w * projectRatio(value, xScale.min, xScale.max);
    const { y } = grid(Math.min(...ys), Math.max(...ys), {
      bounds: plot.yRange ?? null,
      integer: Boolean(plot.integerY),
    });
    const xSlot = xScale.ticks.length > 1
      ? Math.max(36, w / (xScale.ticks.length - 1) - 6)
      : w;
    xScale.ticks.forEach((tick, idx) => {
      const tx = x(tick);
      const align = idx === xScale.ticks.length - 1 && tx > right - 24 ? 'right' : 'center';
      text(formatTick(tick, xScale.step), tx, bottom + 15, xSlot, align, palette.textMuted);
    });

    if (band.length >= 2) {
      const upper = band.map(([bx, , hi]) => [x(bx), y(hi)]);
      const lower = band.map(([bx, lo]) => [x(bx), y(lo)]);
      ctx.globalAlpha = 0.2;
      path([...upper, ...lower.slice().reverse()], color(4), 1, true);
      ctx.globalAlpha = 0.5;
      path(upper, color(4), 1);
      path(lower, color(4), 1);
      ctx.globalAlpha = 1;
    } else if (band.length === 1) {
      const [bx, lo, hi] = band[0];
      path([[x(bx), y(lo)], [x(bx), y(hi)]], color(4), 1.5);
    }

    for (const level of plot.limits ?? []) {
      path([[left, y(level)], [right, y(level)]], color(4), 1.5);
    }

    const trace = pts => pts.map(([a, b]) => [x(a), y(b)]);
    if (basePoints.length >= 2) {
      path(trace(basePoints), color(0), 2);
    } else if (basePoints.length === 1) {
      point(x(basePoints[0][0]), y(basePoints[0][1]), 3, color(0));
    }
    if (futurePoints.length >= 2) {
      path(trace(futurePoints), color(4), 2);
    } else if (futurePoints.length === 1) {
      point(x(futurePoints[0][0]), y(futurePoints[0][1]), 3, color(4));
    }

    for (const [cx, cy] of censoring) {
      const px = x(cx);
      const py = y(cy);
      path([[px, py - 4], [px, py + 4]], palette.text, 1.5);
      path([[px - 4, py], [px + 4, py]], palette.text, 1.5);
      regions.push({
        kind: 'point',
        x: px,
        y: py,
        r: 5,
        priority: 2,
        label: `${plot.x} ${format(cx)} · ${plot.y} ${format(cy)} · Censored`,
      });
    }

    const bandByX = new Map(band.map(([bx, lo, hi]) => [bx, [lo, hi]]));
    for (const i of sampleIndices(basePoints.length, 200)) {
      const [px, py] = basePoints[i];
      regions.push({
        kind: 'point',
        x: x(px),
        y: y(py),
        r: 4,
        label: `${plot.x} ${format(px)} · ${plot.y} ${format(py)}`,
      });
    }
    for (const [fx, fy] of futurePoints) {
      const pi = bandByX.get(fx);
      const piText = pi && pi[0] !== pi[1] ? ` · 95% PI [${format(pi[0])}, ${format(pi[1])}]` : '';
      regions.push({
        kind: 'point',
        x: x(fx),
        y: y(fy),
        r: 4,
        priority: 1,
        label: `${plot.x} ${format(fx)} · ${plot.y} ${format(fy)}${piText}`,
      });
    }
  }

  function distributions() {
    const { series: groups, style } = plot;
    if (!groups.length) return;
    const { y } = grid(Math.min(...groups.map(s => s.min)), Math.max(...groups.map(s => s.max)));
    const step = w / groups.length;
    groups.forEach(({ name, count, min, q1, median, q3, max, density, points }, i) => {
      const a = left + step * (i + 0.5);
      const half = Math.min(70, step * 0.41);
      const ink = color(i);
      text(name, a, bottom + 15, Math.max(24, step - 6));
      if (density.length) {
        const peak = Math.max(...density.map(row => row[1])) || 1;
        const outline = sign => density.map(([v, mass]) => [a + sign * half * mass / peak, y(v)]);
        ctx.globalAlpha = 0.45;
        path([...outline(-1), ...outline(style === 'Violin' ? 1 : 0).reverse()], ink, 1, true);
        ctx.globalAlpha = 1;
      }
      if (style === 'Raincloud' || style === 'Box') {
        const r = half * (style === 'Raincloud' ? 0.12 : 0.65);
        path([[a, y(min)], [a, y(max)]], palette.text);
        ctx.fillStyle = ink;
        ctx.fillRect(a - r, y(q3), 2 * r, y(q1) - y(q3));
        path([[a - r, y(median)], [a + r, y(median)]], palette.text, 2);
      }
      if (style === 'Violin') {
        point(a, y(median), 3, palette.text);
      }
      if (style === 'Raincloud' || style === 'Swarm') {
        const placed = [];
        const r = Math.max(1, Math.min(3, half / 8));
        for (const v of points) {
          const b = y(v);
          let offset = 0;
          for (let k = 0; k < 60; k++) {
            const candidate = style === 'Raincloud' ? r * (2 + k * 2) : Math.ceil(k / 2) * 2 * r * (k % 2 ? -1 : 1);
            if (Math.abs(candidate) >= half) break;
            offset = candidate;
            if (placed.every(([u, t]) => (u - candidate) ** 2 + (t - b) ** 2 >= 4 * r * r)) break;
          }
          placed.push([offset, b]);
          point(a + offset, b, r, ink);
        }
      }
      const yTop = y(max);
      const yBot = y(min);
      const boxH = Math.max(12, yBot - yTop);
      const boxY = yBot - yTop < 12 ? yTop - (boxH - (yBot - yTop)) / 2 : yTop;
      const n = count ?? points.length;
      regions.push({
        kind: 'rect',
        x: left + step * i,
        y: boxY,
        w: step,
        h: boxH,
        label: `${name} · median ${format(median)} · IQR ${format(q1)}–${format(q3)} (n=${n})`,
      });
    });
  }

  function forest() {
    const rows = plot.rows;
    if (!rows.length) return;
    const low = Math.min(0, ...rows.map(r => r[2]));
    const high = Math.max(0, ...rows.map(r => r[3]));
    const x = value => width * (0.3 + 0.61 * projectRatio(value, low, high));
    path([[x(0), 10], [x(0), bottom]], palette.textDim);
    const step = (bottom - 10) / rows.length;
    rows.forEach(([name, effect, lo, hi, weight], i) => {
      const b = 10 + step * (i + 0.5);
      const ink = i === rows.length - 1 ? color(4) : color(0);
      if (step >= 12 || i === rows.length - 1) {
        text(name, 6, b, width * 0.26, 'left');
      }
      path([[x(lo), b], [x(hi), b]], ink, 2);
      point(x(effect), b, Math.min(step * 0.4, 2 + 6 * Math.sqrt(Math.max(0, weight))), ink);
      regions.push({
        kind: 'rect',
        x: 4,
        y: 10 + step * i,
        w: width - 8,
        h: Math.max(4, step),
        label: `${name} · ${format(effect)} (95% CI ${format(lo)} to ${format(hi)})`,
      });
    });
    const axisTicks = low === high ? [low] : [low, high];
    for (const v of axisTicks) {
      text(format(v, 4), x(v), bottom + 14, 54);
    }
    text('Effect and 95% interval', width / 2, height - 12, width - 12);
  }

  function heatmap() {
    const { matrix, groups, categories, clusters, features } = plot;
    if (!matrix.length || !features.length) return;
    const dedupe = (candidates, exclude = new Set()) => {
      const out = [];
      const seen = new Set(exclude);
      for (const candidate of candidates) {
        if (!candidate) continue;
        const norm = String(candidate).trim().toLowerCase();
        if (seen.has(norm)) continue;
        seen.add(norm);
        out.push(candidate);
      }
      return out;
    };
    const groupPalette = dedupe([
      palette.baseC,
      palette.baseA,
      palette.baseT,
      palette.sigNs,
      palette.text,
    ]);
    const clusterPalette = dedupe([
      palette.strandRev,
      palette.baseG,
      palette.strandFwd,
      palette.primary,
      palette.textDim,
    ], new Set(groupPalette.map(c => String(c).trim().toLowerCase())));
    const groupGlyphs = ['●', '◆', '▲', '★'];
    const clusterGlyphs = ['■', '□', '▤', '▥'];
    const styleFor = (list, glyphs, index) => {
      const idx = Math.max(0, index);
      const base = list[idx % list.length];
      const tier = Math.floor(idx / list.length);
      const alphas = [1, 0.72, 0.52, 0.4];
      return {
        color: base,
        alpha: alphas[Math.min(tier, alphas.length - 1)],
        tier,
        glyph: glyphs[Math.min(tier, glyphs.length - 1)],
      };
    };
    const paintStripCell = (sx, sy, sw, sh, style) => {
      ctx.fillStyle = style.color;
      ctx.globalAlpha = style.alpha;
      ctx.fillRect(sx, sy, sw, sh);
      ctx.globalAlpha = 1;
      if (style.tier === 1) {
        ctx.fillStyle = palette.bg;
        ctx.fillRect(sx + sw * 0.34, sy, Math.max(1.5, sw * 0.32), sh);
      } else if (style.tier === 2) {
        ctx.fillStyle = palette.bg;
        ctx.fillRect(sx + sw * 0.5, sy, sw * 0.5, sh);
      } else if (style.tier >= 3) {
        ctx.fillStyle = palette.bg;
        ctx.fillRect(sx + sw * 0.2, sy, Math.max(1.5, sw * 0.18), sh);
        ctx.fillRect(sx + sw * 0.62, sy, Math.max(1.5, sw * 0.18), sh);
      }
    };

    const heatBottom = height - 62;
    const heatH = Math.max(20, heatBottom - top);
    const matrixLeft = 50;
    const dx = (width - matrixLeft - 10) / features.length;
    const dy = heatH / matrix.length;
    const limit = Math.max(...matrix.map(row => Math.max(...row.map(Math.abs)))) || 1;

    ctx.font = '10px system-ui';
    text('Grp', 14.5, 15, 22, 'center', palette.textMuted);
    text('Clu', 34.5, 15, 22, 'center', palette.textMuted);
    ctx.font = '12px system-ui';

    features.forEach((name, i) => {
      text(dx > 28 ? name : i + 1, matrixLeft + (i + 0.5) * dx, 15, Math.max(12, dx - 2));
      regions.push({
        kind: 'rect',
        x: matrixLeft + i * dx,
        y: 4,
        w: Math.max(4, dx),
        h: top - 4,
        label: `Feature ${name}`,
      });
    });

    matrix.forEach((row, i) => {
      const y = top + dy * i;
      paintStripCell(8, y, 13, dy + 0.3, styleFor(groupPalette, groupGlyphs, groups[i]));
      paintStripCell(28, y, 13, dy + 0.3, styleFor(clusterPalette, clusterGlyphs, clusters[i] - 1));
      row.forEach((value, j) => {
        ctx.fillStyle = value < 0 ? color(0) : color(4);
        ctx.globalAlpha = 0.05 + 0.95 * Math.abs(value) / limit;
        ctx.fillRect(matrixLeft + j * dx, y, Math.max(0.5, dx - 0.5), dy + 0.2);
      });
      ctx.globalAlpha = 1;
    });

    const legendLeft = 66;
    const legendSpan = Math.max(80, width - legendLeft - 8);
    text('Group:', 8, heatBottom + 13, 56, 'left', palette.textMuted);
    const groupStep = legendSpan / Math.max(1, categories.length);
    categories.forEach((name, i) => {
      const st = styleFor(groupPalette, groupGlyphs, i);
      text(st.glyph + ' ' + name, legendLeft + groupStep * (i + 0.5), heatBottom + 13, Math.max(24, groupStep - 4), 'center', st.color);
    });

    const uniqueClusters = [...new Set(clusters)].sort((a, b) => a - b);
    text('Cluster:', 8, heatBottom + 29, 56, 'left', palette.textMuted);
    const clusterStep = legendSpan / Math.max(1, uniqueClusters.length);
    uniqueClusters.forEach((c, i) => {
      const st = styleFor(clusterPalette, clusterGlyphs, c - 1);
      text(st.glyph + ' C' + c, legendLeft + clusterStep * (i + 0.5), heatBottom + 29, Math.max(24, clusterStep - 4), 'center', st.color);
    });

    text('−' + format(limit, 3) + '    ·    0    ·    +' + format(limit, 3), width / 2, height - 10, width - 16);

    regions.push({
      kind: 'grid',
      x: matrixLeft,
      y: top,
      w: width - matrixLeft - 10,
      h: heatH,
      rows: matrix.length,
      cols: features.length,
      label: `Heatmap · ${matrix.length} rows × ${features.length} features`,
      getLabel: (r, c) => `${categories[groups[r]]} · Cluster ${clusters[r]} · ${features[c]} ${format(matrix[r][c])}`,
    });
    regions.push({
      kind: 'grid',
      x: 8,
      y: top,
      w: 13,
      h: heatH,
      rows: matrix.length,
      cols: 1,
      label: `Groups · ${categories.join(', ')}`,
      getLabel: r => `Group ${categories[groups[r]]} · Cluster ${clusters[r]}`,
    });
    regions.push({
      kind: 'grid',
      x: 28,
      y: top,
      w: 13,
      h: heatH,
      rows: matrix.length,
      cols: 1,
      label: `Clusters · ${uniqueClusters.map(c => 'C' + c).join(', ')}`,
      getLabel: r => `Cluster ${clusters[r]} · Group ${categories[groups[r]]}`,
    });
  }

  function network() {
    const { nodes, edges } = plot;
    if (!nodes.length) return;
    const showAllLabels = nodes.length <= 60;
    const r = Math.max(40, Math.min(width, height) / 2 - (showAllLabels ? 48 : 34));
    const coords = nodes.map((_, i) => {
      const angle = i * Math.PI * 2 / nodes.length;
      return [width / 2 + r * Math.cos(angle), height / 2 + r * Math.sin(angle), angle];
    });
    for (const [a, b] of edges) {
      path([[coords[a][0], coords[a][1]], [coords[b][0], coords[b][1]]], palette.textDim, 1);
    }
    const hubIndices = showAllLabels
      ? null
      : new Set(
          nodes
            .map((node, i) => [i, node[1]])
            .sort((a, b) => b[1] - a[1])
            .slice(0, 12)
            .map(([i]) => i),
        );
    coords.forEach(([x, y, angle], i) => {
      const [name, degree, centrality, component] = nodes[i];
      const radius = Math.min(12, 2 + Math.sqrt(Math.max(0, degree)) * 2);
      point(x, y, radius, color(component - 1));
      if (showAllLabels || hubIndices.has(i)) {
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);
        const lx = width / 2 + (r + radius + 6) * cos;
        const ly = Math.max(10, Math.min(height - 10, height / 2 + (r + radius + 6) * sin));
        const align = Math.abs(cos) < 0.15 ? 'center' : cos > 0 ? 'left' : 'right';
        text(name, lx, ly, 44, align, palette.text);
      }
      regions.push({
        kind: 'point',
        x,
        y,
        r: Math.max(6, radius + 2),
        label: `${name} · degree ${degree} · centrality ${format(centrality)} · component ${component}`,
      });
    });
  }

  function confusion() {
    const { labels, matrix } = plot;
    const n = labels.length;
    if (!n) return;
    const rowAxis = plot.y ?? 'Row';
    const colAxis = plot.x ?? 'Column';
    const labelLeft = Math.min(116, Math.max(44, width * 0.22));
    const gridTop = 44;
    const gridBottom = height - 30;
    const availW = Math.max(20, width - labelLeft - 12);
    const availH = Math.max(20, gridBottom - gridTop);
    const cell = Math.min(availW / n, availH / n);
    const gridW = cell * n;
    const startX = labelLeft + Math.max(0, (availW - gridW) / 2);
    const startY = gridTop + Math.max(0, (availH - gridW) / 2);
    let maxCount = 0;
    for (const row of matrix) {
      for (const count of row) {
        if (count > maxCount) maxCount = count;
      }
    }
    const denom = maxCount || 1;
    const labelEvery = cell >= 12 ? 1 : Math.max(1, Math.ceil(12 / cell));
    text(colAxis, startX + gridW / 2, 13, width - 24, 'center', palette.text);
    text(rowAxis, 10, Math.max(26, startY - 14), Math.max(24, labelLeft - 12), 'left', palette.text);
    text('Diagonal = agreement', width / 2, height - 11, width - 24, 'center', palette.textMuted);

    labels.forEach((name, i) => {
      const cy = startY + i * cell;
      if (i % labelEvery === 0) {
        text(name, startX - 6, cy + cell / 2, Math.max(16, startX - 12), 'right', palette.text);
        text(name, startX + (i + 0.5) * cell, startY - 12, Math.max(12, cell * labelEvery - 2), 'center', palette.text);
      }
      matrix[i].forEach((count, j) => {
        const cx = startX + j * cell;
        const isDiag = i === j;
        ctx.fillStyle = isDiag ? palette.baseA : palette.baseC;
        ctx.globalAlpha = count > 0 ? 0.14 + 0.66 * (count / denom) : 0.06;
        ctx.fillRect(cx, cy, Math.max(0.5, cell - 0.5), Math.max(0.5, cell - 0.5));
        ctx.globalAlpha = 1;
        if (cell >= 10) {
          ctx.strokeStyle = palette.border;
          ctx.lineWidth = 1;
          ctx.strokeRect(cx, cy, Math.max(1, cell - 1), Math.max(1, cell - 1));
        }
        if (cell >= 18) {
          text(String(count), cx + cell / 2, cy + cell / 2, Math.max(10, cell - 4), 'center', palette.text);
        }
        regions.push({
          kind: 'rect',
          x: cx,
          y: cy,
          w: cell,
          h: cell,
          label: `${rowAxis} ${labels[i]} · ${colAxis} ${labels[j]} · Count ${count}`,
        });
      });
    });
  }

  function tree(i, a, b, level) {
    const [name, yes, no, n] = plot.nodes[i];
    const x = (a + b) / 2;
    const y = 26 + level * (height - 64) / 3;
    if (yes >= 0 && level < 3) {
      path([[x, y + 14], tree(yes, a, x, level + 1)], color(0));
      path([[x, y + 14], tree(no, x, b, level + 1)], color(4));
    }
    text(name, x, y, b - a - 4);
    text('n=' + n, x, y + 13, b - a - 4, 'center', palette.textMuted);
    const boxW = Math.max(24, Math.min(b - a - 4, 140));
    regions.push({
      kind: 'rect',
      x: x - boxW / 2,
      y: y - 10,
      w: boxW,
      h: 32,
      label: `${name} (n=${n})`,
    });
    return [x, y - 10];
  }

  function dendrogram() {
    const { segments, labels, groups } = plot;
    if (!labels.length) return;
    const maxHeight = segments.length ? Math.max(...segments.map(segment => segment[1][1])) : 1;
    const { y } = grid(0, maxHeight, { minZero: true });
    const dx = w / labels.length;
    for (const segment of segments) {
      path(segment.map(([a, b]) => [left + dx * a / 10, y(b)]), color(0), 1);
    }
    groups.forEach((group, i) => {
      ctx.fillStyle = color(group - 1);
      ctx.fillRect(left + dx * i, bottom, dx + 0.1, 6);
    });
    tickLabels(labels, i => left + (i + 0.5) * dx);
    for (const i of sampleIndices(labels.length, 120)) {
      regions.push({
        kind: 'rect',
        x: left + dx * i,
        y: bottom - 6,
        w: Math.max(4, dx),
        h: 22,
        label: `${plot.x} ${labels[i]} · Cluster ${groups[i]}`,
      });
    }
    for (const i of sampleIndices(segments.length, 120)) {
      const seg = segments[i];
      const midX = left + dx * ((seg[1][0] + seg[2][0]) / 2) / 10;
      const mergeH = seg[1][1];
      regions.push({
        kind: 'point',
        x: midX,
        y: y(mergeH),
        r: 4,
        label: `${plot.y} ${format(mergeH)}`,
      });
    }
  }

  switch (type) {
    case 'curve': curve(); break;
    case 'area':
    case 'line':
    case 'bar': series(); break;
    case 'distribution': distributions(); break;
    case 'forest': forest(); break;
    case 'heatmap': heatmap(); break;
    case 'network': network(); break;
    case 'confusion': confusion(); break;
    case 'tree': tree(0, 0, width, 0); break;
    case 'dendrogram': dendrogram(); break;
    default: throw new Error('Unsupported plot type.');
  }
  return regions;
}
