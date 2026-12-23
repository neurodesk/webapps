#!/usr/bin/env python3
"""Shared deterministic download, NIfTI/gzip serialization, provenance & staging helpers for Wave 2."""

from __future__ import annotations

import gzip
import hashlib
import io
import json
import os
import platform
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

USER_AGENT = "neurodesk-webapps-wave2-prep/1.0 (+https://github.com/neurodesk/webapps)"


def default_staging_root() -> Path:
    env = os.environ.get("WAVE2_STAGING_DIR")
    if env:
        return Path(env)
    if platform.system() == "Windows":
        return Path("D:/Temp/hf-wave2-staging")
    return Path("/mnt/d/Temp/hf-wave2-staging")


def default_cache_root() -> Path:
    env = os.environ.get("WAVE2_CACHE_DIR")
    if env:
        return Path(env)
    if platform.system() == "Windows":
        return Path("D:/Temp/hf-wave2-cache")
    return Path("/mnt/d/Temp/hf-wave2-cache")


def audit_asset_cache_root() -> Path:
    if platform.system() == "Windows":
        return Path("D:/caches/webapps-example-audit")
    return Path("/mnt/d/caches/webapps-example-audit")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def format_bytes(num_bytes: int) -> str:
    size = float(num_bytes)
    for unit in ("B", "KB", "MB", "GB"):
        if size < 1024.0 or unit == "GB":
            return f"{size:.2f} {unit}" if unit != "B" else f"{int(size)} B"
        size /= 1024.0
    return f"{num_bytes} B"


def gzip_bytes_deterministic(raw_bytes: bytes, compresslevel: int = 6) -> bytes:
    """Compress raw_bytes reproducibly with mtime=0 and Unix OS byte (3)."""
    buf = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=buf, compresslevel=compresslevel, mtime=0) as gz:
        gz.write(raw_bytes)
    out = bytearray(buf.getvalue())
    if len(out) >= 10:
        out[9] = 3  # OS = Unix for cross-platform byte determinism
    return bytes(out)


def write_gzip_deterministic(path: Path, raw_bytes: bytes, compresslevel: int = 6) -> tuple[int, str]:
    path.parent.mkdir(parents=True, exist_ok=True)
    compressed = gzip_bytes_deterministic(raw_bytes, compresslevel=compresslevel)
    path.write_bytes(compressed)
    return len(compressed), sha256_bytes(compressed)


def save_nifti_deterministic(
    path: Path,
    data: Any,
    affine: Any,
    *,
    header: Any = None,
    xyzt_units: tuple[str, str | None] = ("mm", None),
    tr: float | None = None,
    dtype: Any = None,
    scl_slope: float | None = None,
    scl_inter: float | None = None,
    compresslevel: int = 6,
) -> tuple[int, str]:
    """Write a scrubbed, bit-reproducible .nii or .nii.gz volume."""
    import nibabel as nib
    import numpy as np

    arr = np.asarray(data, dtype=dtype) if dtype is not None else np.asarray(data)
    img = nib.Nifti1Image(arr, np.asarray(affine, dtype=np.float64), header=header.copy() if header is not None else None)
    if dtype is not None:
        img.set_data_dtype(dtype)
    else:
        img.set_data_dtype(arr.dtype)
    img.set_qform(np.asarray(affine, dtype=np.float64), code=1)
    img.set_sform(np.asarray(affine, dtype=np.float64), code=1)

    # Scrub potentially identifying free-text header fields
    for field in ("descrip", "aux_file", "db_name", "intent_name"):
        if field in img.header:
            img.header[field] = b""

    spatial_u, temporal_u = xyzt_units
    if temporal_u:
        img.header.set_xyzt_units(spatial_u, temporal_u)
    else:
        img.header.set_xyzt_units(spatial_u)

    if tr is not None and arr.ndim >= 4:
        img.header["pixdim"][4] = float(tr)

    if scl_slope is not None:
        img.header["scl_slope"] = np.float32(scl_slope)
    elif header is None:
        img.header["scl_slope"] = np.float32(1.0)
    if scl_inter is not None:
        img.header["scl_inter"] = np.float32(scl_inter)
    elif header is None:
        img.header["scl_inter"] = np.float32(0.0)

    raw_bytes = img.to_bytes()
    path.parent.mkdir(parents=True, exist_ok=True)
    if str(path).endswith(".gz"):
        return write_gzip_deterministic(path, raw_bytes, compresslevel=compresslevel)
    path.write_bytes(raw_bytes)
    return len(raw_bytes), sha256_bytes(raw_bytes)


