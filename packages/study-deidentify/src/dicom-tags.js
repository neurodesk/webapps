// Numeric tags match the maps from mri2vid, including implicit-VR datasets.
export const DICOM_TAGS = new Map();
function register(category, fields) {
  for (const [tag, spec] of Object.entries(fields)) {
    const [vr, keyword] = spec.split(' ');
    DICOM_TAGS.set(Number(tag), { keyword, vr, category });
  }
}

register('direct', {
  0x00080081: 'ST InstitutionAddress',
  0x00080082: 'SQ InstitutionCodeSequence',
  0x00080090: 'PN ReferringPhysicianName',
  0x00080092: 'ST ReferringPhysicianAddress',
  0x00080094: 'SH ReferringPhysicianTelephoneNumbers',
  0x00080096: 'SQ ReferringPhysicianIdentificationSequence',
  0x00081048: 'PN PhysiciansOfRecord',
  0x00081049: 'SQ PhysiciansOfRecordIdentificationSequence',
  0x00081050: 'PN PerformingPhysicianName',
  0x00081052: 'SQ PerformingPhysicianIdentificationSequence',
  0x00081060: 'PN NameOfPhysiciansReadingStudy',
  0x00081062: 'SQ PhysiciansReadingStudyIdentificationSequence',
  0x00081070: 'PN OperatorsName',
  0x00081072: 'SQ OperatorsIdentificationSequence',
  0x00081110: 'SQ ReferencedStudySequence',
  0x00081120: 'SQ ReferencedPatientSequence',
  0x00100010: 'PN PatientName',
  0x00100021: 'LO IssuerOfPatientID',
  0x00100030: 'DA PatientBirthDate',
  0x00100032: 'TM PatientBirthTime',
  0x00101000: 'LO OtherPatientIDs',
  0x00101001: 'PN OtherPatientNames',
  0x00101002: 'SQ OtherPatientIDsSequence',
  0x00101005: 'PN PatientBirthName',
  0x00101040: 'LO PatientAddress',
  0x00101060: 'PN PatientMotherBirthName',
  0x00102154: 'SH PatientTelephoneNumbers',
  0x00102155: 'LT PatientTelecomInformation',
  0x00104000: 'LT PatientComments',
  0x00120063: 'LO DeidentificationMethod',
  0x00321032: 'PN RequestingPhysician',
  0x00380010: 'LO AdmissionID',
  0x00380400: 'LO PatientInstitutionResidence',
  0x00400275: 'SQ RequestAttributesSequence',
  0x04000561: 'SQ OriginalAttributesSequence',
});
register('patientId', { 0x00100020: 'LO PatientID' });
register('accession', { 0x00080050: 'SH AccessionNumber' });
register('dates', {
  0x00080012: 'DA InstanceCreationDate',
  0x00080020: 'DA StudyDate',
  0x00080021: 'DA SeriesDate',
  0x00080022: 'DA AcquisitionDate',
  0x00080023: 'DA ContentDate',
  0x00080024: 'DA OverlayDate',
  0x00080025: 'DA CurveDate',
  0x00400002: 'DA ScheduledProcedureStepStartDate',
  0x00400004: 'DA ScheduledProcedureStepEndDate',
  0x00400244: 'DA PerformedProcedureStepStartDate',
  0x00400250: 'DA PerformedProcedureStepEndDate',
});
register('times', {
  0x00080013: 'TM InstanceCreationTime',
  0x0008002a: 'DT AcquisitionDateTime',
  0x00080030: 'TM StudyTime',
  0x00080031: 'TM SeriesTime',
  0x00080032: 'TM AcquisitionTime',
  0x00080033: 'TM ContentTime',
  0x00400003: 'TM ScheduledProcedureStepStartTime',
  0x00400005: 'TM ScheduledProcedureStepEndTime',
  0x00400245: 'TM PerformedProcedureStepStartTime',
  0x00400251: 'TM PerformedProcedureStepEndTime',
});
register('institution', {
  0x00080080: 'LO InstitutionName',
  0x00081010: 'SH StationName',
  0x00081040: 'LO InstitutionalDepartmentName',
  0x00181000: 'LO DeviceSerialNumber',
});
register('freeText', {
  0x00081030: 'LO StudyDescription',
  0x0008103e: 'LO SeriesDescription',
  0x00181030: 'LO ProtocolName',
  0x00204000: 'LT ImageComments',
  0x00324000: 'LT StudyComments',
  0x00400254: 'LO PerformedProcedureStepDescription',
});
register('uids', {
  0x00020003: 'UI MediaStorageSOPInstanceUID',
  0x00080018: 'UI SOPInstanceUID',
  0x00081155: 'UI ReferencedSOPInstanceUID',
  0x0020000d: 'UI StudyInstanceUID',
  0x0020000e: 'UI SeriesInstanceUID',
  0x00200010: 'SH StudyID',
  0x00200052: 'UI FrameOfReferenceUID',
});
register('demographics', {
  0x00100040: 'CS PatientSex',
  0x00101010: 'AS PatientAge',
  0x00101020: 'DS PatientSize',
  0x00101030: 'DS PatientWeight',
});
register('technical', {
  0x00020002: 'UI MediaStorageSOPClassUID',
  0x00020010: 'UI TransferSyntaxUID',
  0x00080005: 'CS SpecificCharacterSet',
  0x00080008: 'CS ImageType',
  0x00080016: 'UI SOPClassUID',
  0x00080060: 'CS Modality',
  0x00080070: 'LO Manufacturer',
  0x00081090: 'LO ManufacturerModelName',
  0x00089208: 'CS ComplexImageComponent',
  0x00180015: 'CS BodyPartExamined',
  0x00180020: 'CS ScanningSequence',
  0x00180021: 'CS SequenceVariant',
  0x00180022: 'CS ScanOptions',
  0x00180023: 'CS MRAcquisitionType',
  0x00180050: 'DS SliceThickness',
  0x00180060: 'DS KVP',
  0x00180080: 'DS RepetitionTime',
  0x00180081: 'DS EchoTime',
  0x00180082: 'DS InversionTime',
  0x00180083: 'DS NumberOfAverages',
  0x00180084: 'DS ImagingFrequency',
  0x00180086: 'IS EchoNumber',
  0x00180087: 'DS MagneticFieldStrength',
  0x00180088: 'DS SpacingBetweenSlices',
  0x00180090: 'DS DataCollectionDiameter',
  0x00180091: 'IS EchoTrainLength',
  0x00180094: 'DS PercentPhaseFieldOfView',
  0x00180095: 'DS PixelBandwidth',
  0x00181100: 'DS ReconstructionDiameter',
  0x00181110: 'DS DistanceSourceToDetector',
  0x00181111: 'DS DistanceSourceToPatient',
  0x00181120: 'DS GantryDetectorTilt',
  0x00181130: 'DS TableHeight',
  0x00181140: 'CS RotationDirection',
  0x00181150: 'IS ExposureTime',
  0x00181151: 'IS XRayTubeCurrent',
  0x00181152: 'IS Exposure',
  0x00181160: 'SH FilterType',
  0x00181170: 'IS GeneratorPower',
  0x00181190: 'DS FocalSpots',
  0x00181210: 'SH ConvolutionKernel',
  0x00181310: 'US AcquisitionMatrix',
  0x00181312: 'CS InPlanePhaseEncodingDirection',
  0x00181314: 'DS FlipAngle',
  0x00181316: 'DS SAR',
  0x00189073: 'FD AcquisitionDuration',
  0x00189306: 'FD SingleCollimationWidth',
  0x00189307: 'FD TotalCollimationWidth',
  0x00189309: 'FD TableSpeed',
  0x00189310: 'FD TableFeedPerRotation',
  0x00189311: 'FD SpiralPitchFactor',
  0x00189323: 'CS ExposureModulationType',
  0x0019100a: 'US NumberOfImagesInMosaic',
  0x00200011: 'IS SeriesNumber',
  0x00200013: 'IS InstanceNumber',
  0x00200032: 'DS ImagePositionPatient',
  0x00200037: 'DS ImageOrientationPatient',
  0x00200105: 'IS NumberOfTemporalPositions',
  0x00280002: 'US SamplesPerPixel',
  0x00280004: 'CS PhotometricInterpretation',
  0x00280008: 'IS NumberOfFrames',
  0x00280010: 'US Rows',
  0x00280011: 'US Columns',
  0x00280030: 'DS PixelSpacing',
  0x00280100: 'US BitsAllocated',
  0x00280101: 'US BitsStored',
  0x00280301: 'CS BurnedInAnnotation',
  0x00281050: 'DS WindowCenter',
  0x00281051: 'DS WindowWidth',
  0x00281052: 'DS RescaleIntercept',
  0x00281053: 'DS RescaleSlope',
  0x00281054: 'LO RescaleType',
  0x00541001: 'CS Units',
  0x00541002: 'CS CountsSource',
  0x00541100: 'CS RandomsCorrectionMethod',
  0x00541101: 'LO AttenuationCorrectionMethod',
  0x00541102: 'CS DecayCorrection',
  0x00541103: 'LO ReconstructionMethod',
  0x00541105: 'LO ScatterCorrectionMethod',
  0x00541321: 'DS DecayFactor',
  0x300a000c: 'CS RTPlanGeometry',
});

