"""The Python pipeline on made-up scans: python tests/test_pipeline.py (or pytest)."""
import json
import os
import sys
import tempfile

import nibabel as nib
import numpy as np
from scipy.ndimage import gaussian_filter

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from mp2rage_t1 import dicom_io, model, pipeline      # noqa: E402

MP = dict(TR=4.3, TIs=(0.84, 2.37), FlipDegrees=(5.0, 6.0), NZslices=(64, 128), TRFLASH=0.007)
SA = dict(TR=2.4, TIs=(0.15, 1.5), FlipDegrees=(6.0, 6.0), NZslices=(24, 24), TRFLASH=0.005)
SHAPE, MIDDLE = (30, 34, 28), (14, 16, 13)
X = np.stack(np.meshgrid(*(4.0 * (np.arange(n) - (n - 1) / 2) for n in SHAPE), indexing='ij'), -1)
HEAD = ((X / [54, 62, 50]) ** 2).sum(-1) < 1


def field(peak):
    """A relative B1 that falls from `peak` in the middle of the head to 0.7."""
    return 0.7 + (peak - 0.7) * np.exp(-(X ** 2).sum(-1) / 45.0 ** 2)


def signals(p, b1, t1, efficiency):
    grid = np.linspace(0.5, 1.5, 501)
    s = np.array([model.mprage_signal(p['TR'], p['TIs'], p['NZslices'], p['TRFLASH'],
                                      b * np.array(p['FlipDegrees']), t1, efficiency(b)) for b in grid])
    return [np.interp(b1, grid, s[:, i]) for i in (0, 1)]


def run(b1, noise=0.0, uni_json={}, change=lambda files: None, **options):
    """The whole pipeline on a head with this B1 and a T1 of 1.5 s, its SA2RAGE pair saved
    as magnitudes. `change` edits the scans before they are saved. Returns the pipeline's
    result, its log and the pair."""
    rng = np.random.default_rng(0)
    i1, i2 = signals(MP, b1, 1.5, lambda b: 0.96)
    uni = np.round(4095 * (i1 * i2 / (i1 ** 2 + i2 ** 2) + 0.5)) * HEAD
    pair = [np.abs(8000 * HEAD * s + noise * rng.normal(size=SHAPE))
            for s in signals(SA, b1, 1.5, lambda b: -np.cos(b * np.pi / 2))]
    iop = dict(ImageOrientationPatientDICOM=[1, 0, 0, 0, 1, 0], MagneticFieldStrength=7)
    inv = dict(ImageType=['ORIGINAL', 'M'], ScanningSequence='GR\\IR')
    files = dict(
        uni=(uni, dict(iop, ImageType=['DERIVED', 'UNI'], RepetitionTime=4.3, **uni_json)),
        inv1=(1000.0 * HEAD, dict(inv, InversionTime=0.84, FlipAngle=5)),
        inv2=(1000.0 * HEAD, dict(inv, InversionTime=2.37, FlipAngle=6)),
        sa=(np.stack(pair, -1), dict(iop, SeriesDescription='sa2rage', FlipAngle=6)))
    change(files)
    log = []
    with tempfile.TemporaryDirectory() as d:
        for name, (data, sidecar, *affine) in files.items():
            nib.save(nib.Nifti1Image(data.astype(np.float32), *(affine or [np.diag([4.0, 4, 4, 1])])),
                     f'{d}/{name}.nii.gz')
            with open(f'{d}/{name}.json', 'w') as f:
                json.dump(sidecar, f)
        options = dict(dict(mp2rage_nz=(64, 128), sa2rage_nz=(24, 24)), **options)
        res = pipeline.run([f'{d}/{n}.nii.gz' for n in files], d + '/out', log=log.append, **options)
    return res, '\n'.join(log), pair


