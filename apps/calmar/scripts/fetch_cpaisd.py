#!/usr/bin/env python3
"""Opt-in: download CPAISD, an open non-contrast CT dataset of hyperacute stroke.

CALMaR's CT lesion model is trained on AISD, whose terms do not allow its scans
to be shipped. CPAISD is a different hospital, different scanners, and CC BY
4.0, so it serves two purposes: a second, independent test of the CT route,
and the source of the CT example scans the app can host (with attribution).

  Umerenkov D, Kudin S, Peksheva M, Pavlov D. CPAISD: Core-Penumbra Acute
  Ischemic Stroke Dataset. Zenodo, 2024. https://doi.org/10.5281/zenodo.10892316
  112 studies, core and penumbra outlined on each slice, with age, sex, NIHSS
  and time from onset per study. Licence: CC BY 4.0.

This script downloads dataset.zip (5.6 GB; an interrupted download continues
where it stopped), checks its size and MD5 against the Zenodo record, unpacks
it, and writes what it found to OUT/cpaisd-summary.json so the converter can be
written against the real layout. Standard library only; numpy, when present,
adds the label values found in a sample of masks.

    python3 scripts/fetch_cpaisd.py --out ~/data/cpaisd
    python3 scripts/fetch_cpaisd.py --out ~/data/cpaisd --zip ~/Downloads/dataset.zip
    python3 scripts/fetch_cpaisd.py --out ~/data/cpaisd --skip-extract    (summary of an unpacked copy)

Keep --out outside the repository: only chosen example scans, converted and
attributed, are ever published, and not from here.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import importlib.util
import json
import struct
import sys
import urllib.error
import urllib.request
import zipfile
from collections import Counter
from datetime import date
from pathlib import Path

RECORD = "https://doi.org/10.5281/zenodo.10892316"
URL = "https://zenodo.org/api/records/10892316/files/dataset.zip/content"
SIZE = 5635376779
MD5 = "a034be2cc6e93b5fb696231c59df900c"
LICENCE = "CC BY 4.0"
CITATION = ("Umerenkov D, Kudin S, Peksheva M, Pavlov D. CPAISD: Core-Penumbra Acute Ischemic Stroke Dataset. "
            "Zenodo, 2024. https://doi.org/10.5281/zenodo.10892316")

_spec = importlib.util.spec_from_file_location("fetch_aisd", Path(__file__).with_name("fetch_aisd.py"))
aisd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(aisd)


class FetchError(RuntimeError):
    pass


def md5_of(path: Path) -> str:
    digest = hashlib.md5()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def download(dest: Path, url: str = URL, size: int = SIZE) -> None:
    """Download to DEST, continuing a partial file with an HTTP range request."""
    part = dest.with_name(dest.name + ".part")
    have = part.stat().st_size if part.exists() else 0
    if have > size:
        part.unlink()
        have = 0
    if have < size:
        request = urllib.request.Request(url, headers={"User-Agent": "calmar fetch_cpaisd.py", **({"Range": f"bytes={have}-"} if have else {})})
        try:
            response = urllib.request.urlopen(request, timeout=120)
        except urllib.error.HTTPError as error:
            raise FetchError(f"Zenodo answered HTTP {error.code} for {url}.\n  Download dataset.zip from {RECORD} in a browser "
                             f"and run again with --zip <that file>.") from error
        with response:
            if have and response.status != 206:   # the server sent the whole file again
                have = 0
            with part.open("ab" if have else "wb") as handle:
                done, shown = have, -1
                while True:
                    block = response.read(1 << 20)
                    if not block:
                        break
                    handle.write(block)
                    done += len(block)
                    if done * 200 // size != shown:
                        shown = done * 200 // size
                        print(f"\r  dataset.zip: {done / 1e9:5.2f} / {size / 1e9:.2f} GB", end="", flush=True)
        print()
    if part.stat().st_size != size:
        raise FetchError(f"The download stopped at {part.stat().st_size / 1e9:.2f} of {size / 1e9:.2f} GB. Run the same command again to continue.")
    part.replace(dest)


def extract(archive: Path, root: Path) -> int:
    count = 0
    with zipfile.ZipFile(archive) as bundle:
        members = bundle.infolist()
        for index, info in enumerate(members):
            try:
                target = aisd.safe_target(root, info.filename)
            except aisd.FetchError as error:
                raise FetchError(str(error)) from error
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with bundle.open(info) as source, target.open("wb") as handle:
                while block := source.read(1 << 20):
                    handle.write(block)
            count += 1
            if index % 2000 == 0:
                print(f"\r  unpacking: {index} / {len(members)} entries", end="", flush=True)
    print(f"\r  unpacked {count} files" + " " * 20)
    return count


def npz_arrays(path: Path) -> dict:
    """Name, shape and type of each array in an .npz, read from the headers alone."""
    arrays = {}
    with zipfile.ZipFile(path) as bundle:
        for name in bundle.namelist():
            with bundle.open(name) as member:
                head = member.read(12)
                if head[:6] != b"\x93NUMPY":
                    continue
                length = struct.unpack("<H", head[8:10])[0] if head[6] == 1 else struct.unpack("<I", head[8:12])[0]
                text = (head[10:] if head[6] == 1 else b"") + member.read(length)
                arrays[name] = text.decode("latin-1").strip()[:120]
    return arrays


def evenly(items: list, count: int) -> list:
    return items if len(items) <= count else [items[round(i * (len(items) - 1) / (count - 1))] for i in range(count)]


def summarise(root: Path, sample: int = 12) -> dict:
    """The layout as found: studies per part, slices per study, the files of a slice, metadata fields."""
    slices = [p.parent for p in root.rglob("raw.dcm")]
    if not slices:
        slices = [p.parent for p in root.rglob("image.npz")]
    studies: dict[Path, list[Path]] = {}
    for folder in slices:
        studies.setdefault(folder.parent, []).append(folder)
    by_part = Counter(study.parent.name for study in studies)
    counts = sorted(len(v) for v in studies.values())
    summary: dict = {
        "source": RECORD, "licence": LICENCE, "citation": CITATION, "summarisedOn": date.today().isoformat(),
        "studies": len(studies), "slices": len(slices), "studiesByPart": dict(by_part),
        "slicesPerStudy": {"min": counts[0], "median": counts[len(counts) // 2], "max": counts[-1]} if counts else None,
    }
    if not studies:
        summary["topLevel"] = sorted(p.name for p in root.iterdir())[:30]
        return summary
    first_study = sorted(studies)[0]
    first_slice = sorted(studies[first_study])[0]
    summary["layoutExample"] = {
        "study": str(first_study.relative_to(root)), "studyFiles": sorted(p.name for p in first_study.iterdir() if p.is_file()),
        "sliceNames": [p.name for p in sorted(studies[first_study])[:4]], "sliceFiles": sorted(p.name for p in first_slice.iterdir()),
    }
    table = next(iter(root.rglob("summary.csv")), None)
    if table:
        with table.open(newline="", encoding="utf-8-sig") as handle:
            rows = list(csv.DictReader(handle))
        summary["summaryCsv"] = {"path": str(table.relative_to(root)), "rows": len(rows), "columns": list(rows[0]) if rows else [],
                                 "values": {column: dict(Counter(row[column] for row in rows).most_common(6)) for column in (rows[0] if rows else [])
                                            if column not in ("name",)}}
    study_meta = first_study / "metadata.json"
    if study_meta.is_file():
        summary["studyMetadataExample"] = json.loads(study_meta.read_text(encoding="utf-8"))
    slice_meta = first_slice / "metadata.json"
    if slice_meta.is_file():
        summary["sliceMetadataExample"] = json.loads(slice_meta.read_text(encoding="utf-8"))
    fields: dict[str, Counter] = {}
    arrays: dict[str, Counter] = {}
    labels: Counter = Counter()
    try:
        import numpy
    except ImportError:
        numpy = None
    for study in evenly(sorted(studies), sample):
        middle = sorted(studies[study])[len(studies[study]) // 2]
        header = aisd.dicom_fields(middle / "raw.dcm") if (middle / "raw.dcm").is_file() else None
        for name, value in (header or {}).items():
            fields.setdefault(name, Counter())[str(value)] += 1
        for npz in ("image.npz", "mask.npz"):
            if (middle / npz).is_file():
                for name, text in npz_arrays(middle / npz).items():
                    arrays.setdefault(f"{npz}:{name}", Counter())[text] += 1
        if numpy is not None:
            for folder in studies[study]:
                if (folder / "mask.npz").is_file():
                    with numpy.load(folder / "mask.npz") as data:
                        for name in data.files:
                            values, number = numpy.unique(data[name], return_counts=True)
                            for value, n in zip(values.tolist(), number.tolist()):
                                labels[str(value)] += int(n)
    summary["dicomFields"] = {name: dict(counter.most_common(6)) for name, counter in sorted(fields.items())}
    summary["npzArrays"] = {name: dict(counter.most_common(4)) for name, counter in sorted(arrays.items())}
    summary["maskValuesInSample"] = dict(labels) if numpy is not None else "numpy not installed"
    return summary


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--out", required=True, help="folder for the download, outside this repository")
    parser.add_argument("--zip", help="a dataset.zip already downloaded from the Zenodo record")
    parser.add_argument("--skip-extract", action="store_true", help="only summarise what is already unpacked in OUT/extracted")
    parser.add_argument("--accept-changed", action="store_true", help="go on when the archive's size or MD5 differs from the record")
    args = parser.parse_args(argv)

    out = Path(args.out).expanduser().resolve()
    repository = next((p for p in Path(__file__).resolve().parents if (p / "packages" / "calmar").is_dir()), None)
    if repository and (out == repository or repository in out.parents):
        print("Choose --out outside the repository.", file=sys.stderr)
        return 2
    out.mkdir(parents=True, exist_ok=True)
    extracted = out / "extracted"
    print(f"CPAISD · {LICENCE} · {RECORD}\nCite: {CITATION}\n")
    try:
        if not args.skip_extract:
            archive = Path(args.zip).expanduser() if args.zip else out / "downloads" / "dataset.zip"
            if not args.zip and not archive.exists():
                archive.parent.mkdir(parents=True, exist_ok=True)
                download(archive)
            if not archive.is_file():
                raise FetchError(f"{archive} not found.")
            size, digest = archive.stat().st_size, None
            marker = out / "cpaisd-manifest.json"
            known = json.loads(marker.read_text()) if marker.exists() else {}
            if known.get("bytes") == size and known.get("unpacked") and extracted.is_dir():
                print(f"{archive.name}: already unpacked ({size / 1e9:.2f} GB, MD5 {known.get('md5')}).")
            else:
                print(f"  checking {archive.name} ...")
                digest = md5_of(archive)
                if (size, digest) != (SIZE, MD5):
                    message = f"{archive} is {size} bytes with MD5 {digest}; the record lists {SIZE} bytes and {MD5}."
                    if not args.accept_changed:
                        raise FetchError(message + "\n  Download it again, or pass --accept-changed if the record has a newer version.")
                    print("  " + message)
                files = extract(archive, extracted)
                marker.write_text(json.dumps({"source": RECORD, "licence": LICENCE, "citation": CITATION, "file": archive.name,
                                              "bytes": size, "md5": digest, "matchesRecord": (size, digest) == (SIZE, MD5),
                                              "unpacked": files, "on": date.today().isoformat()}, indent=1) + "\n")
        if not extracted.is_dir():
            raise FetchError(f"{extracted} does not exist: nothing is unpacked yet.")
        summary = summarise(extracted)
    except FetchError as error:
        print(f"fetch_cpaisd: {error}", file=sys.stderr)
        return 1
    (out / "cpaisd-summary.json").write_text(json.dumps(summary, indent=1, ensure_ascii=False) + "\n")
    print(f"\n{summary['studies']} studies, {summary['slices']} slices; by part: {summary['studiesByPart']}; slices per study: {summary['slicesPerStudy']}")
    for key in ("layoutExample", "studyMetadataExample", "npzArrays", "maskValuesInSample"):
        if key in summary:
            print(f"{key}: {json.dumps(summary[key], ensure_ascii=False)[:600]}")
    print(f"\nWritten: {out / 'cpaisd-summary.json'}")
    return 0 if summary["studies"] else 1


if __name__ == "__main__":
    sys.exit(main())
