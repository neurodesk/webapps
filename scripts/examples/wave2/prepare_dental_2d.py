#!/usr/bin/env python3
"""Prepare Wave 2 Tier B 2D dental radiograph and clinical portrait example bundles.

Covers 7 dental apps:
  1. ceph-superimpose: Offline mirror of Vishnani et al. (Cureus 2024, CC-BY-4.0) T1/T2 laterals
  2. root-resorption: Cleanly cropped single-panel T1/T2 periapicals from Deepanjan et al. (2025, CC-BY-4.0)
  3. bone-level: Dedicated posterior molar (#26) vertical bone loss periapical from PMC13346359 (CC-BY-4.0)
  4. canal-curvature: Curved mandibular first molar (#36) working-length K-file radiograph from Mohan et al. (Cureus 2026, CC-BY-4.0)
  5. dental-film-ruler: Calibrated AARIZ lateral cephalogram (CC-BY-4.0) with 30 mm physical calibration dot rod
  6. mandible-indices: High-res adult permanent-dentition OPG from DENTEX Challenge 2023 (Zenodo 7812323, CC-BY-4.0)
  7. smile-design: High-res full-face frontal smiling studio portrait (NASA official portrait, Public-Domain) with all 20 landmarks
"""

from __future__ import annotations

import argparse
import io
import json
import struct
import sys
import zlib
from pathlib import Path

from PIL import Image

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts.examples.wave2.common import (
    default_staging_root,
    fetch_url,
    format_bytes,
    sha256_file,
    verify_bundle,
    write_bundle_metadata,
)

# Pinned immutable upstream URLs & verified SHA-256s
VISHNANI_T1_URL = "https://cdn.ncbi.nlm.nih.gov/pmc/blobs/7988/11070212/925c8ce0d7a2/cureus-0016-00000057665-i03.jpg"
VISHNANI_T1_SHA = "afd0e8620c084091a18852214fd355cdd6d04ec6c5ce63b9327d14aa289f9853"
VISHNANI_T2_URL = "https://cdn.ncbi.nlm.nih.gov/pmc/blobs/7988/11070212/3f330e8e9c63/cureus-0016-00000057665-i12.jpg"
VISHNANI_T2_SHA = "d4d349c41b780ff050a24727bcb1fed7ac8cd7476171d9c8b1f5ec843681fcd6"

DEEPANJAN_T1_URL = "https://cdn.ncbi.nlm.nih.gov/pmc/blobs/7023/12588763/61c18c5ddef4/CRID2025-6262904.015.jpg"
DEEPANJAN_T1_SHA = "2afcff92f149584d76b8b9d78c55d9e498dd474cf41cd98e6379cf60ddefb601"
DEEPANJAN_T2_URL = "https://cdn.ncbi.nlm.nih.gov/pmc/blobs/7023/12588763/6b1e41f1e5dc/CRID2025-6262904.016.jpg"
DEEPANJAN_T2_SHA = "bc3875755796d9ed7f262d3ad4fce1bead70b239f0da9579e3740be6197fb032"

PERIO_MOLAR_URL = "https://cdn.ncbi.nlm.nih.gov/pmc/blobs/9263/13346359/ca5d062737a1/CRID-2026-3170326-g013.jpg"
ENDO_RADIX_URL = "https://cdn.ncbi.nlm.nih.gov/pmc/blobs/3a2a/13634158/740efba64455/cureus-0018-00000115749-i03.webp"

AARIZ_CEPH_URL = (
    "https://huggingface.co/datasets/neurodeskorg/webapps/resolve/"
    "14d38c9623eaa3b0b89c3ef71885c346cc80af92/dental/clinical-examples/aariz-clinical-lateral-ceph.png"
)
AARIZ_CEPH_SHA = "2ce27295f8c8d2d5f3b322a2704cfb22d20602586e3e6e194cdbf86d48735cff"

DENTEX_VAL_ZIP_URL = "https://zenodo.org/api/records/7812323/files/validation_data.zip/content"
# validation_data/quadrant_enumeration_disease/xrays/val_18.png inside DENTEX validation_data.zip
DENTEX_VAL18_LFH_OFFSET = 2367591
DENTEX_VAL18_RANGE_LEN = 2888505

NASA_PORTRAIT_URL = "https://upload.wikimedia.org/wikipedia/commons/1/10/Jonny_Kim_official_portrait.jpg"


def _save_png_deterministic(img: Image.Image, path: Path) -> tuple[int, str]:
    path.parent.mkdir(parents=True, exist_ok=True)
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=True)
    data = buf.getvalue()
    path.write_bytes(data)
    return len(data), sha256_file(path)


