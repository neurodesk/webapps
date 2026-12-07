#!/usr/bin/env python3
"""Generate models/hippunfold.manifest.json and apps/hippunfold/examples.json from a staged
HippUnfold HF directory + export_manifest.jsonl + committed Hugging Face dataset revision SHA."""
import hashlib
import json
import sys
from pathlib import Path


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    if len(sys.argv) != 5:
        sys.exit("Usage: generate_manifest.py <hf_revision> <hf_stage_hippunfold_dir> <export_manifest.jsonl> <repo_root>")
    rev = sys.argv[1].strip()
    stage = Path(sys.argv[2])
    export_jsonl = Path(sys.argv[3])
    repo = Path(sys.argv[4])

    base_url = f"https://huggingface.co/datasets/neurodeskorg/webapps/resolve/{rev}/hippunfold/"

    export_meta = {}
    for line in export_jsonl.read_text().splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        export_meta[(row["model"], int(row["fold"]))] = row

    source_urls = {
        "t1w": "https://zenodo.org/records/4508747/files/trained_model.3d_fullres.Task101_hcp1200_T1w.nnUNetTrainerV2.model_best.tar",
        "t2w": "https://zenodo.org/records/4508747/files/trained_model.3d_fullres.Task102_hcp1200_T2w.nnUNetTrainerV2.model_best.tar",
        "synthseg": "https://zenodo.org/records/8184230/files/trained_model.3d_fullres.Task203_synthseg.nnUNetTrainerV2.model_best.tar",
    }

    assets = []

    def add_asset(key: str, rel: str, extra: dict | None = None):
        p = stage / rel
        assert p.is_file(), f"Missing staged asset: {p}"
        entry = {
            "id": key.replace(":", "_"),
            "key": key,
            "filename": rel,
            "url": base_url + rel,
            "bytes": p.stat().st_size,
            "sha256": sha256_file(p),
        }
        if extra:
            entry.update(extra)
        assets.append(entry)

    # 1. All 15 ONNX folds (T1w, T2w, synthseg_v0.2)
    for model in ("t1w", "t2w", "synthseg"):
        for fold in range(5):
            rel = f"models/hippunfold-{model}-fold{fold}.onnx"
            em = export_meta.get((model, fold), {})
            add_asset(
                f"model:{model}:fold{fold}",
                rel,
                {
                    "model": model,
                    "fold": fold,
                    "network": "nnUNetv1_3d_fullres_Generic_UNet",
                    "patch": [112, 224, 96],
                    "num_classes": 9,
                    "checkpoint_sha256": em.get("checkpoint_sha256"),
                    "convtranspose_rewrite_max_diff": em.get("convtranspose_rewrite_max_diff"),
                    "float16_max_logit_change": em.get("float16_max_logit_change"),
                    "argmax_match": em.get("argmax_match"),
                    "source_url": source_urls[model],
                },
            )

    # 2. CITI168 templates
    add_asset("template:CITI168:T1w", "templates/CITI168/T1w_head_700um.nii.gz", {"group": "template"})
    add_asset("template:CITI168:T2w", "templates/CITI168/T2w_head_700um.nii.gz", {"group": "template"})
    add_asset("template:CITI168:CoronalOblique_rigid.txt", "templates/CITI168/CoronalOblique_rigid.txt", {"group": "template"})
    for h in ("L", "R"):
        add_asset(f"template:CITI168:corobl_ref_{h}", f"templates/CITI168/corobl_ref_{h}.nii.gz", {"group": "template"})

    # 3. UPenn tissue templates (L and R)
    for h in ("L", "R"):
        add_asset(f"template:upenn:hipp_{h}", f"templates/upenn/tpl-upenn_hemi-{h}_desc-hipptissue_dseg.nii.gz", {"group": "template"})
        add_asset(f"template:upenn:dentate_{h}", f"templates/upenn/tpl-upenn_hemi-{h}_desc-dentatetissue_dseg.nii.gz", {"group": "template"})

    # 4. multihist7sgi atlas (512, 2k, 8k, 18k + 2D unfoldreg slices)
    for h in ("L", "R"):
        for d in ("512", "2k", "8k", "18k"):
            add_asset(
                f"atlas:multihist7sgi:unfold_{d}_hipp_{h}",
                f"atlases/multihist7sgi/tpl-multihist7sgi_hemi-{h}_space-unfold_den-{d}_label-hipp_midthickness.surf.gii",
                {"group": "atlas", "density": d, "hemi": h},
            )
            add_asset(
                f"atlas:multihist7sgi:subfields_{d}_hipp_{h}",
                f"atlases/multihist7sgi/tpl-multihist7sgi_hemi-{h}_den-{d}_label-hipp_dseg.label.gii",
                {"group": "atlas", "density": d, "hemi": h},
            )
        for m in ("curvature", "thickness", "gyrification"):
            add_asset(
                f"atlas:multihist7sgi:unfold2d_{m}_{h}",
                f"atlases/multihist7sgi/tpl-multihist7sgi_hemi-{h}_space-unfold2d_label-hipp_{m}.nii.gz",
                {"group": "atlas", "hemi": h},
            )

    manifest = {
        "schema_version": 1,
        "app": "hippunfold",
        "license": "CC-BY-4.0",
        "upstream_version": "2.4.1",
        "source_commit": "khanlab/hippunfold v2.4.1 (817119d8) with Zenodo 4508747 (Task101 T1w, Task102 T2w) and Zenodo 8184230 (Task203 synthseg_v0.2)",
        "graph_optimization": "All five 3D ConvTranspose layers (including anisotropic [1,2,1]) rewritten as equivalent 1x1x1 Conv plus depth-to-space for native WebGPU execution (max diff 0.0); convolution weights stored as float16 with Cast to float32 compute. Built by packages/hippunfold/scripts/export_model.py.",
        "preprocessing_contract": {
            "source": "packages/hippunfold/src/nnunet.js",
            "grid": "128 x 256 x 128 coronal-oblique crop per hemisphere at 0.3 mm isotropic",
            "layout": "NCDHW in SimpleITK [z, y, x] axis order (transpose_forward = [0, 1, 2])",
            "normalization": "Crop to nonzero bounding box, then nonCT per-volume z-score (x - mean) / (std + 1e-8)",
            "prediction": "nnU-Net v1 sliding window patch [112, 224, 96], step_size=0.5, Gaussian importance weight sigma=patch/8, per-patch softmax, incremental fold averaging, 9-class argmax",
        },
        "repository": "neurodeskorg/webapps",
        "revision": rev,
        "base_url": base_url,
        "assets": assets,
    }

    manifest_path = repo / "models" / "hippunfold.manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"Wrote {manifest_path} ({len(assets)} assets)")

    # Examples JSON
    t1_ex = stage / "examples" / "sub-1425_T1w.nii.gz"
    t2_ex = stage / "examples" / "sub-1425_T2w.nii.gz"
    examples = [
        {
            "id": "ds002168-t1w",
            "label": "OpenNeuro ds002168 T1w (sub-1425)",
            "description": "High-resolution 3T T1w structural MRI from OpenNeuro ds002168 (CC0).",
            "expectedResult": "Bilateral hippocampal subfields, native/unfolded GIFTI surfaces, morphometry maps, and regional volumes.",
            "model": "t1w",
            "files": [
                {
                    "role": "image",
                    "name": "sub-1425_T1w.nii.gz",
                    "url": base_url + "examples/sub-1425_T1w.nii.gz",
                    "sha256": sha256_file(t1_ex),
                    "bytes": t1_ex.stat().st_size,
                }
            ],
        },
        {
            "id": "ds002168-t2w",
            "label": "OpenNeuro ds002168 T2w (sub-1425)",
            "description": "High-resolution 3T T2w structural MRI from OpenNeuro ds002168 (CC0).",
            "expectedResult": "Bilateral hippocampal subfields, native/unfolded GIFTI surfaces, morphometry maps, and regional volumes.",
            "model": "t2w",
            "files": [
                {
                    "role": "image",
                    "name": "sub-1425_T2w.nii.gz",
                    "url": base_url + "examples/sub-1425_T2w.nii.gz",
                    "sha256": sha256_file(t2_ex),
                    "bytes": t2_ex.stat().st_size,
                }
            ],
        },
    ]
    examples_path = repo / "apps" / "hippunfold" / "examples.json"
    examples_path.write_text(json.dumps(examples, indent=2) + "\n")
    print(f"Wrote {examples_path}")


if __name__ == "__main__":
    main()
