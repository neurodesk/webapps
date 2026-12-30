"""Command-line interface for the Easy-MP2RAGE-T1-Map pipeline."""
from __future__ import annotations
import argparse
import sys

from .pipeline import run


def build_parser():
    p = argparse.ArgumentParser(
        prog='easy-mp2rage-t1map',
        description="B1-corrected T1 mapping from MP2RAGE, at 3T and 7T. The B1 "
                    "source is either a SA2RAGE scan or a generic Siemens B1 map "
                    "(--b1-map, e.g. a tfl B1 map at 3T). Point at the DICOM folders "
                    "or dcm2niix NIfTIs in any order; series roles (INV1/INV2/UNI/"
                    "SA2RAGE/tfl-B1) and sequence timing are inferred from the headers.",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter)

    p.add_argument('-i', '--inputs', nargs='+', required=True, metavar='INPUT',
                   help="DICOM series folders OR dcm2niix NIfTI files (.nii/.nii.gz "
                        "with their .json sidecars), in any order. Must include the "
                        "MP2RAGE UNI plus a B1 source (SA2RAGE, or a tfl FLIP-ANGLE "
                        "MAP, or supply one via --b1-map). INV1/INV2 are used if "
                        "present. (NIfTI mode needs INV1+INV2 to read the two "
                        "inversion times/flip angles unless --mp2rage-tis/-fa given.)")
    p.add_argument('-o', '--output', required=True, metavar='DIR',
                   help="Output directory (t1map/ and b1map/ are written inside).")
    p.add_argument('-s', '--subject', default=None,
                   help="Subject label for file names (default: the DICOM PatientID, else "
                        "the UNI's file or folder name).")

    g = p.add_argument_group('MP2RAGE')
    g.add_argument('--trflash', type=float, default=None, metavar='MS',
                   help="MP2RAGE GRE readout TR (echo spacing) in ms. If not given: "
                        "RepetitionTimeExcitation from the UNI's .json sidecar, else 7.0 is "
                        "assumed, with a warning. Confirm from the protocol printout. "
                        "+/-1 ms ~ +/-40 ms T1.")
    g.add_argument('--inv-eff', type=float, default=0.96,
                   help="Adiabatic inversion efficiency (valid at 3T and 7T).")
    g.add_argument('--t1-b1-slope', type=float, default=0.0, metavar='MS',
                   help="Take a residual slope of T1 on B1 out of the B1-corrected T1: this "
                        "many ms off for each 0.1 of B1 above 1, added below 1. 0 is off. Not "
                        "a standard step: see the README.")
    g.add_argument('--b0', type=float, default=None, metavar='TESLA',
                   help="Field strength (default: auto-detect from header). Sets the "
                        "3T vs 7T default for the SA2RAGE average-T1.")
    g.add_argument('--mp2rage-tis', type=float, nargs=2, default=None, metavar=('TI1', 'TI2'),
                   help="MP2RAGE inversion times in s (NIfTI mode override; "
                        "default: read from INV1/INV2 headers).")
    g.add_argument('--mp2rage-fa', type=float, nargs=2, default=None, metavar=('A1', 'A2'),
                   help="MP2RAGE readout flip angles in deg (NIfTI mode override).")
    g.add_argument('--mp2rage-slices', type=int, default=None, metavar='N',
                   help="MP2RAGE slices-per-slab (override; default from header/geometry).")
    g.add_argument('--mp2rage-nz', type=int, nargs=2, default=None, metavar=('BEFORE', 'AFTER'),
                   help="MP2RAGE pulses before and after the k-space centre of each readout. "
                        "By default worked out from the slices and partial Fourier, which "
                        "is wrong for some versions of the sequence. A NIfTI's sidecar rarely "
                        "gives the slice partial Fourier; none is then assumed, with a warning.")

    gb = p.add_argument_group('B1 source (generic B1 map; alternative to SA2RAGE)')
    gb.add_argument('--b1-map', default=None, metavar='PATH',
                    help="Use this Siemens B1 map (DICOM folder or NIfTI, no sidecar "
                         "needed) as the B1 source instead of SA2RAGE. For 3T MP2RAGE "
                         "acquired without a SA2RAGE scan. If omitted and no SA2RAGE is "
                         "present, a tfl FLIP-ANGLE MAP passed in -i is used automatically.")
    gb.add_argument('--b1-map-type', choices=['tfl', 'percent', 'relative'], default='tfl',
                    help="How the B1 map encodes B1. tfl: Siemens tfl FLIP-ANGLE MAP "
                         "(stored = achieved flip x10). percent: %% of nominal (100 = "
                         "nominal). relative: already relative (1.0 = nominal).")
    gb.add_argument('--b1-ref-angle', type=float, default=None, metavar='DEG',
                    help="Nominal prep flip angle for --b1-map-type tfl. If omitted, the "
                         "FlipAngle in the map's header or sidecar, or 80.")
    gb.add_argument('--b1-scale', type=float, default=None, metavar='FACTOR',
                    help="The MP2RAGE's reference voltage over the B1 scan's: B1 is multiplied "
                         "by it. If omitted, from TxRefAmp in their headers or sidecars, or 1.")
    gb.add_argument('--b1-extend-fov', action='store_true',
                    help="Fill brain voxels that fell outside the measured B1-map "
                         "FOV with a smooth degree-3 polynomial fit (clamped to "
                         "0.35..1.7) instead of leaving them uncorrected. B1-map "
                         "source only; ignored with SA2RAGE.")

    g2 = p.add_argument_group('SA2RAGE (defaults from header where possible)')
    g2.add_argument('--sa2rage-tr', type=float, default=None, metavar='S',
                    help="SA2RAGE outer TR in s (default: from the header, else 2.4 is "
                         "assumed, with a warning).")
    g2.add_argument('--sa2rage-td1', type=float, default=None, metavar='S',
                    help="SA2RAGE 1st delay in s (default: from the header, else 0.15 is "
                         "assumed, with a warning).")
    g2.add_argument('--sa2rage-td2', type=float, default=None, metavar='S',
                    help="SA2RAGE 2nd delay in s (default: from the header, else 1.5 is "
                         "assumed, with a warning).")
    g2.add_argument('--sa2rage-fa', type=float, nargs=2, default=None, metavar=('A1', 'A2'),
                    help="SA2RAGE two flip angles in deg (default: from the header, else the "
                         "first for both, with a warning).")
    g2.add_argument('--sa2rage-nz', type=int, nargs=2, default=None, metavar=('BEFORE', 'AFTER'),
                    help="SA2RAGE pulses before and after the k-space centre of each readout "
                         "(default: from the slices and partial Fourier).")
    g2.add_argument('--sa2rage-trflash', type=float, default=None, metavar='MS',
                    help="SA2RAGE GRE readout TR (echo spacing) in ms. If not given: from "
                         "the header, else 5.0 is assumed, with a warning.")
    g2.add_argument('--sa2rage-keep-sign', action='store_true',
                    help="Use the first SA2RAGE image as saved. By default it gets its sign "
                         "back in the middle of the brain, where B1 is above about 1.1 and "
                         "the scanner saved a magnitude.")
    g2.add_argument('--sa2rage-avgt1', type=float, default=None, metavar='S',
                    help="Average brain T1 assumed for the SA2RAGE B1 lookup "
                         "(default: 1.2 s at <=3T, 1.5 s at 7T).")

    g3 = p.add_argument_group('output')
    g3.add_argument('--denoise-uni', action='store_true',
                    help="Also write a background-denoised UNI (<sub>_UNI-DEN.nii.gz) "
                         "via the O'Brien robust combination. Needs INV1 and INV2.")
    g3.add_argument('--no-uncorrected', action='store_true',
                    help="Do not write the uncorrected T1 / corrected-UNI derivative files.")
    g3.add_argument('--fallback-uncorrected', action='store_true',
                    help="Where the B1 fit does not converge (mostly CSF/ventricles/"
                         "vessels), fill with the uncorrected T1 instead of leaving 0 "
                         "-> gap-free corrected map. Default: leave those voxels as 0.")
    g3.add_argument('--qc', action='store_true',
                    help="Write a QC montage PNG.")
    g3.add_argument('--work-dir', default=None,
                    help="Directory for intermediate NIfTI conversions "
                         "(default: system temp).")
    return p