def _save_jpeg_deterministic(img: Image.Image, path: Path, quality: int = 92) -> tuple[int, str]:
    path.parent.mkdir(parents=True, exist_ok=True)
    buf = io.BytesIO()
    img.convert("RGB").save(buf, format="JPEG", quality=quality, optimize=True, subsampling=0)
    data = buf.getvalue()
    path.write_bytes(data)
    return len(data), sha256_file(path)


def prepare_ceph_superimpose(staging_root: Path) -> dict:
    p1, sha1 = fetch_url(VISHNANI_T1_URL, filename="vishnani_t1.jpg", expected_sha256=VISHNANI_T1_SHA)
    p2, sha2 = fetch_url(VISHNANI_T2_URL, filename="vishnani_t2.jpg", expected_sha256=VISHNANI_T2_SHA)

    app_id = "ceph-superimpose"
    example_id = "vishnani-laterals"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    f1 = bundle_dir / "lateral-t1.jpg"
    f2 = bundle_dir / "lateral-t2.jpg"
    f1.write_bytes(p1.read_bytes())
    f2.write_bytes(p2.read_bytes())

    t1_lms = {
        "S": {"x": 236, "y": 457}, "N": {"x": 509, "y": 425}, "Se": {"x": 345, "y": 414},
        "AW": {"x": 253, "y": 448}, "Po": {"x": 151, "y": 536}, "Or": {"x": 450, "y": 525},
        "ANS": {"x": 528, "y": 620}, "PNS": {"x": 333, "y": 626}, "A": {"x": 520, "y": 653},
        "B": {"x": 546, "y": 805}, "Pg": {"x": 535, "y": 884}, "Me": {"x": 506, "y": 904},
        "Go": {"x": 196, "y": 757}, "U1": {"x": 599, "y": 744}, "U1a": {"x": 518, "y": 641},
        "L1": {"x": 573, "y": 737}, "L1a": {"x": 495, "y": 831}, "U6": {"x": 361, "y": 709},
        "L6": {"x": 361, "y": 716},
    }
    t2_lms = {
        "S": {"x": 248, "y": 472}, "N": {"x": 547, "y": 474}, "Se": {"x": 367, "y": 436},
        "AW": {"x": 266, "y": 459}, "Po": {"x": 165, "y": 550}, "Or": {"x": 469, "y": 558},
        "ANS": {"x": 555, "y": 648}, "PNS": {"x": 344, "y": 651}, "A": {"x": 537, "y": 688},
        "B": {"x": 518, "y": 838}, "Pg": {"x": 506, "y": 902}, "Me": {"x": 486, "y": 934},
        "Go": {"x": 210, "y": 787}, "U1": {"x": 558, "y": 789}, "U1a": {"x": 514, "y": 676},
        "L1": {"x": 533, "y": 784}, "L1a": {"x": 477, "y": 850}, "U6": {"x": 370, "y": 744},
        "L6": {"x": 370, "y": 754},
    }

    suggested = {
        "id": example_id,
        "label": "Lateral cephalograms before and after treatment",
        "description": (
            "Vishnani et al., Cureus (2024), figures 3 and 12, CC BY 4.0 (doi:10.7759/cureus.57665). "
            "Pre- and post-treatment lateral cephalograms from one orthodontic patient, mirrored offline with "
            "19 editable cranial-base, skeletal, and dental landmarks. The published paper does not document "
            "the physical cephalostat ruler interval, so linear Pancherz displacements remain honestly in pixels."
        ),
        "expectedResult": "Aligns T2 onto T1 via cranial-base Kabsch fit, displays composite overlay, and computes angular deltas and Pancherz sagittal displacements.",
        "license": "CC-BY-4.0",
        "source": "https://doi.org/10.7759/cureus.57665",
        "files": [
            {"role": "baseline", "name": "lateral-t1.jpg", "bytes": f1.stat().st_size, "sha256": sha1},
            {"role": "followup", "name": "lateral-t2.jpg", "bytes": f2.stat().st_size, "sha256": sha2},
        ],
        "automation": {
            "parameters": {
                "method": "cranial-base-kabsch",
                "landmarksT1Json": json.dumps(t1_lms, separators=(",", ":")),
                "landmarksT2Json": json.dumps(t2_lms, separators=(",", ":")),
            }
        },
    }

    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Lateral cephalograms before and after orthodontic treatment (Vishnani et al. 2024)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "Vishnani et al. Fig 3 (T1 baseline)", "url": VISHNANI_T1_URL, "sha256": sha1, "license": "CC-BY-4.0"},
            {"name": "Vishnani et al. Fig 12 (T2 follow-up)", "url": VISHNANI_T2_URL, "sha256": sha2, "license": "CC-BY-4.0"},
        ],
        files_spec=[
            {"role": "baseline", "name": "lateral-t1.jpg"},
            {"role": "followup", "name": "lateral-t2.jpg"},
        ],
        processing_notes="Bit-exact offline mirror of the two verified CC-BY-4.0 PMC CDN JPEGs (removed external publisher fetch for offline/desktop use).",
        citation="Vishnani, R., et al. (2024). Cureus 16(4): e57665, Figures 3 and 12 (CC BY 4.0). https://doi.org/10.7759/cureus.57665",
        suggested_example=suggested,
        tier="B",
        replaces_bytes=149556 + 157291,
    )
    verify_bundle(bundle_dir)
    print(f"[OK] {app_id}/{example_id}: {format_bytes(prov['totalBytes'])}", flush=True)
    return prov


