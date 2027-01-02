#!/usr/bin/env python3
"""Package Greedy and verify the extracted executable on a generated NIfTI."""
import argparse
import gzip
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts/lib'))
import native_package
import windows_signing

CRATE = ROOT / 'exes/greedy'
VERSION = json.loads((ROOT / 'apps/greedy/package.json').read_text())['version']
if os.environ.get('RUNNER_TEMP'):
    tempfile.tempdir = os.environ['RUNNER_TEMP']

TARGETS = native_package.TARGET_HOSTS


def verify(executable, node_cli=False):
    executable = Path(executable).resolve()
    command = ['node', str(executable)] if node_cli else [str(executable)]
    version = subprocess.check_output([*command, '--version'], text=True).strip()
    if version != f'greedy-rs {VERSION}':
        raise ValueError(f'Unexpected executable version: {version}')
    self_check = json.loads(subprocess.check_output([*command, 'self-check'], text=True))
    if self_check.get('greedy') != VERSION or not self_check.get('executable'):
        raise ValueError(f'Unexpected self-check output: {self_check}')
    with tempfile.TemporaryDirectory(prefix='greedy-offline-') as directory:
        work = Path(directory)
        data = bytearray(352 + 64 * 4)
        struct.pack_into('<i', data, 0, 348)
        struct.pack_into('<8h', data, 40, 3, 4, 4, 4, 1, 1, 1, 1)
        struct.pack_into('<2h', data, 70, 16, 32)
        struct.pack_into('<8f', data, 76, 1, 1, 1, 1, 1, 1, 1, 1)
        struct.pack_into('<f', data, 108, 352)
        struct.pack_into('<h', data, 254, 1)
        struct.pack_into('<12f', data, 280, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0)
        data[344:348] = b'n+1\x00'
        struct.pack_into('<64f', data, 352, *range(64))
        (work / 'input.nii.gz').write_bytes(gzip.compress(data))
        (work / 'identity.mat').write_text('1 0 0 0\n0 1 0 0\n0 0 1 0\n0 0 0 1\n')
        subprocess.run([*command, '-d', '3', '-rf', 'input.nii.gz',
                        '-rm', 'input.nii.gz', 'output.nii.gz', '-ri', 'NN',
                        '-r', 'identity.mat'], cwd=work, check=True)
        output = gzip.decompress((work / 'output.nii.gz').read_bytes())
        offset = int(struct.unpack_from('<f', output, 108)[0])
        actual = struct.unpack_from('<64f', output, offset)
        if actual != tuple(float(value) for value in range(64)):
            raise ValueError('Packaged Greedy failed the identity reslice fixture')
    return f'{version}\nPASS: gzipped NIfTI identity reslice, all 64 voxels match\n'


def write_manifest(root, version, target):
    return native_package.write_manifest(root, version, target)


def package(target):
    native_package.assert_native_host(target)
    subprocess.run([sys.executable, str(ROOT / 'scripts/greedy-third-party-notices.py'), '--check'], check=True)
    executable = 'greedy-rs.exe' if target == 'windows-x64' else 'greedy-rs'
    build_env = os.environ.copy()
    if target == 'windows-x64':
        build_env['RUSTFLAGS'] = f"{build_env.get('RUSTFLAGS', '')} -C target-feature=+crt-static"
    subprocess.run(['cargo', 'build', '--locked', '--release', '-p', 'greedy-rs'],
                   cwd=CRATE, env=build_env, check=True)
    dist = CRATE / 'dist'
    dist.mkdir(exist_ok=True)
    name = f'greedy-{VERSION}-{target}'
    with tempfile.TemporaryDirectory(prefix='greedy-package-') as directory:
        stage = Path(directory) / name
        stage.mkdir()
        shutil.copy2(CRATE / 'target/release' / executable, stage / executable)
        for filename in ('README.md', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md'):
            shutil.copy2(CRATE / filename, stage / filename)
        native_package.write_scanner_descriptor(
            stage,
            ROOT,
            app_id='greedy',
            version=VERSION,
            target=target,
            executable=executable,
            archive_layout='single-top-dir',
            notices=['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md'],
        )
        if target == 'windows-x64':
            windows_signing.sign_tree(stage, (executable,))
        write_manifest(stage, VERSION, target)
        entries = [
            (f'{name}/{item.name}', item, 0o755 if item.name == executable else 0o644)
            for item in sorted(stage.iterdir())
        ]
        if target == 'windows-x64':
            archive = dist / f'{name}.zip'
            native_package.write_deterministic_zip(archive, entries)
        else:
            archive = dist / f'{name}.tar.gz'
            native_package.write_deterministic_tar_gz(archive, entries)
        extracted = Path(directory) / 'extracted'
        native_package.safe_extract_archive(archive, extracted)
        if target == 'windows-x64':
            windows_signing.verify_tree(extracted / name, (executable,), native=True)
        native_package.verify_manifest(extracted / name, VERSION, target)
        native_package.verify_scanner_descriptor_file(
            extracted / name, app_id='greedy', target=target, version=VERSION, executable=executable, required=True
        )
        report = verify(extracted / name / executable)
        native = ROOT / 'packages/greedy/native' / target
        native.mkdir(parents=True, exist_ok=True)
        shutil.copy2(extracted / name / executable, native / executable)
    _, digest = native_package.write_sha256_file(archive)
    # The Standalone catalog accepts a receipt only when it records the archive's digest and name.
    receipt = report.rstrip('\n') + f'\nsha256: {digest}  {archive.name}\n'
    Path(f'{archive}.validation.txt').write_text(receipt, encoding='utf-8', newline='\n')
    print(archive)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    build = commands.add_parser('package')
    build.add_argument('target', choices=TARGETS)
    check = commands.add_parser('verify')
    check.add_argument('executable')
    check.add_argument('--node-cli', action='store_true')
    args = parser.parse_args()
    if args.command == 'package':
        package(args.target)
    else:
        print(verify(args.executable, args.node_cli))
