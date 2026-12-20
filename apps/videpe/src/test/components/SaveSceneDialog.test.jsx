import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SaveSceneDialog } from '@/components/SaveSceneDialog';

const setup = (props) => {
  const onSave = vi.fn();
  const onCancel = vi.fn();
  render(
    <SaveSceneDialog
      defaultName="sub-01_task-rest"
      onSave={onSave}
      onCancel={onCancel}
      {...props}
    />
  );
  return { onSave, onCancel, input: screen.getByLabelText('Name') };
};

describe('SaveSceneDialog', () => {
  it('starts with the default name selected, so typing replaces it', async () => {
    const { onSave, input } = setup();
    expect(input).toHaveFocus();
    await userEvent.keyboard('Seizure onset{Enter}');
    expect(onSave).toHaveBeenCalledExactlyOnceWith('Seizure onset');
  });

  it('shows the name of the file', async () => {
    const { input } = setup();
    expect(screen.getByText('Saved file:')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(1); // no montage
    expect(screen.getByText('sub-01_task-rest.videpe.json')).toBeInTheDocument();
    await userEvent.type(input, ' 2');
    expect(screen.getByText('sub-01_task-rest_2.videpe.json')).toBeInTheDocument();
  });

  it('shows the montage file too, when one is saved', () => {
    setup({ hasMontageFile: true });
    expect(screen.getByText('Saved files:')).toBeInTheDocument();
    expect(screen.getByText('sub-01_task-rest.mtg')).toBeInTheDocument();
    expect(screen.getByText(/in the same folder/)).toBeInTheDocument();
  });

  it("can't be saved without a name", async () => {
    const { input } = setup();
    await userEvent.clear(input);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('cancels with the button and with Escape', async () => {
    const { onCancel } = setup();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(2);
  });
});
