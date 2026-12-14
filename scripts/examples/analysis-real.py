"""Reproduce the published real-data examples outside the checkout.

See docs/quality/analysis-examples.md for attribution and the Brainchomp step.
Requirements: numpy, scipy, nibabel, SimpleITK, requests, tifffile.
"""

import csv
import gzip
import hashlib
import json
import shutil
import sys
import tempfile
from pathlib import Path
from zipfile import ZipFile

import nibabel as nib
import numpy as np
import requests
import SimpleITK as sitk
import tifffile
from scipy import ndimage

work = Path(sys.argv[1]).resolve()
src, out = work / "src", work / "assets"
for folder in (src, out):
    folder.mkdir(parents=True, exist_ok=True)
sources = json.loads(Path(__file__).with_name("analysis-sources.json").read_text())
for name, info in sources.items():
    target = src / name
    if not target.exists():
        response = requests.get(info["source"], timeout=300)
        response.raise_for_status()
        target.write_bytes(response.content)
    if hashlib.sha256(target.read_bytes()).hexdigest() != info["sha256"]:
        raise ValueError(f"Source checksum mismatch for {name}")


def source(suffix):
    (name,) = [name for name in sources if name.endswith(suffix)]
    return src / name


def save(name, data, grid):
    # Carry only the image grid and samples, never DICOM tags or free-text headers.
    image = nib.Nifti1Image(data, grid.affine)
    image.header.set_xyzt_units("mm")
    if data.ndim == 4 and grid.header.get_xyzt_units()[1] == "sec":
        image.header.set_xyzt_units("mm", "sec")
        image.header["pixdim"][4] = grid.header["pixdim"][4]
    nib.save(image, out / name)


def write_csv(name, columns, rows):
    with (out / name).open("w", newline="") as f:
        writer = csv.writer(f, lineterminator="\n")
        writer.writerow(columns.split(","))
        writer.writerows(rows)


def prostate():
    with ZipFile(src / "px.zip") as study, tempfile.TemporaryDirectory(dir=work) as directory:
        for name in study.namelist():
            if name.endswith(".dcm"):
                (Path(directory) / Path(name).name).write_bytes(study.read(name))
        series = sitk.ImageSeriesReader.GetGDCMSeriesFileNames(directory)
        scan = sitk.ReadImage(series)
        assert scan.GetSize() == (128, 128, 16)
        path = Path(directory) / "volume.nii"
        sitk.WriteImage(scan, path)
        # Keep the prostate and all acquired slices. This fits one v2 patch
        # after its spacing conversion and does not interpolate source voxels.
        image = nib.as_closest_canonical(nib.load(path)).slicer[16:112, 12:116, :]
        save("PROSTATEx-0000-T1w.nii", np.asarray(image.dataobj), image)


def perfusion():
    scan = nib.load(src / "asl.nii.gz")
    meta = json.loads((src / "asl.json").read_text())
    assert (meta["PostLabelingDelay"], meta["LabelingDuration"], meta["LabelingEfficiency"]) == (1.5, 1.6, 0.72)
    context = np.array((src / "asl.tsv").read_text().splitlines()[1:])
    data = scan.get_fdata(dtype=np.float32)
    for kind, length in [("control", 50), ("label", 50), ("m0scan", 10)]:
        selected = data[..., context == kind]
        assert selected.shape[-1] == length
        save(kind + ".nii.gz", selected.mean(axis=-1), scan)

    # A simple translation estimated from actual head motion between M0 frames.
    centers = []
    for index in [0, 9]:
        frame = data[..., index]
        save(f"m0-{index + 1:02}.nii.gz", frame, scan)
        centers.append(nib.affines.apply_affine(scan.affine, ndimage.center_of_mass(frame)))
    transform = np.eye(4)
    transform[:3, 3] = centers[0] - centers[1]
    np.savetxt(out / "m0-to-first.txt", transform, fmt="%.10g")
    write_csv("m0-centroid.csv", "x,y,z", [centers[1]])


def echoes():
    volumes = []
    with ZipFile(src / "siemens.zip") as z:
        for i in range(1, 11):
            base = f"travelkidney21_T2_mapping_SE_e{i}"
            te = json.loads(z.read(base + ".json"))["EchoTime"]
            assert np.isclose(te, 0.0129 * i)
            frame = nib.Nifti1Image.from_bytes(gzip.decompress(z.read(base + ".nii.gz")))
            if volumes:
                assert np.allclose(frame.affine, grid.affine)
            grid = frame
            volumes.append(np.asarray(frame.dataobj))
    save("renal-spin-echoes.nii.gz", np.stack(volumes, axis=-1), grid)