export function vrOf(tag) {
  return DICOM_TAGS.get(tag)?.vr;
}

const tagByKeyword = new Map();
const tagByHex = new Map();
for (const [tag, spec] of DICOM_TAGS) {
  tagByKeyword.set(spec.keyword.toLowerCase(), spec);
  tagByHex.set(tag.toString(16).padStart(8, '0'), spec);
}

export function resolveDicomTag(key) {
  if (typeof key !== 'string' || !key) return null;
  const norm = key.replace(/[^a-z0-9]/gi, '').toLowerCase();
  const byName = tagByKeyword.get(norm);
  if (byName) return byName;
  const hexMatch = /^(?:0?x)?([0-9a-f]{4})(?:0?x)?([0-9a-f]{4})$/.exec(norm);
  return hexMatch ? tagByHex.get(hexMatch[1] + hexMatch[2]) ?? null : null;
}

const encodings = {
  '': 'ascii', '6': 'ascii', '192': 'utf-8', '100': 'windows-1252',
  '101': 'iso-8859-2', '109': 'iso-8859-3', '110': 'iso-8859-4',
  '126': 'iso-8859-7', '127': 'iso-8859-6', '144': 'iso-8859-5', '148': 'windows-1254',
  '166': 'windows-874',
  '13': 'iso-2022-jp', '87': 'iso-2022-jp', '159': 'iso-2022-jp',
  '149': 'iso-2022-kr',
  '58': 'iso-2022-cn', 'gb18030': 'gb18030', 'gbk': 'gbk',
};