def main(argv=None):
    args = build_parser().parse_args(argv)
    run(args.inputs, args.output,
        trflash_ms=args.trflash, inv_eff=args.inv_eff, t1_b1_slope=args.t1_b1_slope,
        sa2rage_tr=args.sa2rage_tr, sa2rage_td1=args.sa2rage_td1,
        sa2rage_td2=args.sa2rage_td2, sa2rage_fa=args.sa2rage_fa,
        sa2rage_nz=args.sa2rage_nz,
        sa2rage_avgt1=args.sa2rage_avgt1, sa2rage_trflash_ms=args.sa2rage_trflash,
        sa2rage_keep_sign=args.sa2rage_keep_sign, b0=args.b0,
        mp2rage_slices=args.mp2rage_slices, mp2rage_tis=args.mp2rage_tis,
        mp2rage_fa=args.mp2rage_fa, mp2rage_nz=args.mp2rage_nz,
        b1_map=args.b1_map, b1_map_type=args.b1_map_type,
        b1_ref_angle=args.b1_ref_angle, b1_scale=args.b1_scale,
        subject=args.subject, keep_uncorrected=not args.no_uncorrected,
        fallback_uncorrected=args.fallback_uncorrected,
        denoise_uni=args.denoise_uni, extend_fov=args.b1_extend_fov,
        qc=args.qc, work_dir=args.work_dir)
    return 0


if __name__ == '__main__':
    sys.exit(main())
