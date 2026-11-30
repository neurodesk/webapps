#!/usr/bin/env python3
"""Bring the knowledge base into the webapp: one command from a KB checkout.

The aphasia knowledge base is its own repository,
https://github.com/micmas/stroke-aphasia-kb (until October 2026 the aphasia-kb/
folder of the calmar repository; calmar now pins it as the submodule
stroke-aphasia-kb/). The webapp carries an exported snapshot of it. This script:

  1. runs export_webapp.py from the given KB checkout, writing
     web/models/annotations/aphasia-kb.json (the asset the browser loads:
     approved findings) and tests/fixtures/kb-parity/kb-parity.json (the
     Python answers the JavaScript port is tested against); with other
     statuses (--include approved,in_review,draft) it writes the second asset,
     web/models/annotations/aphasia-kb-drafts.json, which the report offers as
     "approved + unreviewed drafts"; --both writes the two;
  2. updates the asset's entry (`aphasia-kb` or `aphasia-kb-drafts`) in web/models/manifest.json and
     packages/calmar/model.manifest.json: size, sha256, a cache key that
     changes with the content, the KB commit (of the KB repository) and the
     statuses exported;
  3. prints what changed and the checks to run.

Nothing here edits the knowledge base. Run it after the KB commit you want to
ship, so the asset records that commit (`--allow-dirty` exports an uncommitted
tree, for local testing only).

`--kb` is the root of a stroke-aphasia-kb checkout: a clone of the KB
repository, or calmar's stroke-aphasia-kb/ submodule directory (a full clone).

    python3 scripts/sync_kb.py --kb ../../../stroke-aphasia-kb
    python3 scripts/sync_kb.py --kb ../../../calmar/stroke-aphasia-kb --include approved,in_review,draft
    python3 scripts/sync_kb.py --kb ../../../stroke-aphasia-kb --both

`--committed` reads the export files from the checkout's HEAD commit
(export/stroke-aphasia-kb.json, export/stroke-aphasia-kb-drafts.json,
export/kb-parity.json) instead of running the exporter. It compacts the JSON
assets for the browser while preserving their export metadata. A fresh export of the
same commit carries today's date and can carry another content digest (the
digest covers the source files' bytes, which can change without changing what is
exported), so use this to pin the very snapshot other tools read from that
commit, such as the calmar notebook, which reports it as its export digest.

    python3 scripts/sync_kb.py --kb ../../../stroke-aphasia-kb --both --committed
"""
from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
from pathlib import Path

APP = Path(__file__).resolve().parents[1]
ASSET = APP / "web/models/annotations/aphasia-kb.json"                  # approved findings
DRAFTS_ASSET = APP / "web/models/annotations/aphasia-kb-drafts.json"   # approved + unreviewed drafts
DRAFT_STATUSES = "approved,in_review,draft"
FIXTURES = APP / "tests/fixtures/kb-parity"
MANIFESTS = (APP / "web/models/manifest.json", APP.parents[1] / "packages/calmar/model.manifest.json")
EXPORT_FORMAT = 2   # bump when export_webapp.py changes the JSON shape; the cache key carries it
COMMITTED_EXPORTS = {"aphasia-kb": "export/stroke-aphasia-kb.json", "aphasia-kb-drafts": "export/stroke-aphasia-kb-drafts.json"}
COMMITTED_FIXTURES = "export/kb-parity.json"


