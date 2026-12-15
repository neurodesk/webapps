// The quality-control image viewer behind the Study table. NiiVue is created with the page
// (the toolbar's contrast control needs it) but takes the canvas only when a saved series is
// first viewed, so a study can be read, planned and saved without a graphics context.
import NiiVueGPU, { SLICE_TYPE } from "@niivue/niivue";
import { createNiivueVolumePreview, createVolumeComparison } from "@neurodesk/webapp-components/ui";
import { createNiivueAdapter, registerViewer } from "@neurodesk/webapp-components/automation";

const SLICE_TYPES = {
  multiplanar: SLICE_TYPE.MULTIPLANAR,
  axial: SLICE_TYPE.AXIAL,
  coronal: SLICE_TYPE.CORONAL,
  sagittal: SLICE_TYPE.SAGITTAL,
  render: SLICE_TYPE.RENDER,
};

export const IMAGE_VIEWS = Object.freeze(Object.keys(SLICE_TYPES));

const createViewer = () => new NiiVueGPU({ isDragDropEnabled: false, backgroundColor: [0, 0, 0, 1] });

/**
 * @param {{ canvas: HTMLCanvasElement, emptyState: HTMLElement, onError: (error: Error) => void }} options
 */
export function createQcViewer({ canvas, emptyState, onError }) {
  const nv = createViewer();
  let ready = null;
  let view = "multiplanar";
  let shown = 0;

  // attachTo() takes WebGPU and falls back to WebGL2; it rejects only when neither works.
  function attach() {
    ready ??= nv.attachTo(canvas.id).then(() => {
      nv.sliceType = SLICE_TYPES[view];
      nv.isLegendVisible = false;
      registerViewer("main", createNiivueAdapter(nv));
    }).catch(error => {
      ready = null;
      throw new Error("This browser cannot start the image viewer. It needs WebGL2 or WebGPU.", { cause: error });
    });
    return ready;
  }

  const comparison = createVolumeComparison({ viewer: nv, canvas, createViewer, onError });
  // The preview queue waits for `ready`, so it gets a promise that attaches on first use.
  const preview = createNiivueVolumePreview({
    viewer: nv,
    ready: { then: (resolve, reject) => attach().then(resolve, reject) },
    emptyState,
  });

  return {
    nv,
    /** Show one saved image. Returns a token that `isCurrent` checks after later awaits. */
    async show(file) {
      const token = ++shown;
      comparison.setOriginal(null);
      await preview({ file });
      return token;
    },
    isCurrent: token => token === shown,
    /** Offer the side-by-side check against the unprocessed image, or withdraw it with `null`. */
    setOriginal(file) {
      comparison.setOriginal(file);
    },
    setView(id) {
      if (!Object.hasOwn(SLICE_TYPES, id)) return;
      view = id;
      if (ready) nv.sliceType = SLICE_TYPES[id];
    },
    setBusy(busy) {
      comparison.setBusy(busy);
    },
    /** Leave the image for the Study table: the comparison closes, the image stays loaded. */
    leave() {
      comparison.close();
    },
    /** Drop every image, as Clear study and a new run require. */
    async clear() {
      shown++;
      comparison.setOriginal(null);
      if (ready) await preview(null);
    },
  };
}
