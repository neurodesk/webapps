#!/usr/bin/env python3
"""Package the native syncro command with its pinned tools (packages/syncro/tools.json) and run the release
check (packages/syncro/validation/package-check.mjs) on the extracted archive.

  package-syncro.py package TARGET [--local-tool NAME=PATH ...]

--local-tool replaces a pinned tool with a local binary; the archive is then named -local and is not a release
asset (it exists to check a platform whose tool has no published release yet).
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tomllib

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts/lib'))
import fetch_hf_manifest
import macos_notarize
import native_package
import windows_signing

CRATE = ROOT / 'exes/syncro'
PACKAGE = ROOT / 'packages/syncro'
VERSION = json.loads((ROOT / 'apps/syncro/package.json').read_text())['version']
MANIFEST = json.loads((PACKAGE / 'tools.json').read_text())
if os.environ.get('RUNNER_TEMP'):
    tempfile.tempdir = os.environ['RUNNER_TEMP']
CACHE = Path(os.environ.get('SYNCRO_TOOL_CACHE', Path(tempfile.gettempdir()) / 'syncro-tools'))

TARGETS = native_package.TARGET_HOSTS
MACOS_INSTALL = Path('usr/local/lib/neurodesk/syncro')


def fetch(asset):
    """The asset's bytes on disk, downloaded once and checked against its pin."""
    path = CACHE / asset['sha256'] / asset['url'].rsplit('/', 1)[1]
    fetch_hf_manifest.download_verified(asset['url'], path, asset, attempts=5)
    return path


def extract(archive, into):
    """Unpack a zip, tar.gz or macOS pkg (its payload) into `into`."""
    native_package.safe_extract_archive(Path(archive), Path(into))


def stage_tools(target, stage, local, build_env):
    """Copy each tool's declared files and licences into the stage; returns {tool: version}."""
    versions = {}
    for tool, spec in MANIFEST['tools'].items():
        exe = f'{tool}.exe' if target == 'windows-x64' else tool
        if tool in local:
            shutil.copy2(local[tool], stage / 'bin' / exe)
            versions[tool] = f'local {local[tool]}'
            continue
        if 'source' in spec:
            source = ROOT / spec['source']
            subprocess.run(['cargo', 'build', '--locked', '--release', '-p', tool],
                           cwd=source, env=build_env, check=True)
            shutil.copy2(source / 'target/release' / exe, stage / 'bin' / exe)
            notices = stage / 'licenses' / tool
            notices.mkdir(parents=True)
            for licence in spec['licenses']:
                shutil.copy2(source / licence, notices / licence)
            versions[tool] = tomllib.loads((source / 'Cargo.toml').read_text())['workspace']['package']['version']
            continue
        asset = spec['assets'][target]
        with tempfile.TemporaryDirectory(prefix=f'syncro-{tool}-') as directory:
            unpacked = Path(directory)
            extract(fetch(asset), unpacked)
            for source, destination in asset['files'].items():
                shutil.copy2(unpacked / source, stage / destination)
                os.chmod(stage / destination, 0o755)
            notices = stage / 'licenses' / tool
            notices.mkdir(parents=True, exist_ok=True)
            for licence in spec['licenses']:
                found = next(unpacked.rglob(licence), None)
                if found is None and spec.get('licenseSource'):
                    found = ROOT / spec['licenseSource'] / licence
                if found is None or not found.is_file():
                    raise ValueError(f'{tool}: {licence} is missing from {asset["url"]}')
                shutil.copy2(found, notices / licence)
        versions[tool] = spec['version']
    return versions


def ants_path(target):
    """The pinned ANTs release's bin directory, for the release check only."""
    asset = MANIFEST['validation']['ants']['assets'][target]
    archive = fetch(asset)
    root = archive.parent / 'unpacked'
    if not root.is_dir():
        extract(archive, root)
    found = next(root.rglob('antsRegistration.exe' if target == 'windows-x64' else 'antsRegistration'))
    return found.parent


def write_manifest(root, version, target):
    """Write a single-top-dir manifest.json with SHA-256 digests for scanner bundle verification."""
    return native_package.write_manifest(root, version, target)


def macos_package(stage, archive):
    signing = macos_notarize.mac_signing_from_env(os.environ)
    team = os.environ['EXPECTED_TEAM_ID'] if not signing.adhoc else None
    with tempfile.TemporaryDirectory(prefix='syncro-installer-') as directory:
        work = Path(directory)
        payload = work / 'payload'
        mac_bin = payload / 'usr/local/bin'
        mac_bin.mkdir(parents=True)
        (payload / MACOS_INSTALL.parent).mkdir(parents=True)
        shutil.copytree(stage, payload / MACOS_INSTALL)
        (mac_bin / 'syncro').symlink_to('../lib/neurodesk/syncro/syncro')
        install = payload / MACOS_INSTALL
        for binary in [install / 'syncro', *sorted((install / 'bin').iterdir())]:
            macos_notarize.codesign_binary(binary, signing, hardened_adhoc=False, verify=True, team=team)
        write_manifest(install, VERSION, 'macos-arm64')
        macos_notarize.build_pkg(
            payload,
            identifier='org.neurodesk.syncro',
            version=VERSION,
            output_pkg=archive,
            installer_identity=signing.installer,
        )
    if not team:
        return ''
    signature = macos_notarize.check_pkg_signature(archive, team=team)
    subprocess.run(['xcrun', 'notarytool', 'submit', str(archive), '--keychain-profile',
                    os.environ['NOTARY_PROFILE'], '--wait'], check=True)
    macos_notarize.stapler_with_retry('staple', archive)
    ticket = macos_notarize.stapler_with_retry('validate', archive)
    gatekeeper = subprocess.check_output(['spctl', '--assess', '--type', 'install', '--verbose=4', str(archive)],
                                         stderr=subprocess.STDOUT, text=True)
    return signature + ticket + gatekeeper


