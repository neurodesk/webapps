import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { SplitPane } from '@/components/SplitPane';

const renderPane = (props = {}) =>
  render(
    <SplitPane
      leftLabel="EEG"
      rightLabel="Imaging"
      left={<div>Left content</div>}
      right={<div>Right content</div>}
      {...props}
    />
  );

// The h2 is inside the header div, which is inside the panel div
const getLeftHeader = () => screen.getByRole('heading', { name: 'EEG' }).parentElement;
const getRightHeader = () => screen.getByRole('heading', { name: 'Imaging' }).parentElement;
const getLeftPanel = () => getLeftHeader().parentElement;
const getRightPanel = () => getRightHeader().parentElement;
const getDivider = () => document.querySelector('.cursor-col-resize');

describe('SplitPane — initial render', () => {
  it('renders both panel labels', () => {
    renderPane();
    expect(screen.getByRole('heading', { name: 'EEG' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Imaging' })).toBeInTheDocument();
  });

  it('renders left and right content', () => {
    renderPane();
    expect(screen.getByText('Left content')).toBeInTheDocument();
    expect(screen.getByText('Right content')).toBeInTheDocument();
  });

  it('starts at 50/50 split', () => {
    renderPane();
    expect(getLeftPanel().style.width).toBe('50%');
    expect(getRightPanel().style.width).toBe('50%');
  });

  it('shows the divider', () => {
    renderPane();
    expect(getDivider()).toBeInTheDocument();
  });

  it('left panel is DOM-first (order 1), right panel is order 3', () => {
    renderPane();
    expect(getLeftPanel().style.order).toBe('1');
    expect(getRightPanel().style.order).toBe('3');
  });

  it('honours a custom defaultSplitPercent', () => {
    renderPane({ defaultSplitPercent: 35 });
    expect(getLeftPanel().style.width).toBe('35%');
    expect(getRightPanel().style.width).toBe('65%');
  });
});

describe('SplitPane — unrelated mouseup', () => {
  // Regression test: the drag-end handler listens on window, so it must ignore a mouseup
  // without a divider drag (e.g. releasing an unrelated drag) instead of resetting the split
  it('does not change the split when a mouseup fires without a prior divider drag', () => {
    renderPane({ defaultSplitPercent: 35 });
    fireEvent.mouseUp(window);
    expect(getLeftPanel().style.width).toBe('35%');
    expect(getRightPanel().style.width).toBe('65%');
  });
});

describe('SplitPane — layout (a scene)', () => {
  const pane = (layout) => (
    <SplitPane leftLabel="EEG" rightLabel="Imaging" left={null} right={null} layout={layout} />
  );

  it('maximizes the panel of a new layout, and restores both for one without', () => {
    const { rerender } = render(pane(null));
    rerender(pane({ maximized: 'right' }));
    expect(getRightPanel().style.width).toBe('100%');
    rerender(pane({ maximized: null }));
    expect(getRightPanel().style.width).toBe('50%');
  });

  it("is only a start: the user's choice stays until the next layout", () => {
    const layout = { maximized: 'left' };
    const { rerender } = render(pane(layout));
    fireEvent.click(within(getLeftHeader()).getByRole('button', { name: 'Restore' }));
    rerender(pane(layout));
    expect(getLeftPanel().style.width).toBe('50%');
    rerender(pane({ ...layout })); // the same scene, opened again
    expect(getLeftPanel().style.width).toBe('100%');
    rerender(pane(null)); // no scene any more: nothing changes
    expect(getLeftPanel().style.width).toBe('100%');
  });

  it('sizes and swaps the panels, and goes back to the defaults for a layout without', () => {
    const { rerender } = render(pane({ maximized: null, leftPercent: 70, swapped: true }));
    expect(getLeftPanel().style.width).toBe('70%'); // also when it's shown on the right
    expect(getLeftPanel().style.order).toBe('3');
    rerender(pane({ maximized: null, leftPercent: null, swapped: false }));
    expect(getLeftPanel().style.width).toBe('50%');
    expect(getLeftPanel().style.order).toBe('1');
  });

  it('gives its layout, to save in a scene', () => {
    const getLayoutRef = { current: null };
    const paneWithRef = (layout) => (
      <SplitPane
        leftLabel="EEG"
        rightLabel="Imaging"
        left={null}
        right={null}
        layout={layout}
        getLayoutRef={getLayoutRef}
      />
    );
    const { rerender } = render(paneWithRef(null));
    expect(getLayoutRef.current()).toEqual({ maximized: null, leftPercent: 50, swapped: false });
    const layout = { maximized: 'right', leftPercent: 70, swapped: true };
    rerender(paneWithRef(layout));
    expect(getLayoutRef.current()).toEqual(layout);
  });

  it("keeps the panels' minimum width", () => {
    const { rerender } = render(pane({ maximized: null, leftPercent: 95, swapped: false }));
    expect(getLeftPanel().style.width).toBe('75%');
    rerender(pane({ maximized: null, leftPercent: 5, swapped: true }));
    expect(getLeftPanel().style.width).toBe('25%');
  });

  it("keeps the layout's split after a click on the divider that doesn't move it", () => {
    render(pane({ maximized: null, leftPercent: 70, swapped: false }));
    fireEvent.mouseDown(getDivider());
    fireEvent.mouseUp(window);
    expect(getLeftPanel().style.width).toBe('70%');
  });
});

describe('SplitPane — maximize', () => {
  it('maximizing left sets left to 100% and right to 0%', () => {
    renderPane();
    fireEvent.click(within(getLeftHeader()).getByRole('button', { name: 'Maximize' }));
    expect(getLeftPanel().style.width).toBe('100%');
    expect(getRightPanel().style.width).toBe('0%');
  });

  it('maximizing right sets right to 100% and left to 0%', () => {
    renderPane();
    fireEvent.click(within(getRightHeader()).getByRole('button', { name: 'Maximize' }));
    expect(getRightPanel().style.width).toBe('100%');
    expect(getLeftPanel().style.width).toBe('0%');
  });

  it('clicking maximize again restores both panels to 50%', () => {
    renderPane();
    const leftHeader = getLeftHeader();
    fireEvent.click(within(leftHeader).getByRole('button', { name: 'Maximize' }));
    fireEvent.click(within(leftHeader).getByRole('button', { name: 'Restore' }));
    expect(getLeftPanel().style.width).toBe('50%');
    expect(getRightPanel().style.width).toBe('50%');
  });

  it('hides the divider when maximized', () => {
    renderPane();
    fireEvent.click(within(getLeftHeader()).getByRole('button', { name: 'Maximize' }));
    expect(getDivider()).not.toBeInTheDocument();
  });

  it('hides the swap button when maximized', () => {
    renderPane();
    fireEvent.click(within(getLeftHeader()).getByRole('button', { name: 'Maximize' }));
    expect(screen.queryByTitle('Swap panels')).not.toBeInTheDocument();
  });
});

describe('SplitPane — double-click on a panel header', () => {
  it('maximizes the panel on a double-click on empty header space, and restores it on another', () => {
    renderPane();
    fireEvent.doubleClick(getRightHeader());
    expect(getRightPanel().style.width).toBe('100%');

    fireEvent.doubleClick(getRightHeader());
    expect(getRightPanel().style.width).toBe('50%');
  });

  it('also maximizes on a double-click on the panel title', () => {
    renderPane();
    fireEvent.doubleClick(screen.getByRole('heading', { name: 'EEG' }));
    expect(getLeftPanel().style.width).toBe('100%');
  });

  it('ignores a double-click on the header buttons', () => {
    renderPane();
    fireEvent.doubleClick(within(getLeftHeader()).getByTitle('Swap panels'));
    expect(getLeftPanel().style.width).toBe('50%');
  });

  it('mentions the double-click in the maximize and restore tooltips', () => {
    renderPane();
    const maximize = within(getLeftHeader()).getByRole('button', { name: 'Maximize' });
    expect(maximize).toHaveAttribute('title', 'Maximize (or double-click the header)');

    fireEvent.click(maximize);
    expect(within(getLeftHeader()).getByRole('button', { name: 'Restore' })).toHaveAttribute(
      'title',
      'Restore (or double-click the header)'
    );
  });
});

describe('SplitPane — swap', () => {
  it('swap button reverses the CSS order of both panels', () => {
    renderPane();
    fireEvent.click(within(getLeftHeader()).getByTitle('Swap panels'));
    expect(getLeftPanel().style.order).toBe('3');
    expect(getRightPanel().style.order).toBe('1');
  });

  it('swapping twice restores original order', () => {
    renderPane();
    const swapBtn = within(getLeftHeader()).getByTitle('Swap panels');
    fireEvent.click(swapBtn);
    fireEvent.click(swapBtn);
    expect(getLeftPanel().style.order).toBe('1');
    expect(getRightPanel().style.order).toBe('3');
  });

  it('calls onSwapChange with the new swapped state', () => {
    const onSwapChange = vi.fn();
    renderPane({ onSwapChange });
    fireEvent.click(within(getLeftHeader()).getByTitle('Swap panels'));
    expect(onSwapChange).toHaveBeenCalledWith(true);
  });

  it('calls onSwapChange(false) when swapping back', () => {
    const onSwapChange = vi.fn();
    renderPane({ onSwapChange });
    const swapBtn = within(getLeftHeader()).getByTitle('Swap panels');
    fireEvent.click(swapBtn);
    fireEvent.click(swapBtn);
    expect(onSwapChange).toHaveBeenLastCalledWith(false);
  });
});

describe('SplitPane — reset buttons', () => {
  it('calls onLeftReset when the left X button is clicked', () => {
    const onLeftReset = vi.fn();
    renderPane({ onLeftReset });
    fireEvent.click(within(getLeftHeader()).getByTitle('Reset viewer'));
    expect(onLeftReset).toHaveBeenCalledOnce();
  });

  it('calls onRightReset when the right X button is clicked', () => {
    const onRightReset = vi.fn();
    renderPane({ onRightReset });
    fireEvent.click(within(getRightHeader()).getByTitle('Reset viewer'));
    expect(onRightReset).toHaveBeenCalledOnce();
  });

  it('does not show a reset button on the left when onLeftReset is not provided', () => {
    renderPane({ onRightReset: vi.fn() });
    expect(within(getLeftHeader()).queryByTitle('Reset viewer')).not.toBeInTheDocument();
  });

  it('does not show a reset button on the right when onRightReset is not provided', () => {
    renderPane({ onLeftReset: vi.fn() });
    expect(within(getRightHeader()).queryByTitle('Reset viewer')).not.toBeInTheDocument();
  });
});

describe('SplitPane — mouse drag', () => {
  // The container is 1000×800 at the origin, so a clientX/clientY maps straight to a percentage
  const setupDrag = (props) => {
    renderPane(props);
    vi.spyOn(getLeftPanel().parentElement, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 1000,
      height: 800,
    });
    // run the drag's animation frame right away
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb();
      return 1;
    });
  };

  afterEach(() => vi.restoreAllMocks());

  it('resizes the panels to follow the pointer', () => {
    setupDrag();
    fireEvent.mouseDown(getDivider());
    fireEvent.mouseMove(window, { clientX: 300 });
    fireEvent.mouseUp(window);
    expect(getLeftPanel().style.width).toBe('30%');
    expect(getRightPanel().style.width).toBe('70%');
  });

  it('keeps each panel at 25% or more', () => {
    setupDrag();
    fireEvent.mouseDown(getDivider());
    fireEvent.mouseMove(window, { clientX: 50 });
    fireEvent.mouseUp(window);
    expect(getLeftPanel().style.width).toBe('25%');
  });

  it('sizes the panels the other way round when they are swapped', () => {
    setupDrag();
    fireEvent.click(within(getLeftHeader()).getByTitle('Swap panels'));
    fireEvent.mouseDown(getDivider());
    fireEvent.mouseMove(window, { clientX: 300 });
    fireEvent.mouseUp(window);
    // the right panel is shown first, so it gets the 30%
    expect(getRightPanel().style.width).toBe('30%');
    expect(getLeftPanel().style.width).toBe('70%');
  });

  it('highlights the divider while it is dragged', () => {
    setupDrag();
    fireEvent.mouseDown(getDivider());
    expect(getDivider()).toHaveClass('bg-primary');
    fireEvent.mouseUp(window);
    expect(getDivider()).not.toHaveClass('bg-primary');
  });

  // e.g. a touchpad tap on the divider: there's no move to take a position from
  it('keeps a custom default split when the divider is pressed and released without moving', () => {
    setupDrag({ defaultSplitPercent: 27 });
    fireEvent.mouseDown(getDivider());
    fireEvent.mouseUp(window);
    expect(getLeftPanel().style.width).toBe('27%');
  });

  it('resets to the default split when the divider is double-clicked', () => {
    setupDrag({ defaultSplitPercent: 27 });
    fireEvent.mouseDown(getDivider());
    fireEvent.mouseMove(window, { clientX: 600 });
    fireEvent.mouseUp(window);
    // two clicks, which a double tap also sends
    fireEvent.click(getDivider());
    fireEvent.click(getDivider());
    expect(getLeftPanel().style.width).toBe('27%');
  });

  // the drag state must be reset too, or a still click would bring back the dragged split
  it('keeps the default split after a reset when the divider is clicked without moving', () => {
    setupDrag({ defaultSplitPercent: 27 });
    fireEvent.mouseDown(getDivider());
    fireEvent.mouseMove(window, { clientX: 600 });
    fireEvent.mouseUp(window);
    fireEvent.click(getDivider());
    fireEvent.click(getDivider());
    fireEvent.mouseDown(getDivider());
    fireEvent.mouseUp(window);
    expect(getLeftPanel().style.width).toBe('27%');
  });

  it('stops following the pointer once the drag ends', () => {
    setupDrag();
    fireEvent.mouseDown(getDivider());
    fireEvent.mouseMove(window, { clientX: 300 });
    fireEvent.mouseUp(window);
    fireEvent.mouseMove(window, { clientX: 600 });
    expect(getLeftPanel().style.width).toBe('30%');
  });

  it('drags along the height when the panels are stacked on a narrow screen', () => {
    const innerWidth = window.innerWidth;
    window.innerWidth = 500;
    try {
      setupDrag();
      fireEvent.mouseDown(document.querySelector('.cursor-row-resize'));
      fireEvent.mouseMove(window, { clientY: 200 });
      fireEvent.mouseUp(window);
      expect(getLeftPanel().style.flexGrow).toBe('25');
      expect(getRightPanel().style.flexGrow).toBe('75');
    } finally {
      window.innerWidth = innerWidth;
    }
  });
});

describe('SplitPane — touch drag', () => {
  it('highlights the divider while it is dragged and stops when the touch ends', () => {
    renderPane();
    fireEvent.touchStart(getDivider(), { touches: [{ clientX: 0, clientY: 0 }] });
    expect(getDivider()).toHaveClass('bg-primary');
    fireEvent.touchEnd(window);
    expect(getDivider()).not.toHaveClass('bg-primary');
  });

  it('stops the drag when the touch is cancelled (e.g. by a system gesture)', () => {
    renderPane();
    fireEvent.touchStart(getDivider(), { touches: [{ clientX: 0, clientY: 0 }] });
    fireEvent.touchCancel(window); // no touchend follows a cancelled touch
    expect(getDivider()).not.toHaveClass('bg-primary');
  });
});
