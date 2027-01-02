export type ShellControlAction = 'about' | 'cite' | 'privacy' | 'standalone';
export type ShellTarget = string | Element;
export type ShellTargetSet = ShellTarget | readonly ShellTarget[];
export type ShellControlsContract = Partial<Record<ShellControlAction, ShellTargetSet>>;

export interface ImagingWorkspaceConfig {
  document?: Document;
  root?: string | Element;
  controls: string | Element;
  viewer: string | Element;
  status: string | Element;
  title?: string;
  subtitle?: string;
  mark?: string;
  moreAppsHref?: string;
  controlsContract?: ShellControlsContract;
}

export function mountImagingWorkspace(config: ImagingWorkspaceConfig): HTMLElement;

export function createResultTransfers(
  anchor: HTMLElement,
  source: import('./handoff/index.js').HandoffSource,
  onError: (message: string) => void,
): {
  setDisabled(disabled: boolean): void;
  render(actions?: { target: string; title: string; files: File[] }[]): void;
};

export function createTrackingFrames(
  anchor: HTMLElement,
  source: import('./handoff/index.js').HandoffSource,
  status: (message: string, error?: boolean) => void,
): {
  setBusy(busy: boolean): void;
  show(): void;
  show(file: File, width: number, height: number, depth: number): void;
};

export interface VolumePreview {
  readonly file: File;
  readonly range?: readonly [minimum: number, maximum: number];
  /** A signed map drawn on the image: warm above range[0], winter below -range[0]. */
  readonly overlay?: { readonly file: File; readonly range?: readonly [minimum: number, maximum: number] };
}

export interface NiivueVolumePreviewOptions {
  readonly viewer: {
    loadVolumes(options: Array<{
      url: File;
      name: string;
      colormap: 'gray' | 'warm';
      colormapNegative?: 'winter';
      opacity?: number;
      calMin?: number;
      calMax?: number;
      calMinNeg?: number;
      calMaxNeg?: number;
    }>): Promise<unknown>;
    removeAllVolumes(): Promise<void>;
  };
  readonly ready: Promise<unknown>;
  readonly emptyState: HTMLElement;
}

/** Resolves after display commit; cancellation rejects after restoring the previous preview. */
export function createNiivueVolumePreview(options: NiivueVolumePreviewOptions):
  (preview: VolumePreview | null, options?: { signal?: AbortSignal }) => Promise<void>;

export function clearFieldError(field: HTMLElement | null): void;
export function showFieldError(field: HTMLElement | null, message: string, options?: { focus?: boolean }): void;
export function createResultArchive(name: string, onError: (error: unknown) => void):
  (list: HTMLElement, results: import('./elements/result-list.js').StageResult[]) => void;
export type ComparisonViewer = NiivueVolumePreviewOptions['viewer'] & {
  attachToCanvas(canvas: HTMLCanvasElement): Promise<unknown>;
  destroy?(): void;
  isLegendVisible: boolean;
  sliceType: number;
  broadcastTo(target?: ComparisonViewer, options?: Record<string, boolean>): void;
  drawScene(): void;
};
export function createVolumeComparison(options: {
  viewer: ComparisonViewer;
  canvas: HTMLCanvasElement;
  createViewer(): ComparisonViewer;
  onError(error: unknown): void;
}): { setOriginal(input: File | null): void; setBusy(busy: boolean): void; close(): void };

// ---- Workflow vocabulary builders (ui) ----
export function renderSidebarSection(config?: {
  id?: string;
  title?: string;
  collapsed?: boolean;
  disabled?: boolean;
  content?: Node | (Node | string | null | undefined | false)[] | string;
  badge?: string | number;
  badgeClassName?: string;
}, doc?: Document): {
  root: HTMLDetailsElement;
  title: HTMLElement;
  content: HTMLDivElement;
  setDisabled(disabled: boolean): void;
  setBadge(text: string, className?: string): void;
};
export function bindFileDrop(target: Element, handler: ((files: Promise<File[]>, names: string[]) => void) | null, doc?: Document, isDisabled?: () => boolean): { handler: ((files: Promise<File[]>, names: string[]) => void) | null; destroy(): void };

