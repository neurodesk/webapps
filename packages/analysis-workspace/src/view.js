const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
const format = (v) => (typeof v === "number" ? Number(v.toPrecision(6)).toString() : v ?? "—");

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
  const lo = Math.min(0, ...valid);
  const hi = Math.max(0, ...valid);
  const x = (i) => 54 + (span * (i + 0.5)) / sample.length;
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
    const label = labels?.[i * step] ?? i * step + 1;
    const tip = svg("title", {});
    tip.textContent = label + " · " + format(v);
    mark.append(tip);
    canvas.append(mark);
    if (i % Math.ceil(sample.length / (compact ? 4 : 8)) === 0) {
      const tick = svg("text", { x: x(i), y: 119, "text-anchor": "middle" });
      tick.textContent = String(label).slice(0, 10);
      canvas.append(tick);
    }
  });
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
  const head = table.createTHead().insertRow();
  for (const col of data.columns) head.append(el("th", col.replaceAll("_", " ")));
  const body = table.createTBody();
  const size = Math.min(100, Math.max(1, Math.floor(4000 / data.columns.length)));
  const next = el("button", "Next", "nd-btn nd-btn-secondary nd-btn-sm");
  const prev = el("button", "Previous", "nd-btn nd-btn-secondary nd-btn-sm");
  const range = el("span");
  function page(start) {
    body.replaceChildren();
    for (const row of data.rows.slice(start, start + size)) {
      const tr = body.insertRow();
      for (const v of row) tr.append(el("td", format(v), typeof v === "number" ? "nd-numeric" : null));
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
  slider.max = depth - 1;
  slider.value = initial ?? Math.floor(depth / 2);
  slider.hidden = depth < 2;
  const off = document.createElement("canvas");
  off.width = width;
  off.height = height;
  const buffer = off.getContext("2d");
  const pixels = buffer.createImageData(width, height);
  const plane = width * height;
  let min = Number.isFinite(displayMin) ? displayMin : Infinity;
  let max = Number.isFinite(displayMax) ? displayMax : -Infinity;
  if (!Number.isFinite(displayMin) || !Number.isFinite(displayMax)) {
    for (const n of data) {
      if (!Number.isFinite(n)) continue;
      if (n < min) min = n;
      if (n > max) max = n;
    }
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      min = 0;
      max = 1;
    }
  }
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
      for (let c = 0; c < 3; c++)
        pixels.data[4 * i + c] = labels && v ? 64 + ((v * [97, 53, 149][c]) % 192) : labels ? 0 : shade;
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
