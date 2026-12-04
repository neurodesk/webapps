export interface ContrastTarget {
  readonly id: string;
  readonly panelId?: string;
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly initialMin: number;
  readonly initialMax: number;
  readonly robustMin: number;
  readonly robustMax: number;
  readonly fullMin: number;
  readonly fullMax: number;
  readonly integer?: boolean;
  readonly signed?: boolean;
  readonly constant?: boolean;
  readonly disabled?: boolean;
}

export interface ContrastChangeHint {
  readonly activeTargetId?: string;
  readonly recalculateDomain?: boolean;
}

export interface ContrastAdapter {
  readonly hasCustomAutoRange?: boolean;
  getTargets(options?: { sample?: boolean }): ContrastTarget[];
  ensureTargetStats?(targetId: string, options?: { signal?: AbortSignal; budgetMs?: number }): Promise<ContrastTarget | null>;
  setWindow(targetId: string, range: { min: number; max: number }): void | Promise<void>;
  autoRange?(targetId: string): { min: number; max: number } | null | Promise<{ min: number; max: number } | null>;
  reset?(targetId: string): { min: number; max: number } | null | Promise<{ min: number; max: number } | null>;
  subscribe(listener: (hint?: ContrastChangeHint) => void): () => void;
  notify?(hint?: ContrastChangeHint): void;
}

export interface NiivueLike {
  readonly volumes?: readonly unknown[];
  readonly canvas?: HTMLCanvasElement | OffscreenCanvas | null;
  readonly gl?: { readonly canvas?: HTMLCanvasElement | OffscreenCanvas | null } | null;
  createExtensionContext?(): { on(event: string, listener: (event: unknown) => void): void; dispose(): void };
  setVolume?(indexOrVolume: number | unknown, optionsOrIndex?: unknown): unknown;
  updateGLVolume?(): void;
  drawScene?(): void;
}

export interface ContrastPanelDescriptor {
  readonly id: string;
  readonly label: string;
  readonly nv: NiivueLike | (() => NiivueLike | null | undefined);
}

export type ContrastSource =
  | ContrastAdapter
  | ContrastPanelDescriptor[]
  | (() => NiivueLike | null | undefined)
  | NiivueLike;

export interface NiivueContrastOptions {
  filter?: (volume: unknown, index: number, nv: NiivueLike) => boolean;
  label?: (volume: unknown, index: number, panel: { id: string; label: string }) => string;
  autoRange?: (volume: unknown, index: number, nv: NiivueLike) => readonly [number, number] | null | undefined;
  groups?: readonly (readonly string[])[];
}

export interface SliderDomain {
  readonly low: number;
  readonly high: number;
  readonly span: number;
  readonly constant: boolean;
}

export function isNiivue1(nv: unknown): boolean;
export function isContrastAdapter(value: unknown): value is ContrastAdapter;
export function isAdjustableVolume(volume: unknown): boolean;
export function isIntegerVolume(volume: unknown): boolean;
export function minMaxToWindowLevel(min: number, max: number): { width: number; level: number };
export function windowLevelToMinMax(width: number, level: number): { min: number; max: number };
export function clampWindow(min: number, max: number, span?: number): { min: number; max: number } | null;
export function computeSliderDomain(bounds?: {
  min?: number;
  max?: number;
  robustMin?: number;
  robustMax?: number;
  fullMin?: number;
  fullMax?: number;
  includeCurrent?: boolean;
}): SliderDomain;
export function formatIntensity(value: number, span?: number, options?: { integer?: boolean }): string;
export function intensityStep(span?: number, options?: { integer?: boolean }): number;
export function createNiivueContrastAdapter(source: ContrastSource, options?: NiivueContrastOptions): ContrastAdapter;
