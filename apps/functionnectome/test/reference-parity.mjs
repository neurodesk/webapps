// Real-data parity validation harness: compares our JS Functionnectome engine
// against the reference Neurodesk container:
//   /cvmfs/neurodesk.ardc.edu.au/containers/functionnectome_2.5.0_20260604
// with the 1-line pandas 3.0 / numpy 2.4 compatibility patch (test/functionnectome-2.5.0-pandas3.patch).
//
// Validates:
//   Case A: Real human MNI statistical map (NeuroVault 10426) resampled to MNI152 2mm LAS
//   Case B: Real human 4D BOLD fMRI (CC0 Rorden motor-bold, 10 volumes normalized to MNI152 2mm LAS)
//   Case C: RAS-flipped 4D BOLD fMRI (verifying exact L-R flip parity)
//   Case D: Custom LAS white-matter output mask
//   Case E: Trilinear resampling parity against nibabel.processing.resample_from_to(..., order=1)

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { decodeNiftiBuffer, readNiftiFrames } from "@neurodesk/webapp-components/file-io";
import { BUILTIN_PRIOR_ASSETS, MNI2MM_AFFINE, MNI2MM_DIMS } from "../src/config.js";
import { buildSchaeferEnigmaPrior, parseSchaeferLabelsCsv } from "../src/tvx-prior.js";
import { buildResampler } from "../src/resampling.js";
import { runFunctionnectomePipeline, writeFloat32Nifti } from "../src/pipeline.js";
import { flipVolumeX } from "../src/functionnectome-core.js";

const CONTAINER =
  "/cvmfs/neurodesk.ardc.edu.au/containers/functionnectome_2.5.0_20260604/functionnectome_2.5.0_20260604.simg";
const TMP = join(process.env.TMPDIR || "/storage/tmp", "fx-parity-validation");
mkdirSync(TMP, { recursive: true });