def prepare_root_resorption(staging_root: Path) -> dict:
    p1, sha1 = fetch_url(DEEPANJAN_T1_URL, filename="deepanjan_t1.jpg", expected_sha256=DEEPANJAN_T1_SHA)
    p2, sha2 = fetch_url(DEEPANJAN_T2_URL, filename="deepanjan_t2.jpg", expected_sha256=DEEPANJAN_T2_SHA)

    im1 = Image.open(p1).convert("L")
    im2 = Image.open(p2).convert("L")

    # Cleanly crop the right-hand single periapical radiograph panel from each composite journal figure
    # (removing the white center gutter and bottom-border corner artifact)
    x1_start, y1_trim = 379, 8
    x2_start, y2_trim = 355, 8
    crop1 = im1.crop((x1_start, 0, im1.width, im1.height - y1_trim))
    crop2 = im2.crop((x2_start, 0, im2.width, im2.height - y2_trim))

    app_id = "root-resorption"
    example_id = "incisor-followup"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    b1, h1 = _save_png_deterministic(crop1, bundle_dir / "incisor-t1-6mo.png")
    b2, h2 = _save_png_deterministic(crop2, bundle_dir / "incisor-t2-12mo.png")

    # Shift verified Tooth 21 landmarks by exact crop offsets (-379 on T1, -355 on T2)
    landmarks = {
        "t1": {
            "21": {
                "incisal": {"x": 548 - x1_start, "y": 344},
                "cej": {"x": 536 - x1_start, "y": 236},
                "apex": {"x": 511 - x1_start, "y": 62},
            }
        },
        "t2": {
            "21": {
                "incisal": {"x": 499 - x2_start, "y": 365},
                "cej": {"x": 484 - x2_start, "y": 247},
                "apex": {"x": 453 - x2_start, "y": 98},
            }
        },
    }

    suggested = {
        "id": example_id,
        "label": "Incisor follow-up · 6 and 12 months (single panel)",
        "description": (
            "Deepanjan et al. (2025), Case Reports in Dentistry, figures 15 and 16 (doi:10.1155/crid/6262904, CC BY 4.0). "
            "Single-panel crops of the right-hand maxillary central incisor (#21) periapical radiograph at 6 months (T1) "
            "and 12 months (T2), removing the journal composite gutter. Neither figure includes a documented physical scale."
        ),
        "expectedResult": "Computes Linge & Linge (1983) crown-ratio magnification-corrected percentage root shortening for Tooth 21 (~19.5% shortening).",
        "license": "CC-BY-4.0",
        "source": "https://doi.org/10.1155/crid/6262904",
        "files": [
            {"role": "baseline", "name": "incisor-t1-6mo.png", "bytes": b1, "sha256": h1},
            {"role": "followup", "name": "incisor-t2-12mo.png", "bytes": b2, "sha256": h2},
        ],
        "automation": {
            "parameters": {
                "landmarksJson": json.dumps(landmarks, separators=(",", ":")),
            }
        },
    }

    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Maxillary incisor 6- vs 12-month follow-up periapical radiographs (single panel)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {"name": "Deepanjan et al. Fig 15 (T1 6-month)", "url": DEEPANJAN_T1_URL, "sha256": sha1, "license": "CC-BY-4.0"},
            {"name": "Deepanjan et al. Fig 16 (T2 12-month)", "url": DEEPANJAN_T2_URL, "sha256": sha2, "license": "CC-BY-4.0"},
        ],
        files_spec=[
            {"role": "baseline", "name": "incisor-t1-6mo.png"},
            {"role": "followup", "name": "incisor-t2-12mo.png"},
        ],
        processing_notes=(
            f"Cropped the right-hand single periapical radiograph panel from each two-panel composite figure "
            f"(T1: x={x1_start}..{im1.width}, y=0..{im1.height - y1_trim}; T2: x={x2_start}..{im2.width}, y=0..{im2.height - y2_trim}), "
            "converted to grayscale PNG, and translated verified Tooth 21 landmarks by the exact pixel crop offsets."
        ),
        citation="Deepanjan et al. (2025). Case Reports in Dentistry, 6262904, Figures 15 and 16 (CC BY 4.0). https://doi.org/10.1155/crid/6262904",
        suggested_example=suggested,
        tier="B",
        replaces_bytes=69797 + 76460,
    )
    verify_bundle(bundle_dir)
    print(f"[OK] {app_id}/{example_id}: {format_bytes(prov['totalBytes'])} (T1 {crop1.size}, T2 {crop2.size})", flush=True)
    return prov