def test_sign_is_put_back():
    fixed, log, _ = run(field(1.3))
    as_saved, log0, _ = run(field(1.3), sa2rage_keep_sign=True)
    n = fixed['params']['sa2rage']['sign_restored_voxels']
    print(f"  B1 of 1.3 in the middle: {as_saved['b1'][MIDDLE]:.3f} as saved, {fixed['b1'][MIDDLE]:.3f} "
          f"with the sign of {n} voxels put back; T1 of 1500 ms: {as_saved['t1_corrected'][MIDDLE]:.0f} "
          f"and {fixed['t1_corrected'][MIDDLE]:.0f}")
    assert as_saved['b1'][MIDDLE] < 1.2 and abs(fixed['b1'][MIDDLE] - 1.3) < 0.03
    assert abs(fixed['t1_corrected'][MIDDLE] - 1500) < 30
    assert f'sign back in {n} voxels' in log and 'sign' not in log0


def test_nothing_changes_under_b1_of_1():
    a, log, _ = run(field(0.98), noise=5)
    b, _, _ = run(field(0.98), noise=5, sa2rage_keep_sign=True)
    assert np.array_equal(a['b1'], b['b1'], equal_nan=True) and 'sign' not in log
    assert np.array_equal(a['t1_corrected'], b['t1_corrected'])


def test_smoothing_by_the_signal():
    b1 = field(1.0)
    res, _, (s1, s2) = run(b1, noise=10)
    # as it was: B1 from the plain ratio, then smoothed
    B, I = model.sa2rage_lookuptable(SA['TR'], SA['TIs'], SA['FlipDegrees'], SA['NZslices'], SA['TRFLASH'])
    o = np.argsort(I)
    plain = np.interp(s1 / s2, I[o], B[o], left=np.nan, right=np.nan)
    plain = gaussian_filter(np.where(np.isfinite(plain), plain, np.nanmedian(plain[HEAD])), 1.0)
    error = [np.sqrt(np.mean((v - b1)[HEAD] ** 2)) for v in (plain, res['b1'])]
    print('  error of B1 (root mean square): %.4f as a plain ratio, %.4f by the signal' % tuple(error))
    assert error[1] < 0.7 * error[0]


def test_darkest_voxels_get_a_t1():
    # both T1 lists hold 5.0 itself, so UNI at its floor reads as 5 s, not as 4 s ("no answer")
    t1 = model._build_mp2rage_t1_lookup(MP, 0.96)[2]([[1.005, -0.5]])[0]
    assert abs(t1 - 5.0) < 1e-9, t1


