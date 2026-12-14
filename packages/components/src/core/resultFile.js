// Reading a file getter can encode an entire movie. Display and archive
// controls may inspect files that already exist without starting that work.
export function materializedResultFile(result) {
  return result && Object.getOwnPropertyDescriptor(result, 'file')?.value;
}

export function fileFormat(result) {
  const filename = materializedResultFile(result)?.name ?? result?.filename;
  if (typeof filename !== 'string') return '';
  const extension = filename.toLowerCase().match(/\.(nii(?:\.gz)?|[a-z0-9]{1,8})$/)?.[1];
  if (!extension) return '';
  const names = { nii: 'NIfTI', 'nii.gz': 'NIfTI', tif: 'TIFF', jpg: 'JPEG', gii: 'GIfTI' };
  return Object.hasOwn(names, extension) ? names[extension] : extension.toUpperCase();
}

// Use the host's actual facet key. Some catalogues group CSV and TSV.
export function inputFormat(format, inputs) {
  const key = format.toLowerCase();
  if (inputs.includes(key)) return key;
  if ((key === 'csv' || key === 'tsv') && inputs.includes('table')) return 'table';
  return null;
}
