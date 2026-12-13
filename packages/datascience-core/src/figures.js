// All views paint in logical units, shared by the responsive canvas and file exports.
export function drawSpecial(ctx, width, height, plot, palette, colors, format) {
  const { type } = plot;
  if (type === 'scatter' || type === 'histogram') return false;
  const color = i => colors[i % colors.length];
  const left = 66;
  const right = width - 16;
  const top = 30;
  const bottom = height - 46;
  const w = right - left;
  const h = bottom - top;

  function text(value, x, y, max, align = 'center', ink = palette.text) {
    ctx.fillStyle = ink;
    ctx.textAlign = align;
    const limit = Math.max(2, Math.floor(max / 6));
    const label = String(value);
    ctx.fillText(label.length > limit ? label.slice(0, limit - 1) + '…' : label, x, y, Math.max(1, max));
  }

  function path(points, stroke, weight = 1.5, fill = false) {
    ctx.beginPath();
    ctx.moveTo(...points[0]);
    for (let i = 1; i < points.length; i++) ctx.lineTo(...points[i]);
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

  function grid(min, max) {
    if (min === max) {
      min -= 1;
      max += 1;
    }
    const y = value => bottom - h * ((value - min) / (max - min));
    for (let i = 0; i <= 4; i++) {
      const value = min + (max - min) * i / 4;
      const at = y(value);
      path([[left, at], [right, at]], palette.border, 1);
      text(format(value, 4), left - 7, at, left - 10, 'right', palette.textMuted);
    }
    text(plot.y, 12, 13, width - 24, 'left');
    text(plot.x, left + w / 2, height - 11, w);
    return y;
  }

  function tickLabels(labels, toX) {
    const every = Math.max(1, Math.ceil(labels.length * 60 / w));
    for (let i = 0; i < labels.length; i += every) {
      text(labels[i], toX(i), bottom + 15, Math.min(80, w * every / labels.length), 'center', palette.textMuted);
    }
  }

  function series() {
    const { values, labels } = plot;
    const domain = type === 'line' ? values : [...values, 0];
    const y = grid(Math.min(...domain), Math.max(...domain));
    const step = w / values.length;
    const x = index => left + (index + 0.5) * step;
    tickLabels(labels, x);
    if (type === 'bar') {
      ctx.fillStyle = color(0);
      values.forEach((value, i) => ctx.fillRect(x(i) - step * 0.36, Math.min(y(0), y(value)), step * 0.72, Math.abs(y(value) - y(0))));
    } else {
      const points = values.map((value, i) => [x(i), y(value)]);
      if (type === 'area') {
        ctx.globalAlpha = 0.25;
        path([[x(0), y(0)], ...points, [x(points.length - 1), y(0)]], color(0), 1, true);
        ctx.globalAlpha = 1;
      }
      path(points, color(0), 2);
      if (points.length < 40) for (const [a, b] of points) point(a, b, 3, color(0));
    }
  }

  function curve() {
    const all = [...plot.points, ...(plot.future ?? [])];
    const xs = all.map(pair => pair[0]);
    const ys = all.map(pair => pair[1]).concat(plot.limits ?? []);
    const low = Math.min(...xs);
    const high = Math.max(...xs);
    const x = value => left + w * (value - low) / (high - low || 1);
    const y = grid(Math.min(...ys), Math.max(...ys));
    const steps = w < 400 ? 3 : 6;
    for (let i = 0; i <= steps; i++) {
      const tick = low + i * (high - low) / steps;
      text(format(tick, 4), x(tick), bottom + 15, 54, i === steps ? 'right' : 'center', palette.textMuted);
    }
    const trace = points => points.map(([a, b]) => [x(a), y(b)]);
    path(trace(plot.points), color(0), 2);
    if (plot.future) path(trace(plot.future), color(4), 2);
    for (const level of plot.limits ?? []) path([[left, y(level)], [right, y(level)]], color(4));
  }

  function distributions() {
    const { series, style } = plot;
    const y = grid(Math.min(...series.map(s => s.min)), Math.max(...series.map(s => s.max)));
    const step = w / series.length;
    series.forEach(({ name, min, q1, median, q3, max, density, points }, i) => {
      const a = left + step * (i + 0.5);
      const half = Math.min(70, step * 0.41);
      const ink = color(i);
      text(name, a, bottom + 15, step - 2);
      if (density.length) {
        const peak = Math.max(...density.map(row => row[1]));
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
      if (style === 'Violin') point(a, y(median), 3, palette.text);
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
    });
  }

  function forest() {
    const rows = plot.rows;
    const low = Math.min(0, ...rows.map(r => r[2]));
    const high = Math.max(0, ...rows.map(r => r[3]));
    const x = value => width * (0.3 + 0.61 * (value - low) / (high - low));
    path([[x(0), 10], [x(0), bottom]], palette.textDim);
    const step = (bottom - 10) / rows.length;
    rows.forEach(([name, effect, lo, hi, weight], i) => {
      const b = 10 + step * (i + 0.5);
      const ink = i === rows.length - 1 ? color(4) : color(0);
      if (step >= 12 || i === rows.length - 1) text(name, 6, b, width * 0.26, 'left');
      path([[x(lo), b], [x(hi), b]], ink, 2);
      point(x(effect), b, Math.min(step * 0.4, 2 + 6 * Math.sqrt(weight)), ink);
    });
    for (const v of [low, high]) text(format(v, 4), x(v), bottom + 14, 54);
    text('Effect and 95% interval', width / 2, height - 12, width - 12);
  }

  function heatmap() {
    const { matrix, groups, categories, clusters, features } = plot;
    const dx = (width - 52) / features.length;
    const dy = h / matrix.length;
    const limit = Math.max(...matrix.map(row => Math.max(...row.map(Math.abs)))) || 1;
    features.forEach((name, i) => text(dx > 28 ? name : i + 1, 42 + (i + 0.5) * dx, 15, dx - 2));
    matrix.forEach((row, i) => {
      const y = top + dy * i;
      ctx.fillStyle = color(groups[i]);
      ctx.fillRect(8, y, 13, dy + 0.3);
      ctx.fillStyle = color(clusters[i] - 1);
      ctx.fillRect(24, y, 13, dy + 0.3);
      row.forEach((value, j) => {
        ctx.fillStyle = value < 0 ? color(0) : color(4);
        ctx.globalAlpha = 0.05 + 0.95 * Math.abs(value) / limit;
        ctx.fillRect(42 + j * dx, y, dx - 0.5, dy + 0.2);
      });
      ctx.globalAlpha = 1;
    });
    const step = width / categories.length;
    categories.forEach((name, i) => text('● ' + name, step * (i + 0.5), bottom + 14, step - 3, 'center', color(i)));
    text('−' + format(limit, 3) + '    ·    0    ·    +' + format(limit, 3), width / 2, height - 11, width);
  }

  function network() {
    const { nodes, edges } = plot;
    const r = Math.min(width, height) / 2 - 36;
    const coords = nodes.map((_, i) => {
      const angle = i * Math.PI * 2 / nodes.length;
      return [width / 2 + r * Math.cos(angle), height / 2 + r * Math.sin(angle)];
    });
    for (const [a, b] of edges) path([coords[a], coords[b]], palette.textDim, 1);
    coords.forEach(([x, y], i) => {
      const [name, degree, , component] = nodes[i];
      point(x, y, Math.min(12, 2 + Math.sqrt(degree) * 2), color(component - 1));
      if (nodes.length <= 28) text(name, x, y - 16, 64);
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
    return [x, y - 10];
  }

  function dendrogram() {
    const { segments, labels, groups } = plot;
    const y = grid(0, Math.max(...segments.map(segment => segment[1][1])));
    const dx = w / labels.length;
    for (const segment of segments) path(segment.map(([a, b]) => [left + dx * a / 10, y(b)]), color(0), 1);
    groups.forEach((group, i) => {
      ctx.fillStyle = color(group - 1);
      ctx.fillRect(left + dx * i, bottom, dx + 0.1, 6);
    });
    tickLabels(labels, i => left + (i + 0.5) * dx);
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
    case 'tree': tree(0, 0, width, 0); break;
    case 'dendrogram': dendrogram(); break;
    default: throw new Error('Unsupported plot type.');
  }
  return true;
}
