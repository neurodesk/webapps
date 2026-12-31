"""Input discovery, classification and metadata extraction.

Accepts **either** Siemens DICOM series folders **or** NIfTI files produced by
``dcm2niix`` (with their BIDS ``.json`` sidecars).  Series roles and sequence
timing are inferred from the headers so the user only has to point at the data.

DICOM folders carry the full Siemens ``ASCCONV`` private header (exact timing).
NIfTI inputs rely on the dcm2niix JSON sidecar, which retains the acquisition
parameters even after default anonymisation (``-ba y``): RepetitionTime,
InversionTime, FlipAngle, ImageType, RepetitionTimeExcitation ...
A value the header does not hold is assumed, with a warning, and has a CLI option.
"""
from __future__ import annotations
import glob
import json
import os
import re
import shutil
import subprocess
import tempfile
from collections import Counter

import nibabel as nib
import numpy as np
import pydicom

_PF = {1: 0.5, 2: 0.625, 4: 0.75, 8: 0.875, 16: 1.0}
_NIFTI_EXT = ('.nii', '.nii.gz')


# ---------------------------------------------------------------------------
# ASCCONV (Siemens MrPhoenixProtocol) parsing  --  DICOM only
# ---------------------------------------------------------------------------
def read_ascconv(ds) -> dict:
    raw = None
    for tag in [(0x0029, 0x1020), (0x0029, 0x1120), (0x0029, 0x1010), (0x0029, 0x1110)]:
        if tag in ds:
            try:
                txt = bytes(ds[tag].value).decode('latin-1', errors='ignore')
            except Exception:
                continue
            if 'ASCCONV BEGIN' in txt:
                raw = txt
                break
    if raw is None:
        return {}
    start = raw.find('ASCCONV BEGIN')
    end = raw.find('ASCCONV END')
    out = {}
    for line in raw[start:end if end > 0 else None].splitlines():
        if '=' not in line:
            continue
        key, _, val = line.partition('=')
        key = key.strip()
        if key and not key.startswith('###'):
            out[key] = _cast(val.strip())
    return out


def _cast(v: str):
    v = v.strip().strip('"')
    if v.startswith('0x'):
        try:
            return int(v, 16)
        except ValueError:
            return v
    for conv in (int, float):
        try:
            return conv(v)
        except ValueError:
            pass
    return v


# ---------------------------------------------------------------------------
# standardised metadata (works for both DICOM and NIfTI)
# ---------------------------------------------------------------------------
def _seconds(t) -> float:
    """InversionTime in s. Some sidecars hold ms."""
    t = float(t or 0)
    return t / 1000.0 if t > 10 else t


def _slice_pf(js: dict):
    """The slice partial Fourier in a sidecar, or None. dcm2niix's PartialFourier is the
    phase direction's unless PartialFourierDirection names the slices."""
    pf = js.get('SlicePartialFourier')
    if pf is None and str(js.get('PartialFourierDirection', '')).upper().startswith('SLICE'):
        pf = js.get('PartialFourier')
    return float(pf) if pf and 0.5 < float(pf) <= 1 else None


def _meta_from_dicom(ds) -> dict:
    def g(k, d=None):
        v = ds.get(k, d)
        return list(v) if hasattr(v, '__iter__') and not isinstance(v, str) else v
    return dict(
        ImageType=[str(x) for x in (ds.get('ImageType', []) or [])],
        SequenceName=str(ds.get('SequenceName', '')),
        SeriesDescription=str(ds.get('SeriesDescription', '')),
        ProtocolName=str(ds.get('ProtocolName', '')),
        PulseSequenceDetails='',
        ScanningSequence=g('ScanningSequence', ''),
        MRAcquisitionType=str(ds.get('MRAcquisitionType', '')),
        InversionTime=float(ds.get('InversionTime', 0) or 0) / 1000.0,   # ms -> s
        FlipAngle=float(ds.get('FlipAngle', 0) or 0),
        RepetitionTime=float(ds.get('RepetitionTime', 0) or 0) / 1000.0,
        ImageOrientationPatient=g('ImageOrientationPatient'),
        MagneticFieldStrength=float(ds.get('MagneticFieldStrength', 0) or 0),
        SeriesNumber=int(ds.get('SeriesNumber', 0) or 0),
        PatientID=str(ds.get('PatientID', '') or ''),
    )


