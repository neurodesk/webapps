// Loads saved SamSrf results from a downloaded `_maps.zip` archive or loose files
// (`_lossless.bin`, `_provenance.json`, `_model.json`, and/or scalar GIfTI / NIfTI maps) into
// the unified result structure used by both the viewer and the inspector.
// Pure (no DOM) so it can be unit-tested under Node.
import { unzipSync } from "fflate";
import { splitMaps } from "@neurodesk/samsrf/bilateral";
import {
  decompressNifti,
  exportConvention,
  exportResultGiis,
  exportResultNiis,
  isNiftiName,
  parseNiftiHeader,
  polarAndEccentricity,
  readGifti,
  readLossless,
  readNiftiScalar,
  sameNiftiGrid,
  validateVolumeDescriptor,
  volumeDescriptor,
} from "./engine.js";
import { hemisphereOf, mapKind, thresholdRowName } from "./display.js";

const OUTPUT_SUFFIXES = [
  "pol", "ecc", "nr^2", "nr²", "nr2", "r^2", "r²", "r2", "x0", "y0", "sigma", "fwhm", "beta", "baseline",
  "noise_ceiling", "noise ceiling", "centre", "surround", "suppression", "vx", "exponent",
  "rlat", "ulat", "rdisp", "udisp", "amprat", "sigma1", "sigma2", "theta", "kappa", "mu", "delta", "normconst",
];

const SUFFIX_TO_ROW = Object.freeze({
  pol: "Polar",
  ecc: "Eccentricity",
  "r^2": "R^2",
  "r²": "R^2",
  r2: "R^2",
  "nr^2": "nR^2",
  "nr²": "nR^2",
  nr2: "nR^2",
  x0: "x0",
  y0: "y0",
  sigma: "Sigma",
  fwhm: "Fwhm",
  beta: "Beta",
  baseline: "Baseline",
  noise_ceiling: "Noise Ceiling",
  "noise ceiling": "Noise Ceiling",
  centre: "Centre",
  surround: "Surround",
  suppression: "Suppression",
  vx: "Vx",
  exponent: "Exponent",
  rlat: "RLat",
  ulat: "ULat",
  rdisp: "RDisp",
  udisp: "UDisp",
  amprat: "AmpRat",
  sigma1: "Sigma1",
  sigma2: "Sigma2",
  theta: "Theta",
  kappa: "Kappa",
  mu: "Mu",
  delta: "Delta",
  normconst: "NormConst",
});

function stripMapExtension(base) {
  const lower = base.toLowerCase();
  if (lower.endsWith(".gii")) return base.slice(0, -4);
  if (lower.endsWith(".nii.gz")) return base.slice(0, -7);
  if (lower.endsWith(".nii")) return base.slice(0, -4);
  return null;
}

/** Whether a filename looks like a SamSrf exported scalar map (.gii, .nii, .nii.gz) rather than a functional run. */
export function isOutputMapName(name) {
  const base = name.split(/[\\/]/).pop();
  const stem = stripMapExtension(base)?.toLowerCase();
  if (!stem) return false;
  if (/(?:^|[._-])run\d*[._-]/i.test(base) || /(?:^|[._-])bold[._-]/i.test(base)) return false;
  return OUTPUT_SUFFIXES.some((suffix) => stem.endsWith(`_${suffix}`));
}

/** Legacy alias for GIfTI-only callers and tests. */
export function isOutputGiftiName(name) {
  const base = name.split(/[\\/]/).pop().toLowerCase();
  return base.endsWith(".gii") && isOutputMapName(base);
}

export function resultPrefixOf(name) {
  const base = name.split(/[\\/]/).pop();
  for (const tail of ["_lossless.bin", "_provenance.json", "_model.json"]) {
    if (base.endsWith(tail)) return base.slice(0, -tail.length);
  }
  const stem = stripMapExtension(base);
  if (stem) {
    const lower = stem.toLowerCase();
    for (const suffix of OUTPUT_SUFFIXES) {
      if (lower.endsWith(`_${suffix}`)) return stem.slice(0, -(suffix.length + 1));
    }
  }
  return null;
}

function suffixRowOf(name) {
  const base = name.split(/[\\/]/).pop();
  const stem = stripMapExtension(base)?.toLowerCase();
  if (!stem) return null;
  for (const suffix of OUTPUT_SUFFIXES) {
    if (stem.endsWith(`_${suffix}`)) return SUFFIX_TO_ROW[suffix] ?? suffix;
  }
  return null;
}

