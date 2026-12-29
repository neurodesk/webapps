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

export function countForegroundComponents(data, width, height) {
  const visited = new Uint8Array(data.length);
  const stack = new Int32Array(data.length);
  let components = 0;
  for (let i = 0; i < data.length; i++) {
    if (!data[i] || visited[i]) continue;
    components++;
    let top = 0;
    stack[top++] = i;
    visited[i] = 1;
    while (top > 0) {
      const idx = stack[--top];
      const x = idx % width;
      const y = (idx - x) / width;
      if (x > 0 && data[idx - 1] && !visited[idx - 1]) {
        visited[idx - 1] = 1;
        stack[top++] = idx - 1;
      }
      if (x + 1 < width && data[idx + 1] && !visited[idx + 1]) {
        visited[idx + 1] = 1;
        stack[top++] = idx + 1;
      }
      if (y > 0 && data[idx - width] && !visited[idx - width]) {
        visited[idx - width] = 1;
        stack[top++] = idx - width;
      }
      if (y + 1 < height && data[idx + width] && !visited[idx + width]) {
        visited[idx + width] = 1;
        stack[top++] = idx + width;
      }
    }
  }
  return components;
}

function validUtcMs(y, m, d, H = 0, M = 0, S = 0) {
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  if (H < 0 || H > 23 || M < 0 || M > 59 || S < 0 || S > 59) return null;
  const ts = Date.UTC(y, m - 1, d, H, M, S);
  const check = new Date(ts);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
    return null;
  }
  return ts;
}