def test_slope_of_t1_on_b1():
    # by hand, 15 ms for each 0.1 of B1: all of it at a T1 of 0.7 to 2.5 s, half at 0.6 and
    # 3.25 s, none at the ends of the lookup and at 4 s, which stands for "no answer"
    for t1, b1, new in ((1.2, 0.7, 1.245), (1.2, 1.2, 1.17), (0.7, 0.8, 0.73), (2.5, 0.8, 2.53),
                        (0.6, 0.8, 0.615), (3.25, 0.8, 3.265), (0.5, 0.8, 0.5), (4.0, 0.8, 4.0),
                        (5.0, 0.8, 5.0)):
        assert abs(model.level_b1(t1, b1, 15.0) - new) < 1e-12 and model.level_b1(t1, b1, 0.0) == t1

    # both corrections, on every UNI and B1 there is: T1 by the formula, the same B1, "no
    # answer" still 4 s, and a corrected UNI that gives the new T1 back at a B1 of 1
    rng = np.random.default_rng(0)
    uni, ratio, b1 = rng.integers(0, 4096, SHAPE), rng.uniform(-0.3, 0.6, SHAPE), rng.uniform(0.2, 2.0, SHAPE)
    for correct in (lambda s: model.t1b1_correct(uni, ratio, MP, SA, t1_b1_slope=s),
                    lambda s: model.t1b1_correct_with_b1map(uni, b1, MP, t1_b1_slope=s)):
        off, on = correct(0.0), correct(15.0)
        t1 = off['T1'] / 1000
        want = t1 - 0.15 * (off['B1'] - 1) * np.interp(t1, [0.5, 0.7, 2.5, 4.0], [0, 1, 1, 0])
        assert np.abs(on['T1'] - 1000 * want).max() < 1e-9 and np.array_equal(on['B1'], off['B1'])
        none, tissue = off['T1'] == 4000, (on['T1'] > 700) & (on['T1'] < 2500)
        assert none.sum() > 100 and (on['T1'][none] == 4000).all()
        back = 1000 * model.t1_from_uni(on['MP2RAGEcorr'], *[MP[k] for k in ('TR', 'TIs', 'FlipDegrees', 'NZslices', 'TRFLASH')])
        assert np.abs(back - on['T1'])[tissue].max() < 1 < np.abs(back - off['T1'])[tissue].max()

    # the whole pipeline, with either B1 source
    b1, inside = field(1.25), ((X / [42, 50, 38]) ** 2).sum(-1) < 1
    with tempfile.TemporaryDirectory() as d:
        nib.save(nib.Nifti1Image(b1.astype(np.float32), np.diag([4.0, 4, 4, 1])), d + '/b1.nii.gz')
        for source in ({}, dict(b1_map=d + '/b1.nii.gz', b1_map_type='relative')):
            (off, log0, _), (on, log, _) = run(b1, **source), run(b1, t1_b1_slope=15.0, **source)
            change = on['t1_corrected'] - off['t1_corrected']
            assert np.abs(change + 150 * (b1 - 1))[inside].max() < 3
            assert [r['params']['t1_b1_slope_ms_per_tenth'] for r in (off, on)] == [0, 15]
            assert '15 ms per 0.1 of B1' in log and 'slope' not in log0
            print(f"  15 ms per 0.1 of B1: {change[MIDDLE]:+.1f} ms in the middle, where B1 is {b1[MIDDLE]:.2f}, "
                  f"{change[inside].max():+.1f} ms further out")


def test_open_holes_in_the_mask():
    head = np.zeros((30, 28, 26))
    head[3:27, 3:25, 2:24] = 1
    head[12:17, 11:16, 8:] = 0                        # a channel, open to the outside
    m = pipeline.brain_mask(head)
    assert m[12:17, 11:16, 8:19].all() and not m[12:17, 11:16, 23:].any()
    # a head that goes on past the last slices, and one with no value around it
    head = np.pad(np.full((10, 10, 12), 100.0), ((3, 3), (3, 3), (0, 0)))
    for h in (head, np.where(head > 0, head, np.nan)):
        assert np.array_equal(pipeline.brain_mask(h), head > 0)


def test_time_between_pulses_and_counts():
    uni = nib.Nifti1Image(np.zeros((8, 8, 176)), np.eye(4))

    def params(excitation=None, given=None, sidecar={}, **options):
        meta = dicom_io._meta_from_json(dict(RepetitionTime=4.3, RepetitionTimeExcitation=excitation,
                                             ImageOrientationPatientDICOM=[1, 0, 0, 0, 1, 0], **sidecar))
        p = dicom_io.build_mp2rage_params(dict(uni=dict(asc={}, meta=meta)), uni, given, 0.96,
                                          tis=(0.84, 2.37), fa=(5, 6), **options)
        return p['TRFLASH'], p['TRFLASH_from'], p['NZslices'], p['NZslices_from']

    assert params(0.0067, 0.006) == (0.006, '--trflash', (88, 88), 'assumed')
    assert params(0.0067, nz=(60, 120)) == (0.0067, 'sidecar', (60, 120), '--mp2rage-nz')
    # dcm2niix's PartialFourier is the phase direction's, so it says nothing of the slices
    for sidecar, counts in ((dict(PartialFourier=0.75), (88, 88, 'assumed')),
                            (dict(PartialFourier=0.75, PartialFourierDirection='PHASE'), (88, 88, 'assumed')),
                            (dict(PartialFourier=0.75, PartialFourierDirection='SLICE_SELECT'), (44, 88, 'header')),
                            (dict(SlicePartialFourier=0.75, ParallelReductionFactorOutOfPlane=2), (22, 44, 'header')),
                            (dict(NumberShots=[40, 80]), (40, 80, 'header'))):
        p = params(sidecar=sidecar)
        assert (*p[2], p[3]) == counts, (sidecar, p)
    for wrong in (None, 0.0005, 4.3):                 # none, next to nothing, the outer TR
        assert params(wrong)[:2] == (0.007, 'assumed')
    log = run(field(0.98))[1]
    assert '7.0 ms is assumed' in log and '5.0 ms between pulses (--sa2rage-trflash)' in log
    log = run(field(0.98), uni_json=dict(RepetitionTimeExcitation=0.0068), sa2rage_trflash_ms=4.9, b1_scale=1,
              sa2rage_tr=2.4, sa2rage_td1=0.15, sa2rage_td2=1.5, sa2rage_fa=(6, 6))[1]
    assert 'WARNING' not in log and '6.80ms (sidecar)' in log and '4.90ms' in log
    try:
        run(field(0.98), mp2rage_nz=(96, 160))
        raise AssertionError('pulses that do not fit went through')
    except ValueError as e:
        assert '--mp2rage-nz' in str(e)


