export const TS_IMPLICIT_VR_LE: string;
export const TS_EXPLICIT_VR_LE: string;
export const SOP_MR_IMAGE_STORAGE: string;
export const IMPLEMENTATION_CLASS_UID: string;
export const IMPLEMENTATION_VERSION_NAME: string;
export const ALLOWED_DERIVED_MR_TAGS: Set<string>;
export const ALLOWED_SOURCE_IMAGE_SEQ_TAGS: Set<string>;
export const DEFAULT_GEOMETRY_TOLERANCE_MM: number;
export const DEFAULT_ORIENTATION_TOLERANCE: number;
export const DEFAULT_QUANTIZATION_TOLERANCE_MS: number;

export interface ParsedDicomInstance {
  transferSyntaxUid: string;
  sopClassUid: string;
  sopInstanceUid: string;
  studyInstanceUid: string;
  seriesInstanceUid: string;
  frameOfReferenceUid: string;
  patientId: string;
  issuerOfPatientId: string;
  originalAttributes: {
    patientName: string;
    patientBirthDate: string;
    patientSex: string;
    accessionNumber: string;
  };
  modality: string;
  seriesDescription: string;
  imageType: string[];
  rows: number;
  columns: number;
  pixelSpacing: [number, number] | null;
  imagePositionPatient: [number, number, number] | null;
  imageOrientationPatient: [number, number, number, number, number, number] | null;
  rescaleIntercept: number | null;
  rescaleSlope: number | null;
  rescaleType: string;
  derivationDescription: string;
  sourceImageReferences: Array<{ sopClassUid: string; sopInstanceUid: string; frameNumber: number }>;
  hasPrivateTags: boolean;
  ascconv: Record<string, string>;
  pixels: Float64Array;
}

export function parseDicomInstance(input: Uint8Array | ArrayBuffer): ParsedDicomInstance;
export function extractMp2rageAscconvParams(ascconv: Record<string, string>): number[] | null;
export function encodeDicomPart10(spec: { metaElements: any[]; datasetElements: any[] }): Uint8Array;
export function sha256Hex(bytes: Uint8Array | ArrayBuffer): Promise<string>;
export function sha256JsonHex(value: unknown): Promise<string>;
export function formatDs(value: number): string;
export function assembleValidatedSeries(rawInstances: Array<Uint8Array | ArrayBuffer>, options?: object): Promise<any>;
export function buildSourceContext(options: { retrieval: any; roleSeriesBytes: Record<string, Array<Uint8Array | ArrayBuffer>>; geometryToleranceMm?: number; orientationTolerance?: number }): Promise<any>;
export function mapVolumeToSourcePlanes(options: { dims: number[] | Uint32Array; affine: number[] | Float32Array; sourceContext: any; spatialReferenceRole: string; geometryToleranceMm?: number; orientationTolerance?: number }): any;
export function extractMappedPlane(data: Float32Array | Float64Array | number[], dims: number[], plane: any): Float64Array;
export function computeResultDigest(options: { data: Float32Array | Float64Array | number[]; dims: number[] | Uint32Array; affine: number[] | Float32Array; unit?: string; rescaleSlope?: number; rescaleIntercept?: number }): Promise<string>;
export function verifySerializedSlice(options: { bytes: Uint8Array | ArrayBuffer; expectedPlane: Float64Array; expectedMeta: any; quantizationTolerance?: number; geometryToleranceMm?: number; orientationTolerance?: number }): { decoded: ParsedDicomInstance; maxAbsError: number; worstIndex: number };
export function serializeDerivedMrSeries(options: any): Promise<any>;
export function verifyReadBackSeries(options: any): any;