function tryParseCalendarOrClock(parsed) {
  const widths = new Set(parsed.map((p) => p.raw.length));
  if (widths.size !== 1) return null;
  const len = parsed[0].raw.length;

  // 14-digit YYYYMMDDHHMMSS
  if (len === 14) {
    const secs = parsed.map((p) => {
      const s = p.raw;
      const ts = validUtcMs(
        Number(s.slice(0, 4)),
        Number(s.slice(4, 6)),
        Number(s.slice(6, 8)),
        Number(s.slice(8, 10)),
        Number(s.slice(10, 12)),
        Number(s.slice(12, 14))
      );
      return ts === null ? null : ts / 1000;
    });
    if (secs.every((v) => v !== null)) {
      return {
        values: secs,
        format: (v) => new Date(v * 1000).toISOString().replace(".000Z", "Z"),
        reading: "calendar-date",
        readingLabel: "calendar timestamps",
      };
    }
  }

  // 12-digit YYYYMMDDHHMM
  if (len === 12) {
    const mins = parsed.map((p) => {
      const s = p.raw;
      const ts = validUtcMs(
        Number(s.slice(0, 4)),
        Number(s.slice(4, 6)),
        Number(s.slice(6, 8)),
        Number(s.slice(8, 10)),
        Number(s.slice(10, 12))
      );
      return ts === null ? null : ts / 60000;
    });
    if (mins.every((v) => v !== null)) {
      return {
        values: mins,
        format: (v) => new Date(v * 60000).toISOString().slice(0, 16) + "Z",
        reading: "calendar-date",
        readingLabel: "calendar timestamps",
      };
    }
  }

  // 8-digit YYYYMMDD
  if (len === 8) {
    const days = parsed.map((p) => {
      const s = p.raw;
      const ts = validUtcMs(Number(s.slice(0, 4)), Number(s.slice(4, 6)), Number(s.slice(6, 8)));
      return ts === null ? null : ts / 86400000;
    });
    if (days.every((v) => v !== null)) {
      return {
        values: days,
        format: (v) => new Date(v * 86400000).toISOString().slice(0, 10),
        reading: "calendar-date",
        readingLabel: "calendar dates",
      };
    }
  }

  const rawDiffs = parsed.slice(1).map((p, i) => p.value - parsed[i].value);
  const rawUniformPositive = rawDiffs.every((d) => d > 0 && d === rawDiffs[0]);
  if (rawUniformPositive) return null;

  // 6-digit HHMMSS (only when valid clock times, raw integers are not evenly spaced, and rollover occurs)
  if (len === 6) {
    const times = parsed.map((p) => {
      const H = Number(p.raw.slice(0, 2));
      const M = Number(p.raw.slice(2, 4));
      const S = Number(p.raw.slice(4, 6));
      return H <= 23 && M <= 59 && S <= 59 ? H * 3600 + M * 60 + S : null;
    });
    if (times.every((v) => v !== null)) {
      let dayOffset = 0;
      let wrappedMidnight = false;
      const unwrapped = [times[0]];
      for (let i = 1; i < times.length; i++) {
        if (times[i] <= times[i - 1]) {
          dayOffset += 86400;
          wrappedMidnight = true;
        }
        unwrapped.push(times[i] + dayOffset);
      }
      const clockDiffs = unwrapped.slice(1).map((t, i) => t - unwrapped[i]);
      const validSteps = clockDiffs.every((d) => d > 0 && d <= 43200);
      const sawRollover = wrappedMidnight || clockDiffs.some((d, i) => rawDiffs[i] > d);
      const rawMin = Math.min(...rawDiffs);
      const clockMin = Math.min(...clockDiffs);
      const rawExact = rawMin > 0 && rawDiffs.every((d) => d % rawMin === 0);
      const clockExact = clockMin > 0 && clockDiffs.every((d) => d % clockMin === 0);
      const improvesRegularity =
        wrappedMidnight ||
        ((clockExact || !rawExact) && new Set(clockDiffs).size <= new Set(rawDiffs).size);
      if (validSteps && sawRollover && improvesRegularity) {
        const fmt = (sec) => {
          const H = String(Math.floor(sec / 3600) % 24).padStart(2, "0");
          const M = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
          const S = String(sec % 60).padStart(2, "0");
          return H + ":" + M + ":" + S;
        };
        return {
          values: unwrapped,
          format: fmt,
          reading: "clock-time",
          readingLabel: "clock times (HHMMSS)",
        };
      }
    }
  }

  // 4-digit HHMM (only when valid clock times, raw integers are not evenly spaced, and hour/midnight rollover occurs)
  if (len === 4) {
    const mins = parsed.map((p) => {
      const H = Number(p.raw.slice(0, 2));
      const M = Number(p.raw.slice(2, 4));
      return H <= 23 && M <= 59 ? H * 60 + M : null;
    });
    if (mins.every((v) => v !== null)) {
      let dayOffset = 0;
      let wrappedMidnight = false;
      const unwrapped = [mins[0]];
      for (let i = 1; i < mins.length; i++) {
        if (mins[i] <= mins[i - 1]) {
          dayOffset += 1440;
          wrappedMidnight = true;
        }
        unwrapped.push(mins[i] + dayOffset);
      }
      const clockDiffs = unwrapped.slice(1).map((t, i) => t - unwrapped[i]);
      const validSteps = clockDiffs.every((d) => d > 0 && d <= 720);
      const sawRollover = wrappedMidnight || clockDiffs.some((d, i) => rawDiffs[i] - d >= 40);
      const rawMin = Math.min(...rawDiffs);
      const clockMin = Math.min(...clockDiffs);
      const rawExact = rawMin > 0 && rawDiffs.every((d) => d % rawMin === 0);
      const clockExact = clockMin > 0 && clockDiffs.every((d) => d % clockMin === 0);
      const improvesRegularity =
        wrappedMidnight ||
        ((clockExact || !rawExact) && new Set(clockDiffs).size <= new Set(rawDiffs).size);
      if (validSteps && sawRollover && improvesRegularity) {
        const fmt = (m) =>
          String(Math.floor(m / 60) % 24).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
        return {
          values: unwrapped,
          format: fmt,
          reading: "clock-time",
          readingLabel: "clock times (HHMM)",
        };
      }
    }
  }
  return null;
}