def test_sa2rage_settings():
    def settings(asc, *metas):
        recs = [dict(asc=asc, meta=dicom_io._meta_from_json(dict(FlipAngle=6, **m))) for m in metas]
        p = dicom_io.build_sa2rage_params(recs, nib.Nifti1Image(np.zeros((8, 8, 48)), np.eye(4)), nz=(24, 24))
        return p['TR'], p['TIs'], p['FlipDegrees'], p['TRFLASH'], len(p['assumed'])

    asc = {'alTR[0]': 2400000, 'alTI[0]': 106000, 'alTI[1]': 1800000,
           'adFlipAngleDegree[0]': 6, 'adFlipAngleDegree[1]': 10}
    assert settings(asc, {}) == (2.4, (0.106, 1.8), (6, 10), 0.005, 1)
    # one file for each delay, one sidecar with the delay in ms
    pair = [dict(InversionTime=106, RepetitionTime=2.4), dict(InversionTime=1.8, RepetitionTime=2.4)]
    assert settings({}, *pair) == (2.4, (0.106, 1.8), (6, 6), 0.005, 1)
    # RepetitionTime can hold the second delay, or the time between pulses
    assert settings({}, dict(InversionTime=0.15, RepetitionTime=1.5)) == (2.4, (0.15, 1.5), (6, 6), 0.005, 4)
    assert settings({}, dict(RepetitionTime=0.0049)) == (2.4, (0.15, 1.5), (6, 6), 0.0049, 4)


def test_how_the_scans_are_stored():
    """The same T1 from a UNI stored as -0.5 to 0.5, 0 to 1 or -4096 to 4094, a SA2RAGE pair the other
    way around or in two files, INV2 without INV1, and scans given twice."""
    b1 = field(0.98)
    before = set(os.listdir(tempfile.gettempdir()))
    want = run(b1)[0]['t1_corrected']

    def small_uni(f):
        f['uni'] = (np.where(HEAD, f['uni'][0] / 4095 - 0.5, -0.5), f['uni'][1])

    def uni_0_to_1(f):
        f['uni'] = (f['uni'][0] / 4095, f['uni'][1])

    def uni_signed(f):
        f['uni'] = (2 * f['uni'][0] - 4096, f['uni'][1])

    def one_odd_voxel(f):                             # it has a B1 only in the wrong order
        pair = f['sa'][0].copy()
        pair[3, 16, 13, 0] = 7 * pair[3, 16, 13, 1]
        f['sa'] = (pair, f['sa'][1])

    def swapped(f):
        f['sa'] = (f['sa'][0][..., ::-1], f['sa'][1])

    def two_files(f):
        pair, sidecar = f.pop('sa')
        f['s2'] = (pair[..., 1], dict(sidecar, InversionTime=1.5))
        f['s1'] = (pair[..., 0], dict(sidecar, InversionTime=0.15))

    def no_inv1(f):
        del f['inv1']

    def twice(f):
        f['uni_again'] = (0 * f['uni'][0], f['uni'][1])

    for change in (small_uni, uni_0_to_1, uni_signed, one_odd_voxel, swapped, two_files, no_inv1, twice):
        res, log, _ = run(b1, change=change, mp2rage_tis=(0.84, 2.37), mp2rage_fa=(5, 6))
        far = X[..., 0] > -20 if change is one_odd_voxel else HEAD
        assert np.abs(res['t1_corrected'] - want)[far].max() < 0.5, change.__name__
        inputs = res['params']['inputs']
        if change is no_inv1:
            assert inputs['inv2'].endswith('inv2.nii.gz') and 'inv1' not in inputs
        if change is twice:
            assert inputs['uni'].endswith('/uni.nii.gz') and 'uni_again.nii.gz is not used' in log
    left = set(os.listdir(tempfile.gettempdir())) - before
    assert not [n for n in left if n.startswith('mp2rage_')]


