#!/usr/bin/env python3
"""Offline unit and contract tests for Wave 2 example preparation & staging scripts."""

from __future__ import annotations

import ast
import gzip
import hashlib
from pathlib import Path

import nibabel as nib
import numpy as np
import pytest

from scripts.examples.wave2.common import (
    fetch_url,
    gzip_bytes_deterministic,
    load_verbatim_license,
    save_nifti_deterministic,
    verify_bundle,
    write_bundle_metadata,
)
from scripts.examples.wave2.upload_and_stage import (
    build_manifest,
    format_examples_patch_preview,
    verify_all,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
WAVE2_SCRIPTS = sorted(
    [
        *Path(REPO_ROOT / "scripts/examples/wave2").glob("prepare_*.py"),
        *(
            REPO_ROOT / "apps" / app / "scripts" / "prepare_example.py"
            for app in (
                "degibbs",
                "dwicorrect",
                "histo2mri",
                "musclemap",
                "plasmid-verify",
                "samsrf",
                "vesselboost",
            )
        ),
    ]
)


def test_deterministic_gzip_fixes_header_and_roundtrips() -> None:
    payload = b"neurodesk-wave2-example-payload-" * 64
    first = gzip_bytes_deterministic(payload, compresslevel=6)
    second = gzip_bytes_deterministic(payload, compresslevel=6)
    assert first == second
    assert first[4:8] == b"\x00\x00\x00\x00"  # mtime == 0
    assert first[9] == 3  # Unix OS byte
    assert gzip.decompress(first) == payload


def test_save_nifti_deterministic_scrubs_headers_and_is_reproducible(tmp_path: Path) -> None:
    rng = np.random.default_rng(42)
    volume = rng.integers(-500, 1500, size=(8, 10, 6), dtype=np.int16)
    affine = np.array(
        [
            [0.5, 0.0, 0.0, -2.0],
            [0.0, 0.5, 0.0, -2.5],
            [0.0, 0.0, 1.0, -3.0],
            [0.0, 0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )
    dirty_header = nib.Nifti1Header()
    dirty_header["descrip"] = b"Patient Name: Jane Doe 1970-01-01"
    dirty_header["aux_file"] = b"private_hospital_path.nii"
    dirty_header["db_name"] = b"PHI_DB"

    out_a = tmp_path / "a.nii.gz"
    out_b = tmp_path / "b.nii.gz"
    bytes_a, sha_a = save_nifti_deterministic(out_a, volume, affine, header=dirty_header, dtype=np.int16)
    bytes_b, sha_b = save_nifti_deterministic(out_b, volume, affine, header=dirty_header, dtype=np.int16)

    assert bytes_a == bytes_b == out_a.stat().st_size
    assert sha_a == sha_b == hashlib.sha256(out_a.read_bytes()).hexdigest()

    loaded = nib.load(out_a)
    assert loaded.shape == (8, 10, 6)
    assert np.array_equal(np.asarray(loaded.dataobj), volume)
    assert np.allclose(loaded.affine, affine)
    assert bytes(loaded.header["descrip"]).strip(b"\x00") == b""
    assert bytes(loaded.header["aux_file"]).strip(b"\x00") == b""
    assert bytes(loaded.header["db_name"]).strip(b"\x00") == b""
    assert loaded.header.get_xyzt_units()[0] == "mm"


def test_bundle_metadata_and_verification_detect_corruption(tmp_path: Path) -> None:
    bundle = tmp_path / "examples-wave2" / "demo-app" / "demo-case"
    bundle.mkdir(parents=True)
    data_file = bundle / "sample.csv"
    data_file.write_text("col_a,col_b\n1,2\n3,4\n", encoding="utf-8")

    prov = write_bundle_metadata(
        bundle,
        app_id="demo-app",
        example_id="demo-case",
        title="Demo measured CSV",
        license_spdx="CC-BY-4.0",
        upstream_sources=[{"name": "source.csv", "url": "https://example.org/source.csv", "sha256": "a" * 64}],
        files_spec=[{"name": "sample.csv", "role": "dataset"}],
        processing_notes="Selected 2 verified rows.",
        citation="Author (2026).",
        suggested_example={
            "id": "demo-case",
            "label": "Demo measured CSV",
            "license": "CC-BY-4.0",
            "files": [{"role": "dataset", "name": "sample.csv"}],
        },
        tier="B",
        replaces_bytes=1024,
    )

    assert prov["totalBytes"] == data_file.stat().st_size
    assert prov["suggestedExample"]["files"][0]["sha256"] == hashlib.sha256(data_file.read_bytes()).hexdigest()
    assert prov["suggestedExample"]["files"][0]["stagedRelativePath"] == "examples-wave2/demo-app/demo-case/sample.csv"

    verified = verify_bundle(bundle)
    assert verified["exampleId"] == "demo-case"

    all_verified, errors = verify_all(tmp_path)
    assert errors == []
    manifest = build_manifest(tmp_path, all_verified)
    assert manifest["bundleCount"] == 1
    assert manifest["totalBytes"] == data_file.stat().st_size

    # Corrupt payload bytes -> verify_bundle must reject
    data_file.write_text("col_a,col_b\n9,9\n3,4\n", encoding="utf-8")
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        verify_bundle(bundle)

    # Restore payload, remove LICENSE -> verify_bundle must reject
    data_file.write_text("col_a,col_b\n1,2\n3,4\n", encoding="utf-8")
    (bundle / "LICENSE").unlink()
    with pytest.raises(ValueError, match="Missing or empty LICENSE"):
        verify_bundle(bundle)

    # MIT/BSD/Apache licenses require verbatim upstream license_text
    for spdx in ("MIT", "BSD-2-Clause", "Apache-2.0"):
        with pytest.raises(ValueError, match="requires verbatim upstream license_text"):
            write_bundle_metadata(
                bundle,
                app_id="demo-app",
                example_id="demo-case",
                title="Demo",
                license_spdx=spdx,
                upstream_sources=[{"name": "s", "url": "https://example.org/s", "sha256": "a" * 64}],
                files_spec=[{"name": "sample.csv", "role": "dataset"}],
                processing_notes="Test.",
                citation="Author (2026).",
                suggested_example={"id": "demo-case", "files": [{"role": "dataset", "name": "sample.csv"}]},
            )
    assert "James Kerns" in load_verbatim_license("pylinac-MIT.txt")
    assert "Chris Rorden" in load_verbatim_license("dcm_qa_nih-BSD-2-Clause.txt")


def test_fetch_url_range_rejects_http_200_and_length_mismatch(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import io
    import urllib.request

    class FakeResp(io.BytesIO):
        def __init__(self, payload: bytes, status: int, content_range: str = ""):
            super().__init__(payload)
            self.status = status
            self.headers = {"Content-Range": content_range} if content_range else {}

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    monkeypatch.setattr(urllib.request, "urlopen", lambda req, timeout=180: FakeResp(b"full-body", 200))
    with pytest.raises(RuntimeError, match="expected HTTP 206"):
        fetch_url("https://example.org/archive.zip", tmp_path, filename="slice.bin", byte_range=(0, 3), retries=1)

    monkeypatch.setattr(
        urllib.request,
        "urlopen",
        lambda req, timeout=180: FakeResp(b"ab", 206, "bytes 0-3/100"),
    )
    with pytest.raises(ValueError, match="Range byte count mismatch"):
        fetch_url("https://example.org/archive.zip", tmp_path, filename="slice.bin", byte_range=(0, 3), retries=1)

    monkeypatch.setattr(
        urllib.request,
        "urlopen",
        lambda req, timeout=180: FakeResp(b"abcd", 206, "bytes 0-3/100"),
    )
    path, digest = fetch_url(
        "https://example.org/archive.zip", tmp_path, filename="slice.bin", byte_range=(0, 3), retries=1
    )
    assert path.read_bytes() == b"abcd"
    assert digest == hashlib.sha256(b"abcd").hexdigest()

    # Corrupt cached range length must not be reused silently.
    path.write_bytes(b"xy")
    path2, digest2 = fetch_url(
        "https://example.org/archive.zip", tmp_path, filename="slice.bin", byte_range=(0, 3), retries=1
    )
    assert path2.read_bytes() == b"abcd"
    assert digest2 == digest


def test_format_examples_patch_preview_pins_immutable_hf_urls() -> None:
    commit = "0123456789abcdef0123456789abcdef01234567"
    verified = [
        {
            "app": "plasmid-verify",
            "exampleId": "puc19-nanopore",
            "suggestedExample": {
                "id": "puc19-nanopore",
                "label": "pUC19 Nanopore reads",
                "files": [
                    {
                        "role": "reads",
                        "name": "reads.fastq.gz",
                        "publisher": "old-publisher",
                        "stagedRelativePath": "examples-wave2/plasmid-verify/puc19-nanopore/reads.fastq.gz",
                        "bytes": 1234,
                        "sha256": "b" * 64,
                    }
                ],
            },
        }
    ]
    preview = format_examples_patch_preview(verified, commit)
    entry = preview["plasmid-verify"][0]["files"][0]
    assert entry["url"] == (
        f"https://huggingface.co/datasets/neurodeskorg/webapps/resolve/{commit}/"
        "examples-wave2/plasmid-verify/puc19-nanopore/reads.fastq.gz"
    )
    assert "publisher" not in entry
    assert "stagedRelativePath" not in entry

    for bad_commit in ("main", "01234567", "Z" * 40):
        with pytest.raises(ValueError, match="Invalid 40-hex"):
            format_examples_patch_preview(verified, bad_commit)


def test_all_wave2_preparation_scripts_are_valid_python_and_never_mutate_repo_manifests() -> None:
    assert len(WAVE2_SCRIPTS) == 18
    for script in WAVE2_SCRIPTS:
        assert script.is_file(), f"Missing script: {script}"
        source = script.read_text(encoding="utf-8")
        tree = ast.parse(source, filename=str(script))
        assert isinstance(tree, ast.Module)
        assert "neurodeskorg/webapps/resolve/main/" not in source, f"Mutable HF main URL in {script}"
        assert "offline-assets.lock.json" not in source, f"Script should not touch lockfile: {script}"
        assert "upload-only.json" not in source, f"Script should not touch upload-only.json: {script}"
