/**
 * Runtime patch for dicompare 0.12.0 Enhanced DICOM metadata extraction.
 *
 * Upstream dicompare 0.12.0 `_extract_shared_functional_groups` copies only
 * `MRReceiveCoilSequence` and `MRTransmitCoilSequence`, dropping every other
 * shared functional group (`MRTimingAndRelatedParametersSequence`,
 * `MRImagingModifierSequence`, `MREchoSequence`, `PixelMeasuresSequence`,
 * `MRFOVGeometrySequence`, etc.). This patch flattens all shared functional
 * groups the same way per-frame groups are flattened while letting per-frame
 * values win during key reduction.
 */
export const SHARED_FUNCTIONAL_GROUPS_PATCH = `
import dicompare.io.dicom as _dc_dicom
import pydicom as _pydicom
from pydicom.multival import MultiValue as _MultiValue

if not getattr(_dc_dicom, '_neurodesk_shared_fg_patched', False):
    _orig_extract_shared = _dc_dicom._extract_shared_functional_groups
    _COIL_SEQS = {'MRReceiveCoilSequence', 'MRTransmitCoilSequence'}

    def _convert_fg_dataset(ds_item):
        out = {}
        for sub_key in ds_item.dir():
            sub_val = ds_item.get(sub_key)
            if isinstance(sub_val, _pydicom.sequence.Sequence):
                if len(sub_val) == 1:
                    out[sub_key] = _convert_fg_dataset(sub_val[0])
                else:
                    out[sub_key] = [_convert_fg_dataset(entry) for entry in sub_val]
            elif isinstance(sub_val, (list, _MultiValue)):
                out[sub_key] = tuple(sub_val)
            else:
                out[sub_key] = sub_val
        return out

    def _extract_shared_functional_groups_full(shared_seq):
        result = _orig_extract_shared(shared_seq)
        for key in shared_seq.dir():
            if key in _COIL_SEQS:
                continue
            value = shared_seq.get(key)
            if isinstance(value, _pydicom.sequence.Sequence):
                if len(value) == 1:
                    result[key] = _convert_fg_dataset(value[0])
                else:
                    result[key] = [_convert_fg_dataset(item) for item in value]
            elif isinstance(value, (list, _MultiValue)):
                result[key] = tuple(value)
            else:
                result[key] = value
        return result

    def _process_enhanced_dicom_full(ds, skip_pixel_data=True):
        common = {}
        for element in ds:
            if element.keyword == "PerFrameFunctionalGroupsSequence":
                continue
            if element.keyword == "SharedFunctionalGroupsSequence":
                continue
            if element.tag == 0x7FE00010 and skip_pixel_data:
                continue
            value = _dc_dicom._process_dicom_element(
                element, recurses=0, skip_pixel_data=skip_pixel_data
            )
            if value is not None:
                key = (
                    element.keyword
                    if element.keyword
                    else f"({element.tag.group:04X},{element.tag.element:04X})"
                )
                common[key] = value

        shared_data = {}
        if hasattr(ds, 'SharedFunctionalGroupsSequence') and ds.SharedFunctionalGroupsSequence:
            shared_data = _extract_shared_functional_groups_full(ds.SharedFunctionalGroupsSequence[0])

        enhanced_rows = []
        for frame_index, frame in enumerate(ds.PerFrameFunctionalGroupsSequence):
            frame_data = {}
            for key in frame.dir():
                value = frame.get(key)
                if isinstance(value, _pydicom.sequence.Sequence):
                    if len(value) == 1:
                        frame_data[key] = _convert_fg_dataset(value[0])
                    else:
                        frame_data[key] = [_convert_fg_dataset(item) for item in value]
                elif isinstance(value, (list, _MultiValue)):
                    frame_data[key] = tuple(value)
                else:
                    frame_data[key] = value
            frame_data["FrameIndex"] = frame_index
            merged = common.copy()
            merged.update(frame_data)
            for sk, sv in shared_data.items():
                if sk not in merged:
                    merged[sk] = sv
            plain_merged = _dc_dicom._process_dicom_metadata(merged)
            enhanced_rows.append(plain_merged)
        return enhanced_rows

    _dc_dicom._extract_shared_functional_groups = _extract_shared_functional_groups_full
    _dc_dicom._process_enhanced_dicom = _process_enhanced_dicom_full
    _dc_dicom._neurodesk_shared_fg_patched = True
`;
