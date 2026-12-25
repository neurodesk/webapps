/**
 * Holds the load of the next MRI (a file named *T1w*) until the test calls window.releaseMri(), or
 * window.failMri() to fail it: while the app reads the file ("read"), or later, before the viewer's
 * worker gets it to draw ("drawn"). window.mriHeld says that the load got there.
 */
export function holdMri(page, stage = "read") {
  return page.addInitScript((stage) => {
    const { arrayBuffer } = Blob.prototype;
    const { postMessage } = Worker.prototype;
    const released = new Promise((resolve, reject) => {
      window.releaseMri = resolve;
      window.failMri = () => reject(new Error("The file could not be found."));
    });
    const holds = (at, file) => {
      if (at !== stage || !(file instanceof File) || !/T1w/.test(file.name)) return false;
      window.mriHeld = true;
      return true;
    };
    File.prototype.arrayBuffer = async function held() {
      if (holds("read", this)) await released;
      return arrayBuffer.call(this);
    };
    Worker.prototype.postMessage = function held(message, ...rest) {
      if (holds("drawn", message?.url)) void released.then(() => postMessage.call(this, message, ...rest));
      else postMessage.call(this, message, ...rest);
    };
  }, stage);
}
