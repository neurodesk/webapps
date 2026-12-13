import { analyzeTree } from '@neurodesk/genomics-core/newick';

self.onmessage = async (event) => {
  const { id, file, metadataFile, options } = event.data;
  try {
    self.postMessage({ type: 'progress', id, fraction: 0.3, message: `Parsing ${file.name}…` });
    const result = await analyzeTree(file, {
      metadataFile: metadataFile || null,
      ...options,
    });
    // Strip the nested `root` object before postMessage: structured clone is recursive
    // and can overflow the stack on 6,000+ tip ladder trees, whereas the main thread only
    // consumes flat `layout.nodes`, `layout.edges`, `tips`, and `newick`.
    const { root: _dropRoot, ...payload } = result;
    self.postMessage({ type: 'done', id, result: payload });
  } catch (error) {
    self.postMessage({ type: 'error', id, message: error?.message || String(error) });
  }
};
