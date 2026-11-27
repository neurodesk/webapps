#!/usr/bin/env python3
"""Offline checks of the AISD tools (scripts/fetch_aisd.py and scripts/convert_aisd.py).

No download and no real scan is used. Synthetic PNG and DICOM files are
written to a temporary folder:

  * convert_aisd: a phantom with a known position in world millimetres is
    sampled on untilted and tilted slices; after conversion the lesion and the
    brain must sit where the phantom put them, the grid must be rectangular,
    volumes in ml must be right, a mis-ordered PNG series and a missing slice
    must be refused, and no identifying field may reach the index.
  * fetch_aisd: archives are identified by content, a file the standard
    library cannot unpack does not stop the others or the summary, nothing is
    unpacked twice, and a changed archive, a web page saved as an archive and
    a member that would leave the output folder are refused.

    python3 scripts/test_aisd_tools.py        (needs numpy)
"""
import contextlib
import gzip
import importlib.util
import io
import json
import struct
import sys
import tarfile
import tempfile
import zipfile
import zlib
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent


def load_module(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


m = load_module("convert_aisd")
fa = load_module("fetch_aisd")
_tmp = tempfile.TemporaryDirectory()
work = Path(_tmp.name)

def png(arr):
    h, w = arr.shape
    def chunk(k, d): return struct.pack('>I', len(d)) + k + d + struct.pack('>I', zlib.crc32(k + d))
    raw = b''.join(b'\x00' + arr[y].tobytes() for y in range(h))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 0, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b'')
def el(g, e, vr, value):
    value = value if isinstance(value, bytes) else value.encode()
    if len(value) % 2: value += b' '
    if vr in ('OB', 'OW', 'SQ', 'UN'): return struct.pack('<HH2sHI', g, e, vr.encode(), 0, len(value)) + value
    return struct.pack('<HH2sH', g, e, vr.encode(), len(value)) + value
def us(v): return struct.pack('<H', v)
def dicom(stored, ipp, iop, spacing, instance, modality='CT'):
    f = lambda vs: '\\'.join(repr(float(v)) for v in vs)
    return (b'\x00' * 128 + b'DICM' + el(2, 0x10, 'UI', '1.2.840.10008.1.2.1') + el(8, 0x60, 'CS', modality) + el(8, 0x70, 'LO', 'ACME')
            + el(0x10, 0x10, 'PN', 'DOE^JANE') + el(0x10, 0x40, 'CS', 'F') + el(0x10, 0x1010, 'AS', '071Y')
            + el(0x18, 0x50, 'DS', '5') + el(0x18, 0x1120, 'DS', '-20') + el(0x20, 0x13, 'IS', str(instance))
            + el(0x20, 0x32, 'DS', f(ipp)) + el(0x20, 0x37, 'DS', f(iop)) + el(0x28, 0x02, 'US', us(1)) + el(0x28, 0x10, 'US', us(stored.shape[0]))
            + el(0x28, 0x11, 'US', us(stored.shape[1])) + el(0x28, 0x30, 'DS', f(spacing)) + el(0x28, 0x100, 'US', us(16)) + el(0x28, 0x103, 'US', us(0))
            + el(0x28, 0x1052, 'DS', '-1024') + el(0x28, 0x1053, 'DS', '1') + el(0x7FE0, 0x10, 'OW', stored.astype('<u2').tobytes()))

# A world-space phantom (LPS mm): a brain ball of 35 HU in air and a lesion ball labelled 2 inside it, off-centre on purpose.
CENTRE, LESION = np.array([8.0, -20.0, 60.0]), np.array([22.0, -10.0, 68.0])
def world_hu(p): return np.where(np.linalg.norm(p - CENTRE, axis=-1) <= 32, 35.0, -1000.0)
def world_label(p): return (np.linalg.norm(p - LESION, axis=-1) <= 10).astype(np.uint8) * 2