def fetch_url(
    url: str,
    cache_dir: Path | None = None,
    *,
    filename: str | None = None,
    expected_sha256: str | None = None,
    byte_range: tuple[int, int] | None = None,
    timeout: int = 300,
    retries: int = 3,
    extra_headers: dict[str, str] | None = None,
) -> tuple[Path, str]:
    """Download a public URL with read-only audit-cache reuse and SHA-256 verification.

    Returns (local_path, sha256_hex).
    """
    cache_base = (cache_dir or (default_cache_root() / "downloads"))
    cache_base.mkdir(parents=True, exist_ok=True)

    url_hash = hashlib.sha256(url.encode("utf-8")).hexdigest()
    # Check read-only audit cache first for full downloads
    if byte_range is None:
        audit_hit = audit_asset_cache_root() / url_hash
        if audit_hit.is_file() and audit_hit.stat().st_size > 0:
            digest = sha256_file(audit_hit)
            if expected_sha256 is None or digest == expected_sha256:
                return audit_hit, digest

    key = f"{url}|range={byte_range[0]}-{byte_range[1]}" if byte_range else url
    cache_name = filename or hashlib.sha256(key.encode("utf-8")).hexdigest()
    target = cache_base / cache_name

    if target.is_file() and target.stat().st_size > 0:
        size_ok = byte_range is None or target.stat().st_size == (byte_range[1] - byte_range[0] + 1)
        if size_ok:
            digest = sha256_file(target)
            if expected_sha256 is None or digest == expected_sha256:
                return target, digest
        target.unlink()

    headers = {"User-Agent": USER_AGENT}
    if extra_headers:
        headers.update(extra_headers)
    if byte_range is not None:
        start, end = byte_range
        headers["Range"] = f"bytes={start}-{end}"

    last_err: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            req = urllib.request.Request(url, headers=headers)
            tmp = target.with_suffix(target.suffix + ".part")
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                status = getattr(resp, "status", 200)
                if byte_range is not None:
                    expected_len = end - start + 1
                    if status != 206:
                        raise RuntimeError(
                            f"Range request expected HTTP 206 for {url}, got HTTP {status}"
                        )
                    content_range = resp.headers.get("Content-Range", "")
                    if not content_range.startswith(f"bytes {start}-{end}/"):
                        raise RuntimeError(
                            f"Unexpected Content-Range '{content_range}' for {url} (expected bytes {start}-{end}/...)"
                        )
                elif status != 200:
                    raise RuntimeError(f"Unexpected HTTP {status} for {url}")
                h = hashlib.sha256()
                received = 0
                with tmp.open("wb") as out:
                    while True:
                        chunk = resp.read(1024 * 1024)
                        if not chunk:
                            break
                        out.write(chunk)
                        h.update(chunk)
                        received += len(chunk)
            if byte_range is not None and received != expected_len:
                tmp.unlink(missing_ok=True)
                raise ValueError(
                    f"Range byte count mismatch for {url}: expected {expected_len}, got {received}"
                )
            digest = h.hexdigest()
            if expected_sha256 is not None and digest != expected_sha256:
                tmp.unlink(missing_ok=True)
                raise ValueError(
                    f"SHA-256 mismatch for {url}: expected {expected_sha256}, got {digest}"
                )
            tmp.replace(target)
            return target, digest
        except (urllib.error.URLError, TimeoutError, OSError) as err:
            last_err = err
            if attempt < retries:
                time.sleep(min(2**attempt, 10))
    raise RuntimeError(f"Failed to download {url} after {retries} attempts: {last_err}")


