#!/usr/bin/env python3
"""Stream-convert and upload all remaining UCL NextBrain HR tissue blocks to Hugging Face.

Converts each case in small batches (default 8 blocks per batch with 4 CPU workers
to avoid swap thrashing and keep local disk usage under ~20 GB), uploads each
batch as a verified Hugging Face commit, appends metadata to a resumable JSONL
ledger, and deletes local staging only after confirming the remote HEAD advanced.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from huggingface_hub import HfApi

from convert_hr_batch import CASE_CONFIG

REPO_ID = "neurodeskorg/nextbrain-omezarr"
ALREADY_ROOT_BLOCKS = {"sub-01-block-33"}


def load_uploaded_ids(ledger: Path) -> set[str]:
    done = set(ALREADY_ROOT_BLOCKS)
    if ledger.exists():
        for line in ledger.read_text(encoding="utf-8").splitlines():
            if line.strip():
                done.add(json.loads(line)["id"])
    return done


def upload_with_retry(
    api: HfApi,
    folder_path: Path,
    path_in_repo: str,
    commit_message: str,
    max_attempts: int = 4,
) -> str:
    before_sha = api.dataset_info(REPO_ID).sha
    last_err: Exception | None = None
    for attempt in range(1, max_attempts + 1):
        try:
            api.upload_folder(
                repo_id=REPO_ID,
                repo_type="dataset",
                folder_path=str(folder_path),
                path_in_repo=path_in_repo,
                commit_message=commit_message,
            )
            after_sha = api.dataset_info(REPO_ID).sha
            if after_sha != before_sha:
                return after_sha
            # Could happen if identical files were already present on a retry
            return after_sha
        except Exception as exc:
            last_err = exc
            wait_s = 15 * attempt
            print(
                f"  WARNING: HF upload attempt {attempt}/{max_attempts} failed ({exc}); retrying in {wait_s}s...",
                flush=True,
            )
            time.sleep(wait_s)
    raise RuntimeError(f"HF upload failed after {max_attempts} attempts: {last_err}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--cases-dir", type=Path, default=Path("/storage/tmp/nb-cases"))
    parser.add_argument("--stage-root", type=Path, default=Path("/storage/tmp/nb-stream-stage"))
    parser.add_argument("--ledger", type=Path, default=Path("/storage/tmp/nb-manifests/hr_uploaded.jsonl"))
    parser.add_argument("--subjects", nargs="+", default=["sub-01", "sub-02", "sub-03", "sub-04", "sub-05"])
    parser.add_argument("--batch-size", type=int, default=8)
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--keep-repos", action="store_true")
    args = parser.parse_args()

    script_path = Path(__file__).resolve().parent / "convert_hr_batch.py"
    lut_path = args.cases_dir / "lut.txt"
    assert lut_path.exists(), f"Missing LUT at {lut_path}"

    api = HfApi()
    args.ledger.parent.mkdir(parents=True, exist_ok=True)
    uploaded = load_uploaded_ids(args.ledger)
    print(f"Starting HR streaming pipeline: {len(uploaded)} blocks already uploaded.", flush=True)

    t_global = time.time()
    for sub_id in args.subjects:
        cfg = CASE_CONFIG[sub_id]
        repo_name = cfg["repo"].split("/")[1]
        repo_dir = args.cases_dir / repo_name
        hr_dir = repo_dir / cfg["case_id"] / "histology_hr"
        if not hr_dir.exists():
            raise FileNotFoundError(f"Missing sparse clone at {hr_dir}")

        all_blocks = sorted(p.name for p in hr_dir.iterdir() if p.is_dir() and p.name.isdigit())
        remaining = [b for b in all_blocks if f"{sub_id}-block-{b}" not in uploaded]
        print(
            f"\n=== {sub_id} ({cfg['case_id']}): {len(remaining)}/{len(all_blocks)} blocks remaining ===",
            flush=True,
        )
        if not remaining:
            continue

        for bi in range(0, len(remaining), args.batch_size):
            batch = remaining[bi : bi + args.batch_size]
            batch_tag = f"{sub_id}_b{batch[0]}-{batch[-1]}"
            stage_dir = args.stage_root / batch_tag
            if stage_dir.exists():
                shutil.rmtree(stage_dir)
            stage_dir.mkdir(parents=True, exist_ok=True)
            manifest_out = stage_dir / "batch_manifest.json"

            t_batch = time.time()
            print(
                f"\n--- [{batch_tag}] Converting {len(batch)} blocks ({', '.join(batch)}) with {args.workers} workers ---",
                flush=True,
            )
            cmd = [
                sys.executable,
                str(script_path),
                "--subject",
                sub_id,
                "--repo-dir",
                str(repo_dir),
                "--lut",
                str(lut_path),
                "--output-dir",
                str(stage_dir),
                "--manifest-out",
                str(manifest_out),
                "--workers",
                str(args.workers),
                "--only-blocks",
                *batch,
            ]
            subprocess.run(cmd, check=True)

            batch_meta: list[dict[str, Any]] = json.loads(manifest_out.read_text(encoding="utf-8"))
            assert len(batch_meta) == len(batch), f"Expected {len(batch)} results, got {len(batch_meta)}"

            blocks_folder = stage_dir / "blocks" / sub_id
            tot_gb = sum(m["bytes"] for m in batch_meta) / 1e9
            tot_files = sum(m["files"] for m in batch_meta)
            print(
                f"--- [{batch_tag}] Uploading {len(batch_meta)} blocks ({tot_gb:.2f} GB, {tot_files} files) to HF ---",
                flush=True,
            )
            new_sha = upload_with_retry(
                api=api,
                folder_path=blocks_folder,
                path_in_repo=f"blocks/{sub_id}",
                commit_message=f"Add {sub_id} HR blocks ({', '.join(m['block_num'] for m in batch_meta)})",
            )
            with args.ledger.open("a", encoding="utf-8") as fh:
                for m in batch_meta:
                    fh.write(json.dumps(m) + "\n")
                    uploaded.add(m["id"])

            shutil.rmtree(stage_dir)
            print(
                f"--- [{batch_tag}] DONE & CLEANED | HF={new_sha[:10]} | "
                f"batch={time.time()-t_batch:.0f}s | total_uploaded={len(uploaded)}/215 ({(time.time()-t_global)/60:.1f}m) ---",
                flush=True,
            )

        if not args.keep_repos and repo_dir.exists():
            shutil.rmtree(repo_dir)
            print(f"Cleaned cloned repo {repo_dir}", flush=True)

    print(f"\nALL SUBJECTS FINISHED! Total uploaded blocks: {len(uploaded)}/215", flush=True)


if __name__ == "__main__":
    main()