def prepare_bone_level(staging_root: Path) -> dict:
    p, src_sha = fetch_url(PERIO_MOLAR_URL, filename="perio_pmc13346359_g013.jpg")
    im = Image.open(p).convert("L")

    app_id = "bone-level"
    example_id = "molar-26-vertical-defect"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    nbytes, sha = _save_png_deterministic(im, bundle_dir / "maxillary-molar-26-bone-loss.png")

    # Verified landmarks on Tooth 26 (center maxillary left first molar, 600x406)
    landmarks = {
        "M_CEJ": {"x": 196, "y": 265},
        "M_CREST": {"x": 168, "y": 158},
        "M_APEX": {"x": 245, "y": 42},
        "M_DEFECT": {"x": 195, "y": 138},
        "D_CEJ": {"x": 325, "y": 255},
        "D_CREST": {"x": 332, "y": 168},
        "D_APEX": {"x": 295, "y": 48},
        "D_DEFECT": {"x": 315, "y": 120},
    }

    suggested = {
        "id": example_id,
        "label": "Posterior molar (#26) · vertical bone loss",
        "description": (
            "Baseline periapical radiograph of maxillary left posterior teeth 25–27 showing severe vertical "
            "interproximal alveolar bone loss on Tooth 26 (Case Reports in Dentistry 2026, PMC13346359, Fig. 5, "
            "doi:10.1155/crid/3170326, CC BY 4.0). Pre-populated with editable CEJ, crest, apex, and angular defect guides."
        ),
        "expectedResult": (
            "Measures mesial and distal Schei percent radiographic bone loss (~45–55% RBL, Stage III/IV reference) "
            "and interproximal angular defect geometry on FDI Tooth 26."
        ),
        "license": "CC-BY-4.0",
        "source": "https://doi.org/10.1155/crid/3170326",
        "files": [
            {"role": "image", "name": "maxillary-molar-26-bone-loss.png", "bytes": nbytes, "sha256": sha}
        ],
        "automation": {
            "parameters": {
                "toothFdi": 26,
                "notation": "fdi",
                "pixelsPerMm": 0,
                "landmarksJson": json.dumps(landmarks, separators=(",", ":")),
            }
        },
    }

    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Maxillary molar (#26) periapical radiograph with severe vertical alveolar bone loss",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {
                "name": "PMC13346359 Figure 5 (Teeth 25–27 baseline periapical)",
                "url": PERIO_MOLAR_URL,
                "sha256": src_sha,
                "license": "CC-BY-4.0",
                "doi": "https://doi.org/10.1155/crid/3170326",
            }
        ],
        files_spec=[{"role": "image", "name": "maxillary-molar-26-bone-loss.png"}],
        processing_notes=(
            f"Downloaded verified CC-BY-4.0 baseline periapical radiograph ({im.size[0]}×{im.size[1]}), "
            "converted to clean 8-bit grayscale PNG, and annotated verified FDI #26 mesial/distal CEJ, crest, apex, and vertical defect landmarks."
        ),
        citation="Case Reports in Dentistry (2026). Conservative Management of Deep Residual Periodontal Pockets Using Adjunctive Mucoadhesive Polymeric Hydrogel, Figure 5 (PMC13346359, CC BY 4.0). https://doi.org/10.1155/crid/3170326",
        suggested_example=suggested,
        tier="B",
        replaces_bytes=792052,
    )
    verify_bundle(bundle_dir)
    print(f"[OK] {app_id}/{example_id}: {format_bytes(nbytes)} ({im.size})", flush=True)
    return prov


