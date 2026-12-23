#!/usr/bin/env python3
"""Verify staged Wave 2 example bundles, generate the staging manifest, and upload to HF when --publish is passed.

By default, runs in read-only verification mode (--verify) without touching Hugging Face or
repository example manifests. No commit hashes or remote URLs are ever fabricated.

Usage:
  python3 scripts/examples/wave2/upload_and_stage.py --verify
  python3 scripts/examples/wave2/upload_and_stage.py --verify --write-manifest
  HF_TOKEN=... python3 scripts/examples/wave2/upload_and_stage.py --publish
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from scripts.examples.wave2.common import (
    default_staging_root,
    format_bytes,
    verify_bundle,
)

HF_REPO_ID = "neurodeskorg/webapps"
HF_PATH_IN_REPO = "examples-wave2"
COMMIT_RE = re.compile(r"^[0-9a-f]{40}$")


def discover_bundles(staging_root: Path) -> list[Path]:
    wave2_dir = staging_root / HF_PATH_IN_REPO
    if not wave2_dir.is_dir():
        return []
    bundles: list[Path] = []
    for prov in sorted(wave2_dir.glob("*/*/provenance.json")):
        bundles.append(prov.parent)
    return bundles


def verify_all(staging_root: Path) -> tuple[list[dict[str, Any]], list[str]]:
    bundles = discover_bundles(staging_root)
    verified: list[dict[str, Any]] = []
    errors: list[str] = []
    for bundle_dir in bundles:
        try:
            prov = verify_bundle(bundle_dir)
            prov["_bundleDir"] = str(bundle_dir)
            verified.append(prov)
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{bundle_dir}: {exc}")
    return verified, errors


def build_manifest(staging_root: Path, verified: list[dict[str, Any]]) -> dict[str, Any]:
    total_bytes = sum(int(p.get("totalBytes", 0)) for p in verified)
    total_files = sum(len(p.get("files", [])) for p in verified)
    replaces_total = sum(int(p["replacesBytes"]) for p in verified if isinstance(p.get("replacesBytes"), int))
    apps = sorted({p["app"] for p in verified})
    entries = []
    for p in verified:
        clean = {k: v for k, v in p.items() if not k.startswith("_")}
        entries.append(clean)
    return {
        "schemaVersion": 1,
        "wave": "wave2",
        "targetRepo": HF_REPO_ID,
        "pathInRepo": HF_PATH_IN_REPO,
        "bundleCount": len(verified),
        "appCount": len(apps),
        "apps": apps,
        "fileCount": total_files,
        "totalBytes": total_bytes,
        "replacesTotalBytes": replaces_total,
        "bundles": entries,
    }


def publish_to_hf(staging_root: Path, verified: list[dict[str, Any]], commit_message: str) -> str:
    try:
        from huggingface_hub import HfApi, get_token
    except ImportError as exc:
        raise RuntimeError(
            "huggingface_hub is required for --publish. Install it with: pip install huggingface_hub"
        ) from exc

    token = os.environ.get("HF_TOKEN") or get_token()
    if not token:
        raise RuntimeError(
            "No Hugging Face credentials found. Export HF_TOKEN (write access to neurodeskorg/webapps) before --publish."
        )

    wave2_dir = staging_root / HF_PATH_IN_REPO
    allow_patterns = ["manifest.json"]
    for prov in verified:
        prefix = f"{prov['app']}/{prov['exampleId']}"
        allow_patterns.extend(
            [
                f"{prefix}/README.md",
                f"{prefix}/LICENSE",
                f"{prefix}/NOTICE.txt",
                f"{prefix}/provenance.json",
            ]
        )
        for f in prov["files"]:
            rel = f.get("path") or f["name"]
            allow_patterns.append(f"{prefix}/{rel}")

    api = HfApi(token=token)
    commit = api.upload_folder(
        repo_id=HF_REPO_ID,
        repo_type="dataset",
        folder_path=str(wave2_dir),
        path_in_repo=HF_PATH_IN_REPO,
        commit_message=commit_message,
        allow_patterns=allow_patterns,
    )
    oid = getattr(commit, "oid", None)
    if not oid or not COMMIT_RE.match(oid):
        raise RuntimeError(f"Unexpected commit OID returned by Hugging Face API: {oid!r}")
    return oid


def format_examples_patch_preview(verified: list[dict[str, Any]], commit_oid: str) -> dict[str, list[dict[str, Any]]]:
    if not COMMIT_RE.match(commit_oid):
        raise ValueError(f"Invalid 40-hex Hugging Face commit SHA: {commit_oid}")
    prefix = f"https://huggingface.co/datasets/{HF_REPO_ID}/resolve/{commit_oid}/{HF_PATH_IN_REPO}"
    by_app: dict[str, list[dict[str, Any]]] = {}
    for prov in verified:
        app_id = prov["app"]
        ex_id = prov["exampleId"]
        suggested = json.loads(json.dumps(prov["suggestedExample"]))
        for f in suggested.get("files", []):
            rel = f.pop("stagedRelativePath", None)
            if rel:
                f["url"] = f"https://huggingface.co/datasets/{HF_REPO_ID}/resolve/{commit_oid}/{rel}"
            else:
                path_part = f.get("path") or f["name"]
                f["url"] = f"{prefix}/{app_id}/{ex_id}/{path_part}"
            f.pop("publisher", None)
        by_app.setdefault(app_id, []).append(suggested)
    return by_app


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--staging", type=Path, default=default_staging_root())
    parser.add_argument("--verify", action="store_true", default=True)
    parser.add_argument("--write-manifest", action="store_true")
    parser.add_argument("--publish", action="store_true")
    parser.add_argument(
        "--commit-message",
        default="Add Wave 2 curated compact and offline-safe browser examples",
    )
    parser.add_argument(
        "--emit-examples-json-preview",
        metavar="COMMIT_SHA",
        help="Given a real 40-hex HF commit SHA, write resolved examples preview JSON to staging.",
    )
    args = parser.parse_args()

    verified, errors = verify_all(args.staging)
    print(f"Verified {len(verified)} staged Wave 2 bundles under {args.staging / HF_PATH_IN_REPO}")
    for p in verified:
        before = f" (was {format_bytes(p['replacesBytes'])})" if isinstance(p.get("replacesBytes"), int) else ""
        print(
            f"  [Tier {p.get('tier', 'B')}] {p['app']}/{p['exampleId']}: "
            f"{len(p['files'])} files, {format_bytes(p['totalBytes'])}{before} [{p['license']}]"
        )
    if errors:
        print(f"\nVerification FAILED with {len(errors)} error(s):", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    manifest = build_manifest(args.staging, verified)
    print(
        f"\nTotals: {manifest['bundleCount']} bundles across {manifest['appCount']} apps, "
        f"{manifest['fileCount']} data files, {format_bytes(manifest['totalBytes'])}"
    )

    if args.write_manifest or args.publish:
        manifest_path = args.staging / HF_PATH_IN_REPO / "manifest.json"
        manifest_path.parent.mkdir(parents=True, exist_ok=True)
        manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"Wrote {manifest_path}")

    if args.emit_examples_json_preview:
        preview = format_examples_patch_preview(verified, args.emit_examples_json_preview)
        preview_path = args.staging / HF_PATH_IN_REPO / f"examples-resolved-{args.emit_examples_json_preview[:12]}.json"
        preview_path.write_text(json.dumps(preview, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"Wrote resolved examples preview: {preview_path}")

    if args.publish:
        oid = publish_to_hf(args.staging, verified, args.commit_message)
        print(f"\nPublished Wave 2 staging to {HF_REPO_ID}@{oid}")
        print("Next steps:")
        print(f"  1. python3 scripts/examples/wave2/upload_and_stage.py --emit-examples-json-preview {oid}")
        print("  2. Merge resolved examples into apps/*/examples.json (and remove plasmid-verify from registry/upload-only.json)")
        print("  3. TMPDIR=$TMPDIR node scripts/lock-example-assets.mjs")
        print("  4. pnpm test test/app-examples.test.mjs test/offline-asset-pins.test.mjs")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