function bilateralStemOfPrefix(prefix) {
  const match = /^(lh|rh|bi)([._-])(.+)$/i.exec(prefix);
  if (!match) return null;
  return { side: match[1].toLowerCase(), sep: match[2], stem: match[3] };
}

function bilateralPrefixStem(prefixes) {
  const parts = [...prefixes].map(bilateralStemOfPrefix);
  if (parts.some((part) => !part)) return null;
  const stems = new Set(parts.map((part) => part.stem.toLowerCase()));
  if (stems.size !== 1) return null;
  const sides = new Set(parts.map((part) => part.side));
  if (sides.has("lh") && sides.has("rh")) return parts[0].stem;
  if (sides.has("bi") && (sides.has("lh") || sides.has("rh"))) return parts[0].stem;
  return null;
}

function validNvertLh(value, totalVertices = null) {
  if (!Number.isInteger(value) || value <= 0) return null;
  if (totalVertices !== null && value >= totalVertices) return null;
  return value;
}

function stripBilateralRowPrefix(fileName, sharedStem) {
  const base = stripMapExtension(fileName.split(/[\\/]/).pop()) ?? fileName.replace(/\.gii$/i, "");
  const withoutSide = base.replace(/^(?:lh|rh|bi)[._-]/i, "");
  if (sharedStem) {
    const normStem = sharedStem.replaceAll(" ", "_").toLowerCase();
    const normWithout = withoutSide.replaceAll(" ", "_").toLowerCase();
    if (normWithout.startsWith(`${normStem}_`) && withoutSide.length > sharedStem.length + 1) {
      return withoutSide.slice(sharedStem.length + 1);
    }
  }
  return withoutSide;
}

