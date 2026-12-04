import type { ContrastAdapter, ContrastSource, NiivueContrastOptions } from '../viewer/contrast.js';
import type { ViewerToolbarElement } from './viewer-toolbar.js';

export type ContrastMode = 'minmax' | 'wl';

export interface ContrastControlOptions {
  mode?: ContrastMode;
  layout?: 'inline' | 'row';
  trigger?: HTMLButtonElement | null;
  source?: ContrastSource;
  adapterOptions?: NiivueContrastOptions;
}

export interface ContrastControlElement extends HTMLElement {
  readonly isOpen: boolean;
  readonly layout: 'inline' | 'row';
  readonly targetCount: number;
  mode: ContrastMode;
  readonly adapter: ContrastAdapter | null;
  initialize(): void;
  setLayout(layout: 'inline' | 'row'): void;
  bindTrigger(button: HTMLButtonElement | null): void;
  attach(source: ContrastSource | null, options?: NiivueContrastOptions): () => void;
  detach(): void;
  destroy(): void;
  setAvailable(available: boolean): void;
  open(): void;
  close(options?: { restoreFocus?: boolean }): void;
  toggle(): void;
  sync(options?: { activeTargetId?: string; recalculateDomain?: boolean }): void;
}

export function defineContrastControl(view?: Window): CustomElementConstructor;
export function createContrastControl(options?: ContrastControlOptions, doc?: Document): ContrastControlElement;
export function bindViewerContrast(toolbar: ViewerToolbarElement, source: ContrastSource, options?: NiivueContrastOptions): () => void;

declare global {
  interface HTMLElementTagNameMap {
    'nd-contrast-control': ContrastControlElement;
  }
}
