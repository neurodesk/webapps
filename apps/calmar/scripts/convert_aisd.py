#!/usr/bin/env python3
"""Turn the AISD download into Hounsfield volumes with their lesion labels on the same grid.

AISD's image and mask archives are 8-bit PNG slices: a 100 HU wide window in
101 grey levels, with no voxel size. The Hounsfield units and the geometry are
only in the DICOM archives. This script reads each scan's CT DICOM series and
its mask PNGs (written by scripts/fetch_aisd.py --with-dicom) and writes, per
scan, under OUT/<scan id>/:

    ct.nii.gz      int16 Hounsfield units
    labels.nii.gz  uint8, AISD's labels: 1 remote infarct, 2 clear acute,
                   3 blurred acute, 4 invisible acute, 5 infarct
                   (the dataset counts {1, 2, 3, 5} as lesion)

and OUT/index.json with one record per scan: split, geometry, lesion volumes,
scanner fields, age and sex, and every check that failed. No names, record
identifiers or dates are read.

What it does to the geometry, and why:

  * Slices are stacked in DICOM instance order, which is the order of the mask
    PNGs (000.png is instance 1). This is checked per scan by rebuilding two
    image PNGs from the Hounsfield units (window -10 to 90 HU).
  * 181 of the 397 usable scans were acquired with a tilted gantry (up to 30
    degrees). Their slices are
    shifted in-plane so the volume becomes rectangular, as dcm2niix does and as
    CALMaR's own DICOM import therefore does; labels move with nearest-neighbour
    shifts. The volume grows by the shift so nothing is cropped.
  * Rows are flipped to dcm2niix's layout (first row posterior), so a model sees
    the voxel order it would get from the app's DICOM import.
  * Slice spacing is the mean distance between slices. About 80 scans have
    spacing that varies slightly along the scan (for example 8.7 then 9.0 mm);
    the resulting slice misplacement is recorded per scan as
    `sliceOffsetMaxMm` and was at most 0.3 mm on the release of 26 Nov 2026.
  * One scan (0226134) has 16 DICOM slices for 26 PNG slices and is refused,
    which leaves the 397 scans (345 train, 52 test) the dataset describes.

    python3 scripts/convert_aisd.py --aisd ~/data/aisd
    python3 scripts/convert_aisd.py --aisd ~/data/aisd --split test
    python3 scripts/convert_aisd.py --aisd ~/data/aisd --scans 0019983 0073410

Needs numpy. Existing outputs are kept unless --force is given. AISD is
non-commercial: nothing written here may be committed or redistributed.
"""
from __future__ import annotations

import argparse
import gzip
import importlib.util
import json
import struct
import sys
import time
from pathlib import Path

try:
    import numpy as np
except ImportError:  # pragma: no cover
    sys.exit("convert_aisd.py needs numpy:  python3 -m pip install numpy")

_spec = importlib.util.spec_from_file_location("fetch_aisd", Path(__file__).with_name("fetch_aisd.py"))
fetch_aisd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fetch_aisd)

LESION_LABELS = (1, 2, 3, 5)
LABEL_NAMES = {1: "remote", 2: "clearAcute", 3: "blurredAcute", 4: "invisibleAcute", 5: "infarct"}
PNG_WINDOW = (-10.0, 90.0)   # found by matching PNGs against the DICOM values; checked again for every scan
AIR_HU = -1024
LONG_VR = fetch_aisd.LONG_VR
FIELDS = {
    (0x0002, 0x0010): "TransferSyntaxUID", (0x0008, 0x0060): "Modality", (0x0008, 0x0070): "Manufacturer",
    (0x0008, 0x1090): "ManufacturerModelName", (0x0010, 0x0040): "PatientSex", (0x0010, 0x1010): "PatientAge",
    (0x0018, 0x0050): "SliceThickness", (0x0018, 0x0060): "KVP", (0x0018, 0x1120): "GantryDetectorTilt",
    (0x0018, 0x1210): "ConvolutionKernel", (0x0020, 0x0013): "InstanceNumber", (0x0020, 0x0032): "ImagePositionPatient",
    (0x0020, 0x0037): "ImageOrientationPatient", (0x0028, 0x0002): "SamplesPerPixel", (0x0028, 0x0010): "Rows",
    (0x0028, 0x0011): "Columns", (0x0028, 0x0030): "PixelSpacing", (0x0028, 0x0100): "BitsAllocated",
    (0x0028, 0x0103): "PixelRepresentation", (0x0028, 0x1052): "RescaleIntercept", (0x0028, 0x1053): "RescaleSlope",
}
UNSIGNED_SHORT = {"SamplesPerPixel", "Rows", "Columns", "BitsAllocated", "PixelRepresentation"}


