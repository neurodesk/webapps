// NIfTI-1 sform-to-qform harmonization and sheared-sform guard delegated to @neurodesk/nifti-io,
// plus Emscripten WASM C++ exception decoding for @neurodesk/ants-denoise.
export {
  SHEARED_SFORM_MESSAGE,
  checkOrthonormalNifti,
  harmonizeNiftiSform,
  inspectAndHarmonizeNifti,
  isOrthonormalAffine,
} from '@neurodesk/nifti-io';

function readLibcxxString(u8, view, addr) {
  if (addr < 1024 || addr + 12 > u8.length) return null;
  const word2 = view.getUint32(addr + 8, true);
  if (word2 & 0x80000000) {
    const ptr = view.getUint32(addr, true);
    const len = view.getUint32(addr + 4, true);
    if (ptr > 1024 && len > 0 && len < 4096 && ptr + len <= u8.length) {
      return new TextDecoder().decode(u8.subarray(ptr, ptr + len));
    }
    return null;
  }
  const len = u8[addr + 11];
  if (len > 0 && len <= 11) {
    return new TextDecoder().decode(u8.subarray(addr, addr + len));
  }
  return null;
}

function isPrintableAscii(text) {
  return typeof text === 'string' && text.length >= 4 && /^[\x20-\x7e\r\n\t]+$/.test(text);
}

/**
 * Decode a thrown Emscripten wasm32 C++ exception pointer (itk::ExceptionObject or
 * std::runtime_error under libc++) into its human-readable message, or null.
 */
export function decodeCppException(heap, ptr) {
  if (!(heap instanceof Uint8Array) || !Number.isInteger(ptr) || ptr < 1024 || ptr + 16 > heap.length) {
    return null;
  }
  const view = new DataView(heap.buffer, heap.byteOffset, heap.byteLength);
  const inner = view.getUint32(ptr + 4, true);
  if (inner < 1024 || inner + 16 > heap.length) return null;

  if (inner + 52 <= heap.length) {
    for (const offset of [12, 40]) {
      const candidate = readLibcxxString(heap, view, inner + offset);
      if (isPrintableAscii(candidate)) return candidate.trim();
    }
  }
  const nul = heap.indexOf(0, inner);
  if (nul > inner && nul - inner < 2048) {
    const candidate = new TextDecoder().decode(heap.subarray(inner, nul));
    if (isPrintableAscii(candidate)) return candidate.trim();
  }
  return null;
}
