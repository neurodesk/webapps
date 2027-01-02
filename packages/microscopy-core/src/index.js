// Isomorphic (DOM-free, Node-builtin-free) barrel for @neurodesk/microscopy-core.
// Import `@neurodesk/microscopy-core/tiff-node` for Node-only TIFF I/O and
// `@neurodesk/microscopy-core/workspace` for browser workspace mounting.
export * from './image-io.js';
export * from './niivue.js';
export * from './segmentation.js';
export { stemName } from './metadata.js';
