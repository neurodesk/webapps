/** navigator.gpu as a browser would show it: absent (null), or an adapter with these buffer limits. */
export async function fakeGpu(page, maxBufferBytes) {
  await page.addInitScript((limit) => {
    const gpu = limit === null ? undefined : {
      requestAdapter: async () => ({ limits: { maxBufferSize: limit, maxStorageBufferBindingSize: limit } }),
    };
    Object.defineProperty(Navigator.prototype, "gpu", { configurable: true, get: () => gpu });
  }, maxBufferBytes);
}
