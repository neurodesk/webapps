// Discover files by relative path. Only matched microscopy JSON files are opened.
const unitScale = new Map([
  ["mm", 1000], ["millimeter", 1000], ["millimetre", 1000], ["nm", 0.001],
  ...["um", "µm", "μm", "micron", "microns", "micrometer", "micrometre"].map(unit => [unit, 1]),
]);
const rawSuffix = /^(.*)_BF\.(tiff?|png|json)$/i;
const cleanSuffix = /^(.*)_(desc-clean_BF\.tif|desc-clean_BF\.json|desc-cleanrgb_BF\.tif|desc-tissue_mask\.tif)$/i;
const cleanRoles = {
  "desc-clean_bf.tif": "image", "desc-clean_bf.json": "sidecar",
  "desc-cleanrgb_bf.tif": "rgb", "desc-tissue_mask.tif": "mask",
};

function unique(files, label, issues, required = true) {
  if (files?.length === 1) return files[0];
  if (files?.length) issues.push(`Ambiguous ${label} (${files.length} matches).`);
  else if (required) issues.push(`Missing ${label}.`);
  return null;
}

function bucket(map, key, initial) {
  if (!map.has(key)) map.set(key, initial);
  return map.get(key);
}

async function sidecarJson(file, issues) {
  if (!file) return null;
  try {
    if (file.size > 2 ** 20) throw new Error("sidecar exceeds 1 MiB");
    const json = JSON.parse(await file.text());
    if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("expected a JSON object");
    return json;
  } catch (error) {
    issues.push(`Invalid sidecar ${file.name}: ${error.message}`);
    return null;
  }
}

function pixelSize(meta, raw, issues) {
  const scale = unitScale.get(String(meta.PixelSizeUnits ?? "").trim().toLowerCase());
  if (!scale) {
    issues.push("Missing or unsupported PixelSizeUnits.");
    return null;
  }
  const pixels = meta.PixelSize;
  if (!Array.isArray(pixels) || pixels.length < 2 || !pixels.slice(0, 2).every(v => Number.isFinite(v) && v > 0)) {
    issues.push("PixelSize needs two positive numbers.");
    return null;
  }
  if (raw && Math.abs(pixels[0] - pixels[1]) > 1e-9) {
    issues.push("Raw cleanslide sections need square pixels.");
    return null;
  }
  const xy = [pixels[0] * scale, (raw ? pixels[0] : pixels[1]) * scale];
  if (!xy.every(v => Number.isFinite(v) && v > 0)) {
    issues.push("PixelSize is outside the supported range.");
    return null;
  }
  return xy;
}

function mounting(meta, issues) {
  const orientation = meta?.SectionOrientation;
  const rotation = meta?.SectionRotation;
  const flip = meta?.SectionFlip;
  const parsed = {
    orientation: ["axial", "coronal", "sagittal"].includes(orientation) ? orientation : null,
    rotation: Number.isFinite(rotation) ? rotation : null,
    flip: typeof flip === "string" && /^[xyz]*$/i.test(flip.trim())
      ? ["x", "y"].filter(axis => flip.toLowerCase().includes(axis)).join("") : null,
  };
  for (const [field, value] of Object.entries(parsed)) {
    if (value === null) issues.push(`Missing or invalid section ${field}.`);
  }
  return parsed;
}

async function variant(group) {
  const { raw, files } = group;
  const issues = [];
  const image = unique(files.image, raw ? "raw slide" : "cleaned slide", issues);
  const sidecar = unique(files.sidecar, raw ? "raw sidecar" : "cleaned sidecar", issues);
  const json = await sidecarJson(sidecar, issues);
  const mask = raw ? null : unique(files.mask, "tissue mask", issues);
  const rgb = raw ? null : unique(files.rgb, "cleaned RGB slide", issues, false);
  const pixelSizeUm = json ? pixelSize(json, raw, issues) : null;
  let threshold = "240";
  if (raw && json && "BackgroundThreshold" in json) {
    const value = json.BackgroundThreshold;
    if (value === "auto" || (Number.isInteger(value) && value >= 0 && value <= 255)) threshold = String(value);
    else {
      issues.push("BackgroundThreshold must be an integer from 0 to 255 or auto.");
      threshold = null;
    }
  }
  if (!raw && json?.Measurements) {
    for (const [field, minimum] of [["crop_origin_xy", 0], ["source_shape_hw", 1]]) {
      const pair = json.Measurements[field];
      if (pair != null && !(Array.isArray(pair) && pair.length === 2 && pair.every(v => Number.isSafeInteger(v) && v >= minimum))) {
        issues.push(`Invalid Measurements.${field}.`);
        delete json.Measurements[field];
      }
    }
  }
  return { image, mask, rgb, sidecar, json, pixelSizeUm, threshold, issues };
}