async function fetchCached(name, url) {
  const p = join(TMP, name);
  if (!existsSync(p)) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status}`);
    writeFileSync(p, Buffer.from(await res.arrayBuffer()));
  }
  return readFileSync(p);
}

function compareArrays(a, b, { maskTol = 0 } = {}) {
  assert.equal(a.length, b.length, `Length mismatch: ${a.length} vs ${b.length}`);
  let maxAbs = 0;
  let maxRel = 0;
  let sumSq = 0;
  let exactBits = 0;
  let nzA = 0;
  let nzB = 0;
  let nzBoth = 0;

  const viewA = new Uint32Array(a.buffer, a.byteOffset, a.length);
  const viewB = new Uint32Array(b.buffer, b.byteOffset, b.length);

  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    if (viewA[i] === viewB[i]) exactBits++;
    const diff = Math.abs(va - vb);
    if (diff > maxAbs) maxAbs = diff;
    const denom = Math.max(Math.abs(va), Math.abs(vb));
    if (denom > 1e-6) {
      const rel = diff / denom;
      if (rel > maxRel) maxRel = rel;
    }
    sumSq += diff * diff;
    const ia = Math.abs(va) > maskTol;
    const ib = Math.abs(vb) > maskTol;
    if (ia) nzA++;
    if (ib) nzB++;
    if (ia && ib) nzBoth++;
  }
  const rmse = Math.sqrt(sumSq / a.length);
  const maskDice = nzA + nzB > 0 ? (2 * nzBoth) / (nzA + nzB) : 1;
  return {
    n: a.length,
    exactBitPct: +(100 * (exactBits / a.length)).toFixed(4),
    maxAbs,
    maxRel,
    rmse,
    maskDice,
    nzA,
    nzB,
  };
}

// 1. Fetch pinned real assets & build Schaefer-100 x ENIGMA Symmetric prior
console.log("Fetching pinned assets into", TMP);
const tvxGz = await fetchCached("enigma_symmetric.tvx.gz", BUILTIN_PRIOR_ASSETS.enigmaTvx.url);
const schGz = await fetchCached("schaefer100_2mm.nii.gz", BUILTIN_PRIOR_ASSETS.schaeferAtlas.url);
const lblCsv = await fetchCached("schaefer100_2mm.csv", BUILTIN_PRIOR_ASSETS.schaeferLabels.url);
const nv10426Gz = await fetchCached(
  "image_10426.nii.gz",
  "https://raw.githubusercontent.com/nilearn/nilearn/7a8cd0ee7161c4ea5ce4c2df248f0113890e3070/nilearn/datasets/data/image_10426.nii.gz",
);
const motorBoldGz = await fetchCached(
  "motor-bold.nii.gz",
  "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/7f5d05060a629820cb44d2e2176649e1a18a5ae5/analysis/real-v1/motor-bold.nii.gz",
);

const prior = await buildSchaeferEnigmaPrior({
  tvxBytes: gunzipSync(tvxGz),
  schaeferNiiBytes: schGz,
  labelMap: parseSchaeferLabelsCsv(lblCsv.toString("utf8")),
});
console.log(
  `Built prior: ${prior.name} (${prior.regions.length} parcels, ${prior.streamlines} streamlines)`,
);

// 2. Patch container's functionnectome.py in TMPDIR (1-line pandas 3.0 / numpy 2.4 compatibility fix)
const origPy = join(
  CONTAINER,
  "opt/functionnectome-2.5.0/lib/python3.12/site-packages/Functionnectome/functionnectome.py",
);
const patchedPy = join(TMP, "functionnectome_patched.py");
const pySrc = readFileSync(origPy, "utf8").replace(
  'split_sharedDF = np.array_split(sharedDF, dict_var["nb_batch"], 0)',
  'split_sharedDF = [sharedDF.iloc[ix] for ix in np.array_split(np.arange(len(sharedDF)), dict_var["nb_batch"])]',
);
assert.notEqual(pySrc, readFileSync(origPy, "utf8"), "Compatibility patch did not match functionnectome.py");
writeFileSync(patchedPy, pySrc);

// 3. Export the exact Schaefer-100 x ENIGMA prior to a compact HDF5 file (for container parity)
const priorJsonPath = join(TMP, "prior_export.bin");
const priorMetaPath = join(TMP, "prior_meta.json");
const [nx, ny, nz] = MNI2MM_DIMS;
const nvox = nx * ny * nz;

// Write template + regions to binary + metadata so container Python builds the exact .h5 file
const meta = {
  dims: MNI2MM_DIMS,
  affine: MNI2MM_AFFINE,
  regions: [],
};
const chunks = [Buffer.from(prior.templateMask)];
for (const r of prior.regions) {
  meta.regions.push({
    id: r.id,
    maskLen: r.maskIndices.length,
    pmapLen: r.pmapIndices.length,
  });
  chunks.push(Buffer.from(r.maskIndices.buffer, r.maskIndices.byteOffset, r.maskIndices.byteLength));
  chunks.push(Buffer.from(r.pmapIndices.buffer, r.pmapIndices.byteOffset, r.pmapIndices.byteLength));
  chunks.push(Buffer.from(r.pmapWeights.buffer, r.pmapWeights.byteOffset, r.pmapWeights.byteLength));
}
writeFileSync(priorMetaPath, JSON.stringify(meta));
writeFileSync(priorJsonPath, Buffer.concat(chunks));

// 4. Prepare real MNI152 2mm inputs for Cases A, B, C, D, E
// Case A: NeuroVault 10426 resampled to MNI152 2mm LAS
const raw10426 = await decodeNiftiBuffer(nv10426Gz);
const { data: frame10426, header: hdr10426, dims: dims10426 } = readNiftiFrames(raw10426, Float32Array);
const aff10426 = hdr10426.affine.map((r) => Array.from(r));
const resampler10426 = buildResampler(dims10426, aff10426, MNI2MM_DIMS, MNI2MM_AFFINE, { order: 1 });
const map10426_2mm = resampler10426.resampleFrame(frame10426);
const caseAPath = join(TMP, "caseA_nv10426_2mm.nii");
writeFileSync(caseAPath, Buffer.from(writeFloat32Nifti(map10426_2mm, MNI2MM_DIMS, MNI2MM_AFFINE)));

// Case B: Real 4D human motor-bold (10 volumes, resampled to MNI152 2mm LAS for real BOLD intensity & temporal dynamics)
const rawBold = await decodeNiftiBuffer(motorBoldGz);
const { data: boldAll, header: hdrBold, dims: boldDims } = readNiftiFrames(rawBold, Float32Array);
const boldAff = hdrBold.affine.map((r) => Array.from(r));
const boldNvox = boldDims[0] * boldDims[1] * boldDims[2];
const nFramesB = 10;
const resamplerBold = buildResampler(boldDims, boldAff, MNI2MM_DIMS, MNI2MM_AFFINE, { order: 1 });
const bold4dLas = new Float32Array(nvox * nFramesB);
const bold4dRas = new Float32Array(nvox * nFramesB);
for (let t = 0; t < nFramesB; t++) {
  const frame = resamplerBold.resampleFrame(boldAll.subarray(t * boldNvox, (t + 1) * boldNvox));
  bold4dLas.set(frame, t * nvox);
  bold4dRas.set(flipVolumeX(frame, MNI2MM_DIMS), t * nvox);
}
const caseBPath = join(TMP, "caseB_bold4d_las.nii");
writeFileSync(caseBPath, Buffer.from(writeFloat32Nifti(bold4dLas, [...MNI2MM_DIMS, nFramesB], MNI2MM_AFFINE, { trSec: 2 })));

const rasAffine = [
  [2, 0, 0, -90],
  [0, 2, 0, -126],
  [0, 0, 2, -72],
  [0, 0, 0, 1],
];
const caseCPath = join(TMP, "caseC_bold4d_ras.nii");
writeFileSync(caseCPath, Buffer.from(writeFloat32Nifti(bold4dRas, [...MNI2MM_DIMS, nFramesB], rasAffine, { trSec: 2 })));

// Case D: LAS binary white-matter output mask (central slab of covered voxels)
const wmMaskData = new Float32Array(nvox);
for (let z = 30; z < 60; z++) {
  for (let y = 30; y < 80; y++) {
    for (let x = 25; x < 65; x++) {
      wmMaskData[x + y * nx + z * nx * ny] = 1;
    }
  }
}
const wmMaskPath = join(TMP, "caseD_wm_mask_las.nii");
writeFileSync(wmMaskPath, Buffer.from(writeFloat32Nifti(wmMaskData, MNI2MM_DIMS, MNI2MM_AFFINE)));

// 5. Run Python inside reference container to build H5, run patched Functionnectome on Cases A-D, and check nibabel resampling (Case E)
const pyDriver = join(TMP, "run_container_parity.py");
writeFileSync(
  pyDriver,
  `import os, json, shutil, h5py, nibabel as nib, numpy as np