def test_edge_of_the_b1_map():
    b1 = field(1.1)
    with tempfile.TemporaryDirectory() as d:
        nib.save(nib.Nifti1Image((b1 * HEAD).astype(np.float32), np.diag([4.0, 4, 4, 1])), d + '/b1.nii.gz')
        res = run(b1, b1_map=d + '/b1.nii.gz', b1_map_type='relative')[0]
    error = np.abs(res['b1'] - b1)[HEAD].max(), np.abs(res['t1_corrected'] - 1500)[HEAD].max()
    print('  worst in the head: B1 off by %.3f, T1 by %.0f ms' % error)
    assert error[0] < 0.05 and error[1] < 40

    # a B1 source over the lower half only: no T1 above it, or the uncorrected T1 if asked
    top = HEAD & (np.arange(SHAPE[2]) > 17)
    half = lambda f: f.update(sa=(f['sa'][0][:, :, :15], f['sa'][1]))
    res, log, _ = run(b1, change=half)
    assert (res['t1_corrected'][top] == 0).all() and "outside the SA2RAGE's field of view" in log
    res = run(b1, change=half, fallback_uncorrected=True)[0]
    assert (res['t1_corrected'][top] > 1000).all()


def test_short_t1():
    # the table starts at a T1 of 0.5 s. A UNI brighter than that is "no answer", 4 s
    i1, i2 = [model.mprage_signal(MP['TR'], MP['TIs'], MP['NZslices'], MP['TRFLASH'], MP['FlipDegrees'],
                                  np.array([0.45, 0.48, 0.52, 0.6]))[i] for i in (0, 1)]
    uni = 4095 * (i1 * i2 / (i1 ** 2 + i2 ** 2) + 0.5)
    t1 = model.t1b1_correct_with_b1map(np.append(uni, 0), np.ones(5), MP)['T1'][:4]
    print('  T1 of 450, 480, 520 and 600 ms:', t1.round())
    assert all(t == 4000 or abs(t - true) < 25 for t, true in zip(t1, (450, 480, 520, 600))) and t1[3] < 700