class ScanError(RuntimeError):
    pass


def read_slice(path: Path) -> dict:
    """FIELDS and the Hounsfield values of one uncompressed little-endian CT slice."""
    data = path.read_bytes()
    if data[128:132] != b"DICM":
        raise ScanError(f"{path.name} is not a DICOM file")
    found, offset, explicit, pixels = {}, 132, True, None
    while offset + 8 <= len(data):
        group, element = struct.unpack("<HH", data[offset:offset + 4])
        if group == 0x0002 or explicit:
            vr = data[offset + 4:offset + 6]
            if vr in LONG_VR:
                length, header = struct.unpack("<I", data[offset + 8:offset + 12])[0], 12
            else:
                length, header = struct.unpack("<H", data[offset + 6:offset + 8])[0], 8
        else:
            vr, length, header = b"", struct.unpack("<I", data[offset + 4:offset + 8])[0], 8
        start = offset + header
        if (group, element) == (0x7FE0, 0x0010):
            pixels = (start, length)
            break
        if length == 0xFFFFFFFF:
            end = data.find(b"\xfe\xff\xdd\xe0", start)
            if end < 0:
                break
            offset = end + 8
            continue
        name = FIELDS.get((group, element))
        if name:
            value = data[start:start + length]
            if name in UNSIGNED_SHORT:
                found[name] = struct.unpack("<H", value[:2])[0]
            else:
                found[name] = value.decode("ascii", "replace").strip(" \x00")
            if name == "TransferSyntaxUID":
                explicit = found[name] != "1.2.840.10008.1.2"
        offset = start + length
    if found.get("TransferSyntaxUID") not in ("1.2.840.10008.1.2", "1.2.840.10008.1.2.1"):
        raise ScanError(f"{path.name} uses a compressed or big-endian transfer syntax ({found.get('TransferSyntaxUID')})")
    rows, cols = found.get("Rows"), found.get("Columns")
    if pixels is None or not rows or not cols or found.get("BitsAllocated") != 16 or found.get("SamplesPerPixel", 1) != 1:
        raise ScanError(f"{path.name} has no 16-bit single-sample pixel data")
    if pixels[1] not in (0xFFFFFFFF, rows * cols * 2) or pixels[0] + rows * cols * 2 > len(data):
        raise ScanError(f"{path.name} has an unexpected pixel data length")
    stored = np.frombuffer(data, "<i2" if found.get("PixelRepresentation") else "<u2", rows * cols, pixels[0]).reshape(rows, cols)
    slope = float(found.get("RescaleSlope") or 1)
    intercept = float(found.get("RescaleIntercept") or 0)
    found["hu"] = stored.astype(np.float32) * slope + intercept
    return found


def numbers(text: str) -> np.ndarray:
    return np.array([float(v) for v in text.split("\\")], dtype=np.float64)


def shift_slice(image: np.ndarray, shift: float, axis: int, size: int, fill: float, nearest: bool) -> np.ndarray:
    """`image` moved by `shift` (>= 0) pixels along `axis` into an array `size` long on that axis.

    A fractional shift is a linear blend of the two whole-pixel shifts around
    it; `nearest` rounds instead, for labels.
    """
    moved = np.moveaxis(image, axis, 0).astype(np.float32)
    count = moved.shape[0]

    def placed(whole: int) -> np.ndarray:
        out = np.full((size,) + moved.shape[1:], fill, dtype=np.float32)
        out[whole:whole + count] = moved
        return out

    if nearest:
        result = placed(int(round(shift)))
    else:
        whole = int(np.floor(shift))
        part = float(shift - whole)
        result = placed(whole) if part < 1e-6 else placed(whole) * (1 - part) + placed(whole + 1) * part
    return np.moveaxis(result, 0, axis)


