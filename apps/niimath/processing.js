export const STAGED_INPUT_NAME = 'input.nii';

export function createStagedInputFile(buffer) {
  return new File([buffer], STAGED_INPUT_NAME);
}

export function formatNiimathError(error, spec) {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (spec?.outName) {
    const escaped = spec.outName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const mentionsStagedOutput = new RegExp(`(?:^|[\\s'"])${escaped}(?:$|[\\s'":,])`).test(message);
    if (mentionsStagedOutput) {
      const lastOp = [...(spec.commands ?? [])].reverse().find((token) => /^-[A-Za-z]/.test(token));
      return lastOp
        ? `Command '${lastOp}' is missing an operand.`
        : 'Command is missing an operand.';
    }
  }
  return message;
}

export function extractBitmapFilename(commands) {
  const bitmapIndex = commands.indexOf('-bitmap');
  if (bitmapIndex === -1) return 'bitmap.png';
  for (let i = commands.length - 1; i > bitmapIndex; i -= 1) {
    const token = commands[i];
    if (!token || token.startsWith('-')) continue;
    if (/\.png$/i.test(token)) {
      const basename = token.split(/[\\/]/).pop();
      if (basename && basename.length > 4) return basename;
    }
  }
  return 'bitmap.png';
}

export function classifyCommand(command) {
  const commands = String(command ?? '').trim().split(/\s+/).filter(Boolean);
  const isMesh = commands.includes('-mesh');
  const isBitmap = !isMesh && commands.includes('-bitmap');
  if (isMesh) {
    return {
      commands,
      kind: 'mesh',
      isMesh: true,
      isBitmap: false,
      outName: 'mesh.mz3',
      saveName: 'mesh.mz3',
      artifactType: 'neuro:surface',
    };
  }
  if (isBitmap) {
    return {
      commands,
      kind: 'bitmap',
      isMesh: false,
      isBitmap: true,
      outName: 'bitmap.png',
      saveName: extractBitmapFilename(commands),
      artifactType: 'file:image',
    };
  }
  return {
    commands,
    kind: 'volume',
    isMesh: false,
    isBitmap: false,
    outName: 'image.nii.gz',
    saveName: 'niimath.nii.gz',
    artifactType: 'neuro:volume',
  };
}

export function clearProcessedViewerState(nv, { keepBaseVolume = false } = {}) {
  for (const mesh of [...(nv.meshes ?? [])]) {
    nv.removeMesh(mesh);
  }
  const volumes = [...(nv.volumes ?? [])];
  const staleVolumes = keepBaseVolume ? volumes.slice(1) : volumes;
  for (const volume of staleVolumes) {
    nv.removeVolume(volume);
  }
}

export function ensureSourceVolumeForProcessing(nv, uneditedImage, previousOutput) {
  const needsRestore = (nv.volumes?.length ?? 0) === 0
    || previousOutput?.kind === 'bitmap'
    || (Boolean(uneditedImage) && nv.volumes?.[0] !== uneditedImage);
  if (needsRestore && uneditedImage) {
    clearProcessedViewerState(nv, { keepBaseVolume: false });
    nv.addVolume(uneditedImage);
  }
  return (nv.volumes?.length ?? 0) > 0;
}

export async function replaceSourceVolume({ nv, file, signal, onClear } = {}) {
  const bytes = await file.arrayBuffer();
  signal?.throwIfAborted();
  // Clear cached session state before mutating the viewer so a failed or
  // aborted replacement load can never fall back to the previous scan.
  onClear?.();
  clearProcessedViewerState(nv, { keepBaseVolume: false });
  try {
    await nv.loadFromArrayBuffer(bytes, file.name);
    signal?.throwIfAborted();
    const loadedVolume = nv.volumes?.[0] ?? null;
    if (!loadedVolume) {
      throw new Error(`No volume was loaded from ${file.name}.`);
    }
    return loadedVolume;
  } catch (error) {
    clearProcessedViewerState(nv, { keepBaseVolume: false });
    onClear?.();
    throw error;
  }
}

export function applyOverlayAppearance(nv, { opacity, colormap } = {}) {
  if ((nv.volumes?.length ?? 0) > 1) {
    if (Number.isFinite(opacity)) {
      nv.setOpacity(1, opacity);
    }
    if (colormap) {
      nv.setColormap(nv.volumes[1].id, colormap);
    }
  }
  if ((nv.meshes?.length ?? 0) > 0) {
    if (Number.isFinite(opacity)) {
      nv.setMeshProperty(nv.meshes[0].id, 'opacity', opacity);
    }
    if (colormap) {
      nv.setMeshProperty(nv.meshes[0].id, 'colormap', colormap);
    }
  }
}

const OUTPUT_MIME_TYPES = {
  volume: 'application/gzip',
  mesh: 'application/octet-stream',
  bitmap: 'image/png',
};

export function createProcessedOutput({ blob, kind, saveName, outName, commands }) {
  const type = OUTPUT_MIME_TYPES[kind] ?? 'application/octet-stream';
  return {
    blob: blob ? new Blob([blob], { type }) : null,
    filename: saveName,
    outName,
    kind,
    commands: [...commands],
  };
}

export function saveProcessedOutput(processedOutput, downloadBlobFn) {
  if (!processedOutput?.blob || !processedOutput?.filename) return null;
  downloadBlobFn(processedOutput.blob, processedOutput.filename);
  return processedOutput.filename;
}

export function syncInitialCommand(commandInput, moreCommandsSelect) {
  const selected = moreCommandsSelect?.options?.[moreCommandsSelect.selectedIndex];
  if (commandInput && selected?.text) {
    commandInput.value = selected.text;
  }
}
