export interface RasterImageHeader {
  format: 'png' | 'jpeg';
  width: number;
  height: number;
  bitDepth: number;
  /** PNG colour type (0 grey, 2 RGB, 3 palette, 4 grey + alpha, 6 RGBA). */
  colourType?: number;
  /** JPEG component count. */
  components?: number;
}

/** PNG or JPEG size from the header (the JPEG segments are walked to the frame header); null for other formats. */
export function probeRasterImage(bytes: Uint8Array): RasterImageHeader | null;
/** EXIF Orientation tag (1-8) from JPEG APP1 or PNG eXIf, or 1 when absent or unreadable. */
export function readExifOrientation(bytes: Uint8Array): number;
/** Display dimensions after applying PNG or JPEG EXIF Orientation (orientations 5-8 swap width and height). */
export function orientedRasterDimensions(header: Pick<RasterImageHeader, 'format' | 'width' | 'height'>, bytes: Uint8Array): { width: number; height: number; orientation: number };
/** RGBA pixels oriented upright from EXIF, refused from the header above `maxBytes`. */
export function decodeRasterImage(file: Blob, options?: { maxBytes?: number; signal?: AbortSignal }): Promise<{ width: number; height: number; format: 'png' | 'jpeg'; data: Uint8ClampedArray }>;
