/**
 * Holds the load of the next MRI (a file named *T1w*) until the test calls window.releaseMri():
 * while the app reads the file ("read", which window.failMri() fails instead), before the viewer's
 * worker gets it to draw ("drawn"), or before the result is laid over it ("overlaid").
 * Stage "mask" holds the next mask file (*mask*) while it is read.
 * Stage "tissue" holds a mask sent to the slide preview worker.
 * window.mriHeld says that the load got there; window.holdMriAgain() holds the next one as well.
 */
export function holdMri(page, stage = "read") {
  return page.addInitScript((stage) => {
    const { arrayBuffer, slice } = Blob.prototype;
    const { postMessage } = Worker.prototype;
    let released;
    let maskTagged = false;
    window.holdMriAgain = () => {
      window.mriHeld = false;
      maskTagged = false;
      released = new Promise((resolve, reject) => {
        window.releaseMri = resolve;
        window.failMri = () => reject(new Error("The file could not be found."));
      });
    };
    window.holdMriAgain();
    const isMri = (file) => file instanceof File && /T1w/.test(file.name);
    const isMask = (file) => file instanceof File && /mask/i.test(file.name);
    const holds = (at) => {
      if (at !== stage) return false;
      window.mriHeld = true;
      return true;
    };
    Blob.prototype.slice = function heldSlice(...args) {
      const part = slice.apply(this, args);
      if (stage === "mask" && isMask(this) && !maskTagged) {
        maskTagged = true;
        part._heldMask = true;
      }
      return part;
    };
    Blob.prototype.arrayBuffer = async function held() {
      if (isMri(this) && holds("read")) await released;
      else if ((this._heldMask || (isMask(this) && !maskTagged)) && holds("mask")) {
        maskTagged = true;
        await released;
      }
      return arrayBuffer.call(this);
    };
    let drawing = false;
    Worker.prototype.postMessage = function held(message, ...rest) {
      const drawn = isMri(message?.url);
      drawing ||= drawn;
      if ((drawn && holds("drawn")) || (drawing && message?.type === "overlay" && holds("overlaid"))
        || (isMask(message?.file) && holds("tissue"))) {
        void released.then(() => postMessage.call(this, message, ...rest));
      } else postMessage.call(this, message, ...rest);
    };
  }, stage);
}