def functional():
    bold = nib.load(source("desc-denoised_bold.nii.gz"))
    components = nib.load(source("desc-ICAAccepted_stat-z_components.nii.gz"))
    epi = nib.load(source("stages_epi_mask.nii.gz"))
    adaptive = nib.load(source("desc-adaptiveGoodSignal_mask.nii.gz"))
    for image in [components, epi, adaptive]:
        assert np.allclose(bold.affine, image.affine)
    save("epi-mask.nii.gz", np.asarray(epi.dataobj), epi)
    save("multi-echo-mask.nii.gz", (np.asarray(adaptive.dataobj) >= 2).astype("u1"), adaptive)
    # A disjoint functional parcellation by largest absolute accepted ICA loading.
    loadings = np.abs(np.asarray(components.dataobj))
    labels = np.where(loadings.max(axis=-1) > 0, loadings.argmax(axis=-1) + 1, 0)
    save("ica-labels.nii.gz", labels.astype("u1"), components)
    save("motor-bold.nii.gz", np.asarray(bold.dataobj), bold)


def regional():
    for kind in ["pet", "parc"]:
        image = nib.load(source(f"hrrt_{kind}.nii.gz"))
        save(f"hrrt-{kind}.nii.gz", np.asarray(image.dataobj), image)
    for kind in ["inputs", "references"]:
        image = nib.load(source(f"{kind}_body-full.nii.gz"))
        slab = image.slicer[:, :, :34]
        save(f"thigh-{kind}.nii.gz", np.asarray(slab.dataobj), slab)
    cbct = nib.load(source("clinical-cbct-0p5mm.nii.gz"))
    # Upper portion of ROI_L_004, a partial arch with restorations.
    crop = cbct.slicer[:, :, 68:105]
    save("sts3d-partial.nii.gz", np.asarray(crop.dataobj), crop)


def mouse():
    brain = nib.as_closest_canonical(nib.load(src / "camri-brain.nii"))
    atlas = nib.as_closest_canonical(nib.load(source("50um_template.nii.gz")))
    labels = nib.as_closest_canonical(nib.load(source("50um_annotation.nii.gz")))
    assert np.allclose(atlas.affine, labels.affine)
    # Sample at 0.2 mm. Smooth intensities before subsampling, never interpolate labels.
    for image, step, name in [(brain, 2, "camri"), (atlas, 4, "ccf")]:
        grid = image.slicer[::step, ::step, ::step]
        data = ndimage.gaussian_filter(image.get_fdata(dtype=np.float32), step / 2)
        data = data[::step, ::step, ::step]
        if name == "camri":
            region = np.argwhere(data > 0)
            crop = tuple(slice(max(0, lo - 3), hi + 4) for lo, hi in zip(region.min(0), region.max(0)))
            grid = grid.slicer[crop]
            data = data[crop]
        save(name + ".nii.gz", data, grid)
    structures = json.loads(source("50um_structures.json").read_text())["structures"]
    # Group each annotation under its Allen brain division. Retain the Allen ID.
    divisions = {315, 698, 1089, 703, 477, 803, 549, 1097, 313, 771, 354, 512}
    lookup = np.zeros(1 + max(s["index"] for s in structures), dtype="u2")
    for structure in structures:
        # Hierarchy entries without their own annotation all carry index zero.
        if not structure["index"]:
            continue
        lookup[structure["index"]] = next((n for n in structure["path"] if n in divisions), 0)
    reduced = labels.slicer[::4, ::4, ::4]
    annotation = np.asarray(reduced.dataobj)
    grouped = lookup[annotation]
    assert not grouped[annotation == 0].any()
    assert set(np.unique(grouped)) == divisions | {0}
    save("ccf-divisions.nii.gz", grouped, reduced)


def microscopy():
    channels = tifffile.imread(source("allen-cells-2d.ome.tif"))
    for i, channel in enumerate(channels):
        tifffile.imwrite(out / f"allen-channel-{i + 1}.tif", channel, metadata=None)
    with tifffile.TiffFile(src / "track.tif") as movie:
        assert movie.series[0].axes == "TYX"
        for i in range(6):
            labels = movie.pages[i].asarray()
            assert np.array_equal(labels, labels.astype("u2"))
            tifffile.imwrite(out / f"migration-{i:02}.tif", labels.astype("u2"), metadata=None)


def measurements():
    with (src / "Orthodont.csv").open() as f:
        rows = list(csv.DictReader(f))
    write_csv("orthodont.csv", "subject,visit,distance_mm",
              [[r["Subject"], r["age"], r["distance"]] for r in rows])
    for row in rows:
        if row["Subject"] == "M01":
            write_csv(f"age-{int(row['age']):02}.csv", "id,label,value,unit,status",
                      [["pf", "Pituitary to pterygomaxillary fissure", row["distance"], "mm", "measured"]])

    captures = []
    for number, x, y in [(1414, 490, 350), (1415, 500, 355)]:
        name = f"ISIC_001{number}_1024.jpg"
        shutil.copyfile(source(name), out / name)
        # Region of interest in original pixels. Source has no known spatial calibration.
        captures.append([name, str(number), "IL_7114869", x, y, 135, ""])
    write_csv("captures.csv", "file,visit,lesion,x,y,radius,px_per_mm", captures)


for step in [prostate, perfusion, echoes, functional, regional, mouse, microscopy, measurements]:
    print(step.__name__, flush=True)
    step()
