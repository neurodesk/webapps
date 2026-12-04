#!/usr/bin/env python3
"""Remove the face from a head CT (NIfTI, Hounsfield units), leaving the skull and everything inside it.

From the front, in every column of every slice at or below the brow, the soft tissue in front of the first bone is set
to air, to a depth of at most --depth mm (the eyes have no bone in front of them). Nothing behind bone is touched.
Slices above the brow are left as they are, so the scalp stays.

  python3 deface_ct.py in.nii.gz out.nii.gz [--top SLICE] [--depth 25] [--report report.json]
  python3 deface_ct.py --self-test

The ears and the skin of the forehead stay. Look at the result before sharing it: the brow is found from the
thickness of tissue in front of the bone, which a bandage, a mask or an unusual head position can mislead.

Needs numpy only. Expects the volume's second axis to run from the back of the head to the front and its third from
the feet to the head (checked from the header), as dcm2niix writes axial CT.
"""
import argparse
import gzip
import json
import struct
import sys

import numpy as np

AIR, SKIN, BONE = -1024, -300, 250


def read(path):
    raw = gzip.open(path, "rb").read() if str(path).endswith(".gz") else open(path, "rb").read()
    if struct.unpack("<i", raw[:4])[0] != 348 or struct.unpack("<h", raw[70:72])[0] != 4:
        raise SystemExit(f"{path}: expected a little-endian int16 NIfTI-1 file")
    dims = struct.unpack("<8h", raw[40:56])[1:4]
    offset = int(struct.unpack("<f", raw[108:112])[0])
    slope, intercept = struct.unpack("<2f", raw[112:120])
    if slope not in (0.0, 1.0) or intercept != 0.0:
        raise SystemExit(f"{path}: scaled values are not handled")
    affine = np.array([struct.unpack("<4f", raw[280 + 16 * r: 296 + 16 * r]) for r in range(3)], np.float64)
    data = np.frombuffer(raw, "<i2", dims[0] * dims[1] * dims[2], offset).reshape(dims, order="F").copy()
    return raw[:offset], data, affine


