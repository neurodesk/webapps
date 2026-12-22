#!/usr/bin/env python3
"""Package the native syncro command with its pinned tools (packages/syncro/tools.json) and run the release
check (packages/syncro/validation/package-check.mjs) on the extracted archive.

  package-syncro.py package TARGET [--local-tool NAME=PATH ...]

--local-tool replaces a pinned tool with a local binary; the archive is then named -local and is not a release
asset (it exists to check a platform whose tool has no published release yet).
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import tomllib
import urllib.request
import zipfile

from lib import scanner_descriptor, windows_signing

ROOT = Path(__file__).resolve().parents[1]
CRATE = ROOT / 'exes/syncro'
PACKAGE = ROOT / 'packages/syncro'
VERSION = json.loads((ROOT / 'apps/syncro/package.json').read_text())['version']
MANIFEST = json.loads((PACKAGE / 'tools.json').read_text())
if os.environ.get('RUNNER_TEMP'):
    tempfile.tempdir = os.environ['RUNNER_TEMP']
CACHE = Path(os.environ.get('SYNCRO_TOOL_CACHE', Path(tempfile.gettempdir()) / 'syncro-tools'))

TARGETS = {'linux-x64': ('Linux', 'x86_64'), 'windows-x64': ('Windows', 'AMD64'),
           'macos-arm64': ('Darwin', 'arm64')}


def fetch(asset):
    """The asset's bytes on disk, downloaded once and checked against its pin."""
    path = CACHE / asset['sha256'] / asset['url'].rsplit('/', 1)[1]
    if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != asset['sha256']:
        path.parent.mkdir(parents=True, exist_ok=True)
        with urllib.request.urlopen(asset['url']) as response, open(path, 'wb') as out:
            shutil.copyfileobj(response, out)
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if digest != asset['sha256']:
            path.unlink()
            raise ValueError(f"{asset['url']}: SHA-256 {digest} differs from its pin {asset['sha256']}")
    return path


def extract(archive, into):
    """Unpack a zip, tar.gz or macOS pkg (its payload) into `into`."""
    name = archive.name
    if name.endswith('.zip'):
        with zipfile.ZipFile(archive) as bundle:
            bundle.extractall(into)
            # extractall drops Unix modes; ANTs' zips record its executables as 0755.
            root = Path(into).resolve()
            for member in bundle.infolist():
                path = (root / member.filename).resolve()
                mode = member.external_attr >> 16 & 0o777
                if mode and not member.is_dir() and path.is_relative_to(root):
                    os.chmod(path, mode)
    elif name.endswith('.tar.gz'):
        with tarfile.open(archive) as bundle:
            bundle.extractall(into, filter='data')
    elif name.endswith('.pkg'):
        expanded = Path(tempfile.mkdtemp(prefix='syncro-pkg-'))
        shutil.rmtree(expanded)
        subprocess.run(['pkgutil', '--expand-full', str(archive), str(expanded)], check=True)
        for payload in expanded.glob('*/Payload'):
            shutil.copytree(payload, into, dirs_exist_ok=True, symlinks=True)
        shutil.rmtree(expanded)
    else:
        raise ValueError(f'{name}: unknown archive format')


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


MACOS_INSTALL = Path('usr/local/lib/neurodesk/syncro')


def write_manifest(root, version, target):
    """Write a single-top-dir manifest.json with SHA-256 digests for scanner bundle verification."""
    files = []
    for path in sorted(root.rglob('*')):
        if path.is_symlink():
            raise ValueError(f'syncro archive cannot contain a symlink: {path}')
        if path.is_file() and path.name != 'manifest.json':
            relative = path.relative_to(root).as_posix()
            files.append({
                'path': relative,
                'bytes': path.stat().st_size,
                'sha256': hashlib.sha256(path.read_bytes()).hexdigest(),
            })
    manifest = {'schema': 1, 'version': version, 'target': target, 'files': files}
    (root / 'manifest.json').write_bytes(
        (json.dumps(manifest, indent=2, sort_keys=True, ensure_ascii=False) + '\n').encode('utf-8')
    )


