// Interactive along-tract radiomic profile SVG chart and feature table renderer.
// Uses exclusively shared Neurodesk design-system classes (.nd-chart-*, .nd-data-table).

const SVG_NS = "http://www.w3.org/2000/svg";

const CLASS_LABELS = {
  firstorder: "First-order",
  shape: "Shape 3D",
  glcm: "GLCM",
  glrlm: "GLRLM",
  glszm: "GLSZM",
  gldm: "GLDM",
  ngtdm: "NGTDM",
};

function fmt(value) {
  if (!Number.isFinite(value)) return "—";
  if (Math.abs(value) >= 10000 || (Math.abs(value) > 0 && Math.abs(value) < 1e-3)) {
    return value.toExponential(4);
  }
  return Number(value.toPrecision(5)).toString();
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

/**
 * Render an along-tract profile SVG chart for a single feature across parcels P1..PN,
 * with a dashed reference line for the GLOBAL tract value.
 */
function renderProfileSvg({ title, parcelLabels, values, globalValue, onSelectParcel }) {
  const figure = document.createElement("figure");
  figure.className = "nd-chart-figure";
  const caption = document.createElement("figcaption");
  caption.textContent = `${title}${Number.isFinite(globalValue) ? ` · GLOBAL = ${fmt(globalValue)}` : ""}`;
  figure.append(caption);

  const valid = values.filter(Number.isFinite);
  if (Number.isFinite(globalValue)) valid.push(globalValue);
  if (!valid.length) return figure;

  const span = 520;
  const height = 160;
  const left = 64;
  const top = 16;
  const bottom = 128;
  const plotH = bottom - top;

  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < valid.length; i += 1) {
    if (valid[i] < lo) lo = valid[i];
    if (valid[i] > hi) hi = valid[i];
  }
  if (lo === hi) {
    const pad = Math.abs(lo) > 0 ? Math.abs(lo) * 0.1 : 1;
    lo -= pad;
    hi += pad;
  } else {
    const pad = (hi - lo) * 0.08;
    lo -= pad;
    hi += pad;
  }

  const xOf = (i) =>
    parcelLabels.length <= 1
      ? left + span * 0.5
      : left + 16 + ((span - 32) * i) / (parcelLabels.length - 1);
  const yOf = (v) => bottom - ((v - lo) / (hi - lo || 1)) * plotH;

  const svg = svgEl("svg", {
    class: "nd-chart",
    viewBox: `0 0 ${left + span + 18} ${height}`,
    role: "img",
    "aria-label": title,
  });

  // Horizontal grid lines & Y ticks (min, mid, max)
  const mid = 0.5 * (lo + hi);
  for (const val of [hi, mid, lo]) {
    const y = yOf(val);
    svg.append(svgEl("line", { class: "nd-chart-axis", x1: left, x2: left + span, y1: y, y2: y }));
    const lbl = svgEl("text", { x: left - 8, y: y + 3, "text-anchor": "end" });
    lbl.textContent = fmt(val);
    svg.append(lbl);
  }

  // GLOBAL reference line
  if (Number.isFinite(globalValue)) {
    const gy = yOf(globalValue);
    svg.append(
      svgEl("line", {
        class: "nd-chart-axis",
        x1: left,
        x2: left + span,
        y1: gy,
        y2: gy,
        "stroke-dasharray": "4 3",
      }),
    );
  }

  // Connecting segments along P1..PN
  for (let i = 1; i < values.length; i += 1) {
    if (!Number.isFinite(values[i - 1]) || !Number.isFinite(values[i])) continue;
    svg.append(
      svgEl("line", {
        class: "nd-chart-median",
        x1: xOf(i - 1),
        y1: yOf(values[i - 1]),
        x2: xOf(i),
        y2: yOf(values[i]),
      }),
    );
  }

  // Interactive parcel markers
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    const cx = xOf(i);
    const cy = yOf(v);
    const circle = svgEl("circle", {
      class: "nd-chart-marker",
      cx,
      cy,
      r: 4,
      tabindex: 0,
      role: "button",
      "aria-label": `${parcelLabels[i]}: ${fmt(v)}`,
    });
    const tip = svgEl("title");
    tip.textContent = `${parcelLabels[i]} · ${fmt(v)}`;
    circle.append(tip);
    const trigger = () => onSelectParcel?.(parcelLabels[i], v);
    circle.addEventListener("click", trigger);
    circle.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        trigger();
      }
    });
    svg.append(circle);
  }

  // X-axis parcel labels (decimated if > 20 parcels so labels never collide)
  const stride = Math.max(1, Math.ceil(parcelLabels.length / 18));
  for (let i = 0; i < parcelLabels.length; i += stride) {
    const txt = svgEl("text", { x: xOf(i), y: height - 10, "text-anchor": "middle" });
    txt.textContent = parcelLabels[i];
    svg.append(txt);
  }
  if ((parcelLabels.length - 1) % stride !== 0 && parcelLabels.length > 1) {
    const last = parcelLabels.length - 1;
    const txt = svgEl("text", { x: xOf(last), y: height - 10, "text-anchor": "middle" });
    txt.textContent = parcelLabels[last];
    svg.append(txt);
  }

  figure.append(svg);
  return figure;
}