def package(target, local):
    native_package.assert_native_host(target)
    executable = 'syncro.exe' if target == 'windows-x64' else 'syncro'
    build_env = os.environ.copy()
    if target == 'windows-x64':
        build_env['RUSTFLAGS'] = f"{build_env.get('RUSTFLAGS', '')} -C target-feature=+crt-static"
    subprocess.run(['cargo', 'build', '--locked', '--release', '-p', 'syncro'], cwd=CRATE, env=build_env, check=True)
    dist = CRATE / 'dist'
    dist.mkdir(exist_ok=True)
    name = f'syncro-{VERSION}-{target}' + ('-local' if local else '')
    with tempfile.TemporaryDirectory(prefix='syncro-package-') as directory:
        stage = Path(directory) / name
        for sub in ('bin', 'templates', 'licenses'):
            (stage / sub).mkdir(parents=True)
        shutil.copy2(CRATE / 'target/release' / executable, stage / executable)
        versions = stage_tools(target, stage, local, build_env)
        syncro_manifest = json.loads((ROOT / 'models/syncro.manifest.json').read_text())
        template_asset = next(
            asset for asset in syncro_manifest['assets']
            if asset['filename'] == 'tpl-MNI152NLin2009cAsym_res-01_desc-brain_T1w.nii.gz'
        )
        shutil.copy2(fetch(template_asset), stage / 'templates' / template_asset['filename'])
        shutil.copy2(PACKAGE / 'data' / 'MNI152-LICENSE.txt', stage / 'templates' / 'MNI152-LICENSE.txt')
        for filename in ('README.md', 'LICENSE', 'NOTICE'):
            shutil.copy2(PACKAGE / filename, stage / filename)
        (stage / 'tools.json').write_text(json.dumps(versions, indent=2) + '\n')
        native_package.write_scanner_descriptor(
            stage,
            ROOT,
            app_id='syncro',
            version=VERSION,
            target=target,
            executable=executable,
            archive_layout='single-top-dir',
            notices=['LICENSE', 'NOTICE'],
        )
        signing_report = ''
        if target == 'windows-x64':
            windows_signing.sign_tree(stage, (executable,))
            write_manifest(stage, VERSION, target)
            archive = dist / f'{name}.zip'
            entries = [
                (
                    f'{name}/{item.relative_to(stage).as_posix()}',
                    item,
                    0o755 if item.name == executable or item.parent.name == 'bin' else 0o644,
                )
                for item in sorted(stage.rglob('*'))
                if item.is_file()
            ]
            native_package.write_deterministic_zip(archive, entries)
        elif target == 'macos-arm64':
            archive = dist / f'{name}.pkg'
            signing_report = macos_package(stage, archive)
        else:
            write_manifest(stage, VERSION, target)
            archive = dist / f'{name}.tar.gz'
            entries = [
                (
                    f'{name}/{item.relative_to(stage).as_posix()}',
                    item,
                    0o755 if item.name == executable or item.parent.name == 'bin' else 0o644,
                )
                for item in sorted(stage.rglob('*'))
                if item.is_file()
            ]
            native_package.write_deterministic_tar_gz(archive, entries)
        extracted = Path(directory) / 'extracted'
        extract(archive, extracted)
        if target == 'windows-x64':
            windows_signing.verify_tree(extracted / name, (executable,), native=True)
        command = (extracted / 'usr/local/bin/syncro' if target == 'macos-arm64'
                   else extracted / name / executable)
        install_root = extracted / MACOS_INSTALL if target == 'macos-arm64' else extracted / name
        native_package.verify_manifest(install_root, VERSION, target)
        native_package.verify_scanner_descriptor_file(
            install_root, app_id='syncro', target=target, version=VERSION, executable=executable, required=True
        )
        # SYNCRO_CHECK_ANTSPATH: a local ANTs for a development check; CI runs the pinned release.
        env = dict(os.environ, ANTSPATH=os.environ.get('SYNCRO_CHECK_ANTSPATH') or str(ants_path(target)))
        env.pop('SYNCRO_HOME', None)
        check = subprocess.run(['node', str(PACKAGE / 'validation/package-check.mjs'), '--executable',
                                str(command)], env=env, capture_output=True, text=True, encoding='utf-8')
        report = check.stdout + check.stderr
        print(report)
        if check.returncode != 0:
            raise SystemExit(f'{archive.name}: the release check failed')
    _, digest = native_package.write_sha256_file(archive)
    # The Standalone catalog accepts a receipt only when it records the archive's digest and name.
    receipt = (report + signing_report).rstrip('\n') + f'\nsha256: {digest}  {archive.name}\n'
    Path(f'{archive}.validation.txt').write_text(receipt, encoding='utf-8', newline='\n')
    print(archive)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest='command', required=True)
    build = commands.add_parser('package')
    build.add_argument('target', choices=TARGETS)
    build.add_argument('--local-tool', action='append', default=[], metavar='NAME=PATH')
    args = parser.parse_args()
    local = dict(item.split('=', 1) for item in args.local_tool)
    unknown = set(local) - set(MANIFEST['tools'])
    if unknown:
        parser.error(f'unknown tool {", ".join(sorted(unknown))}')
    package(args.target, local)
