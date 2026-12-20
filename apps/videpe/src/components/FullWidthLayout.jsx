// Flex column occupying the remaining viewport below the shared Neurodesk app bar
// (or full svh in standalone dev/test without the app bar) so SplitPane resolves a
// definite height and <footer id="status"> sits flush at the bottom of the window.
export const FullWidthLayout = ({ children, containerRef }) => (
  <div
    ref={containerRef}
    className="w-full flex-1 min-h-0 flex flex-col"
  >
    {children}
  </div>
);