def prepare_canal_curvature(staging_root: Path) -> dict:
    p, src_sha = fetch_url(ENDO_RADIX_URL, filename="endo_pmc13634158_i03.webp")
    im = Image.open(p).convert("L")
    # Crop Panel B (top-right working-length radiograph of mandibular left first molar #36 with #15 K-files)
    # Excluding composite dividers, panel letter 'B', and sensor watermark at bottom edge
    crop = im.crop((839, 20, 1580, 869))

    app_id = "canal-curvature"
    example_id = "molar-36-curved-working-length"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    nbytes, sha = _save_png_deterministic(crop, bundle_dir / "molar-36-curved-kfile.png")

    # Verified curved mesial canal path (A=orifice, B=curve start, M=mid-curve, C=apex)
    # along the leftmost #15 K-file in Tooth #36 (741x849)
    suggested = {
        "id": example_id,
        "label": "Mandibular molar (#36) · curved canal with K-files",
        "description": (
            "Working-length periapical radiograph of mandibular left first molar (#36) showing endodontic #15 K-files "
            "negotiating curved mesial and radix entomolaris root canals (Mohan et al., Cureus 2026, Fig. 3B, "
            "doi:10.7759/cureus.115749, CC BY 4.0; Panel B cropped cleanly from composite figure)."
        ),
        "expectedResult": (
            "Measures severe mesial root canal curvature (Schneider angle ~29°, Weine angle ~51°, Pruett radius of curvature) "
            "along the working-length K-file in FDI Tooth #36."
        ),
        "license": "CC-BY-4.0",
        "source": "https://doi.org/10.7759/cureus.115749",
        "files": [
            {"role": "image", "name": "molar-36-curved-kfile.png", "bytes": nbytes, "sha256": sha}
        ],
        "automation": {
            "parameters": {
                "notation": "fdi",
                "toothId": "36",
                "pixelsPerMm": 0,
                "orifice": [270, 290],
                "curveStart": [160, 395],
                "midCurve": [62, 550],
                "apex": [74, 678],
            }
        },
    }

    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Mandibular first molar (#36) curved canal working-length radiograph",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {
                "name": "Mohan et al. (Cureus 2026) Figure 3 (Panel B cropped)",
                "url": ENDO_RADIX_URL,
                "sha256": src_sha,
                "license": "CC-BY-4.0",
                "doi": "https://doi.org/10.7759/cureus.115749",
            }
        ],
        files_spec=[{"role": "image", "name": "molar-36-curved-kfile.png"}],
        processing_notes=(
            f"Extracted single-panel working-length radiograph Panel B (crop box x=839..1580, y=20..869 -> "
            f"{crop.size[0]}×{crop.size[1]}) from Cureus Fig. 3 WebP, converted to grayscale PNG, and placed "
            "verified A/B/M/C landmarks along the curved mesial K-file."
        ),
        citation="Mohan, S., Chaudhury, A., Thomas, G., Jose, S., & Aboobacker, S. (2026). Unusual Root Canal Morphology in Mandibular Molars: A Case Series. Cureus 18: e115749, Figure 3B (CC BY 4.0). https://doi.org/10.7759/cureus.115749",
        suggested_example=suggested,
        tier="B",
        replaces_bytes=792052,
    )
    verify_bundle(bundle_dir)
    print(f"[OK] {app_id}/{example_id}: {format_bytes(nbytes)} ({crop.size})", flush=True)
    return prov


