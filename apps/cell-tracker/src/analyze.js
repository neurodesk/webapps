import { readTiffStack, writeTiffStack } from "@neurodesk/webapp-components/file-io/tiff";
import { ordered, table } from "@neurodesk/analysis-workspace/tables";

export function centroids(data, width) {
  const map = new Map();
  for (let i = 0; i < data.length; i++) {
    const id = data[i];
    if (id === 0) continue;
    if (!Number.isSafeInteger(id) || id < 0) throw new Error("Expected non-negative integer cell labels.");
    if (!map.has(id)) map.set(id, { id, x: 0, y: 0, area: 0 });
    const cell = map.get(id);
    cell.x += i % width;
    cell.y += Math.floor(i / width);
    cell.area++;
  }
  for (const cell of map.values()) {
    cell.x /= cell.area;
    cell.y /= cell.area;
  }
  return map;
}

// Index centroids in bins as wide as the query radius.
function nearby(cells, radius) {
  const grid = new Map();
  for (const c of cells) {
    const k = Math.floor(c.x / radius) + "," + Math.floor(c.y / radius);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(c);
  }
  return (c) => {
    const list = [];
    const x = Math.floor(c.x / radius);
    const y = Math.floor(c.y / radius);
    for (let j = y - 1; j <= y + 1; j++)
      for (let i = x - 1; i <= x + 1; i++) {
        for (const other of grid.get(i + "," + j) ?? []) {
          const d = Math.hypot(c.x - other.x, c.y - other.y);
          if (other !== c && d <= radius) list.push({ other, d });
        }
      }
    return list.sort((a, b) => a.d - b.d || a.other.id - b.other.id);
  };
}

export function link(previous, current, distance, newId) {
  const find = nearby(previous, distance);
  const claims = new Map();
  for (const c of current) {
    const options = find(c);
    c.ambiguous = options.length > 1;
    if (!options.length) continue;
    const { other, d } = options[0];
    if (!claims.has(other)) claims.set(other, []);
    claims.get(other).push({ c, d });
  }
  for (const [parent, matches] of claims) {
    const ratio = matches.reduce((n, m) => n + m.c.area, 0) / parent.area;
    if (
      matches.length === 2 &&
      ratio >= 0.65 &&
      ratio <= 1.35 &&
      matches.every((m) => m.c.area < parent.area * 0.85)
    ) {
      for (const { c } of matches) c.parent = parent.track;
    } else {
      matches.sort((a, b) => a.d - b.d || a.c.id - b.c.id);
      if (matches.length > 1) for (const { c } of matches) c.ambiguous = true;
      const { c, d } = matches[0];
      c.track = parent.track;
      c.step = d;
      c.path = parent.path + d;
    }
  }
  for (const c of current) {
    if (!c.track) {
      c.track = newId();
      c.path = 0;
    }
  }
}

export async function analyze({ frames }, { distance, radius, units, pixel, interval }) {
  const calibrated = units === "calibrated";
  if (!calibrated) {
    pixel = 1;
    interval = 1;
  }
  const rows = [];
  const neighbours = [];
  let width, height, tracks;
  let previous = [];
  let last = 0;
  const counts = [];
  for (const [frame, file] of ordered(frames).entries()) {
    const image = await readTiffStack(await file.arrayBuffer(), { maxBytes: 128 * 1024 * 1024 });
    if (!frame) {
      width = image.width;
      height = image.height;
      if (width * height * frames.length > 100000000) throw new Error("Choose fewer or smaller frames.");
      tracks = new Uint16Array(width * height * frames.length);
    }
    if (image.width !== width || image.height !== height || image.pages !== 1)
      throw new Error("Use one same-sized 2D label TIFF per frame.");
    const map = centroids(image.data, width);
    const current = [...map.values()];
    if (rows.length + current.length > 200000) throw new Error("Choose fewer cells or frames.");
    link(previous, current, distance, () => ++last);
    if (last > 65535) throw new Error("More than 65,535 tracks. Choose a shorter sequence.");
    const find = nearby(current, radius);
    for (const c of current) {
      const around = find(c);
      rows.push([
        frame,
        file.name,
        c.id,
        c.track,
        c.parent,
        Number(c.ambiguous),
        c.x,
        c.y,
        c.area * pixel ** 2,
        c.step == null ? null : (c.step * pixel) / interval,
        c.path * pixel,
        around.length,
      ]);
      for (const { other, d } of around) {
        if (c.track < other.track) neighbours.push([frame, c.track, other.track, d * pixel]);
        if (neighbours.length > 500000) throw new Error("Too many pairs. Reduce the neighbour radius.");
      }
    }
    for (let i = 0; i < image.data.length; i++)
      if (image.data[i]) tracks[frame * width * height + i] = map.get(image.data[i]).track;
    counts.push(current.length);
    previous = current;
  }
  if (!rows.length) throw new Error("No labelled cells.");
  const description = [
    "ImageJ=1.54",
    "images=" + frames.length,
    "frames=" + frames.length,
    "hyperstack=true",
    ...(calibrated ? ["unit=um", "finterval=" + interval] : ["unit=pixel", "tunit=frame"]),
    "",
  ].join("\n");
  const bytes = writeTiffStack({
    width,
    height,
    data: tracks,
    description,
    pixelSize: calibrated ? { x: pixel, y: pixel } : undefined,
  });
  return {
    tables: {
      metrics: table(
        "Cell trajectories",
        [
          "frame",
          "file",
          "label",
          "track",
          "candidate_parent",
          "ambiguous",
          "x_px",
          "y_px",
          calibrated ? "area_um2" : "area_px2",
          calibrated ? "speed_um_s" : "speed_px_frame",
          calibrated ? "path_um" : "path_px",
          "neighbours",
        ],
        rows
      ),
      neighbours: table(
        "Neighbour pairs",
        ["frame", "track_a", "track_b", calibrated ? "distance_um" : "distance_px"],
        neighbours
      ),
    },
    images: {
      tracks: {
        title: "Track IDs",
        bytes,
        extension: "tif",
        preview: { data: tracks, dims: [width, height, frames.length], labels: true },
      },
    },
    plot: { title: "Cells per frame", values: counts, labels: counts.map((_, i) => i), kind: "line" },
    note: "Review ambiguous links and candidate parents. Gaps start new tracks.",
  };
}
