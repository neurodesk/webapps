// Shared 2D photo canvas workspace shell for dermatology webapps:
// imaging-workspace chrome, viewer toolbar/console/dialogs/status/progress,
// pan/zoom & layer helpers, browser sRGB raster decoding, operation locking,
// example/file import lifecycle, result list, Web Worker RPC, and automation registration.
import { mountImagingWorkspace } from "@neurodesk/webapp-components/core/mount-imaging-workspace";
import {
  createResultList,
  createInfoDialog,
  createConsole,
  createExampleSelector,
  bindInfoTooltips,
  ProgressManager,
} from "@neurodesk/webapp-components/ui";
import { createViewerToolbar } from "@neurodesk/webapp-components/elements/viewer-toolbar-base";
import { downloadFile } from "@neurodesk/webapp-components/file-io/download";
import { InputTooLargeError, MAX_INPUT_BYTES } from "@neurodesk/webapp-components/file-io/input-limits";
import {
  decodeRasterImage,
  orientedRasterDimensions,
  probeRasterImage,
} from "@neurodesk/webapp-components/file-io/raster-image";
import { registerAppAutomation } from "@neurodesk/webapp-components/automation";

/** Read a CSS custom property token from the root document element. */
export function cssToken(name, root = document.documentElement) {
  return getComputedStyle(root).getPropertyValue(name).trim();
}

/** Paint an RGBA typed array onto an offscreen/backing 2D canvas layer. */
export function paintLayer(layer, rgba, width, height) {
  layer.width = width;
  layer.height = height;
  const clamped = rgba instanceof Uint8ClampedArray ? rgba : new Uint8ClampedArray(rgba);
  layer.getContext("2d").putImageData(new ImageData(clamped, width, height), 0, 0);
}

/** Release backing memory for an offscreen 2D canvas layer. */
export function releaseLayer(layer) {
  layer.width = 0;
  layer.height = 0;
}

/** Build the shared toolbar zoom button group (`−`, `100%`, `+`). */
export function createZoomActionGroup(doc = document) {
  const group = doc.createElement("div");
  group.className = "nd-tool-group";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Canvas zoom");

  const makeBtn = (id, text, label) => {
    const btn = doc.createElement("button");
    btn.id = id;
    btn.type = "button";
    btn.className = "nd-btn nd-btn-sm";
    btn.textContent = text;
    btn.setAttribute("aria-label", label);
    btn.title = label;
    btn.disabled = true;
    return btn;
  };

  group.append(
    makeBtn("zoomOutButton", "−", "Zoom out"),
    makeBtn("zoomResetButton", "100%", "Reset zoom"),
    makeBtn("zoomInButton", "+", "Zoom in"),
  );
  return group;
}

function guessMime(name) {
  if (/\.png$/i.test(name)) return "image/png";
  if (/\.jpe?g$/i.test(name)) return "image/jpeg";
  if (/\.webp$/i.test(name)) return "image/webp";
  return "";
}

/**
 * Decode a browser image File into RGBA pixel data with preflight bounds checks.
 * - `mode: "raw"`: uses shared `decodeRasterImage` (no ICC conversion).
 * - `mode: "srgb"`: uses header preflight + `createImageBitmap({ colorSpaceConversion: "default" })`
 *   into a color-managed sRGB `OffscreenCanvas`, with optional downscaling (`maxSide`/`computeDimensions`)
 *   and optional alpha normalization (`normalizeRgba`).
 * - `mode: "bitmap"`: decodes via `createImageBitmap` with min/max dimension & pixel budget checks
 *   (supports PNG, JPEG, and WebP).
 */