def prepare_dental_film_ruler(staging_root: Path) -> dict:
    p, src_sha = fetch_url(AARIZ_CEPH_URL, filename="aariz_clinical_lateral_ceph.png", expected_sha256=AARIZ_CEPH_SHA)
    im = Image.open(p).convert("L")
    # Downscale cleanly by exactly 0.5x (986x1100) for compact fast loading (~600 KB) while keeping calibration dots razor sharp
    scale = 0.5
    im_half = im.resize((round(im.width * scale), round(im.height * scale)), Image.Resampling.LANCZOS)

    app_id = "dental-film-ruler"
    example_id = "aariz-calibrated-ceph-rod"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    nbytes, sha = _save_png_deterministic(im_half, bundle_dir / "aariz-lateral-ceph-ruler.png")

    # Verified 4 radiopaque calibration dots spaced at 10 mm intervals (30 mm span across dots 1..4)
    # Full-res centroids: dot1=(1749.8, 64.7), dot4=(1763.6, 396.4) -> 332.0 px = 30.0 mm (11.066 px/mm)
    # At 0.5x scale: 166.0 px = 30.0 mm (5.533 px/mm)
    # Anatomical P1=Sella, P2=Nasion, P3=A-point => |S-N| ~ 68.2 mm, |N-A| ~ 53.9 mm, SNA ~ 82.9 deg
    suggested = {
        "id": example_id,
        "label": "Calibrated lateral cephalogram · 30 mm reference rod",
        "description": (
            "Clinical lateral cephalogram from the AARIZ Cephalometric Dataset (CC BY 4.0) containing a physical "
            "cephalostat calibration rod with four radiopaque markers at 10 mm intervals (30 mm total span). "
            "Pre-populated with REF_1–REF_2 calibration dots and Sella–Nasion–A-point anatomical endpoints."
        ),
        "expectedResult": (
            "Calibrates scale directly from the 30 mm radiopaque marker rod (~5.53 px/mm) and measures "
            "Sella–Nasion cranial base (~68 mm), Nasion–A-point (~54 mm), and SNA angle (~83°)."
        ),
        "license": "CC-BY-4.0",
        "source": "https://doi.org/10.6084/m9.figshare.26402395",
        "files": [
            {"role": "image", "name": "aariz-lateral-ceph-ruler.png", "bytes": nbytes, "sha256": sha}
        ],
        "automation": {
            "parameters": {
                "calibrationMode": "ruler",
                "referenceMm": 30.0,
                "referencePlane": "object",
                "ref1": [round(1749.8 * scale, 1), round(64.7 * scale, 1)],
                "ref2": [round(1763.6 * scale, 1), round(396.4 * scale, 1)],
                "p1": [round(688 * scale, 1), round(920 * scale, 1)],
                "p2": [round(1435 * scale, 1), round(818 * scale, 1)],
                "p3": [round(1446 * scale, 1), round(1415 * scale, 1)],
            }
        },
    }

    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Calibrated lateral cephalogram with 30 mm radiopaque marker rod (AARIZ)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {
                "name": "AARIZ clinical lateral cephalogram (HF pinned mirror)",
                "url": AARIZ_CEPH_URL,
                "sha256": src_sha,
                "license": "CC-BY-4.0",
            }
        ],
        files_spec=[{"role": "image", "name": "aariz-lateral-ceph-ruler.png"}],
        processing_notes=(
            f"Resampled verified AARIZ lateral cephalogram from {im.size[0]}×{im.size[1]} by 0.5× (Lanczos) to "
            f"{im_half.size[0]}×{im_half.size[1]} grayscale PNG, localized the four 10 mm radiopaque rod dots "
            "(30.0 mm span across dots 1–4), and placed Sella/Nasion/A-point anatomical endpoints."
        ),
        citation="Khalid, M. A., et al. (2024). AARIZ: A Benchmark Dataset for Automatic Cephalometric Landmark Detection and CVM Stage Classification (CC BY 4.0). https://doi.org/10.6084/m9.figshare.26402395",
        suggested_example=suggested,
        tier="B",
        replaces_bytes=792052,
    )
    verify_bundle(bundle_dir)
    print(f"[OK] {app_id}/{example_id}: {format_bytes(nbytes)} ({im_half.size})", flush=True)
    return prov