def _meta_from_json(js: dict) -> dict:
    return dict(
        ImageType=[str(x) for x in js.get('ImageType', [])],
        SequenceName=str(js.get('SequenceName', '')),
        SeriesDescription=str(js.get('SeriesDescription', '')),
        ProtocolName=str(js.get('ProtocolName', '')),
        PulseSequenceDetails=str(js.get('PulseSequenceDetails', '')),
        ScanningSequence=js.get('ScanningSequence', ''),
        MRAcquisitionType=str(js.get('MRAcquisitionType', '')),
        InversionTime=_seconds(js.get('InversionTime')),
        FlipAngle=float(js.get('FlipAngle', 0) or 0),
        RepetitionTime=float(js.get('RepetitionTime', 0) or 0),
        RepetitionTimeExcitation=js.get('RepetitionTimeExcitation'),
        RepetitionTimePreparation=js.get('RepetitionTimePreparation'),
        NumberShots=js.get('NumberShots'),
        SlicePartialFourier=_slice_pf(js),
        SliceAcceleration=js.get('ParallelReductionFactorOutOfPlane'),
        ImageOrientationPatient=js.get('ImageOrientationPatientDICOM'),
        MagneticFieldStrength=float(js.get('MagneticFieldStrength', 0) or 0),
        SeriesNumber=int(js.get('SeriesNumber', 0) or 0),
        PatientID=str(js.get('PatientID', '')),
    )


# ---------------------------------------------------------------------------
# input discovery
# ---------------------------------------------------------------------------
def _dicom_files(folder: str) -> list:
    files = []
    for p in ('*.IMA', '*.ima', '*.dcm', '*.DCM'):
        files += glob.glob(os.path.join(folder, p))
    if not files:
        files = [f for f in glob.glob(os.path.join(folder, '*')) if os.path.isfile(f)]
    return sorted(set(files))


def _first_dicom(folder: str) -> str:
    for f in _dicom_files(folder):
        try:
            pydicom.dcmread(f, stop_before_pixels=True)
            return f
        except Exception:
            continue
    raise FileNotFoundError(f"No readable DICOM found in {folder}")


def _json_sidecar(nifti_path: str) -> dict:
    stem = nifti_path
    for ext in _NIFTI_EXT:
        if stem.endswith(ext):
            stem = stem[:-len(ext)]
            break
    jp = stem + '.json'
    if os.path.exists(jp):
        with open(jp) as f:
            return json.load(f)
    return {}


def classify(meta, volumes=lambda: 1) -> str:
    """The kind of series. ``b1_other`` is an image of a B1 scan that is not marked as a
    flip-angle map: its anatomical image, or the scanner's own map from a SA2RAGE.
    ``volumes()`` gives the number of images at each slice position."""
    itype = [str(x).upper() for x in meta['ImageType']]
    seqname = str(meta['SequenceName']).lower().lstrip('*')
    desc = str(meta['SeriesDescription']).lower()
    names = ' '.join([desc, str(meta['ProtocolName']), str(meta['PulseSequenceDetails'])]).lower()
    ss = meta['ScanningSequence']
    scanseq = '\\'.join(ss) if isinstance(ss, (list, tuple)) else str(ss)  # "GR\\IR"

    if 'FLIP ANGLE MAP' in itype:
        return 'tfl_famap'
    if 'sa2rage' in names:
        own_map = 'UNI' in itype or ('b1' in desc and 'inv' not in desc and volumes() == 1)
        return 'b1_other' if own_map else 'sa2rage'
    if seqname.startswith('tfl2d') or 'b1map' in re.sub('[ _-]', '', desc):
        return 'b1_other'
    if 'UNI' in itype:
        return 'uni'
    if 'IR' in scanseq and 'M' in itype:
        return 'mp2rage_inv'
    return 'unknown'