async function sha256Hex(bytes) {
  if (!globalThis.crypto?.subtle) return null;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function inferAnalysis(model, rowNames, merged, outName) {
  if (model && ("SeedRoi" in model || "Template" in model)) return "cf";
  if (rowNames.includes("Vx") || rowNames.includes("Centre")) return "cf";
  if (model && "SeedPar_Function" in model) return "rc";
  if (merged?.raw?.values?.length) return "rc";
  if (/_rcp$/i.test(outName ?? "")) return "rc";
  if (model && "Prf_Function" in model) return "prf";
  if (rowNames.includes("Fwhm") && !rowNames.includes("Sigma")) return "rc";
  if (rowNames.includes("Sigma") || rowNames.includes("Baseline") || rowNames.includes("nR^2")) return "prf";
  return "prf";
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function derivePolarByName(maps, vertices, convention) {
  const x0 = maps.get("x0");
  const y0 = maps.get("y0");
  if (!x0 || !y0) return null;
  const r2 = maps.get("R^2");
  const packed = new Float64Array(vertices * 3);
  if (r2) {
    packed.set(r2, 0);
  } else {
    for (let i = 0; i < vertices; i += 1) {
      packed[i] = Number.isFinite(x0[i]) && Number.isFinite(y0[i]) && (x0[i] !== 0 || y0[i] !== 0) ? 1 : 0;
    }
  }
  packed.set(x0, vertices);
  packed.set(y0, vertices * 2);
  return polarAndEccentricity({ values: ["R^2", "x0", "y0"], vertices, data: packed }, convention);
}

function isScalarGiftiArray(array) {
  const dims = array.dims ?? [];
  if (array.intent && /TIME_SERIES/i.test(String(array.intent))) return false;
  if (dims.length === 1) return true;
  if (dims.length === 2 && (dims[1] === 1 || dims[0] === 1)) return true;
  return dims.length === 0;
}

/**
 * Parses saved SamSrf outputs from named byte entries (`{ name, bytes }[]`), accepting a `.zip`
 * archive or loose `_lossless.bin`, `_provenance.json`, `_model.json`, and scalar `.gii` / `.nii` maps.
 */
export async function loadSavedResultEntries(entries) {
  if (!entries?.length) throw new Error("Choose a SamSrf results archive (.zip) or output files.");
  const expanded = [];
  const seenNames = new Set();
  const pushEntry = (name, bytes, source) => {
    const lower = name.toLowerCase();
    if (seenNames.has(lower)) {
      throw new Error(`Duplicate result file ${name}${source ? ` in ${source}` : ""}.`);
    }
    seenNames.add(lower);
    expanded.push({ name, bytes });
  };
  for (const entry of entries) {
    const base = entry.name.split(/[\\/]/).pop();
    if (/\.zip$/i.test(base)) {
      let archive;
      try {
        archive = unzipSync(entry.bytes);
      } catch (error) {
        throw new Error(`${base}: not a valid ZIP archive (${error.message}).`, { cause: error });
      }
      for (const [inner, bytes] of Object.entries(archive)) {
        if (!inner.endsWith("/")) pushEntry(inner.split(/[\\/]/).pop(), bytes, base);
      }
    } else {
      pushEntry(base, entry.bytes, null);
    }
  }
  if (!expanded.length) throw new Error("The results archive is empty.");

  let losslessEntry = null;
  let provenanceEntry = null;
  let modelEntry = null;
  const giiEntries = [];
  const niiEntries = [];
  for (const entry of expanded) {
    if (entry.name.endsWith("_lossless.bin")) {
      if (losslessEntry) throw new Error(`Choose one lossless file: ${losslessEntry.name} and ${entry.name} conflict.`);
      losslessEntry = entry;
    } else if (entry.name.endsWith("_provenance.json")) {
      if (provenanceEntry) throw new Error(`Choose one provenance file: ${provenanceEntry.name} and ${entry.name} conflict.`);
      provenanceEntry = entry;
    } else if (entry.name.endsWith(".json")) {
      if (modelEntry) throw new Error(`Choose one model JSON: ${modelEntry.name} and ${entry.name} conflict.`);
      modelEntry = entry;
    } else if (entry.name.toLowerCase().endsWith(".gii")) {
      giiEntries.push(entry);
    } else if (isNiftiName(entry.name)) {
      niiEntries.push(entry);
    }
  }

  if (giiEntries.length && niiEntries.length) {
    throw new Error("Results cannot mix surface GIfTI maps with volumetric NIfTI maps.");
  }
  if (!losslessEntry && !giiEntries.length && !niiEntries.length) {
    throw new Error("No SamSrf lossless file, GIfTI maps or NIfTI maps were found in the selected results.");
  }
  if (!losslessEntry && !provenanceEntry && niiEntries.length && !niiEntries.some((entry) => isOutputMapName(entry.name))) {
    throw new Error("No SamSrf NIfTI result maps found (expected a .zip, _lossless.bin, _provenance.json, or SamSrf *_r^2 / *_pol / *_x0 maps).");
  }

  let provenance = null;
  if (provenanceEntry) {
    try {
      provenance = JSON.parse(new TextDecoder().decode(provenanceEntry.bytes));
    } catch (error) {
      throw new Error(`${provenanceEntry.name}: not valid JSON (${error.message}).`, { cause: error });
    }
    if (!provenance || typeof provenance !== "object" || Array.isArray(provenance)) {
      throw new Error(`${provenanceEntry.name}: provenance must be a JSON object.`);
    }
  }

  const mapEntries = niiEntries.length ? niiEntries : giiEntries;
  const provenanceFileSet = new Set(Object.values(provenance?.mapFiles ?? {}));
  const prefixes = new Set(
    [losslessEntry, provenanceEntry, modelEntry, ...mapEntries]
      .filter(Boolean)
      .filter((entry) => !provenanceFileSet.has(entry.name))
      .map((entry) => resultPrefixOf(entry.name))
      .filter(Boolean),
  );
  if (provenance?.prefix) prefixes.add(provenance.prefix);
  const normalizedPrefixes = new Set([...prefixes].map((p) => p.replaceAll(" ", "_")));
  const losslessSide = losslessEntry ? hemisphereOf(losslessEntry.name) : null;
  const allowBilateralPrefixes = !losslessEntry || losslessSide === "bi" || provenance?.options?.hemisphere === "bi";
  const bilateralStem = normalizedPrefixes.size > 1 && allowBilateralPrefixes ? bilateralPrefixStem(normalizedPrefixes) : null;
  if (normalizedPrefixes.size > 1 && !bilateralStem) {
    throw new Error(`Results mix multiple prefixes: ${[...prefixes].join(", ")}.`);
  }

  let model = null;
  if (modelEntry) {
    try {
      model = JSON.parse(new TextDecoder().decode(modelEntry.bytes));
    } catch (error) {
      throw new Error(`${modelEntry.name}: not valid JSON (${error.message}).`, { cause: error });
    }
    if (!model || typeof model !== "object" || Array.isArray(model)) {
      throw new Error(`${modelEntry.name}: model must be a JSON object.`);
    }
  }
  if (provenance?.model && model && canonicalJson(provenance.model) !== canonicalJson(model)) {
    throw new Error("The provenance model and sidecar model JSON do not match.");
  }
  model ??= provenance?.model ?? null;

  const outName = provenance?.prefix
    ?? (losslessEntry && resultPrefixOf(losslessEntry.name))
    ?? (provenanceEntry && resultPrefixOf(provenanceEntry.name))
    ?? (modelEntry && resultPrefixOf(modelEntry.name))
    ?? (bilateralStem ? `bi_${bilateralStem}` : null)
    ?? (mapEntries[0] && resultPrefixOf(mapEntries[0].name))
    ?? "samsrf_results";
  const convention = exportConvention(provenance?.exportConvention ?? model?.Export_Convention);

  let merged;
  let mapsPrecision = "float64";
  let integrityVerified = null;
  let nvertLh = validNvertLh(provenance?.options?.nvertLh ?? null);
  let provenanceVolume = null;
  if (provenance?.volume != null) {
    try {
      provenanceVolume = validateVolumeDescriptor(provenance.volume);
    } catch (error) {
      throw new Error(`${provenanceEntry.name}: invalid volume metadata (${error.message}).`, { cause: error });
    }
  }
  let volume = provenanceVolume;
  const maps = new Map();
  const mapOf = new Map();
  let outputEntries = expanded;

  if (losslessEntry) {
    if (provenance?.lossless?.file && provenance.lossless.file !== losslessEntry.name) {
      throw new Error(`${losslessEntry.name}: expected ${provenance.lossless.file} from ${provenanceEntry.name}.`);
    }
    if (provenance?.lossless?.sha256) {
      const actual = await sha256Hex(losslessEntry.bytes);
      if (actual === null) {
        integrityVerified = false;
      } else if (actual !== provenance.lossless.sha256) {
        throw new Error(`${losslessEntry.name}: SHA-256 differs from ${provenanceEntry.name}.`);
      } else {
        integrityVerified = true;
      }
    }
    merged = await readLossless(losslessEntry.bytes);
    if (merged.volume && provenanceVolume && !sameNiftiGrid(merged.volume, provenanceVolume)) {
      throw new Error(`${losslessEntry.name}: volume grid does not match ${provenanceEntry.name}.`);
    }
    volume = merged.volume ?? provenanceVolume;
    if (!volume && niiEntries.length) {
      const firstUncompressed = await decompressNifti(niiEntries[0].bytes);
      volume = volumeDescriptor(parseNiftiHeader(firstUncompressed));
    }
    if (volume) {
      if (volume.dims[0] * volume.dims[1] * volume.dims[2] !== merged.maps.vertices) {
        throw new Error(`Volume grid ${volume.dims.join("x")} does not match lossless voxel count (${merged.maps.vertices}).`);
      }
      // Validate any accompanying NIfTI maps share the lossless/provenance volume grid.
      for (const entry of niiEntries) {
        const hdr = parseNiftiHeader(await decompressNifti(entry.bytes));
        if (!sameNiftiGrid(hdr, volume)) {
          throw new Error(`${entry.name}: volume grid does not match ${losslessEntry.name}.`);
        }
      }
    }
    const { values, vertices, data } = merged.maps;
    values.forEach((name, row) => {
      maps.set(name, Float32Array.from(data.subarray(row * vertices, (row + 1) * vertices)));
    });
    const derived = derivePolarByName(maps, vertices, convention);
    if (derived) {
      maps.set("Polar", Float32Array.from(derived.polar));
      maps.set("Eccentricity", Float32Array.from(derived.eccentricity));
    }
    const isVol = Boolean(volume || provenance?.space === "volume" || niiEntries.length || /^vol_/i.test(outName));
    if (isVol && !volume) {
      throw new Error(`${losslessEntry.name}: volumetric results are missing volume geometry metadata; include the .nii maps or provenance JSON.`);
    }
    const ext = isVol ? "nii" : "gii";
    const mapFiles = provenance?.mapFiles ?? {};
    const fileForRow = new Map(Object.entries(mapFiles));
    const existingByName = new Map(expanded.map((entry) => [entry.name, entry]));
    if (!isVol && !nvertLh && giiEntries.length) {
      const lhEntry = giiEntries.find((entry) => hemisphereOf(entry.name) === "lh");
      const rhEntry = giiEntries.find((entry) => hemisphereOf(entry.name) === "rh");
      if (lhEntry && rhEntry) {
        const [lhGii, rhGii] = await Promise.all([readGifti(lhEntry.bytes), readGifti(rhEntry.bytes)]);
        const lhCount = lhGii.arrays[0]?.data?.length ?? 0;
        const rhCount = rhGii.arrays[0]?.data?.length ?? 0;
        if (lhCount > 0 && rhCount > 0 && lhCount + rhCount === merged.maps.vertices) {
          nvertLh = lhCount;
        }
      }
    }
    if (nvertLh !== null && nvertLh >= merged.maps.vertices) {
      throw new Error(`Bilateral LH vertex count (${nvertLh}) must be smaller than total vertices (${merged.maps.vertices}).`);
    }
    const synthesized = [];
    if (!isVol && nvertLh) {
      const stem = outName.replace(/^bi([._-])?/i, "");
      const lhPrefix = `lh_${stem}`;
      const rhPrefix = `rh_${stem}`;
      const missingSplitRows = [...maps.keys()].filter((name) => {
        const suffix = name === "Polar" ? "pol" : name === "Eccentricity" ? "ecc" : name.toLowerCase().replaceAll(" ", "_");
        const legacyFile = fileForRow.get(name);
        const lhName = fileForRow.get(`lh:${name}`) ?? (legacyFile && hemisphereOf(legacyFile) === "lh" ? legacyFile : `${lhPrefix}_${suffix}.gii`);
        const rhName = fileForRow.get(`rh:${name}`) ?? (legacyFile && hemisphereOf(legacyFile) === "rh" ? legacyFile : `${rhPrefix}_${suffix}.gii`);
        mapOf.set(lhName, name);
        mapOf.set(rhName, name);
        return !existingByName.has(lhName) || !existingByName.has(rhName);
      });
      if (missingSplitRows.length) {
        const { lh, rh } = splitMaps(merged.maps, nvertLh);
        const exported = [
          ...(await exportResultGiis(lh, lhPrefix, convention)),
          ...(await exportResultGiis(rh, rhPrefix, convention)),
        ];
        for (const file of exported) {
          if (!existingByName.has(file.name)) {
            synthesized.push({ name: file.name, bytes: file.bytes });
            if (!mapOf.has(file.name)) {
              const inferredRow = suffixRowOf(file.name) ?? stripBilateralRowPrefix(file.name, stem);
              if (inferredRow && maps.has(inferredRow)) mapOf.set(file.name, inferredRow);
            }
          }
        }
      }
    } else {
      const missingMapRows = [...maps.keys()].filter((name) => {
        const fileName = fileForRow.get(name)
          ?? (name === "Polar" ? `${outName}_pol.${ext}` : name === "Eccentricity" ? `${outName}_ecc.${ext}` : `${outName}_${name.toLowerCase()}.${ext}`.replaceAll(" ", "_"));
        mapOf.set(fileName, name);
        return !existingByName.has(fileName);
      });
      if (missingMapRows.length) {
        const exported = isVol
          ? await exportResultNiis(merged.maps, outName, volume, convention)
          : await exportResultGiis(merged.maps, outName, convention);
        for (const file of exported) {
          if (!existingByName.has(file.name)) {
            synthesized.push({ name: file.name, bytes: file.bytes });
            if (!mapOf.has(file.name)) {
              const inferredRow = suffixRowOf(file.name) ?? stripMapExtension(file.name);
              if (inferredRow && maps.has(inferredRow)) mapOf.set(file.name, inferredRow);
            }
          }
        }
      }
    }
    outputEntries = [...synthesized, ...expanded];
  } else if (niiEntries.length) {
    mapsPrecision = "float32";
    const fileToRow = new Map(Object.entries(provenance?.mapFiles ?? {}).map(([row, file]) => [file, row]));
    const parsedRows = [];
    let firstHeader = null;
    let vertexCount = null;
    for (const entry of niiEntries) {
      const uncompressed = await decompressNifti(entry.bytes);
      const { header, dims, data: values } = readNiftiScalar(uncompressed);
      if (!firstHeader) {
        if (provenanceVolume && !sameNiftiGrid(header, provenanceVolume)) {
          throw new Error(`${entry.name}: volume grid (${dims.join("x")}) or affine does not match ${provenanceEntry.name}.`);
        }
        firstHeader = header;
        vertexCount = dims[0] * dims[1] * dims[2];
        volume = volumeDescriptor(header);
      } else if (!sameNiftiGrid(firstHeader, header)) {
        throw new Error(`${entry.name}: volume grid (${dims.join("x")}) or affine differs from ${niiEntries[0].name}.`);
      }
      const rowName = fileToRow.get(entry.name) ?? suffixRowOf(entry.name) ?? stripMapExtension(entry.name);
      if (maps.has(rowName)) throw new Error(`Duplicate map row ${rowName} (${entry.name}).`);
      maps.set(rowName, Float32Array.from(values));
      mapOf.set(entry.name, rowName);
      parsedRows.push({ name: rowName, data: values });
    }
    const flat = new Float64Array(parsedRows.length * vertexCount);
    parsedRows.forEach((row, index) => flat.set(row.data, index * vertexCount));
    merged = {
      maps: { values: parsedRows.map((r) => r.name), vertices: vertexCount, data: flat },
      raw: null,
      analysed: null,
      imaginary: null,
      precision: provenance?.precision ?? (model?.Data_Precision === "single" ? "single" : "double"),
      arithmeticReference: provenance?.arithmeticReference ?? model?.Arithmetic_Reference ?? "current",
      volume,
    };
    const derived = derivePolarByName(maps, vertexCount, convention);
    if (derived) {
      if (!maps.has("Polar")) {
        maps.set("Polar", Float32Array.from(derived.polar));
        mapOf.set(`${outName}_pol.nii`, "Polar");
      }
      if (!maps.has("Eccentricity")) {
        maps.set("Eccentricity", Float32Array.from(derived.eccentricity));
        mapOf.set(`${outName}_ecc.nii`, "Eccentricity");
      }
    }
  } else {
    mapsPrecision = "float32";
    const fileToRow = new Map(Object.entries(provenance?.mapFiles ?? {}).map(([row, file]) => [file, row.replace(/^(?:lh|rh):/, "")]));
    const lhEntries = giiEntries.filter((entry) => hemisphereOf(entry.name) === "lh");
    const rhEntries = giiEntries.filter((entry) => hemisphereOf(entry.name) === "rh");
    const otherEntries = giiEntries.filter((entry) => {
      const h = hemisphereOf(entry.name);
      return h !== "lh" && h !== "rh";
    });
    const parsedRows = [];
    let vertexCount = null;
    if (lhEntries.length && rhEntries.length) {
      if (otherEntries.length) {
        throw new Error(`Results mix split hemisphere GIfTIs with unsplit file ${otherEntries[0].name}.`);
      }
      const readSide = async (sideEntries, sideLabel) => {
        const byRow = new Map();
        let sideCount = null;
        for (const entry of sideEntries) {
          const gii = await readGifti(entry.bytes);
          if (gii.arrays.length !== 1 || !isScalarGiftiArray(gii.arrays[0])) {
            throw new Error(`${entry.name}: expected a single 1D scalar map array (not a multi-volume functional run).`);
          }
          const values = gii.arrays[0].data;
          if (sideCount === null) sideCount = values.length;
          else if (values.length !== sideCount) throw new Error(`${entry.name}: ${sideLabel} vertex count ${values.length} differs from ${sideCount}.`);
          const sharedStem = bilateralStem ?? outName.replace(/^bi[._-]?/i, "");
          const rowName = fileToRow.get(entry.name) ?? suffixRowOf(entry.name) ?? stripBilateralRowPrefix(entry.name, sharedStem);
          if (byRow.has(rowName)) throw new Error(`Duplicate ${sideLabel} map row ${rowName} (${entry.name}).`);
          byRow.set(rowName, { entry, values });
        }
        return { byRow, sideCount };
      };
      const lh = await readSide(lhEntries, "LH");
      const rh = await readSide(rhEntries, "RH");
      for (const rowName of lh.byRow.keys()) {
        if (!rh.byRow.has(rowName)) throw new Error(`Bilateral results are missing the RH ${rowName} GIfTI map.`);
      }
      for (const rowName of rh.byRow.keys()) {
        if (!lh.byRow.has(rowName)) throw new Error(`Bilateral results are missing the LH ${rowName} GIfTI map.`);
      }
      if (nvertLh !== null && nvertLh !== lh.sideCount) {
        throw new Error(`Provenance LH vertex count (${nvertLh}) does not match LH GIfTI vertex count (${lh.sideCount}).`);
      }
      nvertLh = lh.sideCount;
      vertexCount = lh.sideCount + rh.sideCount;
      for (const [rowName, lhItem] of lh.byRow.entries()) {
        const rhItem = rh.byRow.get(rowName);
        const combined = new Float32Array(vertexCount);
        combined.set(lhItem.values, 0);
        combined.set(rhItem.values, lh.sideCount);
        maps.set(rowName, combined);
        mapOf.set(lhItem.entry.name, rowName);
        mapOf.set(rhItem.entry.name, rowName);
        parsedRows.push({ name: rowName, data: combined });
      }
    } else {
      for (const entry of giiEntries) {
        const gii = await readGifti(entry.bytes);
        if (gii.arrays.length !== 1 || !isScalarGiftiArray(gii.arrays[0])) {
          throw new Error(`${entry.name}: expected a single 1D scalar map array (not a multi-volume functional run).`);
        }
        const values = gii.arrays[0].data;
        if (vertexCount === null) vertexCount = values.length;
        else if (values.length !== vertexCount) throw new Error(`${entry.name}: vertex count ${values.length} differs from ${vertexCount}.`);
        const rowName = fileToRow.get(entry.name) ?? suffixRowOf(entry.name) ?? entry.name.replace(/\.gii$/i, "");
        if (maps.has(rowName)) throw new Error(`Duplicate map row ${rowName} (${entry.name}).`);
        maps.set(rowName, Float32Array.from(values));
        mapOf.set(entry.name, rowName);
        parsedRows.push({ name: rowName, data: values });
      }
    }
    if (!parsedRows.length) throw new Error("GIfTI results must include at least one scalar map.");
    if (nvertLh !== null && nvertLh >= vertexCount) {
      throw new Error(`Bilateral LH vertex count (${nvertLh}) must be smaller than total vertices (${vertexCount}).`);
    }
    const flat = new Float64Array(parsedRows.length * vertexCount);
    parsedRows.forEach((row, index) => flat.set(row.data, index * vertexCount));
    merged = {
      maps: { values: parsedRows.map((r) => r.name), vertices: vertexCount, data: flat },
      raw: null,
      analysed: null,
      imaginary: null,
      precision: provenance?.precision ?? (model?.Data_Precision === "single" ? "single" : "double"),
      arithmeticReference: provenance?.arithmeticReference ?? model?.Arithmetic_Reference ?? "current",
    };
    const derived = derivePolarByName(maps, vertexCount, convention);
    if (derived) {
      if (!maps.has("Polar")) {
        maps.set("Polar", Float32Array.from(derived.polar));
        mapOf.set(`${outName}_pol.gii`, "Polar");
      }
      if (!maps.has("Eccentricity")) {
        maps.set("Eccentricity", Float32Array.from(derived.eccentricity));
        mapOf.set(`${outName}_ecc.gii`, "Eccentricity");
      }
    }
  }

  const space = volume || provenance?.space === "volume" || niiEntries.length || /^vol_/i.test(outName) ? "volume" : "surface";
  const hemisphere = space === "volume"
    ? "vol"
    : (nvertLh ? "bi" : (provenance?.options?.hemisphere ?? hemisphereOf(outName) ?? "srf"));
  const analysis = provenance?.analysis ?? inferAnalysis(model, merged.maps.values, merged, outName);
  const r2 = [...maps.keys()].find((name) => mapKind(name) === "r2") ?? null;
  const thresholdRow = thresholdRowName(maps.keys());
  return {
    analysis,
    space,
    volume,
    outName,
    hemisphere,
    nvertLh: validNvertLh(nvertLh, merged.maps.vertices),
    model,
    provenance,
    exportConvention: convention,
    precision: merged.precision ?? (model?.Data_Precision === "single" ? "single" : "double"),
    arithmeticReference: merged.arithmeticReference ?? provenance?.arithmeticReference ?? "current",
    mapsPrecision,
    integrityVerified,
    vertexCount: merged.maps.vertices,
    merged,
    maps,
    mapOf,
    r2,
    thresholdRow,
    entries: outputEntries,
    lossless: losslessEntry ? { file: losslessEntry.name, sha256: provenance?.lossless?.sha256 ?? null } : null,
    modelFile: modelEntry?.name ?? null,
    provenanceFile: provenanceEntry?.name ?? null,
    source: "loaded",
  };
}