LICENSE_TEXTS: dict[str, str] = {
    "CC0-1.0": (
        "CC0 1.0 Universal (Public Domain Dedication)\n\n"
        "The person who associated a work with this deed has dedicated the work to the public domain\n"
        "by waiving all of his or her rights to the work worldwide under copyright law, including all\n"
        "related and neighboring rights, to the extent allowed by law.\n\n"
        "Full text: https://creativecommons.org/publicdomain/zero/1.0/legalcode\n"
    ),
    "CC-BY-4.0": (
        "Creative Commons Attribution 4.0 International (CC BY 4.0)\n\n"
        "You are free to share (copy and redistribute the material in any medium or format) and adapt\n"
        "(remix, transform, and build upon the material for any purpose, even commercially), under the\n"
        "condition that you give appropriate credit, provide a link to the license, and indicate if\n"
        "changes were made.\n\n"
        "Full text: https://creativecommons.org/licenses/by/4.0/legalcode\n"
    ),
    "CC-BY-3.0": (
        "Creative Commons Attribution 3.0 Unported (CC BY 3.0)\n\n"
        "You are free to share and adapt the material for any purpose, even commercially, provided\n"
        "appropriate credit is given, a link to the license is provided, and any changes are indicated.\n\n"
        "Full text: https://creativecommons.org/licenses/by/3.0/legalcode\n"
    ),
    "ODbL-1.0": (
        "Open Data Commons Open Database License (ODbL) v1.0\n\n"
        "Full text: https://opendatacommons.org/licenses/odbl/1-0/\n"
    ),
    "Public-Domain": (
        "Public Domain / U.S. Government Work (17 U.S.C. § 105)\n\n"
        "This dataset is in the public domain and free of copyright restrictions.\n"
    ),
}