def _volumes(path: str) -> int:
    """The number of images at each slice position."""
    if not os.path.isdir(path):
        shape = nib.load(path).shape
        return shape[3] if len(shape) > 3 else 1
    positions = []
    for f in _dicom_files(path):
        try:
            ds = pydicom.dcmread(f, stop_before_pixels=True, specific_tags=['ImagePositionPatient'])
            positions.append(tuple(ds.ImagePositionPatient))
        except Exception:
            continue
    return max(Counter(positions).values(), default=1)


def ref_angle(path: str, given=None):
    """The nominal flip angle of a tfl B1 map, and where it is from."""
    if given:
        return float(given), 'given'
    try:
        fa = (float(pydicom.dcmread(_first_dicom(path), stop_before_pixels=True).get('FlipAngle', 0) or 0)
              if os.path.isdir(path) else float(_json_sidecar(path).get('FlipAngle', 0) or 0))
    except FileNotFoundError:
        fa = 0
    return (fa, 'header') if fa >= 45 else (80.0, 'assumed')      # a smaller one is the readout's


def ref_voltage(path: str) -> float:
    """The transmitter's reference voltage of a scan, 0 if its header does not give it."""
    if os.path.isdir(path):
        asc = read_ascconv(pydicom.dcmread(_first_dicom(path), stop_before_pixels=True))
        return float(asc.get('sTXSPEC.asNucleusInfo[0].flReferenceAmplitude') or 0)
    return float(_json_sidecar(path).get('TxRefAmp') or 0)


def survey(inputs):
    recs = []
    for path in inputs:
        if os.path.isdir(path):
            ds = pydicom.dcmread(_first_dicom(path), stop_before_pixels=True)
            meta, asc, kind = _meta_from_dicom(ds), read_ascconv(ds), 'dicom'
        elif path.lower().endswith(_NIFTI_EXT):
            js = _json_sidecar(path)
            if not js:
                raise SystemExit(
                    f"NIfTI input '{path}' has no .json sidecar; cannot read the "
                    f"acquisition metadata. Convert with `dcm2niix -b y`.")
            meta, asc, kind = _meta_from_json(js), {}, 'nifti'
        else:
            raise SystemExit(f"Input '{path}' is neither a DICOM folder nor a .nii/.nii.gz file.")
        recs.append(dict(path=path, kind=kind, meta=meta, asc=asc,
                         klass=classify(meta, lambda: _volumes(path)), ti=meta['InversionTime'],
                         fa=meta['FlipAngle'], series=meta['SeriesNumber'],
                         desc=meta['SeriesDescription']))
    invs = [r for r in recs if r['klass'] == 'mp2rage_inv']
    tis = {r['ti'] for r in invs}
    for r in invs:                            # one inversion time alone: INV2's is over 1.5 s
        first = r['ti'] == min(tis) if len(tis) > 1 else r['ti'] <= 1.5
        r['klass'] = 'inv1' if first else 'inv2'
    return recs


def subject_label(rec) -> str:
    pid = rec['meta'].get('PatientID', '')
    if pid:
        s = re.sub(r'[^A-Za-z0-9]+', '', str(pid))
        if s:
            return s
    stem = os.path.basename(rec['path'].rstrip('/'))
    for ext in _NIFTI_EXT:
        if stem.endswith(ext):
            stem = stem[:-len(ext)]
    s = re.sub(r'[^A-Za-z0-9]+', '', stem)
    return s or 'sub'


# ---------------------------------------------------------------------------
# geometry helper (NIfTI mode: number of partition/slice encodes)
# ---------------------------------------------------------------------------
def partition_count(shape, affine, iop):
    """Size of the image axis parallel to the slice(partition) normal."""
    if iop is None or len(iop) != 6:
        return None
    row = np.asarray(iop[:3], float)
    col = np.asarray(iop[3:], float)
    normal = np.cross(row, col)
    R = affine[:3, :3]
    cos = R / (np.linalg.norm(R, axis=0) + 1e-12)
    return int(shape[int(np.argmax(np.abs(normal @ cos)))])