/** Return a stable list of subjects and sections. Ambiguous roles have no selected file. */
export async function discoverBids(files, { signal } = {}) {
  signal?.throwIfAborted();
  const entries = Array.from(files, file => ({
    file, parts: (file.webkitRelativePath || file._webkitRelativePath || file.name).split("/").filter(Boolean),
  }));
  const root = entries[0]?.parts[0];
  const wrapped = root && entries.every(({ parts }) => parts.length > 1 && parts[0] === root)
    && entries.some(({ parts }) => /^(?:sub-[a-zA-Z0-9]+|derivatives)$/.test(parts[1]));
  const anatomy = new Map();
  const groups = new Map();
  for (const { file, parts } of entries) {
    const path = parts.slice(wrapped ? 1 : 0).join("/");
    const match = /^(?:derivatives\/(brainmask|cleanslide)\/)?(sub-[A-Za-z0-9]+)\/(?:(ses-[A-Za-z0-9]+)\/)?(anat|micr)\/([^/]+)$/.exec(path);
    if (!match) continue;
    const [, derivative, subject, directorySession = "", type, name] = match;
    if (type === "anat") {
      const prefix = [subject, directorySession].filter(Boolean).join("_");
      const suffix = derivative === "brainmask" ? "desc-brain_mask" : "T1w";
      if (derivative === "cleanslide" || name.replace(/\.nii(?:\.gz)?$/i, "") !== `${prefix}_${suffix}`
          || !/\.nii(?:\.gz)?$/i.test(name)) continue;
      bucket(anatomy, [subject, directorySession, suffix].join("/"), []).push(file);
      continue;
    }
    const raw = !derivative;
    if (!raw && derivative !== "cleanslide") continue;
    const found = (raw ? rawSuffix : cleanSuffix).exec(name);
    if (!found) continue;
    const [, base, ending] = found;
    const entities = Object.fromEntries([...base.matchAll(/(?:^|_)([a-z]+)-([a-zA-Z0-9]+)(?=_|$)/g)].map(m => m.slice(1, 3)));
    if (subject !== `sub-${entities.sub}` || !entities.sample) continue;
    const session = entities.ses ? `ses-${entities.ses}` : directorySession;
    if (directorySession && session !== directorySession) continue;
    const group = bucket(groups, path.slice(0, -name.length) + base, {
      raw, base, subject, session, sample: entities.sample, stain: entities.stain, files: {},
    });
    const suffix = ending.toLowerCase();
    const role = raw ? (suffix === "json" ? "sidecar" : "image") : cleanRoles[suffix];
    (group.files[role] ??= []).push(file);
  }

  const sections = new Map();
  for (const group of groups.values()) {
    const data = await variant(group);
    signal?.throwIfAborted();
    const { subject, session, sample } = group;
    const staining = data.json?.SampleStaining;
    const stain = group.stain || (typeof staining === "string" ? staining.replace(/[^A-Za-z0-9]/g, "") : "");
    const id = [subject, session, `sample-${sample}`, stain && `stain-${stain}`].filter(Boolean).join("_");
    const section = bucket(sections, id, { id, subject, session, sample, stain, raw: [], cleaned: [], issues: [] });
    section[group.raw ? "raw" : "cleaned"].push(data);
  }
  const subjects = new Map();
  for (const section of [...sections.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    const { subject, session, issues } = section;
    for (const mode of ["raw", "cleaned"]) {
      section[mode] = unique(section[mode], mode + " section", issues, false);
      if (section[mode]) issues.push(...section[mode].issues);
    }
    const { raw, cleaned } = section;
    function anat(suffix, label) {
      const scoped = anatomy.get([subject, session, suffix].join("/"));
      return unique(scoped ?? anatomy.get([subject, "", suffix].join("/")), label, issues);
    }
    section.mri = anat("T1w", "T1w MRI");
    section.brainMask = anat("desc-brain_mask", "brain mask");
    section.hasBrainMask = Boolean(section.brainMask);
    section.hasCleanRgb = Boolean(cleaned?.rgb);
    section.hasCleaned = Boolean(cleaned?.image && cleaned.mask && cleaned.json);
    section.hasRaw = Boolean(raw?.image && raw.json);
    section.defaultMode = section.hasCleaned ? "cleaned" : "raw";
    // cleanslide writes calibration and crop in its derivative. Mounting lives in the raw sidecar.
    section.mounting = mounting(raw?.json ?? cleaned?.json, issues);
    bucket(subjects, subject, { id: subject, sections: [] }).sections.push(section);
  }
  return { name: wrapped ? root : ".", subjects: [...subjects.values()] };
}