def git(root: Path, *args: str) -> str | None:
    try:
        done = subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return done.stdout.strip() if done.returncode == 0 else None


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--kb", required=True,
                        help="root of a stroke-aphasia-kb checkout (github.com/micmas/stroke-aphasia-kb), "
                             "e.g. ../../../stroke-aphasia-kb or calmar's stroke-aphasia-kb/ submodule")
    parser.add_argument("--include", default="approved",
                        help="entry statuses to export (default: approved → aphasia-kb; any other set → aphasia-kb-drafts)")
    parser.add_argument("--both", action="store_true",
                        help=f"write both assets: approved (aphasia-kb) and {DRAFT_STATUSES} (aphasia-kb-drafts)")
    parser.add_argument("--committed", action="store_true",
                        help="use the export files committed in the KB checkout instead of running the exporter "
                             "(pins the exact snapshot, with its own content digest and export date)")
    parser.add_argument("--allow-dirty", action="store_true", help="export even if the KB has uncommitted changes")
    parser.add_argument("--python", default=sys.executable, help="interpreter for export_webapp.py (needs pandas, pyyaml)")
    args = parser.parse_args(argv)

    kb = Path(args.kb).resolve()
    export = next((p for p in (kb / "scripts" / "export_webapp.py", kb / "export_webapp.py") if p.is_file()),
                  kb / "scripts" / "export_webapp.py")
    if not args.committed and not export.is_file():
        print(f"{export} not found: point --kb at the root of a stroke-aphasia-kb checkout "
              "(git clone https://github.com/micmas/stroke-aphasia-kb)", file=sys.stderr)
        return 2
    args.source_commit = git(kb, "rev-parse", "HEAD")
    if not args.source_commit:
        print(f"{kb}: could not resolve the KB checkout's HEAD commit.", file=sys.stderr)
        return 2
    dirty = git(kb, "status", "--porcelain")
    if dirty and not (args.allow_dirty or args.committed):
        print("The knowledge base has uncommitted changes; commit them first so the asset records the commit, "
              "or pass --allow-dirty for a local test export:", file=sys.stderr)
        print("\n".join(f"  {line}" for line in dirty.splitlines()[:12]), file=sys.stderr)
        return 1

    runs = ["approved", DRAFT_STATUSES] if args.both else [args.include]
    committed = {}
    if args.committed:
        try:
            for include in runs:
                committed[include] = read_committed(kb, args.source_commit, include)
        except (ValueError, OSError, subprocess.TimeoutExpired) as error:
            print(error, file=sys.stderr)
            return 2
    written = []
    for include in runs:
        rc = sync_one(args, kb, export, include, dirty, committed.get(include))
        if rc:
            return rc
        written.append(asset_for(include)[1])
    print("\nNext:\n  pnpm --filter calmar test:manifest-checksums && pnpm --filter calmar test:kb-report\n"
          "  node --test packages/calmar/test/kb-evidence.test.js   (the Python/JavaScript parity gate)\n"
          "  git add " + " ".join(f"apps/calmar/{p.relative_to(APP)}" for p in written)
          + " apps/calmar/tests/fixtures/kb-parity apps/calmar/web/models/manifest.json packages/calmar/model.manifest.json")
    return 0


def asset_for(include: str) -> tuple[str, Path]:
    """(asset id, path) for a status set: approved only → the default asset, anything else → the drafts asset."""
    statuses = tuple(s.strip() for s in include.split(",") if s.strip())
    return ("aphasia-kb", ASSET) if statuses == ("approved",) else ("aphasia-kb-drafts", DRAFTS_ASSET)


def committed_file(kb: Path, commit: str, path: str) -> bytes:
    result = subprocess.run(["git", "-C", str(kb), "show", f"{commit}:{path}"],
                            capture_output=True, timeout=30)
    if result.returncode:
        raise ValueError(f"{path} is missing from KB commit {commit}; run without --committed to export it.")
    return result.stdout


def read_committed(kb: Path, commit: str, include: str) -> tuple[dict, bytes | None]:
    asset_id, _ = asset_for(include)
    source = COMMITTED_EXPORTS[asset_id]
    data = json.loads(committed_file(kb, commit, source))
    version = data.get("version") if isinstance(data, dict) else None
    if not isinstance(version, dict) or not all(key in version for key in ("contentDigest", "findings", "papers")):
        raise ValueError(f"{source} is missing required KB version metadata.")
    wanted = [s.strip() for s in include.split(",") if s.strip()]
    statuses = version.get("statuses")
    if statuses != wanted:
        raise ValueError(f"{source} holds statuses {statuses}, expected {wanted}.")
    fixtures = committed_file(kb, commit, COMMITTED_FIXTURES) if asset_id == "aphasia-kb" else None
    return data, fixtures


