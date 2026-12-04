#!/usr/bin/env python3
"""Fetch and check the AISD acute-stroke CT dataset for CALMaR's CT benchmark.

AISD (Liang et al., MICCAI 2021; https://github.com/GriffinLiang/AISD) holds
397 non-contrast head CT scans taken within 24 hours of symptom onset, with
infarcts contoured using a later DWI as the reference. Its terms: "This dataset
is made freely available to academic and non-academic entities for
non-commercial purposes such as academic research, teaching, scientific
publications, or personal experimentation." Nothing fetched here may be
committed to this repository or redistributed.

The script needs only the Python standard library. It

  1. downloads image.zip and mask.zip (and, with --with-dicom, the four DICOM
     archives) from the dataset's Google Drive links into OUT/downloads,
     or takes archives you downloaded yourself from --zips;
  2. records each archive's size and SHA-256 in OUT/aisd-manifest.json and
     refuses an archive that later differs from the recorded one;
  3. unpacks them under OUT/extracted without letting a member escape it;
  4. writes OUT/aisd-summary.json: what the archives contain (folders, file
     types, image sizes and bit depths), which scans belong to the published
     52-scan test split, how the PNG slices are windowed, which labels the
     masks use, and the acquisition fields of the DICOM headers (geometry,
     rescale, window, scanner; never names, identifiers or dates).

    python3 scripts/fetch_aisd.py --out ~/data/aisd
    python3 scripts/fetch_aisd.py --out ~/data/aisd --zips ~/Downloads
    python3 scripts/fetch_aisd.py --out ~/data/aisd --with-dicom

If Google Drive answers with a web page instead of the file (it does this when
a file's download quota is used up), open the printed link in a browser, save
the file, and run again with --zips pointing at the folder you saved it to.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import struct
import sys
import tarfile
import zlib
import urllib.parse
import urllib.request
import zipfile
from collections import Counter
from datetime import date
from pathlib import Path

SOURCE = "https://github.com/GriffinLiang/AISD"
TERMS = ("This dataset is made freely available to academic and non-academic entities for non-commercial purposes "
         "such as academic research, teaching, scientific publications, or personal experimentation.")
CITATION = ("Liang K, Han K, Li X, et al. Symmetry-Enhanced Attention Network for Acute Ischemic Infarct "
            "Segmentation with Non-Contrast CT Images. MICCAI 2021.")
# Google Drive file ids as printed in the dataset README (read 2026-11-26).
ARCHIVES = {
    "image.zip": "157f9aE3ZhRSdIuIbP2PRG8ub9JJWvMGk",
    "mask.zip": "1d08fFpEvK4D6YTKfRlNuv_OlIxigZxl6",
}
DICOM_ARCHIVES = {
    "dicom-0.tar.gz": "1WZdjvq0ZFPnNpbhfxadIYPcbWpdjgM-n",
    "dicom-1.tar.gz": "1CBVHFq8m3-FjG3-aCRfkUMzgHsfheTLd",
    "dicom-2.tar.gz": "1ZBK93GfTwpfJTv5DlD2vhZnbO5JXpwrz",
    "dicom-3.tar.gz": "1mRKPp9hvMCGb5QVUuCG-ELL-zBiHLxun",
}
# The README gives "aisd" as the password of the shares; some archives are also encrypted with it.
PASSWORD = b"aisd"
# "The data ids in test set are ..." (52 scans; the other 345 train and validate).
TEST_IDS = frozenset("""
0073410 0072723 0226290 0537908 0538058 0091415 0538780 0073540 0226188 0226258 0226314 0091507 0226298
0538975 0226257 0226142 0072681 0091538 0538983 0537961 0091646 0072765 0226137 0091621 0091458 0021822
0538319 0226133 0091657 0537925 0073489 0538502 0091476 0226136 0538532 0073312 0539025 0226309 0226307
0091383 0021092 0537990 0226299 0073060 0538505 0073424 0091534 0226125 0072691 0538425 0226199 0226261
""".split())


class FetchError(RuntimeError):
    pass


def browser_link(file_id: str) -> str:
    return f"https://drive.google.com/file/d/{file_id}/view"


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def archive_kind(path: Path) -> str:
    """What a file is by its first bytes: zip, gzip, tar, 7z, rar, html or unknown. Names are not trusted."""
    with path.open("rb") as handle:
        head = handle.read(512)
    if head.startswith(b"PK\x03\x04") or head.startswith(b"PK\x05\x06"):
        return "zip"
    if head.startswith(b"\x1f\x8b"):
        return "gzip"
    if head.startswith(b"7z\xbc\xaf\x27\x1c"):
        return "7z"
    if head.startswith(b"Rar!\x1a\x07"):
        return "rar"
    if head[257:262] == b"ustar":
        return "tar"
    if head.lstrip()[:1] == b"<" and b"html" in head.lower():
        return "html"
    return "unknown"


def _stream(url: str, dest: Path) -> None:
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (calmar fetch_aisd.py)"})
    with urllib.request.urlopen(request, timeout=120) as response, dest.open("wb") as handle:
        total = int(response.headers.get("Content-Length") or 0)
        done = 0
        while True:
            block = response.read(1 << 20)
            if not block:
                break
            handle.write(block)
            done += len(block)
            if total:
                print(f"\r  {dest.name.removesuffix('.part')}: {done / 1e6:7.1f} / {total / 1e6:.1f} MB", end="", flush=True)
            else:
                print(f"\r  {dest.name.removesuffix('.part')}: {done / 1e6:7.1f} MB", end="", flush=True)
    print()


def download(name: str, file_id: str, dest: Path) -> None:
    """Download one Google Drive file, following the large-file confirmation form once.

    Whatever arrives is kept unless it is a web page: an archive is identified
    by its content afterwards, because not every AISD file is what its name says.
    """
    part = dest.with_name(dest.name + ".part")
    base = "https://drive.usercontent.google.com/download"
    query = {"id": file_id, "export": "download", "confirm": "t"}
    for attempt in range(2):
        _stream(f"{base}?{urllib.parse.urlencode(query)}", part)
        if archive_kind(part) != "html":
            part.replace(dest)
            return
        page = part.read_bytes()[:200000].decode("utf-8", "replace")
        part.unlink()
        # The "can't scan for viruses" page carries the real parameters in a form.
        fields = dict(re.findall(r'name="([^"]+)"\s+value="([^"]*)"', page))
        if attempt == 0 and fields.get("uuid"):
            query = {"id": file_id, "export": "download", "confirm": fields.get("confirm", "t"), "uuid": fields["uuid"]}
            continue
        break
    raise FetchError(
        f"Google Drive did not return {name} (it sent a web page, usually a download-quota notice).\n"
        f"  Open {browser_link(file_id)} in a browser, save the file, then run again with --zips <that folder>.")


def safe_target(root: Path, member: str) -> Path:
    target = (root / member).resolve()
    if root.resolve() != target and root.resolve() not in target.parents:
        raise FetchError(f"Refusing an archive member that leaves the output folder: {member}")
    return target


def extract_zip(archive: Path, root: Path) -> int:
    count = 0
    with zipfile.ZipFile(archive) as bundle:
        for info in bundle.infolist():
            target = safe_target(root, info.filename)
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            try:
                source = bundle.open(info, pwd=PASSWORD if info.flag_bits & 0x1 else None)
            except (RuntimeError, NotImplementedError) as error:
                raise FetchError(
                    f"{archive.name} uses encryption Python cannot open ({error}). Unpack it yourself with the "
                    f"password \"{PASSWORD.decode()}\" into {root} and run again with --skip-extract.") from error
            with source, target.open("wb") as handle:
                shutil.copyfileobj(source, handle, 1 << 20)
            count += 1
    return count


def extract_tar(archive: Path, root: Path) -> int:
    count = 0
    try:
        bundle = tarfile.open(archive, "r:*")
    except tarfile.ReadError as error:
        raise FetchError(f"{archive.name} is compressed but holds no tar archive ({error}).") from error
    with bundle:
        for member in bundle:
            if not (member.isfile() or member.isdir()):
                continue  # no links or devices
            target = safe_target(root, member.name)
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with bundle.extractfile(member) as source, target.open("wb") as handle:
                shutil.copyfileobj(source, handle, 1 << 20)
            count += 1
    return count


def png_info(path: Path) -> dict | None:
    with path.open("rb") as handle:
        head = handle.read(26)
    if len(head) < 26 or head[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    width, height, depth, colour = struct.unpack(">IIBB", head[16:26])
    return {"width": width, "height": height, "bitDepth": depth,
            "colourType": {0: "grey", 2: "rgb", 3: "palette", 4: "grey+alpha", 6: "rgba"}.get(colour, colour)}


def describe(path: Path) -> dict:
    info = {"bytes": path.stat().st_size}
    suffix = "".join(path.suffixes[-2:]).lower() if path.name.lower().endswith(".nii.gz") else path.suffix.lower()
    if suffix == ".png":
        info.update(png_info(path) or {})
    elif suffix == ".nii":
        with path.open("rb") as handle:
            head = handle.read(348)
        if len(head) == 348:
            order = "<" if struct.unpack("<i", head[:4])[0] == 348 else ">"
            dim = struct.unpack(order + "8h", head[40:56])
            info.update({"dims": list(dim[1:1 + dim[0]]), "datatype": struct.unpack(order + "h", head[70:72])[0],
                         "spacing": [round(v, 4) for v in struct.unpack(order + "8f", head[76:108])[1:4]],
                         "sclSlope": struct.unpack(order + "f", head[112:116])[0],
                         "sclInter": struct.unpack(order + "f", head[116:120])[0]})
    return info


def png_pixels(path: Path) -> bytes | None:
    """Pixels of an 8-bit greyscale, non-interlaced PNG, row after row. None for any other PNG."""
    data = path.read_bytes()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    width, height, depth, colour, _, _, interlace = struct.unpack(">IIBBBBB", data[16:29])
    if (depth, colour, interlace) != (8, 0, 0):
        return None
    packed, offset = [], 8
    while offset + 8 <= len(data):
        length, kind = struct.unpack(">I4s", data[offset:offset + 8])
        if kind == b"IDAT":
            packed.append(data[offset + 8:offset + 8 + length])
        offset += 12 + length
    raw = zlib.decompress(b"".join(packed))
    out = bytearray(width * height)
    previous = bytes(width)
    for y in range(height):
        start = y * (width + 1)
        kind, line = raw[start], bytearray(raw[start + 1:start + 1 + width])
        if kind and not any(line) and (kind == 1 or not any(previous)):
            kind = 0       # an all-zero row over an all-zero row (or a Sub row) decodes to zeros: most mask rows
        if kind == 1:      # Sub
            for x in range(1, width):
                line[x] = (line[x] + line[x - 1]) & 255
        elif kind == 2:    # Up
            if any(previous):
                line = bytearray((a + b) & 255 for a, b in zip(line, previous))
        elif kind == 3:    # Average
            left = 0
            for x in range(width):
                left = line[x] = (line[x] + ((left + previous[x]) >> 1)) & 255
        elif kind == 4:    # Paeth
            left = upper_left = 0
            for x in range(width):
                up = previous[x]
                estimate = left + up - upper_left
                a, b, c = abs(estimate - left), abs(estimate - up), abs(estimate - upper_left)
                predictor = left if a <= b and a <= c else up if b <= c else upper_left
                left = line[x] = (line[x] + predictor) & 255
                upper_left = up
        elif kind != 0:
            return None
        out[y * width:(y + 1) * width] = line
        previous = bytes(line)
    return bytes(out)


def scan_folders(top: Path) -> dict[str, Path]:
    """Scan id -> folder, for folders named by a 7-digit id."""
    return {p.name: p for p in sorted(top.rglob("*")) if p.is_dir() and re.fullmatch(r"\d{7}", p.name)}


def evenly(items: list, count: int) -> list:
    if count <= 0 or len(items) <= count:
        return items
    return [items[round(i * (len(items) - 1) / (count - 1))] for i in range(count)] if count > 1 else items[:1]


def inspect_pixels(root: Path, image_scans: int, mask_scans: int) -> dict:
    """How the image PNGs are windowed and which labels the mask PNGs use, on a spread of scans."""
    report = {}
    images = scan_folders(root / "image") if (root / "image").is_dir() else {}
    masks = scan_folders(root / "mask") if (root / "mask").is_dir() else {}
    if images:
        histogram, slices = [0] * 256, 0
        chosen = evenly(sorted(images), image_scans)
        for index, scan in enumerate(chosen, 1):
            print(f"\r  reading image pixels: scan {index}/{len(chosen)}", end="", flush=True)
            for path in sorted(images[scan].glob("*.png")):
                pixels = png_pixels(path)
                if pixels is None:
                    continue
                slices += 1
                for value, n in enumerate(pixels.count(bytes([v])) for v in range(256)):
                    histogram[value] += n
        print()
        total = sum(histogram) or 1
        inside = histogram[1:255]
        cumulative, levels = 0, {}
        for value, n in enumerate(inside, 1):
            cumulative += n
            for name, share in (("p05", 0.05), ("p25", 0.25), ("p50", 0.5), ("p75", 0.75), ("p95", 0.95)):
                if name not in levels and cumulative >= share * (sum(inside) or 1):
                    levels[name] = value
        report["image"] = {
            "scansRead": len(chosen), "slicesRead": slices,
            "fractionAt0": round(histogram[0] / total, 4), "fractionAt255": round(histogram[255] / total, 4),
            "distinctValues": sum(1 for n in histogram if n),
            "percentilesBetween1And254": levels,
            "histogram16Bins": [round(sum(histogram[i:i + 16]) / total, 4) for i in range(0, 256, 16)],
        }
    if masks:
        labels, per_scan, empty_scans, lesion_slices, slices = Counter(), [], 0, 0, 0
        chosen = evenly(sorted(masks), mask_scans)
        only_invisible = 0
        for index, scan in enumerate(chosen, 1):
            if index % 10 == 0 or index == len(chosen):
                print(f"\r  reading mask pixels: scan {index}/{len(chosen)}", end="", flush=True)
            scan_labels = Counter()
            for path in sorted(masks[scan].glob("*.png")):
                pixels = png_pixels(path)
                if pixels is None:
                    continue
                slices += 1
                found = {value: pixels.count(bytes([value])) for value in set(pixels) if value}
                lesion_slices += bool(found)
                scan_labels.update(found)
            labels.update(scan_labels)
            lesion = sum(n for value, n in scan_labels.items() if value in (1, 2, 3, 5))
            per_scan.append(lesion)
            empty_scans += not scan_labels
            only_invisible += bool(scan_labels) and set(scan_labels) == {4}
        print()
        ordered = sorted(per_scan)
        report["mask"] = {
            "scansRead": len(chosen), "slicesRead": slices, "slicesWithAnyLabel": lesion_slices,
            "labelPixelCounts": {str(value): n for value, n in sorted(labels.items())},
            "scansWithNoLabel": empty_scans, "scansWithOnlyLabel4Invisible": only_invisible,
            "lesionPixelsPerScanLabels1235": {"min": ordered[0], "p25": ordered[len(ordered) // 4], "median": ordered[len(ordered) // 2],
                                               "p75": ordered[3 * len(ordered) // 4], "max": ordered[-1]} if ordered else None,
        }
    if images and masks:
        report["scanIds"] = {"imageOnly": sorted(set(images) - set(masks)), "maskOnly": sorted(set(masks) - set(images)),
                             "slicesDiffer": sorted(s for s in set(images) & set(masks)
                                                    if len(list(images[s].glob("*.png"))) != len(list(masks[s].glob("*.png"))))[:20]}
    return report


# Acquisition fields only: no names, identifiers, dates or times are read into the summary.
DICOM_FIELDS = {
    (0x0002, 0x0010): "TransferSyntaxUID", (0x0008, 0x0060): "Modality", (0x0008, 0x0070): "Manufacturer",
    (0x0008, 0x1090): "ManufacturerModelName", (0x0018, 0x0050): "SliceThickness", (0x0018, 0x0060): "KVP",
    (0x0018, 0x1120): "GantryDetectorTilt", (0x0018, 0x1210): "ConvolutionKernel", (0x0020, 0x0037): "ImageOrientationPatient",
    (0x0028, 0x0010): "Rows", (0x0028, 0x0011): "Columns", (0x0028, 0x0030): "PixelSpacing",
    (0x0028, 0x0100): "BitsAllocated", (0x0028, 0x0101): "BitsStored", (0x0028, 0x0103): "PixelRepresentation",
    (0x0028, 0x1050): "WindowCenter", (0x0028, 0x1051): "WindowWidth",
    (0x0028, 0x1052): "RescaleIntercept", (0x0028, 0x1053): "RescaleSlope",
}
LONG_VR = {b"OB", b"OW", b"OF", b"SQ", b"UT", b"UN", b"OD", b"OL", b"UC", b"UR", b"OV", b"SV", b"UV"}


def dicom_fields(path: Path) -> dict | None:
    """The DICOM_FIELDS of one file (little-endian transfer syntaxes), or None if it is not DICOM."""
    with path.open("rb") as handle:
        data = handle.read(1 << 18)
    if len(data) < 140 or data[128:132] != b"DICM":
        return None
    found, offset, explicit = {}, 132, True
    while offset + 8 <= len(data):
        group, element = struct.unpack("<HH", data[offset:offset + 4])
        if group >= 0x7FE0:
            break
        in_meta = group == 0x0002
        if in_meta or explicit:
            vr = data[offset + 4:offset + 6]
            if vr in LONG_VR:
                length, header = struct.unpack("<I", data[offset + 8:offset + 12])[0], 12
            else:
                length, header = struct.unpack("<H", data[offset + 6:offset + 8])[0], 8
        else:
            vr, length, header = b"", struct.unpack("<I", data[offset + 4:offset + 8])[0], 8
        start = offset + header
        if length == 0xFFFFFFFF:  # a sequence of undefined length: skip to its delimiter
            end = data.find(b"\xfe\xff\xdd\xe0", start)
            if end < 0:
                break
            offset = end + 8
            continue
        value = data[start:start + length]
        name = DICOM_FIELDS.get((group, element))
        if name:
            if vr == b"US" or (not vr and name in ("Rows", "Columns", "BitsAllocated", "BitsStored", "PixelRepresentation")):
                found[name] = struct.unpack("<H", value[:2])[0] if len(value) >= 2 else None
            else:
                found[name] = value.decode("ascii", "replace").strip(" \x00")
            if name == "TransferSyntaxUID":
                explicit = found[name] != "1.2.840.10008.1.2"
        offset = start + length
    return found


def inspect_dicom(root: Path, scans: int) -> dict | None:
    """Acquisition fields across a spread of scans: one header per scan, and files per scan."""
    top = root / "dicom"
    if not top.is_dir():
        return None
    by_scan: dict[str, list[Path]] = {}
    for path in top.rglob("*"):
        if path.is_file() and not path.name.startswith("."):
            scan = next((part for part in path.relative_to(top).parts if re.fullmatch(r"\d{7}", part)), None)
            by_scan.setdefault(scan or str(path.parent.relative_to(top)), []).append(path)
    values: dict[str, Counter] = {}
    not_dicom, read = 0, 0
    for scan in evenly(sorted(by_scan), scans):
        fields = dicom_fields(sorted(by_scan[scan])[len(by_scan[scan]) // 2])
        if fields is None:
            not_dicom += 1
            continue
        read += 1
        for name, value in fields.items():
            values.setdefault(name, Counter())[str(value)] += 1
    counts = sorted(len(files) for files in by_scan.values())
    return {
        "scanFolders": len(by_scan), "headersRead": read, "notDicom": not_dicom,
        "filesPerScan": {"min": counts[0], "median": counts[len(counts) // 2], "max": counts[-1]} if counts else None,
        "layoutExample": [str(p.relative_to(root)) for p in sorted(next(iter(by_scan.values())))[:2]] if by_scan else [],
        "fields": {name: dict(counter.most_common(8)) for name, counter in sorted(values.items())},
    }


def summarise(root: Path) -> dict:
    """What was unpacked: per top-level folder, file types, scan ids and one described example of each type."""
    summary = {}
    for top in sorted(p for p in root.iterdir() if p.is_dir()):
        files = [p for p in top.rglob("*") if p.is_file() and not p.name.startswith(".")]
        types = Counter(("".join(p.suffixes[-2:]) if p.name.lower().endswith(".nii.gz") else p.suffix).lower() or "(none)" for p in files)
        ids = Counter()
        for path in files:
            match = next((part for part in path.relative_to(top).parts if re.fullmatch(r"\d{7}", Path(part).stem.split("_")[0])), None)
            if match:
                ids[Path(match).stem.split("_")[0]] += 1
        examples = {}
        for path in sorted(files):
            key = ("".join(path.suffixes[-2:]) if path.name.lower().endswith(".nii.gz") else path.suffix).lower() or "(none)"
            examples.setdefault(key, {"path": str(path.relative_to(root)), **describe(path)})
        per_scan = sorted(ids.values())
        summary[top.name] = {
            "files": len(files),
            "fileTypes": dict(types.most_common()),
            "scans": len(ids),
            "filesPerScan": {"min": per_scan[0], "median": per_scan[len(per_scan) // 2], "max": per_scan[-1]} if per_scan else None,
            "testScans": len(TEST_IDS & set(ids)),
            "trainScans": len(set(ids) - TEST_IDS),
            "testIdsMissing": sorted(TEST_IDS - set(ids)) if ids else None,
            "layoutExample": [str(p.relative_to(root)) for p in sorted(files)[:3]],
            "examples": examples,
        }
    return summary


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", required=True, type=Path, help="folder for the dataset (outside this repository)")
    parser.add_argument("--zips", type=Path, help="folder holding archives you downloaded yourself; nothing is fetched")
    parser.add_argument("--with-dicom", action="store_true", help="also fetch and unpack the four DICOM archives")
    parser.add_argument("--skip-extract", action="store_true", help="do not unpack; summarise what is already under OUT/extracted")
    parser.add_argument("--accept-changed", action="store_true", help="record a new checksum when an archive differs from the manifest")
    parser.add_argument("--image-scans", type=int, default=12, help="scans whose image pixels are read for the windowing summary (0 = all; default 12)")
    parser.add_argument("--mask-scans", type=int, default=0, help="scans whose mask pixels are read for the label summary (0 = all, the default)")
    args = parser.parse_args(argv)

    out = args.out.expanduser().resolve()
    repo = Path(__file__).resolve().parents[3]
    if out == repo or repo in out.parents:
        print("Choose --out outside the repository: the dataset must not be committed.", file=sys.stderr)
        return 2
    downloads = out / "downloads"
    extracted = out / "extracted"
    downloads.mkdir(parents=True, exist_ok=True)
    extracted.mkdir(parents=True, exist_ok=True)
    manifest_path = out / "aisd-manifest.json"
    manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else {"files": {}}
    wanted = dict(ARCHIVES, **(DICOM_ARCHIVES if args.with_dicom else {}))
    problems: dict[str, str] = {}

    for name, file_id in wanted.items():
        try:
            supplied = args.zips.expanduser() / name if args.zips else None
            path = supplied if supplied and supplied.exists() else downloads / name
            if not path.exists():
                if args.zips and name in ARCHIVES:
                    raise FetchError(f"{name} is not in {args.zips}. Download it from {browser_link(file_id)}")
                print(f"Downloading {name} from Google Drive ...")
                download(name, file_id, path)
            kind = archive_kind(path)
            entry = {"bytes": path.stat().st_size, "sha256": sha256_of(path), "kind": kind, "source": browser_link(file_id)}
            known = manifest["files"].get(name)
            changed = bool(known) and (known["sha256"], known["bytes"]) != (entry["sha256"], entry["bytes"])
            if changed and not args.accept_changed:
                raise FetchError(f"{name} differs from the archive recorded in {manifest_path.name} "
                                 f"({known['sha256'][:12]}… then, {entry['sha256'][:12]}… now). "
                                 "Pass --accept-changed if the dataset was updated.")
            print(f"  {name}: {entry['bytes'] / 1e6:.1f} MB  {kind}  sha256 {entry['sha256']}")
            target = extracted / ("dicom" if name.startswith("dicom") else Path(name).stem)
            if kind == "html":
                raise FetchError(f"{path} is a web page, not an archive. Delete it and download {browser_link(file_id)} in a browser.")
            if kind not in ("zip", "gzip", "tar"):
                with path.open("rb") as handle:
                    head = handle.read(16).hex(" ")
                manifest["files"][name] = entry
                tool = {"7z": f'7z x -p{PASSWORD.decode()} "{path}" -o"{target}"',
                        "rar": f'unrar x -p{PASSWORD.decode()} "{path}" "{target}/"'}.get(kind)
                raise FetchError(
                    f"{name} is a {kind} file, not what its name says (first bytes: {head}).\n"
                    + (f"  Unpack it yourself:  {tool}\n  then run this script again." if tool
                       else f"  It was kept at {path}; the README gives \"{PASSWORD.decode()}\" as its password."))
            # Manifests written before "unpacked" was recorded come from runs that always unpacked.
            already = (bool(known) and not changed and known.get("unpacked", True)
                       and target.is_dir() and any(target.iterdir()))
            if args.skip_extract or already:
                entry["unpacked"] = bool(already or (known and known.get("unpacked")))
                if already:
                    print(f"  already unpacked into {target}")
            else:
                target.mkdir(parents=True, exist_ok=True)
                count = extract_zip(path, target) if kind == "zip" else extract_tar(path, target)
                entry["unpacked"] = True
                print(f"  unpacked {count} files into {target}")
            manifest["files"][name] = entry
        except FetchError as error:
            problems[name] = str(error)
            print(f"  ! {name}: not available, continuing ({str(error).splitlines()[0]})")
        except (OSError, zipfile.BadZipFile, tarfile.TarError) as error:
            problems[name] = f"{type(error).__name__}: {error}"
            print(f"  ! {name}: {problems[name]}; continuing")

    manifest.update({"dataset": "AISD", "source": SOURCE, "terms": TERMS, "citation": CITATION,
                     "recorded": manifest.get("recorded") or date.today().isoformat(), "checked": date.today().isoformat()})
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
    summary = {"dataset": "AISD", "publishedTestScans": len(TEST_IDS), "folders": summarise(extracted)}
    summary["pixels"] = inspect_pixels(extracted, args.image_scans, args.mask_scans)
    summary["dicom"] = inspect_dicom(extracted, 60)
    summary["notAvailable"] = problems
    (out / "aisd-summary.json").write_text(json.dumps(summary, indent=2) + "\n")

    print(f"\nWrote {manifest_path} and {out / 'aisd-summary.json'}:")
    for folder, info in summary["folders"].items():
        print(f"  {folder}: {info['files']} files, {info['scans']} scans "
              f"({info['testScans']} test, {info['trainScans']} train), types {info['fileTypes']}")
        for kind, example in info["examples"].items():
            print(f"    {kind}: {json.dumps({k: v for k, v in example.items() if k != 'path'})}  e.g. {example['path']}")
    for name in ("pixels", "dicom"):
        if summary.get(name):
            print(f"\n{name}:")
            for key, value in summary[name].items():
                if isinstance(value, dict) and key in ("image", "mask", "fields"):
                    print(f"  {key}:")
                    for inner, detail in value.items():
                        print(f"    {inner}: {json.dumps(detail)}")
                else:
                    print(f"  {key}: {json.dumps(value)}")
    if problems:
        print("\nNot available:")
        for name, reason in problems.items():
            print(f"  {name}: {reason}")
    print("\nNon-commercial terms apply. Do not commit or redistribute these files.")
    # 1: an image or mask archive is missing; 3: only optional DICOM archives are.
    return 1 if set(problems) & set(ARCHIVES) else 3 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
