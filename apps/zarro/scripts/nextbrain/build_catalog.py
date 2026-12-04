#!/usr/bin/env python3
"""Generate apps/zarro/nextbrain.json, HF catalog.json, and HF README.md from conversion ledgers."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

from convert_hr_batch import CASE_CONFIG, OPENNEURO_DOI, PAPER_DOI, UCL_COLLECTION_DOI

CASE_META = [
    ("sub-01", "P57-16", "Case 1 (sub-01, P57-16)", "Case 1"),
    ("sub-02", "P41-16", "Case 2 (sub-02, P41-16)", "Case 2"),
    ("sub-03", "P58-16", "Case 3 (sub-03, P58-16)", "Case 3"),
    ("sub-04", "P85-18", "Case 4 (sub-04, P85-18)", "Case 4"),
    ("sub-05", "EX9-19", "Case 5 (sub-05, EX9-19)", "Case 5"),
]

# Pre-existing Case 1 Block 33 (uploaded at root sub-01-block-33/)
BLOCK_33_SPEC = {
    "id": "sub-01-block-33",
    "subject": "sub-01",
    "case_id": "P57-16",
    "block_num": "33",
    "block_name": "P1.3",
    "region": "Posterior cerebrum",
    "top_structures": ["Hippocampus", "Thalamus"],
    "n_slices": 36,
    "shape_l0_zyx": [36, 8576, 7104],
    "in_plane_um": 7.94,
    "slice_spacing_um": 250.0,
    "bytes": 2930000000,
    "files": 3067,
    "paths": {
        "HE": "sub-01-block-33/sub-01-block-33_stain-HE.ome.zarr",
        "LFB": "sub-01-block-33/sub-01-block-33_stain-LFB.ome.zarr",
        "MRI": "sub-01-block-33/sub-01-block-33_MRI.ome.zarr",
        "aparc": "sub-01-block-33/sub-01-block-33_stain-HE.ome.zarr/labels/aparc",
    },
}


def format_block_label(b: dict[str, Any], short_case: str, include_case: bool = False) -> str:
    prefix = f"{short_case} — " if include_case else ""
    anat = [s for s in b.get("top_structures", []) if "white matter" not in s.lower()][:2]
    anat_str = f" — {', '.join(anat)}" if anat else f" — {b.get('region', 'Cerebrum')}"
    return f"{prefix}Block {b['block_num']} ({b['block_name']}){anat_str} (~8 µm)"


def build_all(
    hr_ledger: Path,
    blockface_manifest: Path,
    revision: str,
    zarro_json_out: Path,
    hf_catalog_out: Path,
    hf_readme_out: Path,
) -> None:
    hr_by_id: dict[str, dict[str, Any]] = {"sub-01-block-33": BLOCK_33_SPEC}
    if hr_ledger.exists():
        for line in hr_ledger.read_text(encoding="utf-8").splitlines():
            if line.strip():
                rec = json.loads(line)
                hr_by_id[rec["id"]] = rec

    bf_entries: list[dict[str, Any]] = []
    if blockface_manifest.exists():
        bf_entries = json.loads(blockface_manifest.read_text(encoding="utf-8"))

    groups = [
        {"id": "featured", "label": "Atlas & featured specimens"},
        *[{"id": sub, "label": full_label} for sub, _, full_label, _ in CASE_META],
    ]

    subjects: list[dict[str, Any]] = []

    # 1. Featured Block 33 first (default selection in ZARRo)
    subjects.append(
        {
            "id": "sub-01-block-33",
            "label": "Case 1 — Block 33 (P1.3) Hippocampus & Thalamus (~8 µm)",
            "group": "sub-01",
            "featured": True,
            "category": "Microscopic blocks (~8 µm)",
            "layers": [
                {"id": "HE", "name": "Block 33 (~8 µm) — H&E histology", "path": BLOCK_33_SPEC["paths"]["HE"], "colorModel": "rgb"},
                {"id": "LFB", "name": "Block 33 (~8 µm) — LFB histology", "path": BLOCK_33_SPEC["paths"]["LFB"], "colorModel": "rgb"},
                {"id": "PD", "name": "Block 33 (~8 µm) — Ex vivo MRI", "path": BLOCK_33_SPEC["paths"]["MRI"], "colorModel": "gray"},
                {"id": "aparc", "name": "Block 33 (~8 µm) — Anatomical labels", "path": BLOCK_33_SPEC["paths"]["aparc"], "colorModel": "label"},
            ],
        }
    )

    # 2. 3D Probabilistic Atlas (0.2 mm)
    subjects.append(
        {
            "id": "atlas-3d",
            "label": "NextBrain 3D Probabilistic Atlas (0.2 mm)",
            "group": "featured",
            "featured": True,
            "category": "Probabilistic atlas",
            "layers": [
                {"id": "probRGB", "name": "3D Atlas (0.2 mm) — Probability RGB", "path": "atlas/nextbrain-atlas_prob-rgb.ome.zarr", "colorModel": "rgb"},
                {"id": "aparc", "name": "3D Atlas (0.2 mm) — Maximum-probability labels", "path": "atlas/nextbrain-atlas_prob-rgb.ome.zarr/labels/argmax", "colorModel": "label"},
            ],
        }
    )

    # 3. Whole hemispheres (0.2 mm) + Ex vivo T2w MRI (0.4 mm) for all 5 cases
    for sub, cid, full_label, short_case in CASE_META:
        subjects.append(
            {
                "id": sub,
                "label": f"{short_case} hemisphere ({sub}, 0.2 mm)",
                "group": sub,
                "featured": True,
                "category": "Whole hemisphere & MRI",
                "layers": [
                    {"id": "HE", "name": f"{short_case} — H&E histology", "path": f"{sub}/{sub}_stain-HE.ome.zarr", "colorModel": "rgb"},
                    {"id": "LFB", "name": f"{short_case} — LFB histology", "path": f"{sub}/{sub}_stain-LFB.ome.zarr", "colorModel": "rgb"},
                    {"id": "PD", "name": f"{short_case} — Ex vivo PD MRI", "path": f"{sub}/{sub}_PD.ome.zarr", "colorModel": "gray"},
                    {"id": "aparc", "name": f"{short_case} — Anatomical labels", "path": f"{sub}/{sub}_stain-HE.ome.zarr/labels/aparc", "colorModel": "label"},
                ],
            }
        )
        subjects.append(
            {
                "id": f"{sub}-t2w",
                "label": f"{short_case} — Ex vivo T2w MRI (0.4 mm)",
                "group": sub,
                "category": "Whole hemisphere & MRI",
                "layers": [
                    {"id": "T2w", "name": f"{short_case} — Ex vivo T2w MRI (0.4 mm)", "path": f"{sub}/{sub}_T2w.ome.zarr", "colorModel": "gray"},
                ],
            }
        )

    # 4. All remaining microscopic ~8 um HR blocks per case
    hr_counts: dict[str, int] = {}
    for sub, cid, _, short_case in CASE_META:
        case_blocks = sorted(
            (b for b in hr_by_id.values() if b["subject"] == sub),
            key=lambda b: int(b["block_num"]),
        )
        hr_counts[sub] = len(case_blocks)
        for b in case_blocks:
            if b["id"] == "sub-01-block-33":
                continue  # Already added above as featured entry
            bn = b["block_num"]
            bname = b["block_name"]
            subjects.append(
                {
                    "id": b["id"],
                    "label": format_block_label(b, short_case, include_case=False),
                    "group": sub,
                    "category": "Microscopic blocks (~8 µm)",
                    "layers": [
                        {"id": "HE", "name": f"{short_case} Block {bn} ({bname}) — H&E", "path": b["paths"]["HE"], "colorModel": "rgb"},
                        {"id": "LFB", "name": f"{short_case} Block {bn} ({bname}) — LFB", "path": b["paths"]["LFB"], "colorModel": "rgb"},
                        {"id": "PD", "name": f"{short_case} Block {bn} ({bname}) — MRI", "path": b["paths"]["MRI"], "colorModel": "gray"},
                        {"id": "aparc", "name": f"{short_case} Block {bn} ({bname}) — Labels", "path": b["paths"]["aparc"], "colorModel": "label"},
                    ],
                }
            )

    # 5. All 3D RGB block-face photograph volumes per case
    bf_counts: dict[str, int] = {}
    for sub, _, _, short_case in CASE_META:
        case_bf = sorted(
            (e for e in bf_entries if e["subject"] == sub),
            key=lambda e: e["block_name"],
        )
        bf_counts[sub] = len(case_bf)
        for e in case_bf:
            bname = e["block_name"]
            subjects.append(
                {
                    "id": f"{sub}-blockface-{bname}",
                    "label": f"Blockface {bname} (0.1 mm × 25 µm RGB)",
                    "group": sub,
                    "category": "3D Blockface photographs",
                    "layers": [
                        {
                            "id": "BF",
                            "name": f"{short_case} — Blockface {bname} (3D RGB)",
                            "path": e["store_relpath"],
                            "colorModel": "rgb",
                        }
                    ],
                }
            )

    zarro_catalog = {
        "repo": "neurodeskorg/nextbrain-omezarr",
        "revision": revision,
        "groups": groups,
        "subjects": subjects,
    }
    zarro_json_out.write_text(json.dumps(zarro_catalog, indent=2) + "\n", encoding="utf-8")

    # Machine-readable catalog for the HF dataset root
    hf_catalog = {
        "schema_version": 1,
        "dataset": "NextBrain (BUNGEE-TOOLS) — Complete OME-Zarr v3 Archive",
        "sources": {
            "paper_doi": PAPER_DOI,
            "openneuro_doi": OPENNEURO_DOI,
            "ucl_figshare_doi": UCL_COLLECTION_DOI,
            "ucl_github_commits": {sub: CASE_CONFIG[sub]["commit"] for sub in CASE_CONFIG},
        },
        "counts": {
            "probabilistic_atlas": 1,
            "whole_hemispheres_02mm": 5,
            "ex_vivo_t2w_mri_04mm": 5,
            "microscopic_hr_blocks_8um": len(hr_by_id),
            "microscopic_hr_blocks_by_case": hr_counts,
            "blockface_3d_rgb": len(bf_entries),
            "blockface_3d_rgb_by_case": bf_counts,
            "total_specimens": len(subjects),
            "total_stores": sum(len(s["layers"]) for s in subjects),
        },
        "hr_blocks": sorted(hr_by_id.values(), key=lambda b: (b["subject"], int(b["block_num"]))),
        "blockface": bf_entries,
    }
    hf_catalog_out.parent.mkdir(parents=True, exist_ok=True)
    hf_catalog_out.write_text(json.dumps(hf_catalog, indent=2) + "\n", encoding="utf-8")

    total_hr = len(hr_by_id)
    total_bf = len(bf_entries)
    total_stores = sum(len(s["layers"]) for s in subjects) + 5  # +5 PD-native stores
    readme = f"""---
