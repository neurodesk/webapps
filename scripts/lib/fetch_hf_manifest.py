"""Shared verified Hugging Face / pinned asset fetcher for validation and model scripts.

Consolidates the duplicated download, retry, SHA-256 verification, subset selection,
and gunzip helpers across exes/**/fetch_*.py. Python standard library only.
"""

from __future__ import annotations

import concurrent.futures
import fnmatch
import gzip
import hashlib
import os
from pathlib import Path
import shutil
import sys
import tempfile
import time
from typing import Callable, Iterable, Mapping
import urllib.error
import urllib.request

CHUNK_SIZE = 1 << 22


def sha256_file(path: str | Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as source:
        for block in iter(lambda: source.read(CHUNK_SIZE), b""):
            digest.update(block)
    return digest.hexdigest()


def is_verified(path: str | Path, entry: Mapping[str, object]) -> bool:
    if not os.path.isfile(path):
        return False
    expected_bytes = entry.get("bytes")
    if expected_bytes is not None and os.path.getsize(path) != expected_bytes:
        return False
    return sha256_file(path) == entry["sha256"]


def hf_resolve_url(repository: str, revision: str, rel_path: str) -> str:
    return f"https://huggingface.co/datasets/{repository}/resolve/{revision}/{rel_path}"


def download_verified(
    url: str,
    dest_path: str | Path,
    entry: Mapping[str, object],
    *,
    attempts: int = 8,
    timeout: int = 120,
    retry_429: bool = True,
    backoff_step: float = 5.0,
    exponential_backoff: bool = False,
    log: Callable[[str], None] | None = None,
    use_tempdir: bool = False,
    urlopen=None,
    sleep=None,
) -> bool:
    """Download `url` to `dest_path`, verifying size and SHA-256 before atomic replace.

    Returns False when `dest_path` is already present and verified, True when downloaded.
    """
    dest = Path(dest_path)
    if is_verified(dest, entry):
        return False
    dest.parent.mkdir(parents=True, exist_ok=True)
    open_url = urlopen or urllib.request.urlopen
    sleep_fn = sleep or time.sleep
    label = str(entry.get("path") or entry.get("filename") or url)

    def _download_to(partial: Path) -> None:
        for attempt in range(1, attempts + 1):
            try:
                with open_url(url, timeout=timeout) as response, partial.open("wb") as output:
                    shutil.copyfileobj(response, output, CHUNK_SIZE)
                break
            except OSError as error:
                partial.unlink(missing_ok=True)
                if attempt == attempts:
                    raise
                wait: float = (2 ** (attempt - 1)) if exponential_backoff else (backoff_step * attempt)
                if retry_429 and isinstance(error, urllib.error.HTTPError) and error.code == 429:
                    retry_after = error.headers.get("Retry-After") if error.headers else None
                    wait = max(wait, float(retry_after or 60))
                if log is not None:
                    log(f"  {label}: retrying in {int(wait) if wait == int(wait) else wait} s ({error})")
                sleep_fn(wait)
        if not is_verified(partial, entry):
            partial.unlink(missing_ok=True)
            raise ValueError(f"{label}: size or sha256 does not match the manifest")
        partial.replace(dest)

    if use_tempdir:
        with tempfile.TemporaryDirectory(dir=dest.parent, prefix=".download-") as tmp:
            _download_to(Path(tmp) / dest.name)
    else:
        partial = dest.with_name(dest.name + ".part")
        try:
            _download_to(partial)
        finally:
            partial.unlink(missing_ok=True)
    return True


def select_subset(manifest: Mapping[str, object], names: list[str]) -> tuple[list[str], list[dict]]:
    subsets = manifest["subsets"]
    assert isinstance(subsets, dict)
    files_all = manifest["files"]
    assert isinstance(files_all, list)
    if names == ["all"]:
        return list(subsets), list(files_all)
    unknown = [name for name in names if name not in subsets]
    if unknown:
        raise ValueError(f"unknown subset {', '.join(unknown)}; choose from {', '.join(subsets)} or all")
    patterns = [pattern for name in names for pattern in subsets[name]["patterns"]]
    files = [entry for entry in files_all if any(fnmatch.fnmatchcase(entry["path"], pattern) for pattern in patterns)]
    return names, files


def fetch_entries(
    base_or_url_fn: str | Callable[[Mapping[str, object]], str],
    dest: str | Path,
    entries: Iterable[Mapping[str, object]],
    *,
    threads: int = 4,
    attempts: int = 8,
    timeout: int = 120,
    log: Callable[[str], None] | None = None,
) -> int:
    dest_dir = Path(dest)
    items = list(entries)

    def _one(entry: Mapping[str, object]) -> bool:
        url = base_or_url_fn(entry) if callable(base_or_url_fn) else str(entry.get("url") or (base_or_url_fn + str(entry["path"])))
        return download_verified(
            url,
            dest_dir / str(entry["path"]),
            entry,
            attempts=attempts,
            timeout=timeout,
            log=log,
        )

    if threads <= 1 or len(items) <= 1:
        return sum(1 for entry in items if _one(entry))
    with concurrent.futures.ThreadPoolExecutor(threads) as pool:
        return sum(1 for downloaded in pool.map(_one, items) if downloaded)


def gunzip_verified(
    src: str | Path,
    dest_path: str | Path,
    entry: Mapping[str, object] | None = None,
) -> Path:
    dest = Path(dest_path)
    if entry is not None and is_verified(dest, entry):
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    partial = dest.with_name(dest.name + ".part")
    try:
        with gzip.open(src, "rb") as gz, partial.open("wb") as output:
            shutil.copyfileobj(gz, output, CHUNK_SIZE)
        if entry is not None and not is_verified(partial, entry):
            raise ValueError(f"{dest}: gunzipped size or sha256 does not match the manifest")
        partial.replace(dest)
    finally:
        partial.unlink(missing_ok=True)
    return dest


def hardlink_or_copy(src: str | Path, dest: str | Path) -> Path:
    out = Path(dest)
    out.parent.mkdir(parents=True, exist_ok=True)
    if out.exists() or out.is_symlink():
        out.unlink()
    try:
        os.link(src, out)
    except OSError:
        shutil.copyfile(src, out)
    return out


def stderr_log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)
