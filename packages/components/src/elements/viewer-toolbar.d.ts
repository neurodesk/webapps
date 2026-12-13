import type { ContrastSource, NiivueContrastOptions } from '../viewer/contrast.js';
import type { ContrastControlElement } from './contrast-control.js';

export interface ViewerToolbarOptions {
  deferUntilImage?: boolean;
  views?: false | { id: string; label: string; active?: boolean; disabled?: boolean; hidden?: boolean; buttonId?: string; onClick?(event: MouseEvent): void }[];
  viewsLabel?: string;
  contrast?: boolean | ContrastSource;
  contrastOptions?: NiivueContrastOptions;
  window?: boolean;
  overlay?: boolean;
  colormap?: boolean;
  download?: boolean;
  screenshot?: boolean;
  screenshotLabel?: string;
  screenshotAriaLabel?: string;
  actions?: HTMLElement[];
}

export interface ToolbarControls {
  contrastToggle: HTMLButtonElement;
  windowMin: HTMLInputElement;
  windowMax: HTMLInputElement;
  rangeMin: HTMLInputElement;
  rangeMax: HTMLInputElement;
  rangeSelected: HTMLDivElement;
  resetWindow: HTMLButtonElement;
  overlayOpacityControl: HTMLLabelElement;
  overlayOpacity: HTMLInputElement;
  overlayOpacityValue: HTMLSpanElement;
  colormapSelect: HTMLSelectElement;
  downloadCurrentVolume: HTMLButtonElement;
  screenshotViewer: HTMLButtonElement;
}

export interface ViewerToolbarElement extends HTMLElement {
  options: ViewerToolbarOptions;
  readonly viewTabs: HTMLDivElement;
  readonly actions: HTMLDivElement;
  readonly contrast: ContrastControlElement | null;
  control<K extends keyof ToolbarControls>(name: K): ToolbarControls[K] | null;
  setActive(id: string): void;
  updateContrastLayout(): void;
}

export function defineViewerToolbar(view?: Window): CustomElementConstructor;
export function createViewerToolbar(config?: ViewerToolbarOptions, doc?: Document): ViewerToolbarElement;

declare global {
  interface HTMLElementTagNameMap {
    'nd-viewer-toolbar': ViewerToolbarElement;
  }
}
