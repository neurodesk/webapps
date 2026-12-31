export function isNiftiFile(fileOrName: File | { name?: string } | string | null | undefined): boolean;
export function isJsonFile(fileOrName: File | { name?: string } | string | null | undefined): boolean;
export function isDicomFile(fileOrName: File | { name?: string } | string | null | undefined): boolean;
export function detectFileKind(fileOrName: File | { name?: string } | string | null | undefined): 'nifti' | 'json' | 'dicom' | 'unknown';
export function classifyImageComponent(
  fileOrName: File | { name?: string } | string | null | undefined,
  metadata?: Record<string, unknown> | null,
): 'magnitude' | 'phase' | 'extra' | null;
export function categorizeNeuroFile(file: File, metadata?: Record<string, unknown> | null): string;
export function filesFromDataTransferItems(items: DataTransferItemList | null | undefined): Promise<File[]>;
export function filesFromDirectoryHandle(handle: FileSystemDirectoryHandle, path?: string): Promise<File[]>;