function rotateMidnightClockOrder(files) {
  if (files.length < 3) return files;
  const parsed = files.map((file) => {
    const stem = file.name.replace(/\.[^.]+$/, "");
    const match = stem.match(/(\d+)(?!.*\d)/);
    return match ? { raw: match[1], value: Number(match[1]) } : null;
  });
  if (parsed.some((p) => !p)) return files;
  const len = parsed[0].raw.length;
  if ((len !== 4 && len !== 6) || parsed.some((p) => p.raw.length !== len)) return files;
  const rawDiffs = parsed.slice(1).map((p, i) => p.value - parsed[i].value);
  if (rawDiffs.every((d) => d > 0 && d === rawDiffs[0])) return files;

  const dayLength = len === 4 ? 1440 : 86400;
  const times = parsed.map((p) => {
    const H = Number(p.raw.slice(0, 2));
    const M = Number(p.raw.slice(2, 4));
    const S = len === 6 ? Number(p.raw.slice(4, 6)) : 0;
    return H <= 23 && M <= 59 && S <= 59 ? (len === 4 ? H * 60 + M : H * 3600 + M * 60 + S) : null;
  });
  if (times.some((t) => t === null)) return files;
  for (let i = 1; i < times.length; i++) {
    if (!(times[i] > times[i - 1])) return files;
  }
  const wrapGap = dayLength - times[times.length - 1] + times[0];
  let maxGap = wrapGap;
  let splitAfter = -1;
  let minOtherGap = Infinity;
  for (let i = 0; i + 1 < times.length; i++) {
    const gap = times[i + 1] - times[i];
    if (gap > maxGap) {
      maxGap = gap;
      splitAfter = i;
    }
  }
  if (splitAfter < 0 || maxGap <= dayLength / 2) return files;
  for (let i = 0; i + 1 < times.length; i++) {
    if (i !== splitAfter) minOtherGap = Math.min(minOtherGap, times[i + 1] - times[i]);
  }
  if (wrapGap > minOtherGap * 6) return files;
  return [...files.slice(splitAfter + 1), ...files.slice(0, splitAfter + 1)];
}

