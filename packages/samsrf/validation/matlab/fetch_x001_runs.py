#!/usr/bin/env python3
"""Download the first two native-resolution pinned X001 runs (134,260 vertices)
required by the MATLAB GEMV/BLAS recording tests into a new directory, checking
each file's SHA-256 and size.

Usage: fetch_x001_runs.py OUTPUT_DIRECTORY
"""
import hashlib
import pathlib
import sys
import urllib.request

RUNS = (
    {
        'name': 'lh_uBars1.gii',
        'url': 'https://huggingface.co/datasets/neurodeskorg/webapps/resolve/702c48a3204d546abc28f0da625fd9672c8e3b1f/samsrf/example-full/lh_uBars1.gii',
        'sha256': '5def0707a842514ea060d925d768b0f234bbd32cef429fd1cd5141118f94c3b3',
        'bytes': 128881573,
    },
    {
        'name': 'lh_uBars2.gii',
        'url': 'https://huggingface.co/datasets/neurodeskorg/webapps/resolve/702c48a3204d546abc28f0da625fd9672c8e3b1f/samsrf/example-full/lh_uBars2.gii',
        'sha256': 'bc27861c00e067dbb1023dc8cb6dd30dd8eecbb9db18bdd49985f09a47330109',
        'bytes': 128898481,
    },
)


def main(target):
    target.mkdir()
    for pin in RUNS:
        name = pin['name']
        with urllib.request.urlopen(pin['url'], timeout=300) as response:
            data = response.read()
        if hashlib.sha256(data).hexdigest() != pin['sha256'] or len(data) != pin['bytes']:
            raise SystemExit(f'{name} does not match its pin')
        (target / name).write_bytes(data)
        print(name, pin['sha256'])


if __name__ == '__main__':
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    main(pathlib.Path(sys.argv[1]))