/**
 * Controller for the interactive Profiles report view (map / class / feature selectors,
 * along-tract SVG profile chart, and parcel-by-feature summary table).
 */
export function createProfileView({
  mapSelect,
  classSelect,
  featureSelect,
  summaryEl,
  chartHost,
  tableCaption,
  tableHead,
  tableBody,
  onSelectParcel,
}) {
  let state = null;

  function currentMap() {
    if (!state?.maps?.length) return null;
    const idx = Math.max(0, Math.min(state.maps.length - 1, Number(mapSelect.value) || 0));
    return state.maps[idx];
  }

  function populateFeatures() {
    const mapEntry = currentMap();
    const cls = classSelect.value;
    if (!mapEntry?.parcels?.length) {
      featureSelect.replaceChildren();
      return;
    }
    const sample = mapEntry.parcels[0][cls] ?? {};
    const names = Object.keys(sample);
    const prev = featureSelect.value;
    featureSelect.replaceChildren(...names.map((name) => new Option(name, name)));
    if (names.includes(prev)) {
      featureSelect.value = prev;
    } else if (cls === "firstorder" && names.includes("Mean")) {
      featureSelect.value = "Mean";
    } else if (cls === "shape" && names.includes("MeshVolume")) {
      featureSelect.value = "MeshVolume";
    }
  }

  function render() {
    const mapEntry = currentMap();
    if (!mapEntry?.parcels?.length) {
      chartHost.replaceChildren();
      tableHead.replaceChildren();
      tableBody.replaceChildren();
      summaryEl.textContent = "";
      return;
    }

    const cls = classSelect.value;
    const feature = featureSelect.value;
    const globalRec = mapEntry.parcels.find((p) => p.parcel === "GLOBAL");
    const alongParcels = mapEntry.parcels.filter((p) => p.parcel !== "GLOBAL");
    const labels = alongParcels.map((p) => p.parcel);
    const values = alongParcels.map((p) => p[cls]?.[feature] ?? Number.NaN);
    const globalValue = globalRec?.[cls]?.[feature] ?? Number.NaN;

    summaryEl.textContent =
      `${mapEntry.name} · ${state.parcellationType} (${alongParcels.length} parcels, ` +
      `${state.envelopeVoxels.toLocaleString()} voxels, bin width ${mapEntry.binWidth}) · ` +
      `${CLASS_LABELS[cls] || cls}: ${feature}`;

    chartHost.replaceChildren(
      renderProfileSvg({
        title: `${mapEntry.name} — ${CLASS_LABELS[cls] || cls} · ${feature}`,
        parcelLabels: labels,
        values,
        globalValue,
        onSelectParcel,
      }),
    );

    // Table: rows are GLOBAL + P1..PN, columns are selected class features (first 8 or active feature first)
    const allClassFeatures = Object.keys(mapEntry.parcels[0][cls] ?? {});
    const cols = [feature, ...allClassFeatures.filter((k) => k !== feature)].slice(0, 8);
    tableCaption.textContent = `${CLASS_LABELS[cls] || cls} features across GLOBAL and P1–P${alongParcels.length}`;

    const headRow = document.createElement("tr");
    for (const h of ["Parcel", "Voxels", ...cols]) {
      const th = document.createElement("th");
      th.textContent = h;
      headRow.append(th);
    }
    tableHead.replaceChildren(headRow);

    const bodyRows = mapEntry.parcels.map((rec) => {
      const tr = document.createElement("tr");
      if (rec.parcel === "GLOBAL") tr.dataset.flag = "global";
      const tdParcel = document.createElement("td");
      tdParcel.textContent = rec.parcel;
      const tdVox = document.createElement("td");
      tdVox.textContent = rec.voxels.toLocaleString();
      tr.append(tdParcel, tdVox);
      for (const col of cols) {
        const td = document.createElement("td");
        td.textContent = fmt(rec[cls]?.[col]);
        tr.append(td);
      }
      tr.addEventListener("click", () => {
        onSelectParcel?.(rec.parcel, rec[cls]?.[feature]);
      });
      return tr;
    });
    const frag = document.createDocumentFragment();
    for (let i = 0; i < bodyRows.length; i += 1) frag.append(bodyRows[i]);
    tableBody.replaceChildren(frag);
  }

  mapSelect.addEventListener("change", () => {
    populateFeatures();
    render();
  });
  classSelect.addEventListener("change", () => {
    populateFeatures();
    render();
  });
  featureSelect.addEventListener("change", render);

  return {
    setResult(result) {
      state = result;
      mapSelect.replaceChildren(
        ...(result?.maps ?? []).map((m, i) => new Option(m.name, String(i))),
      );
      populateFeatures();
      render();
    },
    clear() {
      state = null;
      mapSelect.replaceChildren();
      featureSelect.replaceChildren();
      chartHost.replaceChildren();
      tableHead.replaceChildren();
      tableBody.replaceChildren();
      summaryEl.textContent = "";
    },
  };
}