export function analyzeFrameNumbers(files) {
  const fallback = (reading = "file-order", readingLabel = "file order") => ({
    frameIndices: files.map((_, i) => i),
    dtSteps: files.map(() => 1),
    missingCount: 0,
    missingNumbers: [],
    warning: null,
    reading,
    readingLabel,
  });
  if (files.length < 2) return fallback();
  const parsed = files.map((file) => {
    const stem = file.name.replace(/\.[^.]+$/, "");
    const match = stem.match(/(\d+)(?!.*\d)/);
    return match ? { raw: match[1], value: Number(match[1]), width: match[1].length } : null;
  });
  if (parsed.some((p) => !p)) return fallback();

  const calendar = tryParseCalendarOrClock(parsed);
  const padWidth = Math.max(...parsed.map((p) => p.width));
  const nums = calendar ? calendar.values : parsed.map((p) => p.value);
  const formatVal = calendar ? calendar.format : (v) => String(v).padStart(padWidth, "0");
  const reading = calendar ? calendar.reading : "frame-numbers";
  const readingLabel = calendar ? calendar.readingLabel : "frame numbers";

  for (let i = 1; i < nums.length; i++) {
    if (!(nums[i] > nums[i - 1])) return fallback();
  }
  const diffs = nums.slice(1).map((n, i) => n - nums[i]);
  const baseStep = Math.min(...diffs);
  if (diffs.every((d) => d === baseStep)) {
    return fallback(reading, readingLabel);
  }
  const exactMultiples = diffs.every((d) => d % baseStep === 0);
  const dtSteps = [1, ...diffs.map((d) => d / baseStep)];
  if (exactMultiples) {
    let missingCount = 0;
    const sampleMissing = [];
    for (let i = 1; i < nums.length; i++) {
      const gapSlots = Math.round((nums[i] - nums[i - 1]) / baseStep) - 1;
      if (gapSlots <= 0) continue;
      missingCount += gapSlots;
      for (let k = 1; k <= gapSlots && sampleMissing.length < 6; k++) {
        sampleMissing.push(formatVal(nums[i - 1] + k * baseStep));
      }
    }
    const frameIndices = nums.map((n) => (n - nums[0]) / baseStep);
    const preview =
      missingCount > sampleMissing.length
        ? sampleMissing.join(", ") + " … (" + missingCount + " total)"
        : sampleMissing.join(", ");
    const warning =
      "Warning: Missing frame number" +
      (missingCount === 1 ? " " : "s ") +
      preview +
      "; speeds across gaps use the elapsed frame interval.";
    return { frameIndices, dtSteps, missingCount, missingNumbers: sampleMissing, warning, reading, readingLabel };
  }
  const frameIndices = nums.map((n) => n - nums[0]);
  return {
    frameIndices,
    dtSteps,
    missingCount: 0,
    missingNumbers: [],
    warning: "Warning: Irregular frame numbering; speeds scale by filename number differences.",
    reading,
    readingLabel,
  };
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

function checkStackAxes(metadata, pages) {
  if (!metadata) return null;
  const sizeC = metadata.sizeC ?? 1;
  const sizeZ = metadata.sizeZ ?? 1;
  const sizeT = metadata.sizeT ?? 1;
  if (sizeC > 1) {
    throw new Error(
      "This TIFF stack declares " +
        sizeC +
        " channels" +
        (sizeT > 1 ? " and " + sizeT + " frames" : "") +
        (sizeZ > 1 ? " and " + sizeZ + " slices" : "") +
        ". Split to a single-channel 2D+T label stack before tracking."
    );
  }
  if (sizeZ > 1 && sizeT > 1) {
    throw new Error(
      "This TIFF stack declares " +
        sizeZ +
        " Z-slices and " +
        sizeT +
        " frames (4D). Project or select one Z-slice before tracking."
    );
  }
  if (sizeZ > 1) {
    return (
      "Warning: TIFF metadata marks slices=" +
      sizeZ +
      " rather than time frames; all " +
      pages +
      " pages read as time."
    );
  }
  return null;
}

async function loadFramePlanes(frames) {
  if (frames.length === 1) {
    const file = frames[0];
    const image = await readTiffStack(await file.arrayBuffer(), { maxBytes: 128 * 1024 * 1024 });
    if (image.pages < 2) {
      throw new Error("Choose a multi-page label TIFF stack (at least 2 frames) or at least 2 single-frame TIFF files.");
    }
    const stackWarning = checkStackAxes(image.metadata, image.pages);
    const { width, height, pages, data } = image;
    if (width * height * pages > 100000000) throw new Error("Choose fewer or smaller frames.");
    const planeSize = width * height;
    const planes = [];
    for (let i = 0; i < pages; i++) {
      planes.push({
        data: data.subarray(i * planeSize, (i + 1) * planeSize),
        fileName: file.name,
        frameIndex: i,
        dtSteps: 1,
      });
    }
    return {
      width,
      height,
      planes,
      missingCount: 0,
      missingNumbers: [],
      gapWarning: null,
      stackWarning,
      reading: "tiff-stack",
      readingLabel: "multi-page TIFF stack",
    };
  }
  const sorted = rotateMidnightClockOrder(ordered(frames));
  const { frameIndices, dtSteps, missingCount, missingNumbers, warning: gapWarning, reading, readingLabel } =
    analyzeFrameNumbers(sorted);
  let width;
  let height;
  const planes = [];
  for (const [i, file] of sorted.entries()) {
    const image = await readTiffStack(await file.arrayBuffer(), { maxBytes: 128 * 1024 * 1024 });
    if (!i) {
      width = image.width;
      height = image.height;
      if (width * height * sorted.length > 100000000) throw new Error("Choose fewer or smaller frames.");
    }
    if (image.width !== width || image.height !== height || image.pages !== 1) {
      throw new Error("Use one same-sized 2D label TIFF per frame.");
    }
    planes.push({
      data: image.data,
      fileName: file.name,
      frameIndex: frameIndices[i],
      dtSteps: dtSteps[i],
    });
  }
  return { width, height, planes, missingCount, missingNumbers, gapWarning, stackWarning: null, reading, readingLabel };
}

export async function analyze({ frames }, { distance, radius, units, pixel, interval }) {
  const calibrated = units === "calibrated";
  if (!calibrated) {
    pixel = 1;
    interval = 1;
  }
  const {
    width,
    height,
    planes,
    missingCount,
    missingNumbers,
    gapWarning,
    stackWarning,
    reading,
    readingLabel,
  } = await loadFramePlanes(frames);
  const rows = [];
  const neighbours = [];
  const tracks = new Uint16Array(width * height * planes.length);
  let previous = [];
  let last = 0;
  const counts = [];
  const frameLabels = [];
  const allLabels = new Set();
  let maxLabelsPerFrame = 0;
  let nonEmptyFrames = 0;
  let maxComponents = 0;
  for (const [planeIndex, plane] of planes.entries()) {
    const { data, fileName, frameIndex, dtSteps } = plane;
    const map = centroids(data, width);
    const current = [...map.values()];
    if (current.length) {
      nonEmptyFrames++;
      maxLabelsPerFrame = Math.max(maxLabelsPerFrame, current.length);
      for (const c of current) allLabels.add(c.id);
      if (current.length === 1 && allLabels.size === 1 && maxComponents <= 1) {
        maxComponents = Math.max(maxComponents, countForegroundComponents(data, width, height));
      }
    }
    if (rows.length + current.length > 200000) throw new Error("Choose fewer cells or frames.");
    link(previous, current, distance, () => ++last);
    if (last > 65535) throw new Error("More than 65,535 tracks. Choose a shorter sequence.");
    const find = nearby(current, radius);
    for (const c of current) {
      const around = find(c);
      rows.push([
        frameIndex,
        fileName,
        c.id,
        c.track,
        c.parent,
        Number(c.ambiguous),
        c.x,
        c.y,
        c.area * pixel ** 2,
        c.step == null ? null : (c.step * pixel) / (dtSteps * interval),
        c.path * pixel,
        around.length,
      ]);
      for (const { other, d } of around) {
        if (c.track < other.track) neighbours.push([frameIndex, c.track, other.track, d * pixel]);
        if (neighbours.length > 500000) throw new Error("Too many pairs. Reduce the neighbour radius.");
      }
    }
    for (let i = 0; i < data.length; i++) {
      if (data[i]) tracks[planeIndex * width * height + i] = map.get(data[i]).track;
    }
    counts.push(current.length);
    frameLabels.push(frameIndex);
    previous = current;
  }
  if (!rows.length) throw new Error("No labelled cells.");
  let binaryMaskWarning = null;
  if (nonEmptyFrames > 0 && maxLabelsPerFrame === 1 && allLabels.size === 1) {
    const [onlyLabel] = allLabels;
    if (maxComponents > 1 || onlyLabel === 255 || onlyLabel === 65535) {
      const regionHint = maxComponents > 1 ? " (at least " + maxComponents + " separate regions)" : "";
      binaryMaskWarning =
        "Warning: Every frame holds only label " +
        onlyLabel +
        regionHint +
        ", so the files look like binary masks rather than instance-labelled cells.";
    }
  }
  const description = [
    "ImageJ=1.54",
    "images=" + planes.length,
    "frames=" + planes.length,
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
  const readingNote = "Frame order read as " + readingLabel + ".";
  const notes = [
    stackWarning,
    gapWarning,
    binaryMaskWarning,
    readingNote,
    "Review ambiguous links and candidate parents. Gaps start new tracks.",
  ].filter(Boolean);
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
        preview: { data: tracks, dims: [width, height, planes.length], labels: true },
      },
    },
    plot: { title: "Cells per frame", values: counts, labels: frameLabels, kind: "line" },
    details: {
      frameCount: planes.length,
      frameNumberReading: reading,
      missingFrameCount: missingCount,
      missingFrameNumbers: missingNumbers,
      binaryMaskSuspected: Boolean(binaryMaskWarning),
    },
    note: notes.join(" "),
  };
}