def make(scan, tilt_deg, n=24, rows=96, cols=80, spacing=(1.5, 1.25), dz=5.0, root=None, shuffle_png=False, drop=0):
    t = np.deg2rad(tilt_deg)
    X, Y = np.array([1.0, 0, 0]), np.array([0, np.cos(t), -np.sin(t)])
    S0 = np.array([-45.0, -85.0, 5.0])
    ext = root / 'extracted'
    for kind in ('image', 'mask'): (ext / kind / kind / scan).mkdir(parents=True, exist_ok=True)
    ct = ext / 'dicom' / 'dicom-0' / scan / 'CT'; ct.mkdir(parents=True, exist_ok=True)
    (ext / 'dicom' / 'dicom-0' / scan / 'DWI').mkdir(exist_ok=True)
    jj, ii = np.meshgrid(np.arange(rows), np.arange(cols), indexing='ij')
    for k in range(n):
        ipp = S0 + np.array([0, 0, dz * k])
        p = ipp + ii[..., None] * spacing[1] * X + jj[..., None] * spacing[0] * Y
        hu, lab = world_hu(p), world_label(p)
        if k >= drop:
            (ct / f'{k + 1:06d}.dcm').write_bytes(dicom((hu + 1024).astype(np.uint16), ipp, np.concatenate([X, Y]), spacing, k + 1))
        img = np.round(np.clip((hu + 10) / 100, 0, 1) * 255).astype(np.uint8)
        name = f'{((k + 7) % n) if shuffle_png else k:03d}.png'
        (ext / 'image' / 'image' / scan / name).write_bytes(png(img)); (ext / 'mask' / 'mask' / scan / f'{k:03d}.png').write_bytes(png(lab))

def load(path):
    raw = gzip.decompress(path.read_bytes())
    dim = struct.unpack('<8h', raw[40:56]); dt = struct.unpack('<h', raw[70:72])[0]
    affine = np.vstack([np.array(struct.unpack('<4f', raw[280 + 16 * r:296 + 16 * r])) for r in range(3)] + [[0, 0, 0, 1]])
    data = np.frombuffer(raw, '<i2' if dt == 4 else 'u1', dim[1] * dim[2] * dim[3], 352).reshape(dim[3], dim[2], dim[1])
    assert struct.unpack('<hh', raw[252:256]) == (0, 1) and raw[344:347] == b'n+1'
    return data, affine, struct.unpack('<8f', raw[76:108])[1:4]
def centroid_ras(mask, affine):
    k, j, i = np.nonzero(mask); return (affine @ np.array([i.mean(), j.mean(), k.mean(), 1.0]))[:3]
ras = lambda lps: np.array([-lps[0], -lps[1], lps[2]])

root = work / 'aisd'
with contextlib.redirect_stdout(io.StringIO()):
    make('0000001', 0, root=root); make('0073410', -20, root=root); make('0000003', 14, root=root)
    make('0000004', 0, root=root, shuffle_png=True); make('0000005', 0, root=root, drop=3)
    assert m.main(['--aisd', str(root)]) == 0