def rectify(slices: list[np.ndarray], positions: np.ndarray, x_dir: np.ndarray, y_dir: np.ndarray,
            spacing: tuple[float, float], fill: float, nearest: bool):
    """Stack slices of a possibly tilted acquisition into a rectangular volume.

    `positions` are the slices' ImagePositionPatient (LPS, mm). Returns the
    volume indexed [slice, row, column], the LPS position of its first voxel,
    the mean slice step along the slice normal, the largest in-plane shift in
    pixels and the largest slice misplacement in mm from using the mean step.
    """
    normal = np.cross(x_dir, y_dir)
    delta = positions - positions[0]
    along_x, along_y, along_n = delta @ x_dir, delta @ y_dir, delta @ normal
    count = len(slices)
    step = float(along_n[-1] / (count - 1)) if count > 1 else 1.0
    if count > 1 and (abs(step) < 1e-3 or np.any(np.diff(along_n) * np.sign(step) <= 0)):
        raise ScanError("slice positions are not ordered along the slice normal")
    offset_max = float(np.abs(along_n - step * np.arange(count)).max()) if count > 1 else 0.0
    col_shift = (along_x - along_x.min()) / spacing[1]
    row_shift = (along_y - along_y.min()) / spacing[0]
    rows, cols = slices[0].shape
    out_rows = rows + int(np.ceil(row_shift.max() - 1e-6))
    out_cols = cols + int(np.ceil(col_shift.max() - 1e-6))
    volume = np.empty((count, out_rows, out_cols), dtype=np.float32)
    for k, image in enumerate(slices):
        moved = image if out_rows == rows else shift_slice(image, row_shift[k], 0, out_rows, fill, nearest)
        volume[k] = moved if out_cols == cols else shift_slice(moved, col_shift[k], 1, out_cols, fill, nearest)
    origin = positions[0] + x_dir * along_x.min() + y_dir * along_y.min()
    return volume, origin, step, float(max(row_shift.max(), col_shift.max())), offset_max


def nifti_bytes(volume: np.ndarray, affine: np.ndarray, datatype: str, description: str) -> bytes:
    """A NIfTI-1 file. `volume` is indexed [k, j, i]; `affine` maps voxel (i, j, k) to RAS mm."""
    code, bits = {"int16": (4, 16), "uint8": (2, 8)}[datatype]
    nz, ny, nx = volume.shape
    header = bytearray(352)
    struct.pack_into("<i", header, 0, 348)
    struct.pack_into("<8h", header, 40, 3, nx, ny, nz, 1, 1, 1, 1)
    struct.pack_into("<hh", header, 70, code, bits)
    spacing = [float(np.linalg.norm(affine[:3, axis])) for axis in range(3)]
    struct.pack_into("<8f", header, 76, 1.0, *spacing, 0, 0, 0, 0)
    struct.pack_into("<f", header, 108, 352.0)
    struct.pack_into("<ff", header, 112, 1.0, 0.0)
    header[123] = 2  # xyzt_units: millimetres
    header[148:148 + len(description[:79])] = description[:79].encode("ascii", "replace")
    struct.pack_into("<hh", header, 252, 0, 1)  # qform_code 0, sform_code 1 (scanner)
    for row in range(3):
        struct.pack_into("<4f", header, 280 + 16 * row, *[float(v) for v in affine[row]])
    header[344:348] = b"n+1\x00"
    return bytes(header) + np.ascontiguousarray(volume, dtype="<i2" if datatype == "int16" else "u1").tobytes()


def write_gz(path: Path, payload: bytes) -> None:
    with path.open("wb") as handle, gzip.GzipFile(fileobj=handle, mode="wb", compresslevel=6, mtime=0, filename="") as packed:
        packed.write(payload)


def find_ct_folder(dicom_root: Path, scan: str, slices_expected: int) -> Path:
    """The scan's CT folder; when several archives hold the scan, the one with as many slices as there are mask PNGs."""
    folders = sorted(p for p in dicom_root.glob(f"*/{scan}/CT") if p.is_dir())
    if not folders:
        raise ScanError("no CT DICOM folder")
    matching = [p for p in folders if len(list(p.glob("*.dcm"))) == slices_expected]
    if not matching:
        raise ScanError(f"{' and '.join(str(len(list(p.glob('*.dcm')))) for p in folders)} DICOM slices but {slices_expected} PNG slices")
    return matching[-1]  # the later archive repairs the earlier one