function resolveCharset(specificCharacterSet = '') {
  const parts = String(specificCharacterSet ?? '').split('\\').map(part => part.trim()).filter(Boolean);
  if (!parts.length) return 'ascii';
  let chosen = null;
  for (const part of parts) {
    const id = part.replace(/^ISO[_\s]+(?:2022\s+)?IR\s*/i, '').replace(/^ASCII$/i, '').toLowerCase();
    if (!Object.hasOwn(encodings, id)) return null;
    const enc = encodings[id];
    if (enc === 'iso-2022-jp' || enc === 'iso-2022-kr' || enc === 'iso-2022-cn') chosen = enc;
    else if (chosen === null || chosen === 'ascii') chosen = enc;
  }
  return chosen;
}

// DICOM ISO 2022 IR 149 (Korean: ESC $ ) C -> EUC-KR) and ISO 2022 IR 58 (Chinese: ESC $ ) A -> GB2312/GB18030)
// designate G1 with high-bit multibyte sequences. Strip only the expected designation and ASCII reset escapes;
// reject any unrecognized ESC byte so unsupported character sets keep their manual-review warning.
function decodeIso2022G1(bytes, g1DesignatorByte, decoderLabel) {
  const stripped = [];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x1b) {
      if (i + 3 < bytes.length && bytes[i + 1] === 0x24 && bytes[i + 2] === 0x29 && bytes[i + 3] === g1DesignatorByte) {
        i += 3;
        continue;
      }
      if (i + 2 < bytes.length && bytes[i + 1] === 0x28 && bytes[i + 2] === 0x42) {
        i += 2;
        continue;
      }
      throw new Error('Unsupported ISO 2022 escape sequence.');
    }
    stripped.push(bytes[i]);
  }
  return new TextDecoder(decoderLabel, { fatal: true }).decode(new Uint8Array(stripped));
}

export function decodeDicomText(element, specificCharacterSet = '', { binary = false } = {}) {
  let rawLatin1 = element?.str ?? element?.numbers?.join('\\') ?? '';
  if (element?.bytes) {
    const bytes = new Uint8Array(element.bytes);
    for (let i = 0; i < bytes.length; i += 8192) {
      rawLatin1 += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
  }
  let end = rawLatin1.length;
  while (end && (rawLatin1[end - 1] === '\0' || rawLatin1[end - 1] === ' ')) end--;
  rawLatin1 = rawLatin1.slice(0, end);
  const encoding = resolveCharset(specificCharacterSet);
  let text = rawLatin1;
  let unsupportedCharset = !binary && !encoding;
  const isIso2022 = encoding === 'iso-2022-jp' || encoding === 'iso-2022-kr' || encoding === 'iso-2022-cn';
  const needsDecode = (isIso2022 && rawLatin1.includes('\u001b')) || /[\u0080-\uffff]/.test(rawLatin1);
  if (!binary && encoding && needsDecode) {
    try {
      if (encoding === 'ascii') {
        unsupportedCharset = true;
      } else {
        const rawBytes = Uint8Array.from(rawLatin1, c => c.charCodeAt(0));
        if (encoding === 'iso-2022-kr') text = decodeIso2022G1(rawBytes, 0x43, 'euc-kr');
        else if (encoding === 'iso-2022-cn') text = decodeIso2022G1(rawBytes, 0x41, 'gb18030');
        else text = new TextDecoder(encoding, { fatal: true }).decode(rawBytes);
        if (text.includes('\u001b')) unsupportedCharset = true;
      }
    } catch {
      unsupportedCharset = true;
    }
  }
  return { text, rawLatin1, unsupportedCharset };
}

export function normalizeDicomDate(value) {
  const match = /^(\d{4})([-.]?)(\d{2})\2(\d{2})$/.exec(String(value ?? '').trim());
  if (!match || match[1] === '0000') return null;
  const iso = [match[1], match[3], match[4]].join('-');
  const date = new Date(iso);
  return Number.isFinite(+date) && date.toISOString().startsWith(iso) ? iso : null;
}