def macos_package(stage, archive):
    identity = os.environ.get('MACOS_SIGN_IDENTITY', '-')
    installer = os.environ.get('MACOS_INSTALLER_IDENTITY')
    if identity != '-' and not installer:
        raise ValueError('Set MACOS_INSTALLER_IDENTITY to build a signed installer')
    team = os.environ['EXPECTED_TEAM_ID'] if installer else None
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
            options = ['--options', 'runtime', '--timestamp'] if installer else []
            subprocess.run(['codesign', '--force', '--sign', identity, *options, str(binary)], check=True)
            subprocess.run(['codesign', '--verify', '--strict', str(binary)], check=True)
            if team:
                signature = subprocess.check_output(['codesign', '-dv', '--verbose=4', str(binary)],
                                                    stderr=subprocess.STDOUT, text=True)
                if f'TeamIdentifier={team}' not in signature.splitlines():
                    raise ValueError(f'{binary.name}: wrong signing team')
        write_manifest(install, VERSION, 'macos-arm64')
        component = work / 'component.pkg'
        subprocess.run(['pkgbuild', '--root', str(payload), '--identifier', 'org.neurodesk.syncro',
                        '--version', VERSION, '--install-location', '/', str(component)], check=True)
        options = ['--sign', installer] if installer else []
        subprocess.run(['productbuild', '--package', str(component), *options, str(archive)], check=True)
    if not team:
        return ''
    signature = subprocess.check_output(['pkgutil', '--check-signature', str(archive)], text=True)
    if f'({team})' not in signature:
        raise ValueError('SYNcro installer has the wrong signing team')
    subprocess.run(['xcrun', 'notarytool', 'submit', str(archive), '--keychain-profile',
                    os.environ['NOTARY_PROFILE'], '--wait'], check=True)
    for attempt in range(4):
        result = subprocess.run(['xcrun', 'stapler', 'staple', str(archive)])
        if result.returncode == 0:
            break
        if attempt == 3:
            result.check_returncode()
        time.sleep(20 * (attempt + 1))
    ticket = subprocess.check_output(['xcrun', 'stapler', 'validate', str(archive)],
                                     stderr=subprocess.STDOUT, text=True)
    gatekeeper = subprocess.check_output(['spctl', '--assess', '--type', 'install', '--verbose=4', str(archive)],
                                         stderr=subprocess.STDOUT, text=True)
    return signature + ticket + gatekeeper


def package(target, local):
    expected_os, expected_arch = TARGETS[target]
    if (platform.system(), platform.machine()) != (expected_os, expected_arch):
        raise ValueError(f'{target} must be built and tested on {expected_os} {expected_arch}')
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
        descriptor = scanner_descriptor.build_scanner_descriptor_from_repo(
            ROOT,
            app_id='syncro',
            version=VERSION,
            target=target,
            executable=executable,
            archive_layout='single-top-dir',
            notices=['LICENSE', 'NOTICE'],
        )
        if descriptor is not None:
            (stage / 'scanner.json').write_bytes(
                (json.dumps(descriptor, indent=2, sort_keys=True, ensure_ascii=False) + '\n').encode('utf-8')
            )
        signing_report = ''
        if target == 'windows-x64':
            windows_signing.sign_tree(stage, (executable,))
            write_manifest(stage, VERSION, target)
            archive = dist / f'{name}.zip'
            with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED) as bundle:
                for item in sorted(stage.rglob('*')):
                    bundle.write(item, f'{name}/{item.relative_to(stage).as_posix()}')
        elif target == 'macos-arm64':
            archive = dist / f'{name}.pkg'
            signing_report = macos_package(stage, archive)
        else:
            write_manifest(stage, VERSION, target)
            archive = dist / f'{name}.tar.gz'
            with tarfile.open(archive, 'w:gz') as bundle:
                bundle.add(stage, arcname=name)
        extracted = Path(directory) / 'extracted'
        extract(archive, extracted)
        if target == 'windows-x64':
            windows_signing.verify_tree(extracted / name, (executable,), native=True)
        command = (extracted / 'usr/local/bin/syncro' if target == 'macos-arm64'
                   else extracted / name / executable)
        descriptor_file = (extracted / MACOS_INSTALL / 'scanner.json' if target == 'macos-arm64'
                           else extracted / name / 'scanner.json')
        manifest_file = (extracted / MACOS_INSTALL / 'manifest.json' if target == 'macos-arm64'
                         else extracted / name / 'manifest.json')
        if not descriptor_file.is_file():
            raise SystemExit(f'{archive.name}: missing embedded scanner.json')
        if not manifest_file.is_file():
            raise SystemExit(f'{archive.name}: missing embedded manifest.json')
        parsed_descriptor = json.loads(descriptor_file.read_text(encoding='utf-8'))
        scanner_descriptor.validate_scanner_descriptor(parsed_descriptor)
        if (parsed_descriptor['app'], parsed_descriptor['version'], parsed_descriptor['target']) != ('syncro', VERSION, target):
            raise SystemExit(f'{archive.name}: embedded scanner.json identity mismatch')
        # SYNCRO_CHECK_ANTSPATH: a local ANTs for a development check; CI runs the pinned release.
        env = dict(os.environ, ANTSPATH=os.environ.get('SYNCRO_CHECK_ANTSPATH') or str(ants_path(target)))
        env.pop('SYNCRO_HOME', None)
        check = subprocess.run(['node', str(PACKAGE / 'validation/package-check.mjs'), '--executable',
                                str(command)], env=env, capture_output=True, text=True, encoding='utf-8')
        report = check.stdout + check.stderr
        print(report)
        if check.returncode != 0:
            raise SystemExit(f'{archive.name}: the release check failed')
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    Path(f'{archive}.sha256').write_text(f'{digest}  {archive.name}\n', encoding='utf-8', newline='\n')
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
