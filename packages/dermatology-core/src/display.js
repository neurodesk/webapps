// Shared dermatology display primitives: piecewise color-ramp sampling/LUTs,
// 4-connected mask boundaries, pixel helpers, and .nd-data-table / .nd-report-stack DOM builders.
// Intentionally free of Node builtins and webapp-components UI imports so both Node CLIs,
// Web Workers, and browser views can import cleanly.

/**
 * Sample a piecewise-linear RGB ramp defined by sorted `[stopPosition, r, g, b]` tuples.
 * Clamps `value` to `[0, max]`.
 */
export function sampleColorRamp(stops, value, { max = 1 } = {}) {
  const numeric = Number.isFinite(value) ? value : 0;
  const clamped = numeric <= 0 ? 0 : numeric >= max ? max : numeric;
  for (let i = 1; i < stops.length; i++) {
    const prev = stops[i - 1];
    const next = stops[i];
    if (clamped <= next[0]) {
      const span = next[0] - prev[0];
      const f = span > 1e-6 ? (clamped - prev[0]) / span : 0;
      return [
        Math.round(prev[1] + (next[1] - prev[1]) * f),
        Math.round(prev[2] + (next[2] - prev[2]) * f),
        Math.round(prev[3] + (next[3] - prev[3]) * f),
      ];
    }
  }
  const last = stops[stops.length - 1];
  return [last[1], last[2], last[3]];
}

/** Precompute an RGB lookup table (`Uint8Array` of length `size * 3`) for a color ramp. */
export function buildColorRampLut(stops, { size = 256, max = 1 } = {}) {
  const lut = new Uint8Array(size * 3);
  const denom = Math.max(1, size - 1);
  for (let i = 0; i < size; i++) {
    const [r, g, b] = sampleColorRamp(stops, (i / denom) * max, { max });
    lut[i * 3] = r;
    lut[i * 3 + 1] = g;
    lut[i * 3 + 2] = b;
  }
  return lut;
}

/** True when foreground pixel `(x, y)` lies on the 4-connected boundary of `mask`. */
export function isMaskBoundary(mask, x, y, width, height) {
  const idx = y * width + x;
  if (!mask[idx]) return false;
  if (x === 0 || y === 0 || x === width - 1 || y === height - 1) return true;
  return !mask[idx - 1] || !mask[idx + 1] || !mask[idx - width] || !mask[idx + width];
}

/** Convert a binary 0/1 mask to an 8-bit 0/255 grayscale array. */
export function maskToGrayscale(mask) {
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) out[i] = mask[i] ? 255 : 0;
  return out;
}

/** Convert a floating-point image coordinate into an integer pixel `[x, y]`, or null if out of bounds. */
export function imagePixel(x, y, width, height) {
  const px = Math.floor(x);
  const py = Math.floor(y);
  if (px < 0 || py < 0 || px >= width || py >= height) return null;
  return [px, py];
}

/**
 * Build a design-system data table wrapped in `.nd-table-scroll > table.nd-data-table`.
 * Each row may be either `{ cells, flag }` or an array of cell strings.
 */
export function buildTable(caption, headers, rows, { doc = document, numericCols = [] } = {}) {
  const scroll = doc.createElement("div");
  scroll.className = "nd-table-scroll";
  const table = doc.createElement("table");
  table.className = "nd-data-table";
  const cap = doc.createElement("caption");
  cap.textContent = caption;
  const thead = doc.createElement("thead");
  const headRow = doc.createElement("tr");
  for (const label of headers) {
    const th = doc.createElement("th");
    th.scope = "col";
    th.textContent = label;
    headRow.append(th);
  }
  thead.append(headRow);

  const tbody = doc.createElement("tbody");
  for (const row of rows) {
    const cells = Array.isArray(row) ? row : row.cells;
    const flag = Array.isArray(row) ? undefined : row.flag;
    const tr = doc.createElement("tr");
    if (flag) tr.dataset.flag = flag;
    cells.forEach((value, idx) => {
      const td = doc.createElement("td");
      if (numericCols.includes(idx)) td.className = "nd-numeric";
      td.textContent = value;
      tr.append(td);
    });
    tbody.append(tr);
  }

  table.append(cap, thead, tbody);
  scroll.append(table);
  return scroll;
}

/**
 * Render a structured report stack (`.nd-report-stack`) into `container` from declarative
 * section descriptors (`lead`, `message`, `table`, `figure`, `notes`) or prebuilt DOM nodes.
 * Passing `null` or an empty array clears `container`.
 */
export function renderReport(container, sections) {
  if (!sections || !sections.length) {
    container.replaceChildren();
    return null;
  }
  const doc = container.ownerDocument;
  const stack = doc.createElement("div");
  stack.className = "nd-report-stack";

  for (const section of sections) {
    if (!section) continue;
    if (typeof section.nodeType === "number") {
      stack.append(section);
      continue;
    }
    if (section.kind === "lead") {
      const el = doc.createElement("p");
      el.className = "nd-report-lead";
      el.textContent = section.text;
      stack.append(el);
    } else if (section.kind === "message") {
      const el = doc.createElement("p");
      el.className = `nd-message ${section.tone || "info"}`;
      if (section.role) el.setAttribute("role", section.role);
      el.textContent = section.text;
      stack.append(el);
    } else if (section.kind === "table") {
      stack.append(
        buildTable(section.caption, section.headers, section.rows, {
          doc,
          numericCols: section.numericCols ?? [],
        }),
      );
    } else if (section.kind === "figure") {
      const figure = doc.createElement("figure");
      figure.className = "nd-chart-figure";
      if (section.caption) {
        const figcaption = doc.createElement("figcaption");
        figcaption.textContent = section.caption;
        figure.append(figcaption);
      }
      if (section.svg) {
        figure.insertAdjacentHTML("beforeend", section.svg);
      }
      if (Array.isArray(section.legendItems) && section.legendItems.length) {
        const legend = doc.createElement("ul");
        legend.className = "nd-chart-legend";
        for (const item of section.legendItems) {
          const li = doc.createElement("li");
          li.insertAdjacentHTML(
            "beforeend",
            `<svg viewBox="0 0 18 10" aria-hidden="true"><rect x="1" y="1" width="16" height="8" rx="1" fill="${item.fill}"/></svg>`,
          );
          li.append(item.text);
          legend.append(li);
        }
        figure.append(legend);
      }
      stack.append(figure);
    } else if (section.kind === "notes") {
      const el = doc.createElement("p");
      el.className = section.className || "nd-report-notes";
      el.textContent = section.text;
      stack.append(el);
    }
  }

  container.replaceChildren(stack);
  return stack;
}