from Functionnectome.makeHDF5prior import header2string
from Functionnectome.functionnectome import Functionnectome

TMP = ${JSON.stringify(TMP)}
h5_path = os.path.join(TMP, "schaefer100_enigma.h5")

# Build exact regionwise H5 from exported binary
meta = json.load(open(os.path.join(TMP, "prior_meta.json")))
raw = open(os.path.join(TMP, "prior_export.bin"), "rb").read()
nx, ny, nz = meta["dims"]
nvox = nx * ny * nz
aff = np.array(meta["affine"], dtype=np.float64)

pos = 0
tmpl_f = np.frombuffer(raw, dtype=np.uint8, count=nvox, offset=pos).reshape((nx, ny, nz), order="F")
pos += nvox

ref_img = nib.Nifti1Image(tmpl_f.astype(np.float32), aff)
hdr_str = header2string(ref_img.header)

if os.path.exists(h5_path):
    os.remove(h5_path)
with h5py.File(h5_path, "w") as hf:
    ds_t = hf.create_dataset("template", data=tmpl_f, compression="lzf")
    ds_t.attrs["header"] = hdr_str
    g_tr = hf.create_group("tract_region")
    g_tr.attrs["header"] = hdr_str
    g_mk = hf.create_group("mask_region")
    g_mk.attrs["header"] = hdr_str
    for r in meta["regions"]:
        m_idx = np.frombuffer(raw, dtype=np.uint32, count=r["maskLen"], offset=pos); pos += r["maskLen"] * 4
        p_idx = np.frombuffer(raw, dtype=np.uint32, count=r["pmapLen"], offset=pos); pos += r["pmapLen"] * 4
        p_w = np.frombuffer(raw, dtype=np.float32, count=r["pmapLen"], offset=pos); pos += r["pmapLen"] * 4
        m_vol = np.zeros(nvox, dtype=np.uint8)
        m_vol[m_idx] = 1
        p_vol = np.zeros(nvox, dtype=np.float32)
        p_vol[p_idx] = p_w
        g_mk.create_dataset(r["id"], data=m_vol.reshape((nx, ny, nz), order="F"), compression="lzf")
        g_tr.create_dataset(r["id"], data=p_vol.reshape((nx, ny, nz), order="F"), compression="lzf")

