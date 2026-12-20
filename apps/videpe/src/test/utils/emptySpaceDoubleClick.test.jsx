import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { emptySpaceDoubleClickProps } from '@/utils/emptySpaceDoubleClick';

// A double-click zone holding plain text, the things that don't count as empty space, and an
// icon inside a button (the click target is then the icon, not the button)
const renderZone = (action = vi.fn()) => {
  render(
    <div data-testid="zone" {...emptySpaceDoubleClickProps(action)}>
      <span>Label</span>
      <button type="button">
        <svg data-testid="button-icon" />
      </button>
      <a href="#x">Link</a>
      <input aria-label="Input" />
      <p className="select-text">Selectable text</p>
      <span data-no-double-click>Drag handle</span>
    </div>
  );
  return action;
};

describe('emptySpaceDoubleClickProps', () => {
  it('runs the action on a double-click on the zone itself', () => {
    const action = renderZone();
    fireEvent.doubleClick(screen.getByTestId('zone'));
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('runs the action on a double-click on plain text in the zone', () => {
    const action = renderZone();
    fireEvent.doubleClick(screen.getByText('Label'));
    expect(action).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a button', () => screen.getByRole('button')],
    ['an icon inside a button', () => screen.getByTestId('button-icon')],
    ['a link', () => screen.getByRole('link')],
    ['an input', () => screen.getByRole('textbox')],
    ['selectable text', () => screen.getByText('Selectable text')],
    ['an element marked data-no-double-click', () => screen.getByText('Drag handle')],
  ])('ignores a double-click on %s', (_, getTarget) => {
    const action = renderZone();
    fireEvent.doubleClick(getTarget());
    expect(action).not.toHaveBeenCalled();
  });

  // fireEvent returns false when the event's default action was prevented
  it("stops the browser from selecting a word on a double-click's second press on empty space", () => {
    renderZone();
    expect(fireEvent.mouseDown(screen.getByText('Label'), { detail: 2 })).toBe(false);
  });

  it('leaves single presses and presses on buttons alone', () => {
    renderZone();
    expect(fireEvent.mouseDown(screen.getByText('Label'), { detail: 1 })).toBe(true);
    expect(fireEvent.mouseDown(screen.getByRole('button'), { detail: 2 })).toBe(true);
  });
});