def test_voltage():
    """B1 holds at the transmitter voltage of its own scan."""
    b1 = field(0.98)
    for volts in (250, 187):
        pair = signals(SA, b1 * volts / 220, 1.5, lambda b: -np.cos(b * np.pi / 2))

        def change(files):
            files['sa'][1].update(TxRefAmp=volts)
            files['sa'][0][:] = np.stack([np.abs(8000 * HEAD * s) for s in pair], -1)
        (new, log, _), (as_scanned, _, _) = (run(b1, uni_json=dict(TxRefAmp=220), change=change, **options)
                                             for options in ({}, dict(b1_scale=1)))
        off = [np.nanmedian(np.abs(r['t1_corrected'] - 1500)[HEAD]) for r in (new, as_scanned)]
        print(f"  B1 scan at {volts} V, MP2RAGE at 220 V: T1 off by {off[1]:.0f} ms as scanned, {off[0]:.0f} ms now")
        assert off[0] < 6 and off[1] > 40 and f'multiplied by {220 / volts:.3f}' in log
        assert np.nanmax(np.abs(new['b1'] - b1)[HEAD]) < 0.04
        assert new['params']['b1_voltage_factor'] == 220 / volts and as_scanned['params']['b1_voltage_factor'] == 1

        with tempfile.TemporaryDirectory() as d:        # the same from a B1 map
            nib.save(nib.Nifti1Image((100 * b1 * volts / 220 * HEAD).astype(np.float32), np.diag([4.0, 4, 4, 1])), d + '/b1.nii.gz')
            with open(d + '/b1.json', 'w') as f:
                json.dump(dict(TxRefAmp=volts), f)
            res = run(b1, uni_json=dict(TxRefAmp=220), b1_map=d + '/b1.nii.gz', b1_map_type='percent')[0]
        assert np.nanmedian(np.abs(res['t1_corrected'] - 1500)[HEAD]) < 6
        assert abs(np.nanmedian((res['b1'] / b1)[HEAD]) - 1) < 0.01
    assert 'headers do not give the reference voltage' in run(b1)[1]


def test_sa2rage_or_b1_map():
    def kind(desc, protocol, itype, seq, volumes=1):
        meta = dicom_io._meta_from_json(dict(SeriesDescription=desc, ProtocolName=protocol, SequenceName=seq,
                                             ImageType=itype.split('/'), ScanningSequence='GR_IR'))
        return dicom_io.classify(meta, lambda: volumes)

    m = 'ORIGINAL/PRIMARY/M/ND'
    # the two images: one series, two series, and with only the protocol naming them
    assert kind('sa2rage_UQ', '', m, 'fl3d1', 2) == 'sa2rage'
    assert kind('sa2rage_b1map', '', m, 'fl3d1', 2) == 'sa2rage'
    assert kind('SA2RAGE_3D_B1map_INV1', 'SA2RAGE_3D_B1map', m, '*tfl3d1_16ns') == 'sa2rage'
    assert kind('InvContrast2', 'SA2RAGE_3D_B1map', m, '*tfl3d1_16ns') == 'sa2rage'
    # the scanner's own map from them
    assert kind('SA2RAGE_3D_B1map_UNI_Images', '', 'DERIVED/PRIMARY/M/ND/UNI', '*tfl3d1_16ns') == 'b1_other'
    for desc in ('B1_map', 'B1_MAP', 'B1map', 'SA2RAGE_B1_map', 'sa2rage_b1map'):
        assert kind(desc, 'sa2rage_UQ', m, 'fl3d1') == kind(desc, '', m, 'fl3d1') == 'b1_other'
    # a tfl scan's flip-angle map and its anatomical image
    for desc, seq in (('b1map_tra', 'tfl2d1_16'), ('B1-Map-Siemens', ''), ('renamed', '*tfl2d1_16')):
        assert kind(desc, '', 'ORIGINAL/PRIMARY/FLIP ANGLE MAP/ND', seq) == 'tfl_famap'
        assert kind(desc, '', m, seq) == 'b1_other'
    assert kind('mp2rage_UNI_Images', '', 'DERIVED/PRIMARY/M/ND/UNI', '*tfl3d1_16ns') == 'uni'
    assert kind('mp2rage_INV1', '', m, '*tfl3d1_16ns') == 'mp2rage_inv'

    # a tfl map's values are degrees x 10, and its own header has the nominal angle
    b1 = field(1.1)
    with tempfile.TemporaryDirectory() as d:
        nib.save(nib.Nifti1Image((900 * b1 * HEAD).astype(np.float32), np.diag([4.0, 4, 4, 1])), d + '/b1.nii.gz')
        for header, given, angle, note in ((90, None, 90, 'header'), (10, None, 80, 'assumed'), (90, 70, 70, 'given')):
            with open(d + '/b1.json', 'w') as f:
                json.dump(dict(FlipAngle=header), f)
            res, log, _ = run(b1, b1_map=d + '/b1.nii.gz', b1_ref_angle=given)
            assert f'ref={angle}deg ({note})' in log and ('so 80 degrees is assumed' in log) == (note == 'assumed')
            assert abs(np.nanmedian(res['b1'][HEAD]) / np.median(b1[HEAD]) - 90 / angle) < 0.01


