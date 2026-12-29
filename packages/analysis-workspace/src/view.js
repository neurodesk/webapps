import { bestNonEmptySlice, robustDisplayWindow } from "./slice-stats.js";

const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
const format = (v) => (typeof v === "number" ? Number(v.toPrecision(6)).toString() : v ?? "—");

const NUMERIC_LABEL_RE =
  /^([a-zA-Z]{1,4}=?|[a-zA-Z]\s*)?([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)(\s*[^\d]{1,12})?$/;

function parseNumericAxis(sampleLabels) {
  if (sampleLabels.length < 2) return null;
  const xs = new Array(sampleLabels.length);
  let expectedPrefix = null;
  let expectedSuffix = null;
  for (let i = 0; i < sampleLabels.length; i++) {
    const raw = sampleLabels[i];
    let num;
    let prefix;
    let suffix;
    if (typeof raw === "number") {
      if (!Number.isFinite(raw)) return null;
      num = raw;
      prefix = "";
      suffix = "";
    } else if (typeof raw === "string") {
      const match = raw.trim().match(NUMERIC_LABEL_RE);
      if (!match) return null;
      prefix = match[1] ?? "";
      num = Number(match[2]);
      suffix = match[3] ?? "";
      if (!Number.isFinite(num)) return null;
    } else {
      return null;
    }
    if (expectedPrefix === null) {
      expectedPrefix = prefix;
      expectedSuffix = suffix;
    } else if (prefix !== expectedPrefix || suffix !== expectedSuffix) {
      return null;
    }
    xs[i] = num;
  }
  let increasing = true;
  let decreasing = true;
  for (let i = 1; i < xs.length; i++) {
    if (!(xs[i] > xs[i - 1])) increasing = false;
    if (!(xs[i] < xs[i - 1])) decreasing = false;
  }
  return increasing || decreasing ? xs : null;
}

function graph({ title, values, labels, kind }) {
  const figure = el("figure", null, "nd-chart-figure");
  figure.append(el("figcaption", title));
  const svg = (name, attrs) => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, v] of Object.entries(attrs)) node.setAttribute(key, v);
    return node;
  };
  const compact = window.matchMedia("(max-width: 600px)").matches;
  const span = compact ? 240 : 465;
  const canvas = svg("svg", {
    class: "nd-chart",
    viewBox: "0 0 " + (span + 75) + " 128",
    role: "img",
    "aria-label": title,
  });
  const step = Math.max(1, Math.ceil(values.length / 500));
  const sample = values.filter((_, i) => i % step === 0);
  const valid = sample.filter(Number.isFinite);
  if (!valid.length) return figure;
  const sampleLabels = sample.map((_, i) => labels?.[i * step] ?? i * step + 1);
  const numericX = kind === "line" ? parseNumericAxis(sampleLabels) : null;
  const lo = Math.min(0, ...valid);
  const hi = Math.max(0, ...valid);
  const xPad = 8;
  const xFirst = numericX ? numericX[0] : 0;
  const xLast = numericX ? numericX[numericX.length - 1] : 1;
  const x = numericX
    ? (i) => 54 + xPad + ((span - 2 * xPad) * (numericX[i] - xFirst)) / (xLast - xFirst)
    : (i) => 54 + (span * (i + 0.5)) / sample.length;
  const band = (span * 0.84) / sample.length;
  const y = (v) => 103 - (92 * (v - lo)) / (hi - lo || 1);
  for (const v of new Set([hi, lo])) {
    const tick = svg("text", { x: 48, y: y(v) + 3, "text-anchor": "end" });
    tick.textContent = Number(v.toPrecision(4)).toString();
    canvas.append(tick, svg("line", { class: "nd-chart-axis", x1: 54, x2: 54 + span, y1: y(v), y2: y(v) }));
  }
  sample.forEach((v, i) => {
    if (!Number.isFinite(v)) return;
    const mark =
      kind === "line"
        ? svg("circle", { class: "nd-chart-marker", cx: x(i), cy: y(v), r: 3 })
        : svg("rect", {
            class: "nd-chart-band-inner",
            x: x(i) - band / 2,
            y: Math.min(y(v), y(0)),
            width: band,
            height: Math.max(0.5, Math.abs(y(v) - y(0))),
          });
    if (kind === "line" && i && Number.isFinite(sample[i - 1]))
      canvas.append(
        svg("line", { class: "nd-chart-median", x1: x(i - 1), x2: x(i), y1: y(sample[i - 1]), y2: y(v) })
      );
    const label = sampleLabels[i];
    const tip = svg("title", {});
    tip.textContent = label + " · " + format(v);
    mark.append(tip);
    canvas.append(mark);
  });

  const minTickGap = compact ? 52 : 56;
  const formatted = sampleLabels.map((label) => String(label).slice(0, 10));
  const ticks = [];
  if (numericX) {
    const first = { x: x(0), text: formatted[0] };
    const last = { x: x(sample.length - 1), text: formatted[sample.length - 1] };
    const reserveLast = last.x - first.x >= minTickGap && last.text !== first.text;
    const seen = new Set([first.text]);
    if (reserveLast) seen.add(last.text);
    ticks.push(first);
    let prevX = first.x;
    for (let i = 1; i < sample.length - 1; i++) {
      const px = x(i);
      const text = formatted[i];
      if (px - prevX < minTickGap) continue;
      if (reserveLast && last.x - px < minTickGap) continue;
      if (seen.has(text)) continue;
      ticks.push({ x: px, text });
      seen.add(text);
      prevX = px;
    }
    if (reserveLast) ticks.push(last);
  } else {
    const runs = [];
    for (let i = 0; i < formatted.length; i++) {
      const text = formatted[i];
      const prev = runs[runs.length - 1];
      if (prev && prev.text === text) prev.end = i;
      else runs.push({ text, start: i, end: i });
    }
    if (runs.length < sample.length) {
      const seen = new Set();
      let prevX = -Infinity;
      for (const run of runs) {
        const px = (x(run.start) + x(run.end)) / 2;
        if (px - prevX < minTickGap || seen.has(run.text)) continue;
        ticks.push({ x: px, text: run.text });
        seen.add(run.text);
        prevX = px;
      }
    } else {
      const tickStep = Math.max(1, Math.ceil(sample.length / (compact ? 4 : 8)));
      let prevX = -Infinity;
      let prevText = null;
      for (let i = 0; i < sample.length; i += tickStep) {
        const px = x(i);
        const text = formatted[i];
        if (text === prevText || px - prevX < minTickGap) continue;
        ticks.push({ x: px, text });
        prevX = px;
        prevText = text;
      }
    }
  }
  for (const t of ticks) {
    const tick = svg("text", { x: t.x, y: 119, "text-anchor": "middle" });
    tick.textContent = t.text;
    canvas.append(tick);
  }
  figure.append(canvas);
  return figure;
}

