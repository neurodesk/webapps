import { decodeRasterImage, orientedRasterDimensions, probeRasterImage } from "@neurodesk/webapp-components/file-io/raster-image";
import { writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import { orderVisits, records, number, ordered, table } from "@neurodesk/analysis-workspace/tables";

const ORDER_LABELS = {
  numeric: "numeric order",
  "iso-date": "ISO date order",
  date: "date order",
  template: "numbered label order",
  phase: "clinical stage order",
  sequence: "within-lesion row order",
  file: "CSV row order",
};

export function measure(image, row, mode, threshold, mark) {
  const { width, height, data } = image;
  const [x, y, r] = ["x", "y", "radius"].map((key) => number(row[key], key));
  const scale = row.px_per_mm === "" ? null : number(row.px_per_mm, "px_per_mm");
  if (!(r > 0 && (scale === null || scale > 0)) || x - r < 0 || x + r >= width || y - r < 0 || y + r >= height)
    throw new Error("Check the scale and complete measurement circle in " + row.file);
  let count = 0;
  let touches = false;
  for (let j = Math.ceil(y - r); j <= y + r; j++)
    for (let i = Math.ceil(x - r); i <= x + r; i++) {
      const d = (i - x) ** 2 + (j - y) ** 2;
      if (d > r * r) continue;
      const k = 4 * (j * width + i);
      if (data[k + 3] !== 255) throw new Error("Use an opaque image inside each circle.");
      const luminance = 0.2126 * data[k] + 0.7152 * data[k + 1] + 0.0722 * data[k + 2];
      if (mode === "dark areas" ? luminance <= threshold : luminance > threshold) {
        count++;
        if (d >= (r - 1) ** 2) touches = true;
        mark(i, j);
      }
    }
  return { count, area: scale === null ? null : count / (scale * scale), touches };
}

export async function analyze({ photos, visits }, { mode, threshold }) {
  const rows = await records(visits[0], ["file", "visit", "lesion", "x", "y", "radius", "px_per_mm"]);
  const files = ordered(photos);
  const regions = new Map(files.map((f) => [f.name, []]));
  const lesions = new Map();
  const uniqueVisits = [];
  const seenVisits = new Set();
  const lesionSequences = new Map();
  for (const row of rows) {
    if (row.visit && !seenVisits.has(row.visit)) {
      seenVisits.add(row.visit);
      uniqueVisits.push(row.visit);
    }
    if (row.lesion && row.visit) {
      if (!lesionSequences.has(row.lesion)) lesionSequences.set(row.lesion, []);
      lesionSequences.get(row.lesion).push(row.visit);
    }
  }
  const { visits: orderedVisits, method: orderMethod, warning: orderWarning } = orderVisits(uniqueVisits, {
    sequences: [...lesionSequences.values()],
  });
  const visitRank = new Map(orderedVisits.map((v, i) => [v, i]));
  rows.sort((a, b) => (visitRank.get(a.visit) ?? 0) - (visitRank.get(b.visit) ?? 0));
  for (const row of rows) {
    if (!row.visit || !row.lesion || !regions.has(row.file))
      throw new Error("Check visit and lesion names and attach " + row.file);
    if (!lesions.has(row.lesion)) lesions.set(row.lesion, { label: lesions.size + 1, seen: new Set() });
    const lesion = lesions.get(row.lesion);
    if (lesion.seen.has(row.visit)) throw new Error("Each lesion must occur at most once per visit.");
    lesion.seen.add(row.visit);
    regions.get(row.file).push(row);
  }
  if (lesions.size > 65535) throw new Error("Too many lesions.");
  let width = 0;
  let height = 0;
  for (const file of files) {
    if (!regions.get(file.name).length) throw new Error("No measurements for " + file.name);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const header = probeRasterImage(bytes);
    if (!header) throw new Error("Select PNG or JPEG images.");
    const oriented = orientedRasterDimensions(header, bytes);
    width = Math.max(width, oriented.width);
    height = Math.max(height, oriented.height);
  }
  if (width * height * files.length > 64000000) throw new Error("Choose fewer or smaller photos.");
  const data = new Uint16Array(width * height * files.length);
  const background = new Uint8Array(data.length);
  for (const [i, file] of files.entries()) {
    const image = await decodeRasterImage(file);
    const offset = i * width * height;
    for (let k = 0; k < image.width * image.height; k++) {
      background[offset + Math.floor(k / image.width) * width + (k % image.width)] =
        (image.data[4 * k] + image.data[4 * k + 1] + image.data[4 * k + 2]) / 3;
    }
    for (const row of regions.get(file.name)) {
      row.plane = i + 1;
      row.label = lesions.get(row.lesion).label;
      Object.assign(
        row,
        measure(image, row, mode, threshold, (x, y) => {
          const index = offset + y * width + x;
          if (data[index]) throw new Error("Measurement circles count the same pixels twice.");
          data[index] = row.label;
        })
      );
    }
  }
  const changes = [];
  const metrics = [];
  for (const r of rows) {
    const l = lesions.get(r.lesion);
    if (!("baseline" in l)) {
      l.baseline = r.area;
      l.baselineVisit = r.visit;
    }
    const comparable = l.baseline !== null && r.area !== null;
    metrics.push([
      r.lesion,
      r.visit,
      r.area,
      r.count,
      [r.area === null && "uncalibrated", r.touches && "review edge"].filter(Boolean).join(", "),
      r.file,
      r.plane,
      r.label,
    ]);
    changes.push([
      r.lesion,
      r.visit,
      l.baselineVisit,
      l.baseline,
      r.area,
      comparable ? r.area - l.baseline : null,
      comparable && l.baseline ? 100 * (r.area / l.baseline - 1) : null,
    ]);
  }
  const byLesion = new Map();
  const uncalibrated = new Set(rows.filter((r) => r.area === null).map((r) => r.lesion));
  for (const row of rows) {
    const pixels = uncalibrated.has(row.lesion);
    if (!byLesion.has(row.lesion))
      byLesion.set(row.lesion, {
        title: "Lesion " + row.lesion + (pixels ? " · pixels per capture" : " · area (mm²)"),
        values: [],
        labels: [],
        kind: pixels ? "bar" : "line",
      });
    const plot = byLesion.get(row.lesion);
    plot.values.push(pixels ? row.count : row.area);
    plot.labels.push(row.visit);
  }
  return {
    tables: {
      metrics: {
        ...table(
          "Areas and pixel counts",
          ["lesion", "visit", "area_mm2", "pixels", "flag", "file", "plane", "label"],
          metrics
        ),
        plots: [...byLesion.values()],
      },
      changes: table(
        "Changes by lesion",
        ["lesion", "visit", "baseline_visit", "baseline_mm2", "area_mm2", "change_mm2", "change_pct"],
        changes
      ),
    },
    images: {
      masks: {
        title: "Lesion masks",
        extension: "tif",
        bytes: writeTiffStack({ width, height, data }),
        preview: { data, background, labels: true, dims: [width, height, files.length] },
      },
    },
    details: {
      visitOrder: orderedVisits,
      visitOrderMethod: orderMethod,
      baselineVisit: orderedVisits[0] ?? null,
    },
    note: [
      orderedVisits.length > 1
        ? "Baseline: " + orderedVisits[0] + " (" + (ORDER_LABELS[orderMethod] ?? orderMethod) + ")."
        : null,
      orderWarning,
      uncalibrated.size
        ? "Missing scale. Pixel counts depend on magnification and cannot establish physical change."
        : "Review the overlay for each photo. TIFF planes use filename order and top-left alignment.",
    ]
      .filter(Boolean)
      .join(" "),
  };
}