def test_review_regressions():
    """Uniform-field sign negative control, empty/signed symmetry, missing S1 weight,
    split-grid mismatch, timing edge cases, non-finite slopes, and signed UNI outlier."""
    B, I = model.sa2rage_lookuptable(SA['TR'], SA['TIs'], SA['FlipDegrees'], SA['NZslices'], SA['TRFLASH'])
    o = np.argsort(I[:np.argmin(I) + 1])
    Iv_s, B1v_s = I[o], B[o]

    # Uniform field in 18^3 sphere: 0 sign reversals.
    g = np.stack(np.meshgrid(*(np.arange(18) - 8.5 for _ in range(3)), indexing='ij'), -1)
    sphere = (g ** 2).sum(-1) <= 49.0
    s1 = np.where(sphere, 15.0, 0.0)
    s2 = np.where(sphere, 100.0, 0.0)
    assert not pipeline.restore_sign(s1, s2, np.full(3, 4.0), Iv_s, B1v_s)[1].any()

    # Empty volume rejected; signed pair (-10, 100) and (100, -10) identical; NaN S1 slice unbiased.
    b1 = field(0.98)
    for pair_fn in (
        lambda f: f.update(sa=(np.stack([np.zeros(SHAPE), 100 * HEAD], -1), f['sa'][1])),
        lambda f: f.update(sa=(np.stack([np.full(SHAPE, np.nan), 100 * HEAD], -1), f['sa'][1])),
    ):
        try:
            run(b1, change=pair_fn)
            raise AssertionError('empty SA2RAGE volume was accepted')
        except SystemExit:
            pass
    ab = run(b1, change=lambda f: f.update(sa=(np.stack([-10 * np.ones(SHAPE), 100 * np.ones(SHAPE)], -1), f['sa'][1])))[0]
    ba = run(b1, change=lambda f: f.update(sa=(np.stack([100 * np.ones(SHAPE), -10 * np.ones(SHAPE)], -1), f['sa'][1])))[0]
    assert np.allclose(ab['b1'][HEAD], ba['b1'][HEAD], atol=1e-9)

    def missing_s1_plane(f):
        s1_nan = -10 * np.ones(SHAPE)
        s1_nan[14, :, :] = np.nan
        f['sa'] = (np.stack([s1_nan, 100 * np.ones(SHAPE)], -1), f['sa'][1])

    with_nan = run(b1, change=missing_s1_plane)[0]
    assert abs(with_nan['b1'][13, 16, 13] - ab['b1'][13, 16, 13]) < 1e-6

    # Split SA2RAGE files with shifted affine must be rejected.
    def shifted_split(f):
        pair, sidecar = f.pop('sa')
        f['s1'] = (pair[..., 0], dict(sidecar, InversionTime=0.15), np.diag([4.0, 4, 4, 1]))
        shifted = np.diag([4.0, 4, 4, 1])
        shifted[0, 3] = 20.0
        f['s2'] = (pair[..., 1], dict(sidecar, InversionTime=1.5), shifted)

    try:
        run(b1, change=shifted_split)
        raise AssertionError('misregistered split SA2RAGE was accepted')
    except SystemExit as e:
        assert 'voxel grid' in str(e)

    # Timing validation rejects negative pulse counts / zero delays / non-finite slopes, accepts exact outer TR fit.
    assert not model._timing_valid(4.3, (0.84, 2.37), (-10, 128), 0.007)
    assert not model._timing_valid(4.3, (0.0, 2.37), (64, 128), 0.007)
    recs = [dict(asc={'sKSpace.lImagesPerSlab': 48}, meta=dicom_io._meta_from_json(dict(FlipAngle=6, RepetitionTime=1.62)))]
    sa_fit = dicom_io.build_sa2rage_params(recs, nib.Nifti1Image(np.zeros((8, 8, 48)), np.eye(4)), td1=0.15, td2=1.5, nz=(24, 24), trflash_s=0.005)
    assert sa_fit['TR'] == 1.62
    assert not dicom_io._pulse_counts(recs[0], nib.Nifti1Image(np.zeros((8, 8, 48)), np.eye(4)))[1]
    sa_zero = dicom_io.build_sa2rage_params(recs, nib.Nifti1Image(np.zeros((8, 8, 48)), np.eye(4)), td1=0.0)
    assert sa_zero['TIs'][0] == 0.0
    for bad in (dict(t1_b1_slope=float('nan')), dict(b1_scale=float('nan')), dict(b1_scale=float('inf'))):
        try:
            run(b1, **bad)
            raise AssertionError(f'{bad} was accepted')
        except SystemExit:
            pass

    # Single negative outlier on 0..4095 UNI must not trigger -4096..4094 rescaling.
    from mp2rage_t1 import denoise as dn
    conventional = np.linspace(500.0, 3500.0, 1000).reshape(10, 10, 10)
    conventional[0, 0, 0] = -3000.0
    assert not dn.is_signed_dicom_uni(conventional)
    normed = dn.normalize_uni_for_t1(conventional)
    assert abs(normed[5, 5, 5] - conventional[5, 5, 5]) < 1e-6

    # Disjoint SA2RAGE volumes must be rejected; equal-score asymmetric flip angles must be order-independent.
    left = np.zeros(SHAPE)
    right = np.zeros(SHAPE)
    left[:15] = 100.0
    right[15:] = 100.0
    try:
        run(b1, change=lambda f: f.update(sa=(np.stack([left, right], -1), f['sa'][1])))
        raise AssertionError('disjoint SA2RAGE volumes were accepted')
    except SystemExit:
        pass
    o1 = run(b1, sa2rage_fa=(12.0, 6.0), change=lambda f: f.update(sa=(np.stack([130 * np.ones(SHAPE), 100 * np.ones(SHAPE)], -1), f['sa'][1])))[0]
    o2 = run(b1, sa2rage_fa=(12.0, 6.0), change=lambda f: f.update(sa=(np.stack([100 * np.ones(SHAPE), 130 * np.ones(SHAPE)], -1), f['sa'][1])))[0]
    assert np.allclose(o1['b1'][HEAD], o2['b1'][HEAD], atol=1e-9)
    comp_a = np.where(np.arange(SHAPE[0])[:, None, None] < SHAPE[0] // 2, 130.0, 100.0)
    comp_b = np.where(np.arange(SHAPE[0])[:, None, None] < SHAPE[0] // 2, 100.0, 130.0)
    try:
        run(b1, sa2rage_fa=(12.0, 6.0), change=lambda f: f.update(sa=(np.stack([comp_a, comp_b], -1), f['sa'][1])))
        raise AssertionError('complementary ambiguous SA2RAGE orientation was accepted')
    except SystemExit:
        pass

    # One infinite voxel in signed UNI without INV2 must not wipe out the UNI-derived mask.
    def inf_no_inv2(f):
        del f['inv2']
        u = np.where(HEAD, 2 * f['uni'][0] - 4096, -4096.0)
        u[0, 0, 0] = np.inf
        f['uni'] = (u, f['uni'][1])

    res_no_inv2 = run(b1, change=inf_no_inv2, mp2rage_tis=(0.84, 2.37), mp2rage_fa=(5, 6))[0]
    assert res_no_inv2['mask'].sum() > 100


if __name__ == '__main__':
    for name, test in list(globals().items()):
        if name.startswith('test_') and (len(sys.argv) < 2 or name in sys.argv[1:]):
            test()
            print('ok', name)