export async function decodeBrowserRaster(
  file,
  {
    mode = "raw",
    maxBytes = MAX_INPUT_BYTES,
    maxSide = null,
    computeDimensions = null,
    normalizeRgba = null,
    maxFileBytes = null,
    minDimension = 1,
    maxDimension = Infinity,
    maxDecodedPixels = Infinity,
    signal,
  } = {},
) {
  signal?.throwIfAborted();
  if (!file || !file.size) throw new Error(`${file?.name || "Selected file"} is empty.`);

  if (mode === "raw") {
    return decodeRasterImage(file, { maxBytes, signal });
  }

  if (mode === "bitmap") {
    if (maxFileBytes !== null && file.size > maxFileBytes) {
      throw new Error(`${file.name} exceeds the ${Math.round(maxFileBytes / (1024 * 1024))} MB limit.`);
    }
    const buffer = await file.arrayBuffer();
    signal?.throwIfAborted();
    let bitmap;
    try {
      bitmap = await createImageBitmap(new Blob([buffer], { type: file.type || guessMime(file.name) }));
    } catch {
      throw new Error(`${file.name} is not a supported PNG or JPEG image.`);
    }
    try {
      signal?.throwIfAborted();
      const { width: originalWidth, height: originalHeight } = bitmap;
      if (originalWidth < minDimension || originalHeight < minDimension) {
        throw new Error(`${file.name} (${originalWidth} × ${originalHeight}) is smaller than ${minDimension} × ${minDimension} px.`);
      }
      if (originalWidth > maxDimension || originalHeight > maxDimension) {
        throw new Error(`${file.name} (${originalWidth} × ${originalHeight}) exceeds ${maxDimension} × ${maxDimension} px.`);
      }
      if (originalWidth * originalHeight > maxDecodedPixels) {
        throw new Error(`${file.name} (${originalWidth} × ${originalHeight}) exceeds the decoded pixel budget.`);
      }
      const offscreen = document.createElement("canvas");
      offscreen.width = originalWidth;
      offscreen.height = originalHeight;
      const offCtx = offscreen.getContext("2d");
      offCtx.drawImage(bitmap, 0, 0, originalWidth, originalHeight);
      const { data } = offCtx.getImageData(0, 0, originalWidth, originalHeight);
      offscreen.width = 0;
      offscreen.height = 0;
      return {
        file,
        width: originalWidth,
        height: originalHeight,
        originalWidth,
        originalHeight,
        rgba: new Uint8ClampedArray(data),
      };
    } finally {
      bitmap.close();
    }
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  signal?.throwIfAborted();
  const header = probeRasterImage(bytes);
  if (!header) throw new Error(`${file.name ?? "This file"} is not a PNG or JPEG image.`);
  if (!header.width || !header.height) throw new Error(`${file.name ?? "This image"} has no pixels.`);
  const decodedBytes = header.width * header.height * 4;
  if (decodedBytes > maxBytes) {
    throw new InputTooLargeError(decodedBytes, maxBytes, { subject: "Decoded image" });
  }
  const expected = orientedRasterDimensions(header, bytes);
  signal?.throwIfAborted();
  const bitmap = await createImageBitmap(new Blob([bytes]), {
    imageOrientation: "from-image",
    premultiplyAlpha: "none",
    colorSpaceConversion: "default",
  });
  try {
    if (bitmap.width !== expected.width || bitmap.height !== expected.height) {
      throw new Error(
        `The decoded image is ${bitmap.width} × ${bitmap.height}, not ${expected.width} × ${expected.height} as its header says.`,
      );
    }
    const dims = computeDimensions
      ? computeDimensions(bitmap.width, bitmap.height, maxSide ?? undefined)
      : { width: bitmap.width, height: bitmap.height, downscaled: false };
    const offscreen = new OffscreenCanvas(dims.width, dims.height);
    const ctx = offscreen.getContext("2d", { colorSpace: "srgb", willReadFrequently: true });
    if (dims.downscaled) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
    }
    ctx.drawImage(bitmap, 0, 0, dims.width, dims.height);
    const { data } = ctx.getImageData(0, 0, dims.width, dims.height);
    if (normalizeRgba) {
      const normalized = normalizeRgba(data, dims.width, dims.height);
      return {
        width: dims.width,
        height: dims.height,
        originalWidth: bitmap.width,
        originalHeight: bitmap.height,
        downscaled: Boolean(dims.downscaled),
        format: header.format,
        data: normalized.rgba,
        hadTransparency: Boolean(normalized.hadTransparency),
      };
    }
    return {
      width: dims.width,
      height: dims.height,
      originalWidth: bitmap.width,
      originalHeight: bitmap.height,
      downscaled: Boolean(dims.downscaled),
      format: header.format,
      data,
    };
  } finally {
    bitmap.close();
  }
}

/**
 * Execute a single Web Worker request with AbortSignal termination and progress callbacks.
 * Pass `keepAlive: true` to retain the worker after resolution (returned on `{ ...data, worker }`).
 */