def pf_fraction(code, default=1.0):
    try:
        return _PF.get(int(code), default)
    except (TypeError, ValueError):
        return default


# ---------------------------------------------------------------------------
# sequence parameter builders (prefer ASCCONV; fall back to JSON + geometry)
# ---------------------------------------------------------------------------
def detect_b0(by, override=None):
    """Field strength in Tesla: explicit override, else header, else 7."""
    if override:
        return float(override)
    for key in ('uni', 'inv2', 'inv1', 'sa2rage'):
        if key in by:
            b = by[key]['meta'].get('MagneticFieldStrength')
            if b:
                return float(b)
    return 7.0


def _pulse_counts(rec, img, slices=None):
    """Pulses (before, after) the k-space centre of a readout, None if the number of slices
    is not known, and whether the header gives the slice partial Fourier."""
    asc, m = rec['asc'], rec['meta']
    if asc:
        n = slices or asc.get('sKSpace.lImagesPerSlab') or asc.get('sKSpace.lPartitions')
        raw_pf = asc.get('sKSpace.ucSlicePartialFourier')
        pf = pf_fraction(raw_pf) if raw_pf is not None else None
        acc = asc.get('sPat.lAccelFact3D')
    else:
        shots = m.get('NumberShots')
        if isinstance(shots, list) and len(shots) == 2:      # BIDS: before and after
            return tuple(shots), True
        n = slices or partition_count(img.shape[:3], img.affine, m.get('ImageOrientationPatient'))
        pf, acc = m.get('SlicePartialFourier'), m.get('SliceAcceleration')
    if not n:
        return None, False
    acc = float(acc or 1)
    return (round(n * ((pf or 1.0) - 0.5) / acc), round(n * 0.5 / acc)), pf is not None


def build_mp2rage_params(by, uni_img, trflash_s, inv_eff, b0=7.0,
                         slices=None, tis=None, fa=None, nz=None):
    uni = by['uni']
    asc = uni['asc']
    if asc:                                   # DICOM: exact
        TR = asc['alTR[0]'] / 1e6
        TIs = tis or (asc['alTI[0]'] / 1e6, asc['alTI[1]'] / 1e6)
        FA = fa or (float(asc['adFlipAngleDegree[0]']), float(asc['adFlipAngleDegree[1]']))
    else:                                     # NIfTI: JSON + geometry
        m = uni['meta']
        TR = m.get('RepetitionTimePreparation') or m['RepetitionTime']
        if (tis is None or fa is None) and not ('inv1' in by and 'inv2' in by):
            raise SystemExit(
                "NIfTI mode needs the INV1 and INV2 images (with .json) to read the "
                "two inversion times / flip angles, or pass --mp2rage-tis and "
                "--mp2rage-fa explicitly.")
        TIs = tis or (by['inv1']['meta']['InversionTime'], by['inv2']['meta']['InversionTime'])
        FA = fa or (by['inv1']['meta']['FlipAngle'], by['inv2']['meta']['FlipAngle'])
    nz_from = '--mp2rage-nz'
    if nz is None:
        nz, known = _pulse_counts(uni, uni_img, slices)
        nz_from = 'header' if known else 'assumed'
        if nz is None:
            raise SystemExit("Could not infer MP2RAGE slices-per-slab; pass --mp2rage-slices "
                             "or --mp2rage-nz.")
    # time between pulses: the user's, else the sidecar's, unless that holds the outer TR
    # or next to nothing (some sequence versions)
    trflash_from = '--trflash'
    if trflash_s is None:
        trflash_s = float(uni['meta'].get('RepetitionTimeExcitation') or 0)
        trflash_from = 'sidecar'
        if trflash_s <= 0.001 or trflash_s == TR:
            trflash_s, trflash_from = 0.007, 'assumed'
    return dict(B0=float(b0), TR=float(TR), TIs=(float(TIs[0]), float(TIs[1])),
                FlipDegrees=(float(FA[0]), float(FA[1])),
                NZslices=(int(nz[0]), int(nz[1])), NZslices_from=nz_from,
                TRFLASH=float(trflash_s), TRFLASH_from=trflash_from, inv_eff=float(inv_eff))