def prepare_mandible_indices(staging_root: Path) -> dict:
    # Byte-range download val_18.png member directly from DENTEX validation_data.zip (Zenodo 7812323, CC-BY-4.0)
    raw_member_path, raw_member_sha = fetch_url(
        DENTEX_VAL_ZIP_URL,
        filename="dentex_val18_zipmember.bin",
        byte_range=(DENTEX_VAL18_LFH_OFFSET, DENTEX_VAL18_LFH_OFFSET + DENTEX_VAL18_RANGE_LEN - 1),
    )
    raw = raw_member_path.read_bytes()
    assert raw[:4] == b"PK\x03\x04", "Unexpected ZIP local file header for DENTEX val_18.png"
    cm = struct.unpack_from("<H", raw, 8)[0]
    comp_sz = struct.unpack_from("<I", raw, 18)[0]
    fn_len, ex_len = struct.unpack_from("<HH", raw, 26)
    dstart = 30 + fn_len + ex_len
    payload = raw[dstart : dstart + comp_sz] if comp_sz > 0 else raw[dstart:]
    png_bytes = payload if cm == 0 else zlib.decompress(payload, -zlib.MAX_WBITS)

    im = Image.open(io.BytesIO(png_bytes)).convert("L")
    # High-resolution 2000 px wide (>=1500 px requirement) clean 8-bit grayscale adult OPG
    target_w = 2000
    target_h = round(im.height * target_w / im.width)
    im_2k = im.resize((target_w, target_h), Image.Resampling.LANCZOS)

    app_id = "mandible-indices"
    example_id = "dentex-adult-opg"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    nbytes, sha = _save_png_deterministic(im_2k, bundle_dir / "dentex-adult-panoramic.png")

    # Verified bilateral landmarks on 2000x876 adult permanent-dentition OPG (val_18.png)
    landmarks = {
        "R_CO": {"x": 342, "y": 205},
        "R_GO": {"x": 382, "y": 558},
        "R_MF": {"x": 752, "y": 655},
        "R_MC_IN": {"x": 735, "y": 745},
        "R_MC_OUT": {"x": 722, "y": 778},
        "L_CO": {"x": 1678, "y": 205},
        "L_GO": {"x": 1622, "y": 558},
        "L_MF": {"x": 1265, "y": 655},
        "L_MC_IN": {"x": 1278, "y": 746},
        "L_MC_OUT": {"x": 1290, "y": 779},
    }

    suggested = {
        "id": example_id,
        "label": "Adult panoramic radiograph · permanent dentition (DENTEX)",
        "description": (
            f"High-resolution adult permanent-dentition panoramic radiograph (val_18, {target_w}×{target_h} px) "
            "from the MICCAI 2023 DENTEX Challenge dataset (Zenodo 7812323, CC BY 4.0), with verified bilateral "
            "condyle, gonion, mental foramen, and inferior mandibular cortex landmarks."
        ),
        "expectedResult": (
            "Computes bilateral Panoramic Mandibular Index (PMI), Habets-type ramus height asymmetry (Co–Go), "
            "Klemetti MCI cortical class (C1), and perpendicular inferior cortical intensity profiles."
        ),
        "license": "CC-BY-4.0",
        "source": "https://doi.org/10.5281/zenodo.7812323",
        "files": [
            {"role": "image", "name": "dentex-adult-panoramic.png", "bytes": nbytes, "sha256": sha}
        ],
        "automation": {
            "parameters": {
                "autoRefineCortex": True,
                "pixelsPerMm": 0,
                "mciRight": "C1",
                "mciLeft": "C1",
                "landmarksJson": json.dumps(landmarks, separators=(",", ":")),
            }
        },
    }

    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Adult permanent-dentition panoramic radiograph (DENTEX val_18)",
        license_spdx="CC-BY-4.0",
        upstream_sources=[
            {
                "name": "DENTEX Challenge 2023 validation_data.zip (val_18.png byte range)",
                "url": DENTEX_VAL_ZIP_URL,
                "sha256": raw_member_sha,
                "byteRange": [DENTEX_VAL18_LFH_OFFSET, DENTEX_VAL18_LFH_OFFSET + DENTEX_VAL18_RANGE_LEN - 1],
                "license": "CC-BY-4.0",
                "doi": "https://doi.org/10.5281/zenodo.7812323",
            }
        ],
        files_spec=[{"role": "image", "name": "dentex-adult-panoramic.png"}],
        processing_notes=(
            f"Range-extracted val_18.png ({im.size[0]}×{im.size[1]} RGB) from Zenodo 7812323 DENTEX validation_data.zip, "
            f"converted to 8-bit grayscale and resized with Lanczos filter to {target_w}×{target_h} PNG, and "
            "verified all 10 bilateral radiomorphometric landmarks."
        ),
        citation="Hamamci, I. E., Er, S., Simsar, E., et al. (2023). DENTEX: An Abnormal Tooth Detection with Dental Enumeration and Diagnosis Benchmark for Panoramic X-rays (Zenodo 7812323, CC BY 4.0). https://doi.org/10.5281/zenodo.7812323",
        suggested_example=suggested,
        tier="B",
        replaces_bytes=97180,
    )
    verify_bundle(bundle_dir)
    print(f"[OK] {app_id}/{example_id}: {format_bytes(nbytes)} ({im_2k.size})", flush=True)
    return prov