export function runWorkerTask(
  workerFactory,
  message,
  {
    transfer = [],
    signal,
    onProgress,
    workerErrorMessage = "The background worker failed.",
    unreadableMessage = "The background worker returned an unreadable message.",
    matchId = null,
    keepAlive = false,
  } = {},
) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = workerFactory();
    const detach = () => {
      signal?.removeEventListener("abort", onAbort);
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
    };
    const fail = (error) => {
      detach();
      worker.terminate();
      reject(error);
    };
    const onAbort = () => {
      fail(signal.reason ?? new DOMException("Cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onerror = (event) => {
      fail(new Error(event.message || workerErrorMessage));
    };
    worker.onmessageerror = () => {
      fail(new Error(unreadableMessage));
    };
    worker.onmessage = ({ data }) => {
      if (data.type === "progress") {
        if (matchId === null || data.id === undefined || data.id === matchId) {
          onProgress?.(data.value, data.message);
        }
        return;
      }
      if (matchId !== null && data.id !== matchId) return;
      if (data.type === "error") {
        const err = new Error(data.message);
        if (data.code) err.code = data.code;
        fail(err);
        return;
      }
      detach();
      if (!keepAlive) worker.terminate();
      resolve(keepAlive ? { ...data, worker } : data);
    };
    try {
      worker.postMessage(message, transfer);
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/**
 * Create a reusable Web Worker client that caches runtime state (e.g. ONNX sessions) across calls
 * and tears down the worker cleanly after any error or cancellation so the next call recovers.
 */
export function createPersistentWorker(
  workerFactory,
  { onProgress, onLog, errorMessage = "The background worker failed." } = {},
) {
  let instance = null;
  let nextId = 0;
  const pending = new Map();

  function terminate(worker, error) {
    if (instance === worker) instance = null;
    worker.onmessage = null;
    worker.onerror = null;
    worker.terminate();
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(error);
    }
  }

  function stop(reason = "Cancelled") {
    if (!instance) return;
    terminate(instance, new DOMException(reason, "AbortError"));
  }

  function ensureWorker() {
    if (instance) return instance;
    const worker = workerFactory();
    worker.onmessage = ({ data }) => {
      if (data.type === "progress") {
        onProgress?.(data.value, data.message);
        for (const entry of pending.values()) {
          entry.onProgress?.(data.value, data.message);
        }
        return;
      }
      if (data.type === "log") {
        onLog?.(data.message);
        return;
      }
      const entry = pending.get(data.id);
      if (!entry) return;
      pending.delete(data.id);
      if (data.type === "error") {
        const err = new Error(data.message);
        terminate(worker, err);
        entry.reject(err);
        return;
      }
      entry.resolve(data.result);
    };
    worker.onerror = (event) => {
      terminate(worker, new Error(event.message || errorMessage));
    };
    instance = worker;
    return worker;
  }

  function call(message, { transfer = [], signal, onProgress: callProgress } = {}) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const worker = ensureWorker();
      const id = ++nextId;
      const onAbort = () => {
        pending.delete(id);
        stop("Cancelled");
        reject(signal.reason ?? new DOMException("Cancelled", "AbortError"));
      };
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      pending.set(id, {
        onProgress: callProgress,
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      worker.postMessage({ ...message, id }, transfer);
    });
  }

  return Object.freeze({ call, stop });
}

/**
 * Mount a shared 2D photo canvas dermatology workspace:
 * - Mounts `#controls`, `#viewer`, `#status`, About/Privacy info dialogs, `toolbar`, `log`, `ProgressManager`
 * - Manages `loading`/`running` operation locks, `#cancelButton`, status/error logging
 * - Manages canvas DPR sizing, `ResizeObserver`, optional pan/zoom, view tabs, overlay slider, and hover readout
 * - Optionally wires single-image `#imageInput` + `#exampleControl` lifecycle (`inputMode: "single"`)
 * - Creates `#resultList` with optional ZIP archive and download handling
 */
export function mountDermWorkspace({
  app,
  subtitle = "",
  aboutTitle = `About ${app.title}`,
  workspace: providedWorkspace = null,
  toolbar: providedToolbar = null,
  log: providedLog = null,
  info: providedInfo = null,
  initialView = "image",
  initialOverlayOpacity = 0.5,
  resultArchive = null,
  onResultView = null,
  enableZoom = false,
  maxZoom = 8,
  inputMode = "single",
  examples = null,
  singleFileError = (count) => `Choose one dermoscopy image; this selection has ${count} files.`,
  emptyFileError = (file) => `${file.name} is empty.`,
  onSettingsError = null,
  logErrorsToTechnical = false,
  destroyExampleOnPagehide = false,
  canView = null,
  onViewChange = null,
  onOverlayChange = null,
  getCanvasImageSize = null,
  onDraw = null,
  onHover = null,
  onBeforeBegin = null,
  onBusyChange = null,
  onSingleFileLoad = null,
  onExampleLoad = null,
  onPageHide = null,
  onPageShow = null,
  doc = document,
} = {}) {
  const $ = (id) => doc.getElementById(id);

  const workspace = providedWorkspace ?? mountImagingWorkspace({
    controls: "#controls",
    viewer: "#viewer",
    status: "#status",
    title: app.title,
    subtitle,
    controlsContract: { about: "#aboutBtn", privacy: "#privacyBtn" },
  });

  const toolbar = providedToolbar ?? createViewerToolbar({
    views: [{ id: initialView, label: "Image", active: true }],
    window: false,
    overlay: true,
    colormap: false,
    download: false,
    screenshot: false,
  });
  $("viewer").prepend(toolbar);

  let overlayOpacity = initialOverlayOpacity;
  const opacitySlider = toolbar.control?.("overlayOpacity");
  if (opacitySlider && initialOverlayOpacity !== undefined) {
    opacitySlider.value = String(overlayOpacity);
    const opacityValue = toolbar.control?.("overlayOpacityValue");
    if (opacityValue) opacityValue.textContent = `${Math.round(overlayOpacity * 100)}%`;
  }

  const log = providedLog ?? createConsole({
    id: "technicalLog",
    resizable: true,
    channels: [
      { id: "analysis", label: "Analysis" },
      { id: "technical", label: "Technical" },
    ],
  });
  $("viewer").append(log);

  const progress = new ProgressManager();
  bindInfoTooltips(doc);

  const info = providedInfo ?? createInfoDialog();
  const aboutBtn = $("aboutBtn");
  const privacyBtn = $("privacyBtn");
  if (aboutBtn) aboutBtn.onclick = () => info.open(aboutTitle, $("aboutContent"));
  if (privacyBtn) privacyBtn.onclick = () => info.open("Privacy", $("privacyContent"));

  // Status & error logging.
  function status(message, error = false, channel = "analysis") {
    const statusText = $("statusText");
    if (statusText) {
      statusText.textContent = message;
      statusText.classList.toggle("error", error);
    }
    log.log(message, error ? "error" : "info", channel);
  }

  function technical(message) {
    log.log(message, "info", "technical");
  }

  function reportError(error) {
    onSettingsError?.(error);
    const cancelled = error?.name === "AbortError";
    const message = cancelled ? "Cancelled" : (error?.message || String(error));
    status(message, !cancelled);
    if (logErrorsToTechnical && !cancelled) {
      log.log(message, "error", "technical");
    }
  }

  // Operation lock state.
  let loading = null;
  let loadingPromise = null;
  let running = null;
  let activeView = initialView;
  let externalCancelHandler = null;

  const isLoading = () => Boolean(loading);
  const isRunning = () => Boolean(running);
  const isBusy = () => Boolean(loading || running);

  function notifyBusy() {
    const busy = isBusy();
    results.inert = busy;
    exampleControl?.setDisabled(busy);
    onBusyChange?.(busy);
    if (enableZoom) updateZoomButtons();
  }

  function beginOperation(
    message,
    signal,
    { kind = "run", cancellable = true, supersedeLoad = false } = {},
  ) {
    if (running) {
      throw new Error("Wait for the current operation to finish, or cancel it.");
    }
    if (loading) {
      if (kind === "load" && supersedeLoad) {
        const previous = loading;
        loading = null;
        previous.abort(new DOMException("Superseded by a newer image import", "AbortError"));
      } else {
        throw new Error("Wait for the current operation to finish, or cancel it.");
      }
    }
    signal?.throwIfAborted();
    onBeforeBegin?.(kind);
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal?.addEventListener("abort", abort, { once: true });
    if (kind === "load") loading = controller;
    else running = controller;
    progress.begin(message);
    if (cancellable) progress.setCancellable(true);
    status(message, false, "technical");
    notifyBusy();
    return {
      kind,
      controller,
      signal: controller.signal,
      release: () => signal?.removeEventListener("abort", abort),
    };
  }

  function finishOperation(operation) {
    operation.release();
    if (operation.kind === "load") {
      if (loading === operation.controller) {
        loading = null;
        progress.stopTimer();
        progress.setCancellable(false);
        notifyBusy();
      }
    } else if (running === operation.controller) {
      running = null;
      progress.stopTimer();
      progress.setCancellable(false);
      notifyBusy();
    }
  }

  async function cancelActiveLoad() {
    loading?.abort();
    if (loadingPromise) {
      await loadingPromise.catch(() => {});
    }
  }

  function cancelAll() {
    exampleControl?.cancel();
    externalCancelHandler?.();
    loading?.abort();
    running?.abort();
  }

  const cancelButton = $("cancelButton");
  if (cancelButton) cancelButton.onclick = cancelAll;

  // Results list.
  const results = createResultList({
    element: $("resultList"),
    ...(resultArchive ? { archive: resultArchive } : {}),
    onView: (stage, result) => onResultView?.(stage, result),
    onDownload: (_stage, result) => downloadFile(result.file),
  });

  function setOutputs(files, { openSection = true } = {}) {
    results.render(files);
    const outputSection = $("outputSection");
    if (outputSection) outputSection.open = Boolean(files && Object.keys(files).length && openSection);
  }

  function clearOutputs() {
    results.render();
    const outputSection = $("outputSection");
    if (outputSection) outputSection.open = false;
    $("report")?.replaceChildren();
  }

  // Canvas & pan/zoom viewport.
  const canvas = $("canvas");
  const context = canvas ? canvas.getContext("2d") : null;
  let zoomLevel = 1;
  let panX = 0;
  let panY = 0;
  let viewport = { scale: 1, fitScale: 1, x: 0, y: 0, width: 0, height: 0, drawW: 0, drawH: 0 };

  function clampPan(fitScale) {
    const size = getCanvasImageSize?.();
    if (!size || !canvas || zoomLevel <= 1) {
      panX = 0;
      panY = 0;
      return;
    }
    const scaledW = size.width * fitScale * zoomLevel;
    const scaledH = size.height * fitScale * zoomLevel;
    const maxPanX = Math.max(0, (scaledW - canvas.width) / 2);
    const maxPanY = Math.max(0, (scaledH - canvas.height) / 2);
    panX = Math.max(-maxPanX, Math.min(maxPanX, panX));
    panY = Math.max(-maxPanY, Math.min(maxPanY, panY));
  }

  function updateZoomButtons() {
    if (!enableZoom) return;
    const size = getCanvasImageSize?.();
    const canZoom = Boolean(size) && activeView !== "report";
    const outBtn = $("zoomOutButton");
    const resetBtn = $("zoomResetButton");
    const inBtn = $("zoomInButton");
    if (outBtn) outBtn.disabled = !canZoom || zoomLevel <= 1;
    if (resetBtn) {
      resetBtn.disabled = !canZoom || zoomLevel === 1;
      resetBtn.textContent = `${Math.round(zoomLevel * 100)}%`;
    }
    if (inBtn) inBtn.disabled = !canZoom || zoomLevel >= maxZoom;
  }

  function setZoom(nextZoom, anchorCanvasX = null, anchorCanvasY = null) {
    const size = getCanvasImageSize?.();
    if (!size || !canvas) return;
    const clamped = Math.max(1, Math.min(maxZoom, nextZoom));
    if (clamped === 1) {
      zoomLevel = 1;
      panX = 0;
      panY = 0;
    } else {
      const fitScale = Math.min(canvas.width / size.width, canvas.height / size.height);
      if (anchorCanvasX !== null && anchorCanvasY !== null && viewport.scale > 0) {
        const imgX = (anchorCanvasX - viewport.x) / viewport.scale;
        const imgY = (anchorCanvasY - viewport.y) / viewport.scale;
        const newScale = fitScale * clamped;
        const centeredX = (canvas.width - size.width * newScale) / 2;
        const centeredY = (canvas.height - size.height * newScale) / 2;
        panX = anchorCanvasX - imgX * newScale - centeredX;
        panY = anchorCanvasY - imgY * newScale - centeredY;
      } else {
        const factor = clamped / zoomLevel;
        panX *= factor;
        panY *= factor;
      }
      zoomLevel = clamped;
      clampPan(fitScale);
    }
    updateZoomButtons();
    draw();
  }

  function resetZoom(redraw = true) {
    zoomLevel = 1;
    panX = 0;
    panY = 0;
    updateZoomButtons();
    if (redraw) draw();
  }

  function toCanvasCoords(event) {
    if (!canvas) return [0, 0];
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    return [(event.clientX - rect.left) * scaleX, (event.clientY - rect.top) * scaleY];
  }

  function toImageCoords(event) {
    const [cx, cy] = toCanvasCoords(event);
    if (!viewport.scale) return [0, 0];
    return [(cx - viewport.x) / viewport.scale, (cy - viewport.y) / viewport.scale];
  }

  function toCanvasPoint(pt) {
    return [viewport.x + pt[0] * viewport.scale, viewport.y + pt[1] * viewport.scale];
  }

  function draw() {
    if (!canvas || !context) return;
    const rect = canvas.getBoundingClientRect();
    const ratio = (doc.defaultView?.devicePixelRatio) || 1;
    canvas.width = Math.max(1, Math.round(rect.width * ratio));
    canvas.height = Math.max(1, Math.round(rect.height * ratio));
    context.clearRect(0, 0, canvas.width, canvas.height);

    const size = getCanvasImageSize?.();
    if (size && size.width > 0 && size.height > 0) {
      const fitScale = Math.min(canvas.width / size.width, canvas.height / size.height);
      if (enableZoom) clampPan(fitScale);
      const scale = fitScale * (enableZoom ? zoomLevel : 1);
      const drawW = size.width * scale;
      const drawH = size.height * scale;
      viewport = {
        scale,
        fitScale,
        x: (canvas.width - drawW) / 2 + (enableZoom ? panX : 0),
        y: (canvas.height - drawH) / 2 + (enableZoom ? panY : 0),
        width: size.width,
        height: size.height,
        drawW,
        drawH,
      };
    } else {
      viewport = { scale: 1, fitScale: 1, x: 0, y: 0, width: 0, height: 0, drawW: 0, drawH: 0 };
    }

    onDraw?.({ ctx: context, canvas, viewport, ratio, view: activeView, overlayOpacity });
  }

  if (canvas && typeof ResizeObserver === "function") {
    new ResizeObserver(() => draw()).observe(canvas);
  }

  if (enableZoom && canvas) {
    const outBtn = $("zoomOutButton");
    const resetBtn = $("zoomResetButton");
    const inBtn = $("zoomInButton");
    if (outBtn) outBtn.onclick = () => setZoom(zoomLevel / 1.5);
    if (resetBtn) resetBtn.onclick = () => resetZoom(true);
    if (inBtn) inBtn.onclick = () => setZoom(zoomLevel * 1.5);

    canvas.addEventListener(
      "wheel",
      (event) => {
        if (!getCanvasImageSize?.() || activeView === "report") return;
        event.preventDefault();
        const [cx, cy] = toCanvasCoords(event);
        const factor = event.deltaY < 0 ? 1.25 : 0.8;
        setZoom(zoomLevel * factor, cx, cy);
      },
      { passive: false },
    );
  }

  if (canvas && onHover) {
    canvas.addEventListener("pointermove", (event) => {
      const size = getCanvasImageSize?.();
      if (!size || activeView === "report" || !viewport.scale) return;
      const [cx, cy] = toCanvasCoords(event);
      const fx = (cx - viewport.x) / viewport.scale;
      const fy = (cy - viewport.y) / viewport.scale;
      const ix = Math.floor(fx);
      const iy = Math.floor(fy);
      const inside = ix >= 0 && iy >= 0 && ix < size.width && iy < size.height;
      const text = onHover({ ix, iy, fx, fy, cx, cy, inside, event, view: activeView });
      if (text !== undefined && $("location")) {
        $("location").textContent = text;
      }
    });
  }

  // View switching & overlay opacity.
  function setView(viewId, { force = false } = {}) {
    if (!force && canView) {
      const verdict = canView(viewId);
      if (verdict !== true) {
        if (typeof verdict === "string" && verdict) status(verdict);
        toolbar.setActive(activeView);
        return false;
      }
    }
    activeView = viewId;
    toolbar.setActive(viewId);
    const showReport = viewId === "report";
    const reportEl = $("report");
    if (reportEl) reportEl.hidden = !showReport;
    if (canvas) canvas.hidden = showReport;
    onViewChange?.(viewId, { showReport });
    if (enableZoom) updateZoomButtons();
    if (!showReport) draw();
    return true;
  }

  toolbar.addEventListener("nd-view-change", ({ detail }) => setView(detail.value));
  toolbar.addEventListener("nd-overlay-change", ({ detail }) => {
    overlayOpacity = detail.value;
    onOverlayChange?.(overlayOpacity);
  });

  // Single-image file & example lifecycle.
  function syncCommittedFiles(file, cancelPending = false) {
    const inputEl = $("imageInput");
    if (!inputEl) return;
    inputEl.dispatchEvent(
      new CustomEvent("nd-files", {
        bubbles: true,
        detail: {
          files: file ? [file] : [],
          ...(cancelPending ? { cancelPending: true } : {}),
        },
      }),
    );
  }

  function showFileInfo(text) {
    const infoEl = $("fileInfo");
    if (infoEl) {
      infoEl.hidden = false;
      infoEl.textContent = text;
    }
    $("dropZone")?.classList.add("has-files");
    const emptyEl = $("emptyState");
    if (emptyEl) emptyEl.hidden = true;
  }

  function trackLoadingPromise(promise) {
    loadingPromise = promise;
    return promise.finally(() => {
      if (loadingPromise === promise) loadingPromise = null;
    });
  }

  let exampleControl = null;
  if (inputMode === "single" && examples) {
    exampleControl = createExampleSelector({
      examples,
      onStatus: (message, error) => status(message, error, "technical"),
      onLoad: async (example, helpers) => {
        if (onExampleLoad) {
          return onExampleLoad(example, helpers);
        }
        const { fetchFiles, assertCurrent, signal } = helpers;
        if (onSingleFileLoad) {
          await onSingleFileLoad(
            async (loadSignal) => {
              const files = await fetchFiles();
              assertCurrent();
              loadSignal?.throwIfAborted();
              return files;
            },
            signal,
            { message: `Loading ${example.label}…`, example, fromExample: true },
          );
          assertCurrent();
        }
      },
    });
    $("exampleControl")?.append(exampleControl);

    const imageInput = $("imageInput");
    if (imageInput && onSingleFileLoad) {
      imageInput.addEventListener("change", (event) => {
        const files = Array.from(event.target.files);
        event.target.value = "";
        if (!files.length) return;
        if (!isRunning()) exampleControl?.cancel();
        void onSingleFileLoad(Promise.resolve(files), undefined, { fromExample: false }).catch(reportError);
      });
    }
  }

  async function resolveSingleFile(filesSource, signal) {
    const files = typeof filesSource === "function" ? await filesSource(signal) : await filesSource;
    signal?.throwIfAborted();
    if (files.length !== 1) throw new Error(singleFileError(files.length));
    const [file] = files;
    if (!file || !file.size) throw new Error(emptyFileError(file ?? { name: "Selected file" }));
    return file;
  }

  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", (event) => {
      if (destroyExampleOnPagehide) exampleControl?.destroy();
      else exampleControl?.cancel();
      externalCancelHandler?.();
      loading?.abort();
      running?.abort();
      onPageHide?.(event);
    });
    if (onPageShow) {
      window.addEventListener("pageshow", onPageShow);
    }
  }

  function registerAutomation(operations) {
    registerAppAutomation({ app: app.id, operations });
  }

  return Object.freeze({
    workspace,
    toolbar,
    log,
    info,
    progress,
    results,
    canvas,
    context,
    exampleControl,
    $,
    status,
    technical,
    reportError,
    isBusy,
    isLoading,
    isRunning,
    beginOperation,
    finishOperation,
    trackLoadingPromise,
    cancelActiveLoad,
    cancelAll,
    setExternalCancelHandler: (fn) => {
      externalCancelHandler = fn;
    },
    syncCommittedFiles,
    showFileInfo,
    resolveSingleFile,
    setView,
    getView: () => activeView,
    getOverlayOpacity: () => overlayOpacity,
    setOutputs,
    clearOutputs,
    draw,
    getViewport: () => viewport,
    toCanvasCoords,
    toImageCoords,
    toCanvasPoint,
    zoom: Object.freeze({
      get: () => zoomLevel,
      set: setZoom,
      reset: resetZoom,
      updateButtons: updateZoomButtons,
      getPan: () => ({ x: panX, y: panY }),
      setPan: (x, y) => {
        panX = x;
        panY = y;
      },
      clampPan,
    }),
    registerAutomation,
    notifyBusy,
  });
}