def build_sa2rage_params(recs, sa_img, tr=None, td1=None, td2=None, fa=None,
                         nz=None, slices=None, average_t1=1.5, trflash_s=None):
    """recs: the SA2RAGE series, or its two images' records when each is a file of its own."""
    asc, m, last = recs[0]['asc'], recs[0]['meta'], recs[-1]['meta']
    assumed = []

    def assume(value, text):
        assumed.append(text)
        return value

    if nz is None:
        nz, known = _pulse_counts(recs[0], sa_img, slices)
        if nz is None:
            nz = (24, 24)
        nz = (nz[0] or nz[1], nz[1])
        if not known:
            assume(nz, f"{nz[0]} pulses before and {nz[1]} after the k-space centre (--sa2rage-nz)")
    if asc:
        tis = [asc.get(f'alTI[{i}]', 0) / 1e6 for i in (0, 1)]
        fas = [asc.get(f'adFlipAngleDegree[{i}]') for i in (0, 1)]
        trs = [asc.get('alTR[0]', 0) / 1e6, m['RepetitionTime']]
    else:
        tis = [m['InversionTime'], last['InversionTime'] if len(recs) > 1 else 0]
        fas = [m['FlipAngle'], last['FlipAngle'] if len(recs) > 1 else None]
        trs = [m.get('RepetitionTimePreparation') or 0, m['RepetitionTime']]
    if td1 is None:
        td1 = tis[0] if 0 < tis[0] < 0.5 else assume(0.150, "a first delay of 0.15 s (--sa2rage-td1)")
    if td2 is None:
        td2 = tis[1] if tis[1] > td1 else assume(1.5, "a second delay of 1.5 s (--sa2rage-td2)")
    if fa is None:
        first = float(fas[0] or 0) or assume(6.0, "a first flip angle of 6 degrees (--sa2rage-fa)")
        fa = (first, float(fas[1] or 0)
              or assume(first, f"a second flip angle of {first:g} degrees (--sa2rage-fa)"))
    if trflash_s is None:                     # RepetitionTime can be the time between pulses
        trflash_s = next((t for t in [m.get('RepetitionTimeExcitation') or 0] + trs if 0.001 < t < 0.05),
                         None) or assume(0.005, "5.0 ms between pulses (--sa2rage-trflash)")
    if tr is None:                            # or the outer TR, or the second delay
        tr = next((t for t in trs if t >= td2 + nz[1] * trflash_s), None) \
            or assume(2.4, "an outer TR of 2.4 s (--sa2rage-tr)")
    return dict(TR=float(tr), TRFLASH=float(trflash_s),
                TIs=(float(td1), float(td2)), FlipDegrees=(float(fa[0]), float(fa[1])),
                NZslices=(int(nz[0]), int(nz[1])), averageT1=float(average_t1), assumed=assumed)


# ---------------------------------------------------------------------------
# DICOM -> NIfTI conversion (via dcm2niix) -- only for DICOM inputs
# ---------------------------------------------------------------------------
def have_dcm2niix() -> bool:
    return shutil.which('dcm2niix') is not None


def to_nifti(folder: str, workdir: str, tag: str):
    os.makedirs(workdir, exist_ok=True)
    out = tempfile.mkdtemp(prefix=tag + '_', dir=workdir)      # an earlier run's files stay out
    subprocess.run(['dcm2niix', '-z', 'y', '-b', 'n', '-f', 'img', '-o', out, folder],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    niis = sorted(glob.glob(os.path.join(out, '*.nii.gz')))
    if not niis:
        raise RuntimeError(f"dcm2niix produced no output for {folder}")
    return niis