index = json.loads((root / 'nifti/index.json').read_text())
assert set(index['scans']) == {'0000001', '0073410', '0000003'} and set(index['failed']) == {'0000004', '0000005'}, index['failed']
assert 'do not match the DICOM slices' in index['failed']['0000004'] and 'DICOM slices but 24 PNG slices' in index['failed']['0000005']
true_ml = 4 / 3 * np.pi * 10 ** 3 / 1000
for scan, tilt in (('0000001', 0), ('0073410', -20), ('0000003', 14)):
    rec = index['scans'][scan]
    ct, affine, pix = load(root / 'nifti' / scan / 'ct.nii.gz'); lab, affine2, _ = load(root / 'nifti' / scan / 'labels.nii.gz')
    assert ct.shape == lab.shape and np.allclose(affine, affine2) and ct.dtype == np.int16
    assert set(np.unique(lab)) == {0, 2} and rec['split'] == ('test' if scan == '0073410' else 'train')
    err_lesion = np.abs(centroid_ras(lab == 2, affine) - ras(LESION)).max(); err_brain = np.abs(centroid_ras(ct > 0, affine) - ras(CENTRE)).max()
    assert err_lesion < 1.0 and err_brain < 1.0, (scan, err_lesion, err_brain)
    R = affine[:3, :3]; G = R.T @ R; assert np.abs(G - np.diag(np.diag(G))).max() < 1e-3, (scan, G)
    assert np.allclose(rec['spacingMm'], [1.25, 1.5, round(5 * np.cos(np.deg2rad(tilt)), 3)], atol=2e-3) and np.allclose(pix, rec['spacingMm'], atol=2e-3)
    assert abs(rec['lesionMl'] - true_ml) / true_ml < 0.08 and rec['labelMl'] == {'clearAcute': rec['lesionMl']}, (rec['lesionMl'], true_ml)
    assert (rec['ageYears'], rec['sex'], rec['manufacturer'], rec['gantryTiltDeg']) == (71, 'F', 'ACME', -20.0) and 'DOE' not in json.dumps(rec)
    assert rec['dims'] == [ct.shape[2], ct.shape[1], ct.shape[0]] and rec['pngCheckMeanGreyDiff'] < 0.5
    if tilt == 0:
        assert ct.shape == (24, 96, 80) and rec['tiltShiftMaxPx'] == 0 and set(np.unique(ct)) == {-1000, 35}
        assert affine[1, 1] > 0 and affine[0, 0] < 0 and affine[2, 2] > 0, 'rows run posterior to anterior, as dcm2niix writes them (LAS)'
    else:
        assert ct.shape[1] > 96 and rec['tiltShiftMaxPx'] > 15 and ct.min() == -1024, 'the volume grew and is padded with air'
        assert 34 <= np.median(ct[ct > 0]) <= 35
    print(scan, 'tilt', tilt, 'shape', ct.shape, 'lesion ml %.2f (true %.2f)' % (rec['lesionMl'], true_ml), 'centroid error mm %.2f / %.2f' % (err_lesion, err_brain))
called = []; real = m.convert_scan; m.convert_scan = lambda *a: called.append(a[0]) or real(*a)
with contextlib.redirect_stdout(io.StringIO()):
    assert m.main(['--aisd', str(root), '--scans', '0000001', '0073410']) == 0 and called == []
    assert m.main(['--aisd', str(root), '--split', 'test', '--force']) == 0 and called == ['0073410']
    assert m.main(['--aisd', str(root), '--force', '--limit', '1']) == 0 and called == ['0073410', '0000001']
    assert m.main(['--aisd', str(root), '--out', str(work / 'fresh'), '--limit', '2']) == 3 and len(called) == 4, 'a limited run says more remains'
    assert m.main(['--aisd', str(root), '--out', str(work / 'fresh')]) == 0 and len(called) == 7
with contextlib.redirect_stderr(io.StringIO()):
    assert m.main(['--aisd', str(root), '--out', str(HERE / 'x')]) == 2
img = np.arange(12, dtype=np.float32).reshape(4, 3)
assert np.allclose(m.shift_slice(img, 1.25, 0, 6, -9, False)[:, 0], [-9, 0 * .75 + -9 * .25, 3 * .75 + 0 * .25, 6 * .75 + 3 * .25, 9 * .75 + 6 * .25, -9 * .75 + 9 * .25])
assert np.array_equal(m.shift_slice(img, 1.6, 0, 6, 0, True)[:, 1], [0, 0, 1, 4, 7, 10]) and np.array_equal(m.shift_slice(img, 2.0, 1, 5, 0, False)[0], [0, 0, 0, 1, 2])
print('convert_aisd self-test OK')


# ---------------------------------------------------------------- fetch_aisd
def tiny_png(values, w, h):
    return png(np.array(values, dtype=np.uint8).reshape(h, w))


zips = work / 'zips'; zips.mkdir()
for name in ('image.zip', 'mask.zip'):
    with zipfile.ZipFile(zips / name, 'w') as z:
        for sid in ('0073410', '0000001'):
            z.writestr(f'{name[:-4]}/{sid}/000.png', tiny_png([0, 2, 100, 255] * 4, 4, 4))
header_only = dicom(np.zeros((2, 2), np.uint16), [0, 0, 0], [1, 0, 0, 0, 1, 0], (1, 1), 1)


def add(t, name):
    info = tarfile.TarInfo(name); info.size = len(header_only); t.addfile(info, io.BytesIO(header_only))


