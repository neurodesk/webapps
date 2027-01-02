export interface DictEntry {
  name: string;
  vr: string;
  vm: string;
  prop: string;
}

export type DicomDictionary = Record<string, DictEntry>;

export type ConditionTypeCode = 'U' | 'MN' | 'MU' | 'MC' | 'NU' | 'MF' | 'UF' | 'MS' | 'US';

export type ConditionOperatorCode = '+' | '++' | '-' | '=' | '!=' | '>' | '<' | '=>' | '!0';

export interface ConditionSpec {
  type?: ConditionTypeCode;
  op?: ConditionOperatorCode;
  tag?: string;
  index?: number;
  values?: Array<string | number>;
  and?: ConditionSpec[];
  or?: ConditionSpec[];
  other_cond?: ConditionSpec;
}

export interface EnumSpec {
  val: Array<string | number>;
  index?: number | string;
  cond?: ConditionSpec;
}

export interface IncludeSpec {
  ref: string;
  cond?: ConditionSpec;
}

export interface AttributeSpec {
  name?: string;
  type: TagTypeCode;
  cond?: ConditionSpec;
  enums?: EnumSpec[];
  items?: ModuleDefinition;
}

export interface ModuleDefinition {
  include?: IncludeSpec[];
  [tagOrKey: string]: AttributeSpec | IncludeSpec[] | unknown;
}

export interface IodModuleRef {
  ref: string;
  use: string;
  cond?: ConditionSpec;
}

export interface IodSpec {
  title: string;
  modules: Record<string, IodModuleRef>;
  group_macros: Record<string, IodModuleRef>;
}

export type UidCatalog = Record<string, Record<string, string>>;

export interface SpecMeta {
  edition: string;
  generator: string;
  source: string;
  parts: string[];
}

export interface DicomStandardSpec {
  meta: SpecMeta;
  dictionary: DicomDictionary;
  iods: Record<string, IodSpec>;
  modules: Record<string, ModuleDefinition>;
  uids: UidCatalog;
}

export type TagTypeCode = 'Undefined' | '1' | '1C' | '2' | '2C' | '3';

export type ErrorCode =
  | 'NoError'
  | 'TagMissing'
  | 'TagEmpty'
  | 'TagUnexpected'
  | 'TagNotAllowed'
  | 'EnumValueNotAllowed'
  | 'InvalidValue'
  | 'InvalidSequence';

export type ErrorScope =
  | 'General'
  | 'SharedFuncGroup'
  | 'PerFrameFuncGroup'
  | 'BothFuncGroups';

export type ValidationStatus =
  | 'Passed'
  | 'Failed'
  | 'MissingFile'
  | 'InvalidFile'
  | 'MissingSOPClassUID'
  | 'UnknownSOPClassUID';

export type FindingSeverity = 'error' | 'warning' | 'info';

export type AdvisoryCode = 'VmMismatch' | 'RetiredTag' | 'TruncatedFile';

export type DicomValue =
  | string
  | number
  | bigint
  | Uint8Array
  | DicomDataset[]
  | Array<string | number | bigint>
  | null;

export interface DicomElement {
  tag: number;
  vr: string;
  /** Decoded value: scalar, array of scalars, Uint8Array, DicomDataset[] (SQ), or null when empty. */
  value: DicomValue;
  /** Raw trimmed strings for DS/IS so VR validation matches pydicom's original_string behavior. */
  rawStrings?: string[];
  /** Number of values (DICOM Value Multiplicity). */
  vm: number;
  /** Byte length of raw value field in file (0xFFFFFFFF for undefined length). */
  length: number;
  /** True when the element had undefined length in the stream (e.g. encapsulated pixel data). */
  undefinedLength?: boolean;
  /** Byte offset in the parsed dataset buffer (useful for pixel preview). */
  dataOffset?: number;
}

export type DicomDataset = Map<number, DicomElement>;

export interface PixelDataInfo {
  offset: number;
  length: number;
  encapsulated: boolean;
  transferSyntaxUid: string;
  /** Raw encapsulated fragments (excluding the Basic Offset Table item 0). */
  fragments?: Uint8Array[];
  /** Basic Offset Table byte offsets (relative to start of first fragment item header). */
  botOffsets?: number[];
}