def sync_one(args, kb: Path, export: Path, include: str, dirty, committed=None) -> int:
    asset_id, asset = asset_for(include)
    before = hashlib.sha256(asset.read_bytes()).hexdigest() if asset.exists() else None
    if committed is not None:
        data, fixtures = committed
        asset.write_text(json.dumps(data, ensure_ascii=False, sort_keys=True) + "\n", encoding="utf-8")
        if fixtures is not None:
            FIXTURES.mkdir(parents=True, exist_ok=True)
            (FIXTURES / "kb-parity.json").write_bytes(fixtures)
    else:
        cmd = [args.python, "-I", str(export), "--include", include, "--out", str(asset)]
        if asset_id == "aphasia-kb":   # the parity fixtures follow the approved export
            cmd += ["--fixtures", str(FIXTURES)]
        print("$ " + " ".join(cmd))
        done = subprocess.run(cmd, cwd=str(kb), text=True)
        if done.returncode:
            return done.returncode

    data = json.loads(asset.read_text(encoding="utf-8"))
    version = data["version"]
    sha = hashlib.sha256(asset.read_bytes()).hexdigest()
    digest = version["contentDigest"]
    statuses = version["statuses"]
    for path in MANIFESTS:
        manifest = json.loads(path.read_text(encoding="utf-8"))
        assets = manifest["annotationAssets"]
        entry = next((a for a in assets if a["id"] == asset_id), None)
        if entry is None:   # first drafts export: a copy of the approved entry, renamed
            base = next(a for a in assets if a["id"] == "aphasia-kb")
            entry = json.loads(json.dumps(base))
            entry.update({
                "id": asset_id,
                "filename": f"annotations/{asset.name}",
                "sourceUrl": f"./models/annotations/{asset.name}",
                "_comment": "The stroke aphasia knowledge base with its unreviewed drafts: the same export as aphasia-kb "
                            "plus entries and findings nobody has approved yet (statuses in kbStatuses). The report "
                            "offers it as 'approved + unreviewed drafts' and marks each draft finding. Regenerate with "
                            "`python3 apps/calmar/scripts/sync_kb.py --kb <stroke-aphasia-kb checkout> --both`. "
                            "Findings are group-level literature associations, never clinical predictions.",
            })
            assets.insert(assets.index(base) + 1, entry)
        if asset_id != "aphasia-kb" and "kbReport" in manifest:
            manifest["kbReport"]["draftsAnnotationAssetId"] = asset_id
        entry.update({
            "sizeBytes": asset.stat().st_size,
            "checksum": f"sha256:{sha}",
            "cacheKey": f"{asset_id}-{digest}-e{EXPORT_FORMAT}-{sha[:12]}",
            "sourceVersion": f"{asset_id}-{'-'.join(statuses)}-{digest}-export{EXPORT_FORMAT}",
            "kbContentDigest": digest,
            "kbStatuses": statuses,
            "kbCommit": version.get("commit"),
            "kbSourceCommit": args.source_commit,
            "kbRepository": "https://github.com/micmas/stroke-aphasia-kb",
            "kbExportedOn": version.get("exportedOn"),
            "exportFormat": EXPORT_FORMAT,
        })
        path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    changed = before != sha
    print(f"\nasset   {asset.relative_to(APP)}  {asset.stat().st_size / 1024:.0f} KB  {'changed' if changed else 'unchanged'}")
    print(f"KB      commit {version.get('commit') or 'none'}{' (dirty tree)' if dirty and committed is None else ''} · digest {digest} · "
          f"{version['findings']} findings from {version['papers']} papers · statuses {', '.join(statuses)}")
    print(f"manifests updated: {', '.join(str(p.relative_to(APP.parents[1])) for p in MANIFESTS)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
