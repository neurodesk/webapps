# SDC and SeedSeg portable release evidence

On 13 December 2026 the [standalone catalog](../../registry/standalone.json) listed
three command-line downloads for each release below. This records the publication
check for [#177](https://github.com/neurodesk/webapps/issues/177).

## SDC

For [SDC 0.5.20261119](https://github.com/neurodesk/webapps/releases/tag/sdc-v0.5.20261119),
the downloaded Linux x64 tarball, Windows x64 zip and macOS arm64 installer each
matched the catalog byte count and SHA-256, the accompanying checksum file and the
archive digest in the platform validation receipt. The extracted Linux launcher
passed `NEURODESK_OFFLINE=1 ./sdc self-check` with bundled Node v22.22.0,
MindGrab 0.1.20260925 and a local prior directory.

All three receipts report browser agreement on the synthetic MindGrab run with
the prior disabled. This comparison covers the corrected DWI, brain mask, fieldmaps
and transform. It leaves prior-assisted correction and newer registration options
outside the evidence from that run. The macOS receipt also records notarization.
Only the Linux self-check was repeated during this audit.

## SeedSeg

For [SeedSeg 0.7.20261119](https://github.com/neurodesk/webapps/releases/tag/seedseg-v0.7.20261119),
the three published validation receipts name the catalog platform and archive
digest and report offline software parity on synthetic data. This audit checked
the receipts only. [#171](https://github.com/neurodesk/webapps/issues/171) still
needs an approved routine T1 marker MRI, independent reference coordinates,
registration provenance and redistribution permission.

## Repeat the archive check

Run in a fresh directory on a storage volume with GitHub CLI and GNU coreutils.
Use the catalog entries for the audited version when comparing digests.

```sh
gh release download sdc-v0.5.20261119 --repo neurodesk/webapps \
  -p '*.tar.gz' -p '*windows-x64.zip' -p '*.pkg' -p '*.sha256' -p '*.validation.txt'
sha256sum -c *.sha256
gh release download seedseg-v0.7.20261119 --repo neurodesk/webapps -p '*.validation.txt'
grep -hE '^(PASS (linux|windows|macos)|archive_sha256=)' *.validation.txt
```