def prepare_smile_design(staging_root: Path) -> dict:
    p, src_sha = fetch_url(NASA_PORTRAIT_URL, filename="nasa_jonny_kim_official_portrait.jpg")
    im = Image.open(p)
    # Crop squarely to full frontal face (showing eyes/pupils, glabella, chin, full smile teeth 13-23)
    # Original 4800x6000 -> crop (1680, 420, 3280, 2420) = 1600x2000 -> resize to 1280x1600 (>=1200 px wide)
    face = im.crop((1680, 420, 3280, 2420)).resize((1280, 1600), Image.Resampling.LANCZOS)

    app_id = "smile-design"
    example_id = "frontal-smile-portrait"
    bundle_dir = staging_root / "examples-wave2" / app_id / example_id
    nbytes, sha = _save_jpeg_deterministic(face, bundle_dir / "frontal-smile-portrait.jpg", quality=92)

    # All 20 verified smile-design landmarks (17 core + 3 Sarver smile arc landmarks) on 1280x1600 face crop
    landmarks = {
        "pupilRight": {"x": 454, "y": 787},
        "pupilLeft": {"x": 866, "y": 777},
        "facialMidTop": {"x": 658, "y": 690},
        "facialMidBot": {"x": 650, "y": 1560},
        "commissureRight": {"x": 477, "y": 1247},
        "commissureLeft": {"x": 826, "y": 1254},
        "dentalMidline": {"x": 645, "y": 1295},
        "tooth13Distal": {"x": 536, "y": 1283},
        "tooth12Distal": {"x": 561, "y": 1290},
        "tooth11Distal": {"x": 594, "y": 1295},
        "tooth11Zenith": {"x": 617, "y": 1247},
        "tooth11Incisal": {"x": 619, "y": 1318},
        "tooth21Zenith": {"x": 672, "y": 1247},
        "tooth21Incisal": {"x": 672, "y": 1317},
        "tooth21Distal": {"x": 699, "y": 1293},
        "tooth22Distal": {"x": 734, "y": 1290},
        "tooth23Distal": {"x": 766, "y": 1285},
        "tooth13Incisal": {"x": 548, "y": 1299},
        "tooth23Incisal": {"x": 749, "y": 1303},
        "lowerLipMid": {"x": 648, "y": 1343},
    }

    suggested = {
        "id": example_id,
        "label": "Full-face frontal smiling portrait (Public Domain)",
        "description": (
            "High-resolution (1280×1600) frontal studio portrait cropped to full face from NASA official portrait "
            "(U.S. Government Public Domain, 17 U.S.C. § 105, via Wikimedia Commons), showing both pupils, facial "
            "midline, commissures, lower lip contour, and maxillary anterior teeth 13–23 with all 20 editable guides."
        ),
        "expectedResult": (
            "Computes interpupillary-referenced commissure cant, facial-to-dental midline shift (% central width), "
            "central incisor W/H ratio (~75%), Ward RED proportions, buccal corridor ratio, and Sarver (2001) consonant smile arc."
        ),
        "license": "Public-Domain",
        "source": "https://commons.wikimedia.org/wiki/File:Jonny_Kim_official_portrait.jpg",
        "files": [
            {"role": "photo", "name": "frontal-smile-portrait.jpg", "bytes": nbytes, "sha256": sha}
        ],
        "automation": {
            "parameters": {
                "landmarksJson": json.dumps(landmarks, separators=(",", ":")),
            }
        },
    }

    prov = write_bundle_metadata(
        bundle_dir,
        app_id=app_id,
        example_id=example_id,
        title="Full-face frontal smiling portrait with all 20 dental esthetic landmarks",
        license_spdx="Public-Domain",
        upstream_sources=[
            {
                "name": "NASA official astronaut portrait (Wikimedia Commons)",
                "url": NASA_PORTRAIT_URL,
                "sha256": src_sha,
                "license": "Public-Domain",
            }
        ],
        files_spec=[{"role": "photo", "name": "frontal-smile-portrait.jpg"}],
        processing_notes=(
            "Cropped full-face frontal region (x=1680..3280, y=420..2420) from the 4800×6000 NASA Public Domain "
            "official portrait, resized with Lanczos to 1280×1600 JPEG (quality 92), stripped EXIF metadata, and "
            "verified all 20 Smile Design anatomical landmarks (including bilateral pupils, facial midline, 13/23 tips, and lower lip)."
        ),
        citation="NASA / Johnson Space Center (Public Domain, 17 U.S.C. § 105). Official portrait via Wikimedia Commons: https://commons.wikimedia.org/wiki/File:Jonny_Kim_official_portrait.jpg",
        suggested_example=suggested,
        tier="B",
        replaces_bytes=32238,
    )
    verify_bundle(bundle_dir)
    print(f"[OK] {app_id}/{example_id}: {format_bytes(nbytes)} ({face.size})", flush=True)
    return prov


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--staging", type=Path, default=default_staging_root())
    parser.add_argument(
        "--only",
        choices=[
            "ceph-superimpose",
            "root-resorption",
            "bone-level",
            "canal-curvature",
            "dental-film-ruler",
            "mandible-indices",
            "smile-design",
        ],
    )
    args = parser.parse_args()

    dispatch = {
        "ceph-superimpose": prepare_ceph_superimpose,
        "root-resorption": prepare_root_resorption,
        "bone-level": prepare_bone_level,
        "canal-curvature": prepare_canal_curvature,
        "dental-film-ruler": prepare_dental_film_ruler,
        "mandible-indices": prepare_mandible_indices,
        "smile-design": prepare_smile_design,
    }
    if args.only:
        dispatch[args.only](args.staging)
    else:
        for fn in dispatch.values():
            fn(args.staging)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