export interface InfoDialog {
  root: HTMLDialogElement;
  title: HTMLHeadingElement;
  body: HTMLDivElement;
  open(heading: string, content?: string | Node | Node[] | null, options?: { wide?: boolean; classes?: Record<string, boolean>; section?: string; returnFocus?: Element | null }): HTMLDialogElement;
  close(): void;
  setContent(content?: string | Node | Node[] | null): void;
}
export function createInfoDialog(config?: { id?: string; titleId?: string; bodyId?: string; parent?: Element }, doc?: Document): InfoDialog;
export function renderCommand(config: { id?: string; command: string; label?: string; onCopy?(copied: boolean, command: string): void }, doc?: Document): { root: HTMLDivElement; code: HTMLElement; button: HTMLButtonElement };

export function bindInfoTooltips(root?: ParentNode): void;
export function renderInfoIcon(text: string, config?: { label?: string; id?: string; button?: boolean }, doc?: Document): HTMLSpanElement;
/** The Connect an agent toolbar row for an `automation.agentConnection()`; `onStatus` receives where the connection stands, for the app's status bar. */
export function createAgentControl(connection: import('./automation/index.js').AgentConnection, options?: { document?: Document; onStatus?: (message: string, error?: boolean) => void }): HTMLDivElement;
export function bindSectionDisclosure(section: Element, root?: ParentNode): MutationObserver;
export interface ConsoleResize {
  handle: HTMLDivElement;
  getHeight(): number;
  getMax(): number;
  setHeight(height: number): number;
  reset(): void;
  destroy(): void;
}
/** Adds a drag and keyboard resize separator to an open console; the height survives collapse. */
export function bindConsoleResize(container: HTMLElement, options?: { min?: number; max?: number; reserve?: number; label?: string }): ConsoleResize;
export function unbindConsoleResize(container: HTMLElement): void;
export const CONSOLE_MIN_HEIGHT: number;
export const CONSOLE_VIEWER_RESERVE: number;

/** Drives footer#status: message, progress, elapsed time and the cancel ×. */
export class ProgressManager {
  constructor(options?: {
    barElement?: Element | null; progressBarId?: string;
    textElement?: Element | null; statusTextId?: string;
    elapsedElement?: Element | null; elapsedId?: string;
    cancelElement?: HTMLButtonElement | null; cancelId?: string;
    animationSpeed?: number;
  });
  setProgress(value: number, text?: string | null): void;
  setIndeterminate(text?: string): void;
  setText(text: string): void;
  setError(text: string): void;
  setCancellable(cancellable: boolean): void;
  startTimer(): void;
  stopTimer(clear?: boolean): void;
  begin(text?: string, options?: { cancellable?: boolean }): void;
  end(text: string, options?: { success?: boolean }): void;
  reset(text?: string): void;
}

export * from './ui/memoryCrash.js';
export * from './elements/index.js';
export * from './ui/templates.js';
export { createNiivueContrastAdapter } from './viewer/contrast.js';
export type { ContrastAdapter, ContrastChangeHint, ContrastPanelDescriptor, ContrastSource, ContrastTarget, NiivueContrastOptions } from './viewer/contrast.js';
export { applyLabelColormap, brainMaskColormap } from './viewer/labelColormap.js';
export type { LabelColormapTable, LabelColormapTarget } from './viewer/labelColormap.js';
export function errorMessage(error: unknown, fallback?: string): string;
export function createStatusReporter(options?: {
  progress?: ProgressManager | null;
  log?: { log(message: string, level?: string, channel?: string): void } | null;
  textElement?: HTMLElement | null;
  statusTextId?: string;
  channel?: string;
  errorChannel?: string;
}): (message: string, error?: boolean) => void;
export function archiveResults(files: File[], name: string): Promise<File>;