def fake_download(name, file_id, dest):   # Drive stand-in: archives that are not what their names say
    if name == 'dicom-0.tar.gz':
        with tarfile.open(dest, 'w:gz') as t: add(t, 'dicom-0/0073410/CT/000001.dcm')
    elif name == 'dicom-1.tar.gz':
        with tarfile.open(dest, 'w') as t: add(t, 'dicom-1/0000001/CT/000001.dcm')
    elif name == 'dicom-2.tar.gz':
        with zipfile.ZipFile(dest, 'w') as z: z.writestr('dicom-2/0000002/CT/000001.dcm', header_only)
    else:
        dest.write_bytes(b'7z\xbc\xaf\x27\x1c' + b'\x00' * 64)


out = work / 'fetched'
base = ['--out', str(out), '--zips', str(zips)]
with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
    for kind, name in (('gzip', 'dicom-0.tar.gz'), ('tar', 'dicom-1.tar.gz'), ('zip', 'dicom-2.tar.gz'), ('7z', 'dicom-3.tar.gz')):
        f = work / ('kind_' + name); fake_download(name, '', f); assert fa.archive_kind(f) == kind
    page = work / 'page'; page.write_text('\n<!DOCTYPE html><html>quota</html>'); assert fa.archive_kind(page) == 'html'
    fa.download = fake_download
    assert fa.main(base + ['--with-dicom']) == 3, 'one archive the library cannot open: partial, not fatal'
    summary = json.loads((out / 'aisd-summary.json').read_text()); manifest = json.loads((out / 'aisd-manifest.json').read_text())
    assert summary['dicom']['scanFolders'] == 3 and summary['dicom']['fields']['RescaleIntercept'] == {'-1024': 3}
    assert 'DOE' not in json.dumps(summary), 'no patient name in the summary'
    assert list(summary['notAvailable']) == ['dicom-3.tar.gz'] and '7z x -paisd' in summary['notAvailable']['dicom-3.tar.gz']
    assert {n: e['kind'] for n, e in manifest['files'].items()} == {'image.zip': 'zip', 'mask.zip': 'zip', 'dicom-0.tar.gz': 'gzip',
                                                                    'dicom-1.tar.gz': 'tar', 'dicom-2.tar.gz': 'zip', 'dicom-3.tar.gz': '7z'}
    assert summary['pixels']['mask']['labelPixelCounts'] == {'2': 8, '100': 8, '255': 8} and summary['pixels']['image']['fractionAt255'] == 0.25

    def no_download(*args):
        raise AssertionError('must not download again')
    fa.download = no_download
    unpacked = []; real_zip, real_tar = fa.extract_zip, fa.extract_tar
    fa.extract_zip = lambda *a: unpacked.append(a) or real_zip(*a); fa.extract_tar = lambda *a: unpacked.append(a) or real_tar(*a)
    assert fa.main(base + ['--with-dicom']) == 3 and unpacked == [], 'nothing is unpacked twice'
    fa.extract_zip, fa.extract_tar = real_zip, real_tar
    with zipfile.ZipFile(zips / 'image.zip', 'a') as z: z.writestr('image/0000009/000.png', tiny_png([0] * 16, 4, 4))
    assert fa.main(base) == 1, 'a changed archive is refused'
    assert fa.main(base + ['--accept-changed']) == 0
    bad = work / 'bad'; bad.mkdir(); (bad / 'image.zip').write_text('<!DOCTYPE html><html>quota</html>'); (bad / 'mask.zip').write_bytes((zips / 'mask.zip').read_bytes())
    assert fa.main(['--out', str(work / 'o2'), '--zips', str(bad)]) == 1
    with zipfile.ZipFile(bad / 'image.zip', 'w') as z: z.writestr('../../escaped.txt', 'x')
    assert fa.main(['--out', str(work / 'o3'), '--zips', str(bad)]) == 1 and not (work / 'escaped.txt').exists() and not (work.parent / 'escaped.txt').exists()
    assert fa.main(['--out', str(HERE / 'aisd')]) == 2, 'the dataset may not be written inside the repository'
print('fetch_aisd self-test OK')
