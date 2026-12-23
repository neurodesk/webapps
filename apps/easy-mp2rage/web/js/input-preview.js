// Pure helpers for automatic input preview selection and safe filename wrapping
// in Easy MP2RAGE's file table.

export function hasVolumeData(file) {
  return Boolean(file && file.data && file.data.length > 0);
}

export function selectInitialPreviewFile(files) {
  if (!Array.isArray(files) || files.length === 0) return null;
  const withData = files.filter(hasVolumeData);
  if (withData.length === 0) return null;
  return withData.find((file) => file.role === "UNI") || withData[0];
}

export function selectAutoPreviewTarget({
  addedFiles = [],
  allFiles = [],
  currentPreviewFile = null,
  showingComputedResult = false,
} = {}) {
  if (showingComputedResult) return null;
  const addedWithData = addedFiles.filter(hasVolumeData);
  if (addedWithData.length === 0) return null;

  const addedUni = addedWithData.find((file) => file.role === "UNI") || null;
  const hasActivePreview = Boolean(
    currentPreviewFile
      && hasVolumeData(currentPreviewFile)
      && allFiles.includes(currentPreviewFile)
  );

  if (!hasActivePreview) {
    return (
      addedUni
      || allFiles.find((file) => file.role === "UNI" && hasVolumeData(file))
      || addedWithData[0]
    );
  }

  if (addedUni && currentPreviewFile.role !== "UNI") {
    return addedUni;
  }

  return null;
}

export function formatFilenameHtml(name, escapeHtml) {
  const parts = String(name ?? "").split(/([_/-])/);
  let html = "";
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) continue;
    html += escapeHtml(part);
    if (
      (part === "_" || part === "/" || part === "-")
      && i < parts.length - 1
      && parts[i + 1]
    ) {
      html += "<wbr>";
    }
  }
  return html;
}