VERBATIM_REQUIRED_LICENSES = frozenset({"MIT", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0"})


def load_verbatim_license(filename: str) -> str:
    """Load a verbatim upstream license file stored under scripts/examples/wave2/licenses/."""
    path = Path(__file__).resolve().parent / "licenses" / filename
    if not path.is_file():
        raise FileNotFoundError(f"Missing verbatim license file: {path}")
    return path.read_text(encoding="utf-8")


def write_bundle_metadata(
    bundle_dir: Path,
    *,
    app_id: str,
    example_id: str,
    title: str,
    license_spdx: str,
    upstream_sources: list[dict[str, Any]],
    files_spec: list[dict[str, Any]],
    processing_notes: str,
    citation: str,
    suggested_example: dict[str, Any],
    license_text: str | None = None,
    notice_extra: str = "",
    tier: str = "B",
    replaces_bytes: int | None = None,
) -> dict[str, Any]:
    """Write standardized provenance.json, README.md, LICENSE, and NOTICE.txt to bundle_dir."""
    if "/x00" in f"/{app_id}/{example_id}/".lower():
        raise ValueError(f"Hugging Face rejects path segments containing '/x00': {app_id}/{example_id}")
    bundle_dir.mkdir(parents=True, exist_ok=True)

    verified_files: list[dict[str, Any]] = []
    total_bytes = 0
    for spec in files_spec:
        rel_name = spec.get("path") or spec["name"]
        fpath = bundle_dir / rel_name
        if not fpath.is_file():
            raise FileNotFoundError(f"Expected staged file missing: {fpath}")
        fbytes = fpath.stat().st_size
        if fbytes == 0:
            raise ValueError(f"Staged file is empty: {fpath}")
        fsha = sha256_file(fpath)
        total_bytes += fbytes
        entry = {
            **spec,
            "bytes": fbytes,
            "sha256": fsha,
        }
        verified_files.append(entry)

    # Synchronize verified bytes/sha256 into suggested_example.files
    suggested_copy = json.loads(json.dumps(suggested_example))
    by_name = {f["name"]: f for f in verified_files}
    by_path = {f.get("path", f["name"]): f for f in verified_files}
    for f in suggested_copy.get("files", []):
        match = by_path.get(f.get("path", f["name"])) or by_name.get(f["name"])
        if match:
            f["bytes"] = match["bytes"]
            f["sha256"] = match["sha256"]
            f.setdefault(
                "stagedRelativePath",
                f"examples-wave2/{app_id}/{example_id}/{match.get('path', match['name'])}",
            )

    provenance = {
        "schemaVersion": 1,
        "wave": "wave2",
        "tier": tier,
        "app": app_id,
        "exampleId": example_id,
        "title": title,
        "license": license_spdx,
        "totalBytes": total_bytes,
        "replacesBytes": replaces_bytes,
        "upstreamSources": upstream_sources,
        "processing": processing_notes,
        "citation": citation,
        "files": verified_files,
        "suggestedExample": suggested_copy,
    }

    (bundle_dir / "provenance.json").write_text(
        json.dumps(provenance, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )

    if license_spdx in VERBATIM_REQUIRED_LICENSES and not (license_text and license_text.strip()):
        raise ValueError(
            f"License '{license_spdx}' requires verbatim upstream license_text preserving copyright and disclaimer."
        )
    lic_body = license_text or LICENSE_TEXTS.get(license_spdx)
    if not lic_body:
        raise ValueError(f"Unknown license_spdx '{license_spdx}'; provide explicit license_text.")
    (bundle_dir / "LICENSE").write_text(lic_body.rstrip() + "\n", encoding="utf-8")

    def _format_source_line(src: dict[str, Any]) -> str:
        sha = src.get("sha256")
        if isinstance(sha, str) and len(sha) == 64 and all(c in "0123456789abcdef" for c in sha.lower()):
            return f"- {src.get('name', 'source')}: {src['url']} (SHA-256: `{sha}`)"
        if src.get("subset"):
            return f"- {src.get('name', 'source')}: {src['url']} (subset `{src['subset']}` verified on extracted bytes)"
        raise ValueError(f"Upstream source '{src.get('name', src.get('url'))}' missing 64-hex sha256 or subset provenance")

    sources_md = "\n".join(_format_source_line(src) for src in upstream_sources)
    files_md = "\n".join(
        f"- `{f.get('path', f['name'])}` ({f.get('role', 'data')}, {format_bytes(f['bytes'])}, SHA-256 `{f['sha256'][:16]}…`)"
        for f in verified_files
    )

    readme = (
        f"# {app_id} — {title}\n\n"
        f"- **App:** `{app_id}`\n"
        f"- **Example ID:** `{example_id}`\n"
        f"- **License:** `{license_spdx}`\n"
        f"- **Total Size:** {format_bytes(total_bytes)} ({total_bytes:,} bytes)\n\n"
        f"## Upstream Sources\n\n{sources_md}\n\n"
        f"## Preparation & Processing\n\n{processing_notes}\n\n"
        f"## Staged Files\n\n{files_md}\n\n"
        f"## Citation\n\n{citation}\n"
    )
    (bundle_dir / "README.md").write_text(readme, encoding="utf-8")

    notice = (
        f"NOTICE — {title} ({app_id}/{example_id})\n"
        f"License: {license_spdx}\n"
        f"Citation: {citation}\n\n"
        f"Upstream Sources:\n"
        + "\n".join(f"  - {src['url']} (sha256={src.get('sha256', 'n/a')})" for src in upstream_sources)
        + "\n\nModifications / Preparation:\n"
        + f"  {processing_notes}\n"
    )
    if notice_extra:
        notice += f"\n{notice_extra.rstrip()}\n"
    (bundle_dir / "NOTICE.txt").write_text(notice, encoding="utf-8")

    return provenance


def verify_bundle(bundle_dir: Path) -> dict[str, Any]:
    """Verify all files, checksums, and mandatory attribution docs inside a staged bundle."""
    prov_path = bundle_dir / "provenance.json"
    if not prov_path.is_file():
        raise FileNotFoundError(f"Missing provenance.json in {bundle_dir}")
    prov = json.loads(prov_path.read_text(encoding="utf-8"))
    for doc in ("README.md", "LICENSE", "NOTICE.txt"):
        p = bundle_dir / doc
        if not p.is_file() or p.stat().st_size == 0:
            raise ValueError(f"Missing or empty {doc} in {bundle_dir}")
    if not prov.get("files"):
        raise ValueError(f"No files declared in {prov_path}")
    total = 0
    for f in prov["files"]:
        rel = f.get("path") or f["name"]
        fp = bundle_dir / rel
        if not fp.is_file():
            raise FileNotFoundError(f"Missing declared file {fp}")
        size = fp.stat().st_size
        if size != f["bytes"]:
            raise ValueError(f"Byte mismatch for {fp}: expected {f['bytes']}, got {size}")
        digest = sha256_file(fp)
        if digest != f["sha256"]:
            raise ValueError(f"SHA-256 mismatch for {fp}: expected {f['sha256']}, got {digest}")
        total += size
    if total != prov.get("totalBytes"):
        raise ValueError(f"totalBytes mismatch in {prov_path}: {total} vs {prov.get('totalBytes')}")
    return prov