def convert_scan(scan: str, extracted: Path, out: Path) -> dict:
    mask_files = sorted((extracted / "mask" / "mask" / scan).glob("*.png"))
    image_files = sorted((extracted / "image" / "image" / scan).glob("*.png"))
    if not mask_files or len(mask_files) != len(image_files):
        raise ScanError(f"{len(image_files)} image PNGs and {len(mask_files)} mask PNGs")
    folder = find_ct_folder(extracted / "dicom", scan, len(mask_files))
    slices = [read_slice(p) for p in sorted(folder.glob("*.dcm"))]
    if any(s.get("Modality") != "CT" for s in slices):
        raise ScanError("the CT folder holds another modality")
    slices.sort(key=lambda s: int(s["InstanceNumber"]))
    if [int(s["InstanceNumber"]) for s in slices] != list(range(1, len(slices) + 1)):
        raise ScanError("instance numbers are not 1..n, so slices cannot be paired with the PNGs")
    first = slices[0]
    same = ("ImageOrientationPatient", "PixelSpacing", "Rows", "Columns", "RescaleSlope", "RescaleIntercept")
    if any(s.get(key) != first.get(key) for s in slices for key in same):
        raise ScanError("slices of the series differ in orientation, spacing, size or rescale")
    orientation = numbers(first["ImageOrientationPatient"])
    x_dir, y_dir = orientation[:3], orientation[3:]
    row_spacing, col_spacing = (float(v) for v in numbers(first["PixelSpacing"]))
    positions = np.array([numbers(s["ImagePositionPatient"]) for s in slices])

    labels_raw = []
    for path in mask_files:
        pixels = fetch_aisd.png_pixels(path)
        if pixels is None or len(pixels) != first["Rows"] * first["Columns"]:
            raise ScanError(f"mask {path.name} is not an 8-bit grey PNG of the CT's size")
        labels_raw.append(np.frombuffer(pixels, np.uint8).reshape(first["Rows"], first["Columns"]))
    unknown = sorted(set(np.unique(np.stack(labels_raw)).tolist()) - {0, 1, 2, 3, 4, 5})
    if unknown:
        raise ScanError(f"mask values outside 0..5: {unknown}")

    # The image PNGs must be this series through the -10..90 HU window, slice for slice.
    png_error = 0.0
    for index in sorted({0, len(slices) // 2, len(slices) - 1}):
        pixels = fetch_aisd.png_pixels(image_files[index])
        if pixels is None:
            raise ScanError(f"image {image_files[index].name} is not an 8-bit grey PNG")
        png = np.frombuffer(pixels, np.uint8).reshape(first["Rows"], first["Columns"]).astype(np.float32)
        rebuilt = np.round(np.clip((slices[index]["hu"] - PNG_WINDOW[0]) / (PNG_WINDOW[1] - PNG_WINDOW[0]), 0, 1) * 255)
        png_error = max(png_error, float(np.abs(rebuilt - png).mean()))
    if png_error > 3.0:
        raise ScanError(f"the image PNGs do not match the DICOM slices (mean grey-level difference {png_error:.1f})")

    hu, origin, step, shift_px, offset_max = rectify([s["hu"] for s in slices], positions, x_dir, y_dir,
                                                    (row_spacing, col_spacing), AIR_HU, nearest=False)
    labels, *_ = rectify(labels_raw, positions, x_dir, y_dir, (row_spacing, col_spacing), 0, nearest=True)
    # dcm2niix layout: flip rows, so the first row is the last DICOM row.
    hu, labels = hu[:, ::-1, :], labels[:, ::-1, :]
    rows = hu.shape[1]
    normal = np.cross(x_dir, y_dir)
    lps = np.eye(4)
    lps[:3, 0] = x_dir * col_spacing
    lps[:3, 1] = -y_dir * row_spacing
    lps[:3, 2] = normal * step
    lps[:3, 3] = origin + y_dir * row_spacing * (rows - 1)
    affine = np.diag([-1.0, -1.0, 1.0, 1.0]) @ lps

    hu_int = np.clip(np.round(hu), -32768, 32767).astype(np.int16)
    labels_int = labels.astype(np.uint8)
    target = out / scan
    target.mkdir(parents=True, exist_ok=True)
    write_gz(target / "ct.nii.gz", nifti_bytes(hu_int, affine, "int16", f"AISD {scan} CT, Hounsfield units"))
    write_gz(target / "labels.nii.gz", nifti_bytes(labels_int, affine, "uint8", f"AISD {scan} labels 1-5"))

    voxel_ml = row_spacing * col_spacing * abs(step) / 1000.0
    counts = {int(v): int(n) for v, n in zip(*np.unique(labels_int, return_counts=True)) if v}
    raw_counts = {int(v): int(n) for v, n in zip(*np.unique(np.stack(labels_raw), return_counts=True)) if v}
    if counts != raw_counts:
        raise ScanError("label voxels were lost or gained while stacking the masks")
    age = first.get("PatientAge", "")
    return {
        "id": scan,
        "split": "test" if scan in fetch_aisd.TEST_IDS else "train",
        "dims": [int(hu.shape[2]), int(hu.shape[1]), int(hu.shape[0])],
        "spacingMm": [round(col_spacing, 4), round(row_spacing, 4), round(abs(step), 3)],
        "sliceThicknessMm": float(first["SliceThickness"]) if first.get("SliceThickness") else None,
        "sliceOffsetMaxMm": round(offset_max, 2),
        "gantryTiltDeg": float(first["GantryDetectorTilt"]) if first.get("GantryDetectorTilt") else None,
        "tiltShiftMaxPx": round(shift_px, 1),
        "lesionMl": round(sum(counts.get(v, 0) for v in LESION_LABELS) * voxel_ml, 2),
        "labelMl": {LABEL_NAMES[v]: round(n * voxel_ml, 2) for v, n in sorted(counts.items())},
        "pngCheckMeanGreyDiff": round(png_error, 3),
        "manufacturer": first.get("Manufacturer"), "model": first.get("ManufacturerModelName"),
        "kernel": first.get("ConvolutionKernel"), "kvp": first.get("KVP"),
        "ageYears": int(age[:3]) if len(age) == 4 and age[:3].isdigit() and age[3] == "Y" else None,
        "sex": first.get("PatientSex") or None,
        "dicomArchive": folder.parts[-3],
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--aisd", required=True, type=Path, help="the folder fetch_aisd.py wrote (holds extracted/)")
    parser.add_argument("--out", type=Path, help="output folder (default: AISD/nifti)")
    parser.add_argument("--split", choices=("all", "test", "train"), default="all")
    parser.add_argument("--scans", nargs="*", help="only these scan ids")
    parser.add_argument("--limit", type=int, default=0, help="convert at most this many scans not yet converted, then stop")
    parser.add_argument("--force", action="store_true", help="convert again even when the outputs exist")
    args = parser.parse_args(argv)

    aisd = args.aisd.expanduser().resolve()
    extracted = aisd / "extracted"
    out = (args.out.expanduser().resolve() if args.out else aisd / "nifti")
    repo = Path(__file__).resolve().parents[3]
    if out == repo or repo in out.parents:
        print("Choose an output folder outside the repository: the dataset must not be committed.", file=sys.stderr)
        return 2
    if not (extracted / "mask" / "mask").is_dir() or not (extracted / "dicom").is_dir():
        print(f"{extracted} does not hold mask/ and dicom/. Run fetch_aisd.py --with-dicom first.", file=sys.stderr)
        return 2
    out.mkdir(parents=True, exist_ok=True)
    index_path = out / "index.json"
    index = json.loads(index_path.read_text()) if index_path.exists() else {"dataset": "AISD", "scans": {}, "failed": {}}

    scans = sorted(p.name for p in (extracted / "mask" / "mask").iterdir() if p.is_dir())
    if args.scans:
        scans = [s for s in scans if s in set(args.scans)]
    if args.split != "all":
        scans = [s for s in scans if (s in fetch_aisd.TEST_IDS) == (args.split == "test")]
    done = 0
    started = time.time()
    for scan in scans:
        ready = (out / scan / "ct.nii.gz").exists() and (out / scan / "labels.nii.gz").exists() and scan in index["scans"]
        if ready and not args.force:
            continue
        if args.limit and done >= args.limit:
            break
        try:
            index["scans"][scan] = convert_scan(scan, extracted, out)
            index["failed"].pop(scan, None)
        except ScanError as error:
            index["failed"][scan] = str(error)
            index["scans"].pop(scan, None)
            print(f"  ! {scan}: {error}")
        done += 1
        if done % 10 == 0:
            index_path.write_text(json.dumps(index, indent=1, sort_keys=True) + "\n")
            print(f"  {done} scans in {time.time() - started:.0f} s", flush=True)
    index.update({"lesionLabels": list(LESION_LABELS), "labelNames": {str(k): v for k, v in LABEL_NAMES.items()},
                  "pngWindowHu": list(PNG_WINDOW), "terms": fetch_aisd.TERMS})
    index_path.write_text(json.dumps(index, indent=1, sort_keys=True) + "\n")
    records = list(index["scans"].values())
    remaining = [s for s in scans if s not in index["scans"] and s not in index["failed"]]
    print(f"\n{index_path}: {len(records)} scans converted "
          f"({sum(r['split'] == 'test' for r in records)} test, {sum(r['split'] == 'train' for r in records)} train), "
          f"{len(index['failed'])} failed, {len(remaining)} of this selection still to do.")
    for scan, reason in sorted(index["failed"].items()):
        print(f"  failed {scan}: {reason}")
    print("Non-commercial terms apply. Do not commit or redistribute these files.")
    return 0 if not remaining else 3


if __name__ == "__main__":
    sys.exit(main())
