import type { ViewerToolbarElement, ViewerToolbarOptions } from './viewer-toolbar.js';
import type { createContrastControl } from './contrast-control.js';

export type { ViewerToolbarElement, ViewerToolbarOptions, ToolbarControls } from './viewer-toolbar.js';
export function defineViewerToolbar(view?: Window, contrastFactory?: typeof createContrastControl): CustomElementConstructor;
export function createViewerToolbar(config?: ViewerToolbarOptions, doc?: Document, contrastFactory?: typeof createContrastControl): ViewerToolbarElement;