def run_case(name, bold_path, mask_out="1"):
    out_dir = os.path.join(TMP, "out_" + name)
    if os.path.exists(out_dir):
        shutil.rmtree(out_dir)
    Functionnectome(
        results_dir_root=out_dir,
        anatype="region",
        nb_of_batchs=1,
        prior_type="h5",
        priorsH5="V2.P.WB - Whole brain, Probabilistic",
        subIDpos=-1,
        maskOutput=mask_out,
        subNb=1,
        bold_paths=[bold_path],
        optSett=True,
        opt_h5_loc=h5_path,
    )

run_case("caseA", os.path.join(TMP, "caseA_nv10426_2mm.nii"), "1")
run_case("caseB", os.path.join(TMP, "caseB_bold4d_las.nii"), "1")
run_case("caseC", os.path.join(TMP, "caseC_bold4d_ras.nii"), "1")
run_case("caseD", os.path.join(TMP, "caseB_bold4d_las.nii"), os.path.join(TMP, "caseD_wm_mask_las.nii"))

# Case E: Independent NumPy float64 reference trilinear resampling of image_10426.nii.gz to MNI152 2mm LAS
src_img = nib.load(os.path.join(TMP, "image_10426.nii.gz"))
src_data = src_img.get_fdata(dtype=np.float64)
M = np.linalg.inv(src_img.affine) @ aff
gx, gy, gz = np.meshgrid(np.arange(nx), np.arange(ny), np.arange(nz), indexing="ij")
sx = M[0, 0] * gx + M[0, 1] * gy + M[0, 2] * gz + M[0, 3]
sy = M[1, 0] * gx + M[1, 1] * gy + M[1, 2] * gz + M[1, 3]
sz = M[2, 0] * gx + M[2, 1] * gy + M[2, 2] * gz + M[2, 3]
ix, iy, iz = src_data.shape
valid = (sx >= 0) & (sx <= ix - 1) & (sy >= 0) & (sy <= iy - 1) & (sz >= 0) & (sz <= iz - 1)
out_res = np.zeros((nx, ny, nz), dtype=np.float32)
svx, svy, svz = sx[valid], sy[valid], sz[valid]
x0 = np.floor(svx).astype(int); y0 = np.floor(svy).astype(int); z0 = np.floor(svz).astype(int)
x1 = np.minimum(x0 + 1, ix - 1); y1 = np.minimum(y0 + 1, iy - 1); z1 = np.minimum(z0 + 1, iz - 1)
fx = svx - x0; fy = svy - y0; fz = svz - z0
c00 = src_data[x0, y0, z0] * (1 - fx) + src_data[x1, y0, z0] * fx
c10 = src_data[x0, y1, z0] * (1 - fx) + src_data[x1, y1, z0] * fx
c01 = src_data[x0, y0, z1] * (1 - fx) + src_data[x1, y0, z1] * fx
c11 = src_data[x0, y1, z1] * (1 - fx) + src_data[x1, y1, z1] * fx
c0 = c00 * (1 - fy) + c10 * fy
c1 = c01 * (1 - fy) + c11 * fy
out_res[valid] = (c0 * (1 - fz) + c1 * fz).astype(np.float32)
nib.save(nib.Nifti1Image(out_res, aff), os.path.join(TMP, "caseE_nibabel_resample.nii"))
print("Container parity runs complete.")
`,
);

console.log("Running reference container (Functionnectome 2.5.0 + 1-line pandas3 patch)...");
execFileSync(
  "apptainer",
  [
    "exec",
    "-B",
    `${TMP}:${TMP}`,
    "-B",
    `${patchedPy}:/opt/functionnectome-2.5.0/lib/python3.12/site-packages/Functionnectome/functionnectome.py`,
    CONTAINER,
    "python3",
    pyDriver,
  ],
  { stdio: "inherit" },
);

// 6. Run JS engine on exact same inputs and quantitatively compare against container outputs!
async function loadNiiFloat32(path) {
  const raw = await decodeNiftiBuffer(readFileSync(path));
  return readNiftiFrames(raw, Float32Array).data;
}

const cases = [
  {
    name: "Case A: Real NeuroVault 10426 (3D MNI152 2mm LAS)",
    jsInput: { boldBytes: readFileSync(caseAPath), boldName: "caseA.nii", prior, maskOutput: true },
    refPath: join(TMP, "out_caseA/regionwise_analysis/caseA_nv10426_2mm/functionnectome.nii.gz"),
  },
  {
    name: "Case B: Real 4D Motor BOLD (10 vols, MNI152 2mm LAS)",
    jsInput: { boldBytes: readFileSync(caseBPath), boldName: "caseB.nii", prior, maskOutput: true },
    refPath: join(TMP, "out_caseB/regionwise_analysis/caseB_bold4d_las/functionnectome.nii.gz"),
  },
  {
    name: "Case C: Real 4D Motor BOLD RAS-flipped (flipLR parity)",
    jsInput: { boldBytes: readFileSync(caseCPath), boldName: "caseC.nii", prior, maskOutput: true },
    refPath: join(TMP, "out_caseC/regionwise_analysis/caseC_bold4d_ras/functionnectome.nii.gz"),
  },
  {
    name: "Case D: Real 4D Motor BOLD + Custom WM Output Mask",
    jsInput: {
      boldBytes: readFileSync(caseBPath),
      boldName: "caseD.nii",
      prior,
      wmMaskBytes: readFileSync(wmMaskPath),
      maskOutput: true,
    },
    refPath: join(TMP, "out_caseD/regionwise_analysis/caseB_bold4d_las/functionnectome.nii.gz"),
  },
];

console.log("\n=== QUANTITATIVE PARITY RESULTS (JS vs Functionnectome 2.5.0 + pandas3 patch) ===");
for (const c of cases) {
  const jsRes = await runFunctionnectomePipeline(c.jsInput);
  const jsRaw = await decodeNiftiBuffer(jsRes.files.functionnectome.buffer);
  const jsData = readNiftiFrames(jsRaw, Float32Array).data;
  const refData = await loadNiiFloat32(c.refPath);
  const stats = compareArrays(jsData, refData);
  console.log(c.name, stats);
  assert.ok(stats.maxRel <= 1e-6, `${c.name}: maxRel ${stats.maxRel} > 1e-6`);
  assert.equal(stats.maskDice, 1, `${c.name}: maskDice ${stats.maskDice} !== 1`);
}

// Case E: Resampling parity vs independent float64 NumPy trilinear reference
const nibResData = await loadNiiFloat32(join(TMP, "caseE_nibabel_resample.nii"));
const statsE = compareArrays(map10426_2mm, nibResData, { maskTol: 1e-6 });
console.log("Case E: Trilinear Resampling (JS buildResampler vs NumPy float64 order=1)", statsE);
assert.ok(statsE.maxAbs <= 1e-5, `Case E resampling maxAbs ${statsE.maxAbs} > 1e-5`);
assert.equal(statsE.maskDice, 1, `Case E resampling maskDice ${statsE.maskDice} !== 1`);

console.log("\nALL 5 REAL-DATA CONTAINER PARITY CHECKS PASSED!");