license: cc-by-4.0
pretty_name: NextBrain (BUNGEE-TOOLS) — Complete OME-Zarr v3 Archive
tags:
  - neuroimaging
  - histology
  - human-brain
  - ome-zarr
  - zarr-v3
  - ngff-0.5
  - nextbrain
---

# NextBrain (BUNGEE-TOOLS) — Complete OME-Zarr v3 (NGFF 0.5) Archive

Complete cloud-streamable **OME-Zarr v3 (NGFF 0.5)** conversion of the published **NextBrain** human brain histological atlas (**Casamitjana et al., *Nature* 2025**, DOI [`{PAPER_DOI}`](https://doi.org/{PAPER_DOI})) from:

- **OpenNeuro `ds007677` v1.0.0** ([`{OPENNEURO_DOI}`](https://doi.org/{OPENNEURO_DOI})): 5 whole human brain hemispheres at 0.2 mm isotropic (`H&E`, `LFB`, `PD MRI`, `PD-native`, and 333-region `aparc` labels).
- **UCL Figshare `10.5522/04/24243835.v1`** ([`{UCL_COLLECTION_DOI}`](https://doi.org/{UCL_COLLECTION_DOI})):
  - `3dAtlas.zip`: 0.2 mm 3D probabilistic NextBrain atlas (`atlas/nextbrain-atlas_prob-rgb.ome.zarr` + `labels/argmax` + `lut.txt`).
  - `MRI.zip`: 5 ex vivo 0.4 mm isotropic T2-weighted MRI scans (`sub-0X/sub-0X_T2w.ome.zarr`).
  - `BlockFacePhotoBlocks.zip`: {total_bf} 3D RGB block-face photograph volumes (`0.1 mm × 0.1 mm × 25 µm`, under `blockface/sub-0X/`). *(Upstream `P57-16_P3.1.nii.gz` is excluded because the published Figshare file is malformed/all-zero.)*
- **UCL GitHub `NextBrain-Case-1..5`** (pinned commits in `catalog.json`): **{total_hr} high-resolution (~7.94 µm in-plane) 3D-registered tissue blocks** across all 5 cases (`H&E`, `LFB`, co-registered `MRI`, and `HE/labels/aparc`, 7-level 2D-in-plane pyramids with `256×256` inner tiles inside multi-slice shards).

## Inventory Summary

| Collection | Count | Resolution | Location |
| --- | ---: | --- | --- |
| 3D Probabilistic Atlas (RGB + argmax labels) | 1 | 0.2 mm isotropic | `atlas/` |
| Whole hemispheres (H&E, LFB, PD, PD-native, aparc) | 5 | 0.2 mm / 0.4 mm | `sub-01/`..`sub-05/` |
| Ex vivo T2w MRI scans | 5 | 0.4 mm isotropic | `sub-01/`..`sub-05/*_T2w.ome.zarr` |
| Microscopic tissue blocks (H&E, LFB, MRI, aparc) | {total_hr} | ~7.94 µm in-plane | `sub-01-block-33/` & `blocks/sub-01..05/` |
| 3D Blockface photographs (RGB) | {total_bf} | 0.1 mm × 25 µm | `blockface/sub-01..05/` |
| **Total OME-Zarr v3 stores** | **{total_stores}** | — | See `catalog.json` |

## Streaming in the Browser

Every store uses standard **Zarr v3 (`sharding_indexed` + `gzip`)** compatible with browser `DecompressionStream('gzip')` and `zarrita`, and can be streamed directly in **[ZARRo](https://microscopyapps.sciget.org/zarro/?source=nextbrain)** (also available on [webapps.neurodesk.org/zarro/](https://webapps.neurodesk.org/zarro/?source=nextbrain)).

## Attribution & License

Original data: Adrià Casamitjana, Matteo Mancini, Eleanor Robinson, Loïc Peter, Roberto Annunziata, Juri Althonayan, Shauna Crampsie, Emily Blackburn, Benjamin Billot, Alessia Atzeni, Oula Puonti, Yaël Balbastre, Peter Schmidt, James Hughes, Jean C. Augustinack, Brian L. Edlow, Lilla Zöllei, David L. Thomas, Dorit Kliemann, Martina Bocchetta, Catherine Strand, Janice L. Holton, Zane Jaunmuktane, and Juan Eugenio Iglesias, *Nature* **648**, 126–134 (2025). Licensed under **CC-BY-4.0**.
"""
    hf_readme_out.write_text(readme, encoding="utf-8")
    print(
        f"Generated {zarro_json_out} ({len(subjects)} specimens, {sum(len(s['layers']) for s in subjects)} viewer layers; "
        f"{zarro_json_out.stat().st_size/1024:.1f} KB), {hf_catalog_out}, and {hf_readme_out}",
        flush=True,
    )


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--hr-ledger", type=Path, default=Path("/storage/tmp/nb-manifests/hr_uploaded.jsonl"))
    parser.add_argument("--blockface-manifest", type=Path, default=Path("/storage/tmp/nb-manifests/blockface_manifest.json"))
    parser.add_argument("--revision", required=True)
    parser.add_argument("--zarro-json", type=Path, default=Path("apps/zarro/nextbrain.json"))
    parser.add_argument("--hf-catalog", type=Path, default=Path("/storage/tmp/nb-manifests/hf_catalog.json"))
    parser.add_argument("--hf-readme", type=Path, default=Path("/storage/tmp/nb-manifests/hf_README.md"))
    args = parser.parse_args()
    build_all(
        args.hr_ledger,
        args.blockface_manifest,
        args.revision,
        args.zarro_json,
        args.hf_catalog,
        args.hf_readme,
    )


if __name__ == "__main__":
    main()