export interface ParsedDicomFile {
  fileMeta: DicomDataset;
  dataset: DicomDataset;
  transferSyntaxUid: string;
  isLittleEndian: boolean;
  isImplicitVr: boolean;
  hasPreamble: boolean;
  specificCharacterSet: string[];
  pixelData: PixelDataInfo | null;
  /** Inflated dataset bytes when transfer syntax is Deflated Explicit VR Little Endian. */
  inflatedBody?: Uint8Array;
  /** True when a defined-length element or sequence was truncated before the end of the file. */
  truncated: boolean;
  byteLength: number;
}

export interface TagErrorContext {
  cond?: ConditionSpec;
  value?: unknown;
  allowed?: Array<string | number>;
  VR?: string;
  reason?: string;
}

export interface TagError {
  type: TagTypeCode;
  code: ErrorCode;
  scope: ErrorScope;
  context?: TagErrorContext;
}

export interface ValidationFinding {
  id: string;
  fileId: string;
  fileName: string;
  filePath: string;
  seriesUid: string;
  iodTitle: string;
  sopClassUid: string;
  severity: FindingSeverity;
  moduleName: string;
  sectionRef: string;
  tagPath: string;
  tagId: string;
  tagName: string;
  tagType: TagTypeCode;
  code: ErrorCode | AdvisoryCode | ValidationStatus;
  scope: ErrorScope;
  message: string;
  expected: string;
  actual: string;
}

export interface ModuleValidationSummary {
  name: string;
  sectionRef: string;
  usage: string;
  usageCode: 'M' | 'C' | 'U';
  status: 'present' | 'missing' | 'optional-absent' | 'not-allowed' | 'error';
  errorCount: number;
  isFunctionalGroup: boolean;
}

export interface FileMetadataSummary {
  sopClassUid: string;
  sopClassName: string;
  iodTitle: string;
  modality: string;
  studyInstanceUid: string;
  seriesInstanceUid: string;
  seriesNumber: string;
  seriesDescription: string;
  instanceNumber: string;
  transferSyntaxUid: string;
  transferSyntaxName: string;
  rows: number | null;
  columns: number | null;
  numberOfFrames: number;
  bitsAllocated: number | null;
  samplesPerPixel: number | null;
  photometricInterpretation: string;
  totalTagCount: number;
  privateTagCount: number;
  hasPixelData: boolean;
  truncated: boolean;
}

export interface FileValidationResult {
  fileId: string;
  fileName: string;
  filePath: string;
  byteLength: number;
  sopClassUid: string;
  iodTitle: string;
  /** Exact dicom-validator status (Passed, Failed, InvalidFile, MissingSOPClassUID, UnknownSOPClassUID). */
  status: ValidationStatus;
  /** Exact dicom-validator error count (matches `validate_iods` exit count). */
  errors: number;
  /** Advisory warnings count (VM mismatches, retired tags, truncation) — separate from strict IOD errors. */
  warnings: number;
  /** Strict module -> tagPath -> TagError map matching dicom-validator structure. */
  moduleErrors: Record<string, Record<string, TagError>>;
  /** Flattened strict IOD findings + optional advisories for dashboard & exports. */
  findings: ValidationFinding[];
  /** Per-module conformance breakdown for the detected IOD. */
  modules: ModuleValidationSummary[];
  /** Key file/series metadata extracted from header. */
  metadata: FileMetadataSummary;
}

export interface SeriesValidationSummary {
  seriesUid: string;
  seriesNumber: string;
  seriesDescription: string;
  modality: string;
  iodTitle: string;
  fileCount: number;
  passedCount: number;
  failedCount: number;
  totalErrors: number;
  totalWarnings: number;
  /** References into `report.files` by `fileId` (avoids duplicating per-file findings in JSON). */
  fileIds: string[];
}

export interface ValidationOptions {
  forceRead?: boolean;
  suppressVrWarnings?: boolean;
  checkAdvisories?: boolean;
}

export interface ValidationReport {
  edition: string;
  generator: string;
  validatedAt: string;
  options: Required<ValidationOptions>;
  summary: {
    totalFiles: number;
    passedFiles: number;
    failedFiles: number;
    invalidFiles: number;
    totalErrors: number;
    totalWarnings: number;
    uniqueIods: string[];
    seriesCount: number;
  };
  series: SeriesValidationSummary[];
  files: FileValidationResult[];
}
