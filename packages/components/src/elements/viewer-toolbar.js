import { createContrastControl } from './contrast-control.js';
import { createViewerToolbar as createToolbar, defineViewerToolbar as defineToolbar } from './viewer-toolbar-base.js';

export function defineViewerToolbar(view) {
  return defineToolbar(view, createContrastControl);
}

export function createViewerToolbar(config, doc) {
  return createToolbar(config, doc, createContrastControl);
}