export function showReport(report, data, note, plot) {
  report.replaceChildren();
  report.hidden = false;
  report.scrollTop = 0;
  report.append(el("p", data.title, "nd-report-lead"));
  if (note) report.append(el("p", note));
  const plots = data.plots ?? (plot ? [plot] : []);
  if (plots.length) {
    const panel = el("div", null, "nd-report-stack");
    const draw = (i) => panel.replaceChildren(graph(plots[i]));
    if (plots.length > 1) {
      const controls = el("div", null, "nd-report-controls");
      const field = el("div", null, "nd-field");
      const choose = el("select");
      choose.setAttribute("aria-label", "Choose plot");
      for (const [i, series] of plots.entries()) choose.add(new Option(series.title, String(i)));
      choose.onchange = () => draw(choose.selectedIndex);
      field.append(choose);
      controls.append(field);
      report.prepend(controls);
    }
    draw(0);
    report.append(panel);
  }
  const wrapper = el("div", null, "nd-table-scroll");
  const table = el("table", null, "nd-data-table nd-wrap-words");
  const numericCols = data.columns.map((_, c) => {
    let hasValue = false;
    for (const row of data.rows) {
      const v = row[c];
      if (v == null || v === "") continue;
      if (typeof v !== "number") return false;
      hasValue = true;
    }
    return hasValue;
  });
  const head = table.createTHead().insertRow();
  for (const [c, col] of data.columns.entries()) {
    const label = data.columnLabels?.[c] ?? col.replaceAll("_", " ");
    head.append(el("th", label, numericCols[c] ? "nd-numeric" : null));
  }
  const body = table.createTBody();
  const size = Math.min(100, Math.max(1, Math.floor(4000 / data.columns.length)));
  const next = el("button", "Next", "nd-btn nd-btn-secondary nd-btn-sm");
  const prev = el("button", "Previous", "nd-btn nd-btn-secondary nd-btn-sm");
  const range = el("span");
  function page(start) {
    body.replaceChildren();
    for (const row of data.rows.slice(start, start + size)) {
      const tr = body.insertRow();
      for (const [c, v] of row.entries()) {
        tr.append(el("td", format(v), numericCols[c] || typeof v === "number" ? "nd-numeric" : null));
      }
    }
    range.textContent =
      start + 1 + "–" + Math.min(data.rows.length, start + size) + " of " + data.rows.length;
    prev.disabled = !start;
    next.disabled = start + size >= data.rows.length;
    prev.onclick = () => page(start - size);
    next.onclick = () => page(start + size);
  }
  if (data.rows.length > size) {
    const controls = el("div", null, "nd-row");
    controls.append(prev, range, next);
    report.append(controls);
  }
  page(0);
  wrapper.append(table);
  report.append(wrapper);
}