def largest_piece(mask):
    """The largest connected piece of a mask (faces of voxels touching), by repeated flooding from the biggest slice."""
    from collections import deque
    seen = np.zeros(mask.shape, bool)
    best, best_size = None, 0
    remaining = int(mask.sum())
    for start in map(tuple, np.argwhere(mask)[:: max(1, mask.sum() // 2000)]):
        if seen[start]:
            continue
        piece = np.zeros(mask.shape, bool)
        piece[start] = seen[start] = True
        queue, size = deque([start]), 0
        while queue:
            x, y, z = queue.popleft()
            size += 1
            for dx, dy, dz in ((1, 0, 0), (-1, 0, 0), (0, 1, 0), (0, -1, 0), (0, 0, 1), (0, 0, -1)):
                p = (x + dx, y + dy, z + dz)
                if 0 <= p[0] < mask.shape[0] and 0 <= p[1] < mask.shape[1] and 0 <= p[2] < mask.shape[2] and mask[p] and not seen[p]:
                    seen[p] = piece[p] = True
                    queue.append(p)
        if size > best_size:
            best, best_size = piece, size
        if best_size > remaining / 2:
            break
    return best if best is not None else np.zeros(mask.shape, bool)


def front_profile(data, voxel):
    """Per column (x, slice): index of the first head voxel and of the first bone voxel met from the front, -1 if none."""
    head = largest_piece(data > SKIN)
    ny = data.shape[1]
    from_front = np.arange(ny)[None, :, None]
    skin = np.where(head.any(1), ny - 1 - np.argmax(head[:, ::-1, :], 1), -1)
    bone_mask = head & (data > BONE)
    bone = np.where(bone_mask.any(1), ny - 1 - np.argmax(bone_mask[:, ::-1, :], 1), -1)
    return head, skin, bone


def brow_slice(skin, bone, voxel):
    """The highest slice that still shows face: above it, the middle of the forehead has bone right under the skin.

    Also returns, per slice, how much tissue lies in front of the first bone (mm; 80th percentile of the middle 60 mm)."""
    nx, nz = skin.shape
    present = skin >= 0
    if not present.any():
        return -1, np.full(nz, np.nan), nx // 2
    centre = int(round(np.average(np.arange(nx), weights=present.sum(1))))
    half = int(round(30 / voxel[0]))
    depth = np.where((skin >= 0) & (bone >= 0), (skin - bone) * voxel[1], np.where(skin >= 0, 999.0, np.nan))
    middle = depth[centre - half: centre + half + 1]
    thick = np.array([np.nanpercentile(middle[:, z], 80) if np.isfinite(middle[:, z]).sum() > half else np.nan for z in range(nz)])
    # Start where the face is deepest (eyes, nose) in the lower two thirds, and climb to the first two slices in a
    # row with bone right under the skin: the forehead. The top of the head, where slices graze the skull, is not asked.
    lower = thick[: max(1, nz * 2 // 3)]
    if not np.isfinite(lower).any() or np.nanmax(lower) <= 14:
        return -1, thick, centre
    z = int(np.nanargmax(lower))
    while z + 2 < nz and not (thick[z + 1] <= 14 and thick[z + 2] <= 14):
        z += 1
    return z, thick, centre


class NoBrowFound(ValueError):
    """The brow search found no face; nothing is written without an explicit --top."""


def clean_header(header, note=b"face removed"):
    """Return a clean 352-byte NIfTI-1 header preserving geometry and scaling while stripping free-text fields and extensions."""
    out = bytearray(header[:348])
    if len(out) < 348:
        raise ValueError("Expected at least 348 bytes of NIfTI-1 header.")
    out.extend(bytes(4))                               # zero 4-byte extender, dropping any header extensions
    struct.pack_into("<f", out, 108, 352.0)            # vox_offset = 352
    for start, end in ((4, 14), (14, 32), (148, 228), (228, 252), (328, 344)):
        out[start:end] = bytes(end - start)
    out[148:148 + len(note)] = note[:80]
    return bytes(out)


def check_orientation(affine):
    """Require axis 1 predominantly +Anterior and axis 2 predominantly +Superior."""
    ap, si = affine[:, 1], affine[:, 2]
    if ap[1] <= 0 or abs(ap[1]) < max(abs(ap[0]), abs(ap[2])):
        raise ValueError("The volume is not stored back-to-front, feet-to-head: reorient it first.")
    if si[2] <= 0 or abs(si[2]) < max(abs(si[0]), abs(si[1])):
        raise ValueError("The volume is not stored back-to-front, feet-to-head: reorient it first.")


def deface(data, voxel, top, depth_mm):
    if top is not None and (top < 0 or top >= data.shape[2]):
        raise ValueError(f"--top must be between 0 and {data.shape[2] - 1} (got {top}).")
    if not np.isfinite(depth_mm) or depth_mm <= 0:
        raise ValueError(f"--depth must be a positive finite number in mm (got {depth_mm}).")
    head, skin, bone = front_profile(data, voxel)
    found, thick, centre = brow_slice(skin, bone, voxel)
    if top is None and found < 0:
        # Defacing nothing and calling it done would be worse than stopping.
        raise NoBrowFound("No face was found (no slice with tissue in front of the bone in the middle of the forehead). "
                          "Nothing was written. Look at the scan and give the highest slice to deface with --top.")
    top = found + 1 if top is None else top          # one slice of margin: the brow itself
    top = min(top, data.shape[2] - 1)
    ny = data.shape[1]
    reach = int(round(depth_mm / voxel[1]))
    stop = np.maximum(bone, skin - reach)             # the last voxel kept, per column
    rows = np.arange(ny)[None, :, None]
    erase = (rows > stop[:, None, :]) & (rows <= skin[:, None, :]) & (skin[:, None, :] >= 0)
    erase[:, :, top + 1:] = False
    # Whatever lies in front of the head in those slices (tubes, a mask, the head rest) goes too.
    erase |= (rows > skin[:, None, :]) & (data > SKIN) & (np.arange(data.shape[2])[None, None, :] <= top)
    if not erase.any():
        raise NoBrowFound("No facial voxels were removed; refusing to write an unchanged scan labelled 'face removed'.")
    out = data.copy()
    out[erase] = AIR
    return out, erase, {"browSliceFound": found, "topSliceDefaced": top, "depthMm": depth_mm, "centreColumn": centre,
                        "tissueInFrontOfBoneMm": [None if not np.isfinite(v) else round(float(v), 1) for v in thick],
                        "voxelsSetToAir": int(erase.sum()), "mlSetToAir": round(float(erase.sum() * np.prod(voxel) / 1000), 1)}


def self_test():
    """A made-up head: skull shell with brain inside, skin all round, two eyes without bone in front, a nose."""
    voxel = np.array([1.0, 1.0, 5.0])
    nx, ny, nz = 200, 240, 30
    x, y, z = np.meshgrid(np.arange(nx) - 100.0, np.arange(ny) - 110.0, (np.arange(nz) - 12.0) * 5, indexing="ij")
    radius = np.sqrt((x / 75) ** 2 + (y / 95) ** 2 + (z / 85) ** 2)
    data = np.full((nx, ny, nz), AIR, np.int16)
    data[radius < 1.0] = 40                                     # skin and scalp
    data[radius < 0.93] = 900                                   # skull
    data[radius < 0.85] = 30                                    # brain
    face = z < -10
    for side in (-32, 32):                                      # orbits: soft tissue with no bone in front, bone behind
        orbit = (np.sqrt((x - side) ** 2 + (z + 30) ** 2) < 18) & (y > 40) & (radius < 1.0)
        data[orbit & (radius >= 0.80)] = 900
        data[orbit & (radius >= 0.86)] = 20
    nose = (np.abs(x) < 14) & (z < -25) & (z > -47) & (y > 60) & (y < 108 + z * 0.2) & (data == AIR)
    data[nose] = 40
    brain = radius < 0.80
    out, erase, report = deface(data, voxel, None, 25.0)
    top = report["topSliceDefaced"]
    brow = int(np.flatnonzero(z[0, 0] < -10).max())
    assert brow <= top <= brow + 2, (top, brow)
    assert not erase[brain].any(), "brain was removed"
    assert not erase[data > BONE].any(), "bone was removed"
    assert np.array_equal(out[:, :, top + 1:], data[:, :, top + 1:]), "slices above the brow were changed"
    assert (out[nose] == AIR).all(), "the nose is still there"
    front = lambda v: np.where((v > SKIN).any(1), v.shape[1] - 1 - np.argmax((v > SKIN)[:, ::-1, :], 1), -1)
    middle = (slice(60, 141), slice(2, top - 1))
    moved = (front(data)[middle] - front(out)[middle])
    assert np.median(moved) >= 5 and (moved >= 0).all(), "the surface of the face did not move back"
    assert report["mlSetToAir"] > 50
    # A head whose face the search cannot find (here: none at all) is refused, unless the slice is given.
    bald = np.full((nx, ny, nz), AIR, np.int16)
    bald[radius < 1.0] = 40
    bald[radius < 0.97] = 900
    bald[radius < 0.85] = 30
    try:
        deface(bald, voxel, None, 25.0)
    except NoBrowFound:
        pass
    else:
        raise AssertionError("a failed brow search must not produce a defaced volume")
    assert deface(bald, voxel, 8, 25.0)[2]["topSliceDefaced"] == 8, "an explicit --top still works"
    for bad_top in (-1, nz):
        try:
            deface(bald, voxel, bad_top, 25.0)
        except ValueError:
            pass
        else:
            raise AssertionError(f"out-of-range --top={bad_top} must be rejected")
    for bad_depth in (0.0, -5.0, float("nan"), float("inf")):
        try:
            deface(bald, voxel, 8, bad_depth)
        except ValueError:
            pass
        else:
            raise AssertionError(f"non-positive/non-finite --depth={bad_depth} must be rejected")
    # All-air volume with explicit --top removes zero voxels and must be refused.
    empty = np.full((nx, ny, nz), AIR, np.int16)
    try:
        deface(empty, voxel, 8, 25.0)
    except NoBrowFound:
        pass
    else:
        raise AssertionError("zero-voxel erasure must not be labelled 'face removed'")
    # 80-degree pitch rotates axis 1 mostly superior and must fail orientation validation.
    theta = np.deg2rad(80.0)
    pitched = np.array([[1.0, 0.0, 0.0, 0.0],
                        [0.0, np.cos(theta), -np.sin(theta), 0.0],
                        [0.0, np.sin(theta), np.cos(theta), 0.0]], np.float64)
    try:
        check_orientation(pitched)
    except ValueError:
        pass
    else:
        raise AssertionError("an 80-degree pitched affine must fail orientation validation")
    check_orientation(np.array([[1.0, 0.0, 0.0, 0.0],
                                [0.0, 1.0, 0.0, 0.0],
                                [0.0, 0.0, 5.0, 0.0]], np.float64))
    # Output header drops free-text fields and extensions while keeping geometry and scaling.
    dirty = bytearray(400)
    struct.pack_into("<i", dirty, 0, 348)
    struct.pack_into("<f", dirty, 108, 400.0)
    dirty[14:21] = b"PATIENT"
    dirty[228:234] = b"SECRET"
    dirty[328:334] = b"INTENT"
    dirty[348:400] = b"X" * 52
    cleaned = clean_header(bytes(dirty))
    assert len(cleaned) == 352 and struct.unpack("<f", cleaned[108:112])[0] == 352.0
    assert cleaned[14:32] == bytes(18) and cleaned[228:252] == bytes(24) and cleaned[328:344] == bytes(16)
    assert cleaned[348:352] == bytes(4) and cleaned[148:160] == b"face removed"
    print("deface_ct self-test OK")


def main():
    if "--self-test" in sys.argv:
        return self_test()
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("input")
    parser.add_argument("output")
    parser.add_argument("--top", type=int, help="highest slice (from 0) to deface; default: one above the highest slice that shows face")
    parser.add_argument("--depth", type=float, default=25.0, help="how far behind the skin tissue is removed where no bone is met (mm)")
    parser.add_argument("--report")
    args = parser.parse_args()
    header, data, affine = read(args.input)
    voxel = np.sqrt((affine[:, :3] ** 2).sum(0))
    try:
        check_orientation(affine)
        out, erase, report = deface(data, voxel, args.top, args.depth)
    except ValueError as error:
        raise SystemExit(str(error))
    out_header = clean_header(header)
    with gzip.open(args.output, "wb", compresslevel=9) as handle:
        handle.write(out_header + out.astype("<i2").tobytes(order="F"))
    print(json.dumps({k: v for k, v in report.items() if k != "tissueInFrontOfBoneMm"}))
    if args.report:
        open(args.report, "w").write(json.dumps(report, indent=1) + "\n")


if __name__ == "__main__":
    main()