// A native-grid slice preview. Preserve the source row order and label values.
export function showSlices(
  canvas,
  slider,
  location,
  { dims: [width, height, depth], data, labels, initial, background, displayMin, displayMax, overlayAlpha = 0.6, labelPrefix }
) {
  const win =
    !labels && (!Number.isFinite(displayMin) || !Number.isFinite(displayMax))
      ? robustDisplayWindow(data)
      : null;
  const min = labels ? 0 : Number.isFinite(displayMin) ? displayMin : win.min;
  const max = labels ? 1 : Number.isFinite(displayMax) ? displayMax : win.max;
  slider.max = Math.max(0, depth - 1);
  slider.value =
    initial ??
    bestNonEmptySlice([width, height, depth], data, {
      labels: Boolean(labels),
      win: labels ? null : { min, max },
    });
  slider.hidden = depth < 2;
  const off = document.createElement("canvas");
  off.width = width;
  off.height = height;
  const buffer = off.getContext("2d");
  const pixels = buffer.createImageData(width, height);
  const plane = width * height;
  const span = max - min || 1;
  const alpha = Math.max(0, Math.min(1, overlayAlpha));
  const prefix = labelPrefix ? `${labelPrefix} · ` : "";
  function render() {
    if (!canvas.clientWidth || !canvas.clientHeight) return;
    const z = slider.valueAsNumber;
    location.textContent = prefix + "Plane " + (z + 1) + " / " + depth + " · " + width + " × " + height;
    for (let i = 0; i < plane; i++) {
      const v = data[z * plane + i];
      const clamped = Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : min;
      const shade = (255 * (clamped - min)) / span;
      if (labels) {
        if (v) {
          const code = Math.max(1, Math.round(Math.abs(v)));
          for (let c = 0; c < 3; c++) pixels.data[4 * i + c] = 64 + ((code * [97, 53, 149][c]) % 192);
        } else {
          pixels.data[4 * i] = 0;
          pixels.data[4 * i + 1] = 0;
          pixels.data[4 * i + 2] = 0;
        }
      } else {
        for (let c = 0; c < 3; c++) pixels.data[4 * i + c] = shade;
      }
      if (background) {
        const gray = background[z * plane + i];
        for (let c = 0; c < 3; c++)
          pixels.data[4 * i + c] = v ? alpha * pixels.data[4 * i + c] + (1 - alpha) * gray : gray;
      }
      pixels.data[4 * i + 3] = 255;
    }
    buffer.putImageData(pixels, 0, 0);
    canvas.width = canvas.clientWidth * devicePixelRatio;
    canvas.height = canvas.clientHeight * devicePixelRatio;
    const scale = Math.min(canvas.width / width, canvas.height / height);
    const x = (canvas.width - width * scale) / 2;
    const y = (canvas.height - height * scale) / 2;
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = !labels;
    ctx.drawImage(off, x, y, width * scale, height * scale);
    canvas.onpointermove = (event) => {
      const a = Math.floor((event.offsetX * devicePixelRatio - x) / scale);
      const b = Math.floor((event.offsetY * devicePixelRatio - y) / scale);
      if (a >= 0 && b >= 0 && a < width && b < height)
        location.textContent = prefix + [a, b, z].join(", ") + " · " + format(data[z * plane + b * width + a]);
    };
  }
  slider.oninput = render;
  const observer = new ResizeObserver(render);
  observer.observe(canvas);
  render();
  return () => {
    observer.disconnect();
    slider.oninput = null;
    canvas.onpointermove = null;
  };
}

export function showImagePreview(canvas, location, file, labelPrefix) {
  let cancelled = false;
  let bitmap = null;
  let observer = null;
  const draw = () => {
    if (cancelled || !bitmap || !canvas.clientWidth || !canvas.clientHeight) return;
    canvas.width = canvas.clientWidth * devicePixelRatio;
    canvas.height = canvas.clientHeight * devicePixelRatio;
    const scale = Math.min(canvas.width / bitmap.width, canvas.height / bitmap.height);
    const x = (canvas.width - bitmap.width * scale) / 2;
    const y = (canvas.height - bitmap.height * scale) / 2;
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, x, y, bitmap.width * scale, bitmap.height * scale);
    location.textContent = `${labelPrefix || file.name} · ${bitmap.width} × ${bitmap.height}`;
  };
  createImageBitmap(file)
    .then((img) => {
      if (cancelled) {
        img.close?.();
        return;
      }
      bitmap = img;
      observer = new ResizeObserver(draw);
      observer.observe(canvas);
      draw();
    })
    .catch(() => {});
  return () => {
    cancelled = true;
    observer?.disconnect();
    bitmap?.close?.();
    bitmap = null;
  };
}
