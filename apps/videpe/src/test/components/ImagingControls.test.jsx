import { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ImagingControls as ImagingControlsComponent } from '@/components/ImagingControls';
import { DEFAULT_MESH_XRAY } from '@/utils/NiiViewer.utils';

// ImagingControls with the open card kept here, as NiiViewer's layer state does, so the tests can
// open cards. Every other change only goes to the test's onSettingChange.
function ImagingControls({ entries, onSettingChange, ...props }) {
  const [openUrl, setOpenUrl] = useState(null);
  const handleSettingChange = (url, key, value) => {
    if (key === 'expanded') setOpenUrl(value ? url : null);
    else onSettingChange(url, key, value);
  };
  return (
    <ImagingControlsComponent
      {...props}
      entries={entries.map((entry) => ({
        ...entry,
        settings: { ...entry.settings, expanded: entry.url === openUrl },
      }))}
      onSettingChange={handleSettingChange}
    />
  );
}

const makeVolume = (type, url) => ({ type, url });

const makeSettings = (overrides = {}) => ({
  visible: true,
  opacity: 1.0,
  meshXRay: 1,
  nodeScale: 4,
  edgeScale: 0.5,
  colormap: 'gray',
  invert: false,
  showColorbar: false,
  cal_min: 0,
  cal_max: 1,
  ...overrides,
});

// Pairs each layer with the given settings into the entry shape ImagingControls receives from
// NiiViewer ({ url, layer, settings }, see layerState.js) — the test picks the settings; unlike
// layerState's own makeEntries, no defaults are involved.
const toEntries = (layers, settings) =>
  layers.map((layer, i) => ({ url: layer.url, layer, settings: settings[i] }));

// Helper to render the component with default props and allow overrides
const renderControls = (layers, settings, onSettingChange = vi.fn(), onDeleteLayer = vi.fn()) =>
  render(
    <ImagingControls
      entries={toEntries(layers, settings)}
      onSettingChange={onSettingChange}
      onDeleteLayer={onDeleteLayer}
    />
  );

describe('ImagingControls', () => {
  // jsdom has no layout, so the scrolling is checked on the classes
  it('scrolls the card list when it is taller than the space it gets', () => {
    renderControls([makeVolume('MRI', '/mri.nii')], [makeSettings()]);
    expect(screen.getByTestId('layer-card-list')).toHaveClass('overflow-y-auto', 'min-h-0');
  });

  it('caps the card list at a height that still fits one fully expanded card', () => {
    renderControls([makeVolume('MRI', '/mri.nii')], [makeSettings()]);
    expect(screen.getByTestId('layer-card-list')).toHaveClass('max-h-[calc(9.25rem_+_8px)]');
  });

  describe('header row', () => {
    it('renders one card per volume showing the volume label', () => {
      renderControls(
        [makeVolume('MRI', '/mri.nii'), makeVolume('PET', '/pet.nii')],
        [makeSettings(), makeSettings({ colormap: 'viridis' })]
      );
      expect(screen.getByText('MRI')).toBeInTheDocument();
      expect(screen.getByText('PET')).toBeInTheDocument();
    });

    it('renders subtype with a dash prefix in muted style when subtype is present', () => {
      renderControls([{ type: 'MRI', subtype: 'T1w', url: '/t1w.nii' }], [makeSettings()]);
      expect(screen.getByText('MRI')).toBeInTheDocument();
      const subtypeEl = screen.getByText('- T1w');
      expect(subtypeEl).toBeInTheDocument();
      expect(subtypeEl).toHaveClass('text-foreground/60');
    });

    it('shows only type when subtype is null', () => {
      renderControls(
        [{ type: 'PET', subtype: null, url: '/pet.nii' }],
        [makeSettings({ colormap: 'viridis' })]
      );
      expect(screen.getByText('PET')).toBeInTheDocument();
    });

    it('falls back to "Volume N" when volume has no type', () => {
      renderControls([{ url: '/scan.nii' }], [makeSettings()]);
      expect(screen.getByText('Layer 1')).toBeInTheDocument();
    });

    it('shows Hide button when volume is visible', () => {
      renderControls([makeVolume('MRI', '/mri.nii')], [makeSettings({ visible: true })]);
      expect(screen.getByRole('button', { name: /hide.*mri/i })).toBeInTheDocument();
    });

    it('shows Show button when volume is hidden', () => {
      renderControls([makeVolume('MRI', '/mri.nii')], [makeSettings({ visible: false })]);
      expect(screen.getByRole('button', { name: /show.*mri/i })).toBeInTheDocument();
    });

    it('calls onSettingChange with visible=false when clicking Hide', async () => {
      const onSettingChange = vi.fn();
      renderControls([makeVolume('MRI', '/mri.nii')], [makeSettings()], onSettingChange);
      await userEvent.click(screen.getByRole('button', { name: /hide.*mri/i }));
      expect(onSettingChange).toHaveBeenCalledWith('/mri.nii', 'visible', false);
    });

    it('calls onSettingChange with visible=true when clicking Show', async () => {
      const onSettingChange = vi.fn();
      renderControls(
        [makeVolume('MRI', '/mri.nii')],
        [makeSettings({ visible: false })],
        onSettingChange
      );
      await userEvent.click(screen.getByRole('button', { name: /show.*mri/i }));
      expect(onSettingChange).toHaveBeenCalledWith('/mri.nii', 'visible', true);
    });
  });

  describe('expand / collapse', () => {
    it("opens the card whose settings say so, and reports the button's click as a setting", async () => {
      const onSettingChange = vi.fn();
      const layers = [makeVolume('MRI', '/mri.nii'), makeVolume('PET', '/pet.nii')];
      render(
        <ImagingControlsComponent
          entries={toEntries(layers, [makeSettings(), makeSettings({ expanded: true })])}
          onSettingChange={onSettingChange}
          onDeleteLayer={vi.fn()}
        />
      );
      await userEvent.click(screen.getByRole('button', { name: 'Expand layer: MRI' }));
      expect(onSettingChange).toHaveBeenLastCalledWith('/mri.nii', 'expanded', true);
      await userEvent.click(screen.getByRole('button', { name: 'Collapse layer: PET' }));
      expect(onSettingChange).toHaveBeenLastCalledWith('/pet.nii', 'expanded', false);
    });

    it('expanded controls are not visible by default', () => {
      renderControls([makeVolume('MRI', '/mri.nii')], [makeSettings()]);
      // Controls are always rendered (for the collapse animation) but hidden via aria-hidden on the wrapper
      expect(screen.getByLabelText('MRI opacity').closest('[aria-hidden]')).toHaveAttribute(
        'aria-hidden',
        'true'
      );
    });

    it('clicking Expand shows the controls', async () => {
      renderControls([makeVolume('MRI', '/mri.nii')], [makeSettings()]);
      await userEvent.click(screen.getByRole('button', { name: /expand.*mri/i }));
      expect(screen.getByLabelText('MRI opacity')).toBeInTheDocument();
      expect(screen.getByLabelText('MRI colormap')).toBeInTheDocument();
      expect(screen.getByRole('switch', { name: /invert.*mri/i })).toBeInTheDocument();
      expect(screen.getByRole('switch', { name: /mri.*colorbar/i })).toBeInTheDocument();
    });

    it('clicking Collapse hides the controls again', async () => {
      renderControls([makeVolume('MRI', '/mri.nii')], [makeSettings()]);
      await userEvent.click(screen.getByRole('button', { name: /expand.*mri/i }));
      await userEvent.click(screen.getByRole('button', { name: /collapse.*mri/i }));
      // Controls are always rendered (for the collapse animation) but hidden via aria-hidden on the wrapper
      expect(screen.getByLabelText('MRI opacity').closest('[aria-hidden]')).toHaveAttribute(
        'aria-hidden',
        'true'
      );
    });

    it('expands and collapses on a double-click on the header row', () => {
      renderControls([makeVolume('MRI', '/mri.nii')], [makeSettings()]);
      fireEvent.doubleClick(screen.getByText('MRI'));
      expect(screen.getByRole('button', { name: /collapse.*mri/i })).toBeInTheDocument();

      fireEvent.doubleClick(screen.getByText('MRI'));
      expect(screen.getByRole('button', { name: /expand.*mri/i })).toBeInTheDocument();
    });

    it('mentions the double-click in the expand and collapse tooltips', async () => {
      renderControls([makeVolume('MRI', '/mri.nii')], [makeSettings()]);
      expect(screen.getByRole('button', { name: /expand.*mri/i })).toHaveAttribute(
        'title',
        'Expand layer: MRI (or double-click the header)'
      );
      await userEvent.click(screen.getByRole('button', { name: /expand.*mri/i }));
      expect(screen.getByRole('button', { name: /collapse.*mri/i })).toHaveAttribute(
        'title',
        'Collapse layer: MRI (or double-click the header)'
      );
    });

    it('ignores a double-click on the header buttons and the drag handle', () => {
      renderControls([makeVolume('MRI', '/mri.nii')], [makeSettings()]);
      fireEvent.doubleClick(screen.getByRole('button', { name: /hide layer.*mri/i }));
      fireEvent.doubleClick(screen.getByLabelText(/drag to reorder mri/i));
      expect(screen.getByRole('button', { name: /expand.*mri/i })).toBeInTheDocument();
    });

    it('expanding one card collapses another', async () => {
      renderControls(
        [makeVolume('MRI', '/mri.nii'), makeVolume('PET', '/pet.nii')],
        [makeSettings(), makeSettings({ colormap: 'viridis' })]
      );
      await userEvent.click(screen.getByRole('button', { name: /expand.*mri/i }));
      expect(screen.getByLabelText('MRI opacity')).toBeInTheDocument();

      await userEvent.click(screen.getByRole('button', { name: /expand.*pet/i }));
      // Controls are always rendered (for the collapse animation) but hidden via aria-hidden on the wrapper
      expect(screen.getByLabelText('MRI opacity').closest('[aria-hidden]')).toHaveAttribute(
        'aria-hidden',
        'true'
      );
      expect(screen.getByLabelText('PET opacity').closest('[aria-hidden]')).toHaveAttribute(
        'aria-hidden',
        'false'
      );
    });
  });

  describe('expanded controls', () => {
    // setup does two things: renders one volume and expands it.
    const setup = async (
      volumeType,
      settings,
      onSettingChange = vi.fn(),
      onDeleteVolume = vi.fn()
    ) => {
      renderControls(
        [makeVolume(volumeType, `/${volumeType}.nii`)],
        [settings],
        onSettingChange,
        onDeleteVolume
      );
      // Find the expand button of the just created rendercontrol and click it
      await userEvent.click(
        screen.getByRole('button', { name: new RegExp(`expand.*${volumeType}`, 'i') })
      );
      return { onSettingChange, onDeleteVolume };
    };

    it('opacity slider reflects current opacity as aria-valuenow (0-100)', async () => {
      await setup('MRI', makeSettings({ opacity: 0.6 }));
      expect(screen.getByLabelText('MRI opacity slider')).toHaveAttribute('aria-valuenow', '60');
    });

    it('opacity number input reflects current opacity as a 0–100 integer', async () => {
      await setup('MRI', makeSettings({ opacity: 0.6 }));
      expect(screen.getByLabelText('MRI opacity')).toHaveValue(60);
    });

    it('opacity slider arrow-key change calls onSettingChange with a 0–1 float value', async () => {
      const { onSettingChange } = await setup('MRI', makeSettings({ opacity: 0.5 }));
      const slider = screen.getByLabelText('MRI opacity slider');
      slider.focus();
      fireEvent.keyDown(slider, { key: 'ArrowRight' });
      expect(onSettingChange).toHaveBeenCalledWith('/MRI.nii', 'opacity', 0.51);
    });

    it('opacity number input change calls onSettingChange with rounded 0–1 value', async () => {
      const { onSettingChange } = await setup('MRI', makeSettings({ opacity: 1.0 }));
      fireEvent.change(screen.getByLabelText('MRI opacity'), { target: { value: '75' } });
      expect(onSettingChange).toHaveBeenCalledWith('/MRI.nii', 'opacity', 0.75);
    });

    it('opacity number input clamps to 0–100 on blur', async () => {
      const { onSettingChange } = await setup('MRI', makeSettings({ opacity: 0.5 }));
      fireEvent.change(screen.getByLabelText('MRI opacity'), { target: { value: '150' } });
      fireEvent.blur(screen.getByLabelText('MRI opacity'));
      expect(onSettingChange).toHaveBeenLastCalledWith('/MRI.nii', 'opacity', 1);
    });

    it('opacity slider arrow-key change updates the number input display', async () => {
      await setup('MRI', makeSettings({ opacity: 0.5 }));
      const slider = screen.getByLabelText('MRI opacity slider');
      slider.focus();
      fireEvent.keyDown(slider, { key: 'ArrowLeft' });
      expect(screen.getByLabelText('MRI opacity')).toHaveValue(49);
    });

    it('colormap select reflects current colormap', async () => {
      await setup('PET', makeSettings({ colormap: 'viridis' }));
      expect(screen.getByLabelText('PET colormap')).toHaveValue('viridis');
    });

    it('colormap select change calls onSettingChange', async () => {
      const { onSettingChange } = await setup('MRI', makeSettings({ colormap: 'gray' }));
      await userEvent.selectOptions(screen.getByLabelText('MRI colormap'), 'magma');
      expect(onSettingChange).toHaveBeenCalledWith('/MRI.nii', 'colormap', 'magma');
    });

    it('invert toggle reflects current invert state', async () => {
      await setup('MRI', makeSettings({ invert: false }));
      expect(screen.getByRole('switch', { name: /invert.*mri/i })).toHaveAttribute(
        'aria-checked',
        'false'
      );
    });

    it('invert toggle click calls onSettingChange with toggled value', async () => {
      const { onSettingChange } = await setup('MRI', makeSettings({ invert: false }));
      await userEvent.click(screen.getByRole('switch', { name: /invert.*mri/i }));
      expect(onSettingChange).toHaveBeenCalledWith('/MRI.nii', 'invert', true);
    });

    it('colorbar toggle click calls onSettingChange with toggled value', async () => {
      const { onSettingChange } = await setup('MRI', makeSettings({ showColorbar: false }));
      await userEvent.click(screen.getByRole('switch', { name: /mri.*colorbar/i }));
      expect(onSettingChange).toHaveBeenCalledWith('/MRI.nii', 'showColorbar', true);
    });

    it('the delete volume button is rendered', async () => {
      await setup('MRI', makeSettings());
      expect(screen.getByRole('button', { name: /close/i })).toBeInTheDocument();
    });

    it('delete volume button calls onDeleteVolume', async () => {
      const { onDeleteVolume } = await setup('MRI', makeSettings());
      await userEvent.click(screen.getByRole('button', { name: /close/i }));
      expect(onDeleteVolume).toHaveBeenCalledWith('/MRI.nii');
    });

    it("delete volume button in the 2nd card calls onDeleteVolume with that card's url, not the 1st's", async () => {
      // Mock onDeleteVolume
      const onDeleteVolume = vi.fn();

      // render controls for 2 volumes
      renderControls(
        [makeVolume('MRI', '/mri.nii'), makeVolume('PET', '/pet.nii')],
        [makeSettings(), makeSettings()],
        vi.fn(),
        onDeleteVolume
      );

      // click expand on the 2nd (the PET card)
      await userEvent.click(screen.getByRole('button', { name: /expand.*pet/i }));
      // click the delete volume button
      await userEvent.click(screen.getByRole('button', { name: /close.*pet/i }));
      // expect onDeleteVolume to be called with the PET card's url, not the MRI card's
      expect(onDeleteVolume).toHaveBeenCalledWith('/pet.nii');
      expect(onDeleteVolume).not.toHaveBeenCalledWith('/mri.nii');
    });
  });

  describe('threshold', () => {
    const setup = async (settings, onSettingChange = vi.fn()) => {
      renderControls([makeVolume('MRI', '/mri.nii')], [settings], onSettingChange);
      await userEvent.click(screen.getByRole('button', { name: /expand.*mri/i }));
      return { onSettingChange };
    };

    it('min/max sliders reflect current cal_min/cal_max as aria-valuenow (0-100)', async () => {
      await setup(makeSettings({ cal_min: 0.3, cal_max: 0.8 }));
      expect(screen.getByLabelText('MRI Threshold minimum slider')).toHaveAttribute(
        'aria-valuenow',
        '30'
      );
      expect(screen.getByLabelText('MRI Threshold minimum')).toHaveValue(30);
      expect(screen.getByLabelText('MRI Threshold maximum slider')).toHaveAttribute(
        'aria-valuenow',
        '80'
      );
      expect(screen.getByLabelText('MRI Threshold maximum')).toHaveValue(80);
    });

    it('min slider arrow-key change calls onSettingChange once with both fractions as a cal_range pair', async () => {
      const { onSettingChange } = await setup(makeSettings({ cal_min: 0.2, cal_max: 1 }));
      const minThumb = screen.getByLabelText('MRI Threshold minimum slider');
      minThumb.focus();
      fireEvent.keyDown(minThumb, { key: 'ArrowRight' });
      expect(onSettingChange).toHaveBeenCalledWith('/mri.nii', 'cal_range', [0.21, 1]);
    });

    it('max slider arrow-key change calls onSettingChange once with both fractions as a cal_range pair', async () => {
      const { onSettingChange } = await setup(makeSettings({ cal_min: 0, cal_max: 0.7 }));
      const maxThumb = screen.getByLabelText('MRI Threshold maximum slider');
      maxThumb.focus();
      fireEvent.keyDown(maxThumb, { key: 'ArrowLeft' });
      expect(onSettingChange).toHaveBeenCalledWith('/mri.nii', 'cal_range', [0, 0.69]);
    });

    it('max number input change calls onSettingChange with a 0-1 fraction', async () => {
      const { onSettingChange } = await setup(makeSettings({ cal_min: 0, cal_max: 1 }));
      fireEvent.change(screen.getByLabelText('MRI Threshold maximum'), { target: { value: '70' } });
      expect(onSettingChange).toHaveBeenCalledWith('/mri.nii', 'cal_max', 0.7);
    });

    it('min number input clamps to the current cal_max rather than exceeding it', async () => {
      const { onSettingChange } = await setup(makeSettings({ cal_min: 0.3, cal_max: 0.5 }));
      fireEvent.change(screen.getByLabelText('MRI Threshold minimum'), { target: { value: '80' } });
      expect(onSettingChange).toHaveBeenCalledWith('/mri.nii', 'cal_min', 0.5);
    });

    it('max number input clamps to the current cal_min rather than going below it', async () => {
      const { onSettingChange } = await setup(makeSettings({ cal_min: 0.4, cal_max: 0.7 }));
      fireEvent.change(screen.getByLabelText('MRI Threshold maximum'), { target: { value: '10' } });
      expect(onSettingChange).toHaveBeenCalledWith('/mri.nii', 'cal_max', 0.4);
    });

    it('min number input blur clamps to the current cal_max', async () => {
      const { onSettingChange } = await setup(makeSettings({ cal_min: 0.3, cal_max: 0.5 }));
      fireEvent.change(screen.getByLabelText('MRI Threshold minimum'), { target: { value: '90' } });
      fireEvent.blur(screen.getByLabelText('MRI Threshold minimum'));
      expect(onSettingChange).toHaveBeenLastCalledWith('/mri.nii', 'cal_min', 0.5);
    });

    it('the min thumb cannot be moved past the current cal_max (Radix prevents thumbs crossing)', async () => {
      const { onSettingChange } = await setup(makeSettings({ cal_min: 0.2, cal_max: 0.21 }));
      const minThumb = screen.getByLabelText('MRI Threshold minimum slider');
      minThumb.focus();
      fireEvent.keyDown(minThumb, { key: 'ArrowRight' });
      fireEvent.keyDown(minThumb, { key: 'ArrowRight' });
      fireEvent.keyDown(minThumb, { key: 'ArrowRight' });
      const calMinValues = onSettingChange.mock.calls
        .filter(([, key]) => key === 'cal_range')
        .map(([, , [min]]) => min);
      expect(Math.max(...calMinValues)).toBeLessThanOrEqual(0.21);
    });

    it('the max thumb cannot be moved below the current cal_min (Radix prevents thumbs crossing)', async () => {
      const { onSettingChange } = await setup(makeSettings({ cal_min: 0.2, cal_max: 0.21 }));
      const maxThumb = screen.getByLabelText('MRI Threshold maximum slider');
      maxThumb.focus();
      fireEvent.keyDown(maxThumb, { key: 'ArrowLeft' });
      fireEvent.keyDown(maxThumb, { key: 'ArrowLeft' });
      fireEvent.keyDown(maxThumb, { key: 'ArrowLeft' });
      const calMaxValues = onSettingChange.mock.calls
        .filter(([, key]) => key === 'cal_range')
        .map(([, , [, max]]) => max);
      expect(Math.min(...calMaxValues)).toBeGreaterThanOrEqual(0.2);
    });

    it('does not render Threshold controls for the intracranial electrode connectome layer', async () => {
      renderControls(
        [
          {
            kind: 'connectome',
            type: 'Intracranial',
            subtype: 'Electrodes',
            url: '__electrodes__',
          },
        ],
        [makeSettings()]
      );
      await userEvent.click(
        screen.getByRole('button', { name: /expand.*intracranial - electrodes/i })
      );
      expect(
        screen.queryByLabelText('Intracranial - Electrodes Threshold minimum')
      ).not.toBeInTheDocument();
    });

    it('renders Threshold controls for the ESI layer even in connectome mode', async () => {
      renderControls(
        [
          {
            kind: 'connectome',
            type: 'Electrical Source Imaging',
            url: '__esi-source-power__',
          },
        ],
        [makeSettings()]
      );
      await userEvent.click(
        screen.getByRole('button', { name: /expand.*electrical source imaging/i })
      );
      expect(
        screen.getByLabelText('Electrical Source Imaging Threshold minimum')
      ).toBeInTheDocument();
    });
  });

  describe('connectome layer', () => {
    const makeIntracranialLayer = () => ({
      kind: 'connectome',
      type: 'Intracranial',
      subtype: 'Electrodes',
      url: '__electrodes__',
    });

    it('does not render Colormap or Invert controls for a connectome-kind layer', async () => {
      renderControls([makeIntracranialLayer()], [makeSettings()]);
      await userEvent.click(
        screen.getByRole('button', { name: /expand.*intracranial - electrodes/i })
      );

      expect(screen.queryByLabelText('Intracranial - Electrodes colormap')).not.toBeInTheDocument();
      expect(
        screen.queryByRole('switch', { name: /invert.*intracranial - electrodes/i })
      ).not.toBeInTheDocument();
    });

    // Only the electrode connectome has a Colorbar toggle (see 'electrode connectome colorbar'
    // below) — any other connectome, e.g. the ESI one in connectome mode, has none.
    it('does not render a Colorbar toggle for a connectome other than the electrodes', async () => {
      const esiConnectome = {
        kind: 'connectome',
        type: 'ESI',
        subtype: 'Source power',
        url: '__esi-source-power__',
      };
      renderControls([esiConnectome], [makeSettings()]);
      await userEvent.click(screen.getByRole('button', { name: /expand.*esi - source power/i }));

      expect(screen.queryByRole('switch', { name: /colorbar/i })).not.toBeInTheDocument();
    });

    it('renders the Mesh Xray slider (not Opacity) and the Delete button for a connectome-kind layer', async () => {
      renderControls([makeIntracranialLayer()], [makeSettings()]);
      await userEvent.click(
        screen.getByRole('button', { name: /expand.*intracranial - electrodes/i })
      );

      expect(
        screen.getByLabelText('Intracranial - Electrodes meshXRay slider')
      ).toBeInTheDocument();
      expect(
        screen.queryByLabelText('Intracranial - Electrodes opacity slider')
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: /close.*intracranial - electrodes/i })
      ).toBeInTheDocument();
    });

    it('still renders the visibility toggle in the header for a connectome-kind layer', () => {
      renderControls([makeIntracranialLayer()], [makeSettings()]);

      expect(
        screen.getByRole('button', { name: /hide.*intracranial - electrodes/i })
      ).toBeInTheDocument();
    });

    it('does not render a drag handle for a connectome-kind layer, showing a fixed indicator instead', () => {
      renderControls([makeIntracranialLayer()], [makeSettings()]);

      // Connectomes have no meaningful z-order in the 3D scene, so they aren't reorderable —
      // the grab handle is replaced by a "fixed in place" indicator.
      expect(
        screen.queryByLabelText('Drag to reorder Intracranial - Electrodes')
      ).not.toBeInTheDocument();
      expect(
        screen.getByLabelText('Intracranial - Electrodes is fixed and cannot be reordered')
      ).toBeInTheDocument();
    });

    it('renders Colormap/Invert/Colorbar controls normally for non-connectome layers (regression)', async () => {
      renderControls([makeVolume('MRI', '/mri.nii')], [makeSettings()]);
      await userEvent.click(screen.getByRole('button', { name: /expand.*mri/i }));

      expect(screen.getByLabelText('MRI colormap')).toBeInTheDocument();
      expect(screen.getByRole('switch', { name: /invert.*mri/i })).toBeInTheDocument();
      expect(screen.getByRole('switch', { name: /mri.*colorbar/i })).toBeInTheDocument();
    });
  });

  describe('Mesh Xray control', () => {
    const makeIntracranialLayer = () => ({
      kind: 'connectome',
      type: 'Intracranial',
      subtype: 'Electrodes',
      url: '__electrodes__',
    });

    // setup does two things: renders one connectome layer and expands it.
    const setup = async (settings, onSettingChange = vi.fn()) => {
      renderControls([makeIntracranialLayer()], [settings], onSettingChange);
      await userEvent.click(
        screen.getByRole('button', { name: /expand.*intracranial - electrodes/i })
      );
      return { onSettingChange };
    };

    it('reflects current meshXRay as aria-valuenow (0-100)', async () => {
      await setup(makeSettings({ meshXRay: 0.6 }));
      expect(screen.getByLabelText('Intracranial - Electrodes meshXRay slider')).toHaveAttribute(
        'aria-valuenow',
        '60'
      );
    });

    it('number input reflects current meshXRay as a 0-100 integer', async () => {
      await setup(makeSettings({ meshXRay: 0.6 }));
      expect(screen.getByLabelText('Intracranial - Electrodes meshXRay')).toHaveValue(60);
    });

    it('slider arrow-key change calls onSettingChange with a 0-1 float value', async () => {
      const { onSettingChange } = await setup(makeSettings({ meshXRay: 0.5 }));
      const slider = screen.getByLabelText('Intracranial - Electrodes meshXRay slider');
      slider.focus();
      fireEvent.keyDown(slider, { key: 'ArrowRight' });
      expect(onSettingChange).toHaveBeenCalledWith('__electrodes__', 'meshXRay', 0.51);
    });

    it('number input change calls onSettingChange with rounded 0-1 value', async () => {
      const { onSettingChange } = await setup(makeSettings({ meshXRay: 1.0 }));
      fireEvent.change(screen.getByLabelText('Intracranial - Electrodes meshXRay'), {
        target: { value: '75' },
      });
      expect(onSettingChange).toHaveBeenCalledWith('__electrodes__', 'meshXRay', 0.75);
    });

    it('number input clamps to 0-100 on blur', async () => {
      const { onSettingChange } = await setup(makeSettings({ meshXRay: 0.5 }));
      fireEvent.change(screen.getByLabelText('Intracranial - Electrodes meshXRay'), {
        target: { value: '150' },
      });
      fireEvent.blur(screen.getByLabelText('Intracranial - Electrodes meshXRay'));
      expect(onSettingChange).toHaveBeenLastCalledWith('__electrodes__', 'meshXRay', 1);
    });

    it('does not render for an image-volume layer, which shows Opacity instead (regression)', async () => {
      renderControls([makeVolume('MRI', '/mri.nii')], [makeSettings()]);
      await userEvent.click(screen.getByRole('button', { name: /expand.*mri/i }));

      expect(screen.queryByLabelText('MRI meshXRay slider')).not.toBeInTheDocument();
      expect(screen.getByLabelText('MRI opacity slider')).toBeInTheDocument();
    });

    it('renders for a mesh-kind layer too, not just connectomes', async () => {
      renderControls(
        [{ type: 'Mesh', subtype: 'cortex', url: 'blob:cortex', kind: 'mesh' }],
        [makeSettings({ meshXRay: 0.6 })]
      );
      await userEvent.click(screen.getByRole('button', { name: /expand.*mesh - cortex/i }));

      expect(screen.getByLabelText('Mesh - cortex meshXRay slider')).toBeInTheDocument();
      expect(screen.queryByLabelText('Mesh - cortex opacity slider')).not.toBeInTheDocument();
    });
  });

  describe('Node/Edge size controls', () => {
    const makeIntracranialLayer = (overrides = {}) => ({
      kind: 'connectome',
      type: 'Intracranial',
      subtype: 'Electrodes',
      url: '__electrodes__',
      nodes: [{ name: 'A1', x: 0, y: 0, z: 0, colorValue: 1, sizeValue: 1 }],
      edges: [{ first: 0, second: 1, colorValue: 1 }],
      ...overrides,
    });

    // setup does two things: renders one connectome layer and expands it.
    const setup = async (layer, settings, onSettingChange = vi.fn()) => {
      renderControls([layer], [settings], onSettingChange);
      await userEvent.click(
        screen.getByRole('button', { name: /expand.*intracranial - electrodes/i })
      );
      return { onSettingChange };
    };

    it('renders Node and Edge size sliders for a connectome layer with nodes and edges', async () => {
      await setup(makeIntracranialLayer(), makeSettings());

      expect(
        screen.getByLabelText('Intracranial - Electrodes node size slider')
      ).toBeInTheDocument();
      expect(
        screen.getByLabelText('Intracranial - Electrodes edge size slider')
      ).toBeInTheDocument();
    });

    it('reflects current nodeScale/edgeScale as aria-valuenow', async () => {
      await setup(makeIntracranialLayer(), makeSettings({ nodeScale: 6, edgeScale: 1.2 }));

      expect(screen.getByLabelText('Intracranial - Electrodes node size slider')).toHaveAttribute(
        'aria-valuenow',
        '6'
      );
      expect(screen.getByLabelText('Intracranial - Electrodes edge size slider')).toHaveAttribute(
        'aria-valuenow',
        '1.2'
      );
    });

    it('slider arrow-key change calls onSettingChange with the new nodeScale/edgeScale value', async () => {
      const { onSettingChange } = await setup(
        makeIntracranialLayer(),
        makeSettings({ nodeScale: 4, edgeScale: 0.5 })
      );

      const nodeSlider = screen.getByLabelText('Intracranial - Electrodes node size slider');
      nodeSlider.focus();
      fireEvent.keyDown(nodeSlider, { key: 'ArrowRight' });
      expect(onSettingChange).toHaveBeenCalledWith('__electrodes__', 'nodeScale', 4.1);

      const edgeSlider = screen.getByLabelText('Intracranial - Electrodes edge size slider');
      edgeSlider.focus();
      fireEvent.keyDown(edgeSlider, { key: 'ArrowRight' });
      expect(onSettingChange).toHaveBeenCalledWith('__electrodes__', 'edgeScale', 0.55);
    });

    it('cannot be dragged down to 0 — NiiVue drops the whole mesh render at nodeScale/edgeScale 0', async () => {
      const { onSettingChange } = await setup(
        makeIntracranialLayer(),
        makeSettings({ nodeScale: 1, edgeScale: 0.3 })
      );

      // Home jumps a Radix slider straight to its floor (the `min` prop) — the strongest
      // check that 0 is unreachable, not just that a single ArrowLeft step avoids it.
      const nodeSlider = screen.getByLabelText('Intracranial - Electrodes node size slider');
      nodeSlider.focus();
      fireEvent.keyDown(nodeSlider, { key: 'Home' });
      expect(nodeSlider).toHaveAttribute('aria-valuemin', '0.1');
      expect(onSettingChange).toHaveBeenCalledWith('__electrodes__', 'nodeScale', 0.1);
      expect(onSettingChange).not.toHaveBeenCalledWith('__electrodes__', 'nodeScale', 0);

      const edgeSlider = screen.getByLabelText('Intracranial - Electrodes edge size slider');
      edgeSlider.focus();
      fireEvent.keyDown(edgeSlider, { key: 'Home' });
      expect(edgeSlider).toHaveAttribute('aria-valuemin', '0.05');
      expect(onSettingChange).toHaveBeenCalledWith('__electrodes__', 'edgeScale', 0.05);
      expect(onSettingChange).not.toHaveBeenCalledWith('__electrodes__', 'edgeScale', 0);
    });

    it('disables the Node slider when the connectome has no nodes', async () => {
      await setup(makeIntracranialLayer({ nodes: [] }), makeSettings());

      expect(screen.getByLabelText('Intracranial - Electrodes node size slider')).toHaveAttribute(
        'data-disabled'
      );
    });

    it('disables the Edge slider when the connectome has no edges (e.g. ESI layers)', async () => {
      await setup(makeIntracranialLayer({ edges: [] }), makeSettings());

      expect(screen.getByLabelText('Intracranial - Electrodes edge size slider')).toHaveAttribute(
        'data-disabled'
      );
    });

    it('does not render for an image-volume layer', async () => {
      renderControls([makeVolume('MRI', '/mri.nii')], [makeSettings()]);
      await userEvent.click(screen.getByRole('button', { name: /expand.*mri/i }));

      expect(screen.queryByLabelText('MRI node size slider')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('MRI edge size slider')).not.toBeInTheDocument();
    });
  });

  describe('reorderability', () => {
    it('renders a drag handle for an image-volume layer', () => {
      renderControls([makeVolume('MRI', '/mri.nii')], [makeSettings()]);
      expect(screen.getByLabelText('Drag to reorder MRI')).toBeInTheDocument();
      expect(
        screen.queryByLabelText('MRI is fixed and cannot be reordered')
      ).not.toBeInTheDocument();
    });

    it('does not render a drag handle for a mesh layer, showing a fixed indicator instead', () => {
      renderControls(
        [{ type: 'Mesh', subtype: 'cortex', url: 'blob:cortex', kind: 'mesh' }],
        [makeSettings()]
      );
      // Meshes render as 3D surfaces with no z-order, so they aren't reorderable.
      expect(screen.queryByLabelText('Drag to reorder Mesh - cortex')).not.toBeInTheDocument();
      expect(
        screen.getByLabelText('Mesh - cortex is fixed and cannot be reordered')
      ).toBeInTheDocument();
    });
  });

  describe('double-click thumb to reset to default', () => {
    // Two plain clicks land well within useDoubleClickToDefault's default 250ms window —
    // fireEvent.click (unlike userEvent.click/dblClick) dispatches a bare 'click' MouseEvent
    // with no pointerdown/pointerup, so it never reaches Radix's onPointerDown (which calls
    // setPointerCapture — unimplemented in jsdom and not needed here, since our reset handler
    // only listens for onClick).
    const doubleClick = (thumb) => {
      fireEvent.click(thumb);
      fireEvent.click(thumb);
    };

    const makeIntracranialLayer = (overrides = {}) => ({
      kind: 'connectome',
      type: 'Intracranial',
      subtype: 'Electrodes',
      url: '__electrodes__',
      nodes: [{ name: 'A1', x: 0, y: 0, z: 0, colorValue: 1, sizeValue: 1 }],
      edges: [{ first: 0, second: 1, colorValue: 1 }],
      ...overrides,
    });

    it('resets opacity to 100% (1.0)', async () => {
      const onSettingChange = vi.fn();
      renderControls(
        [makeVolume('MRI', '/mri.nii')],
        [makeSettings({ opacity: 0.4 })],
        onSettingChange
      );
      await userEvent.click(screen.getByRole('button', { name: /expand.*mri/i }));
      doubleClick(screen.getByLabelText('MRI opacity slider'));
      expect(onSettingChange).toHaveBeenCalledWith('/mri.nii', 'opacity', 1);
    });

    it("resets a normal volume's min threshold to 0%", async () => {
      const onSettingChange = vi.fn();
      renderControls(
        [makeVolume('MRI', '/mri.nii')],
        [makeSettings({ cal_min: 0.5 })],
        onSettingChange
      );
      await userEvent.click(screen.getByRole('button', { name: /expand.*mri/i }));
      doubleClick(screen.getByLabelText('MRI Threshold minimum slider'));
      expect(onSettingChange).toHaveBeenCalledWith('/mri.nii', 'cal_min', 0);
    });

    it("resets the ESI layer's min threshold to its own default of 40%, not 0%", async () => {
      const onSettingChange = vi.fn();
      renderControls(
        [{ kind: 'connectome', type: 'Electrical Source Imaging', url: '__esi-source-power__' }],
        [makeSettings({ cal_min: 0.5 })],
        onSettingChange
      );
      await userEvent.click(
        screen.getByRole('button', { name: /expand.*electrical source imaging/i })
      );
      doubleClick(screen.getByLabelText('Electrical Source Imaging Threshold minimum slider'));
      expect(onSettingChange).toHaveBeenCalledWith('__esi-source-power__', 'cal_min', 0.4);
    });

    it('resets max threshold to 100% (1.0)', async () => {
      const onSettingChange = vi.fn();
      renderControls(
        [makeVolume('MRI', '/mri.nii')],
        [makeSettings({ cal_max: 0.3 })],
        onSettingChange
      );
      await userEvent.click(screen.getByRole('button', { name: /expand.*mri/i }));
      doubleClick(screen.getByLabelText('MRI Threshold maximum slider'));
      expect(onSettingChange).toHaveBeenCalledWith('/mri.nii', 'cal_max', 1);
    });

    it('resets Mesh Xray to DEFAULT_MESH_XRAY (0.3)', async () => {
      const onSettingChange = vi.fn();
      renderControls([makeIntracranialLayer()], [makeSettings({ meshXRay: 0.8 })], onSettingChange);
      await userEvent.click(
        screen.getByRole('button', { name: /expand.*intracranial - electrodes/i })
      );
      doubleClick(screen.getByLabelText('Intracranial - Electrodes meshXRay slider'));
      expect(onSettingChange).toHaveBeenCalledWith('__electrodes__', 'meshXRay', DEFAULT_MESH_XRAY);
    });

    it('resets Node Size to DEFAULT_NODE_SCALE (4)', async () => {
      const onSettingChange = vi.fn();
      renderControls([makeIntracranialLayer()], [makeSettings({ nodeScale: 8 })], onSettingChange);
      await userEvent.click(
        screen.getByRole('button', { name: /expand.*intracranial - electrodes/i })
      );
      doubleClick(screen.getByLabelText('Intracranial - Electrodes node size slider'));
      expect(onSettingChange).toHaveBeenCalledWith('__electrodes__', 'nodeScale', 4);
    });

    it('resets Edge Size to DEFAULT_EDGE_SCALE (0.5)', async () => {
      const onSettingChange = vi.fn();
      renderControls([makeIntracranialLayer()], [makeSettings({ edgeScale: 2 })], onSettingChange);
      await userEvent.click(
        screen.getByRole('button', { name: /expand.*intracranial - electrodes/i })
      );
      doubleClick(screen.getByLabelText('Intracranial - Electrodes edge size slider'));
      expect(onSettingChange).toHaveBeenCalledWith('__electrodes__', 'edgeScale', 0.5);
    });

    it('does not reset on a single click', async () => {
      const onSettingChange = vi.fn();
      renderControls(
        [makeVolume('MRI', '/mri.nii')],
        [makeSettings({ opacity: 0.4 })],
        onSettingChange
      );
      await userEvent.click(screen.getByRole('button', { name: /expand.*mri/i }));
      fireEvent.click(screen.getByLabelText('MRI opacity slider'));
      expect(onSettingChange).not.toHaveBeenCalled();
    });
  });

  describe('Electrode Display dropdown', () => {
    const makeElectrodeLayer = (overrides = {}) => ({
      kind: 'connectome',
      type: 'Electrodes',
      subtype: 'Intracranial EEG',
      url: '__electrodes__',
      hasVoltageSnapshot: false,
      availableMetrics: [],
      ...overrides,
    });

    // setup does two things: renders one Electrodes layer and expands it.
    const setup = async (layer, settings, onSettingChange = vi.fn()) => {
      renderControls([layer], [settings], onSettingChange);
      await userEvent.click(
        screen.getByRole('button', { name: /expand.*electrodes - intracranial eeg/i })
      );
      return { onSettingChange };
    };

    it('renders None and a disabled Voltage option when there is no snapshot yet', async () => {
      await setup(makeElectrodeLayer(), makeSettings({ electrodeDisplayMode: 'none' }));
      expect(screen.getByRole('option', { name: 'None' })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: 'Voltage' })).toBeDisabled();
    });

    it('enables the Voltage option once hasVoltageSnapshot is true', async () => {
      await setup(
        makeElectrodeLayer({ hasVoltageSnapshot: true }),
        makeSettings({ electrodeDisplayMode: 'voltage' })
      );
      expect(screen.getByRole('option', { name: 'Voltage' })).not.toBeDisabled();
    });

    it('renders one option per available metric', async () => {
      await setup(
        makeElectrodeLayer({ availableMetrics: ['spike_count', 'hfo_rate'] }),
        makeSettings({ electrodeDisplayMode: 'none' })
      );
      expect(screen.getByRole('option', { name: 'spike_count' })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: 'hfo_rate' })).toBeInTheDocument();
    });

    it('reflects the current electrodeDisplayMode setting', async () => {
      await setup(
        makeElectrodeLayer({ hasVoltageSnapshot: true }),
        makeSettings({ electrodeDisplayMode: 'voltage' })
      );
      expect(screen.getByLabelText(/electrodeDisplayMode/i)).toHaveValue('voltage');
    });

    it('selecting a metric option calls onSettingChange with electrodeDisplayMode', async () => {
      const { onSettingChange } = await setup(
        makeElectrodeLayer({ availableMetrics: ['spike_count'] }),
        makeSettings({ electrodeDisplayMode: 'none' })
      );
      await userEvent.selectOptions(screen.getByLabelText(/electrodeDisplayMode/i), 'spike_count');
      expect(onSettingChange).toHaveBeenCalledWith(
        '__electrodes__',
        'electrodeDisplayMode',
        'spike_count'
      );
    });

    it('does not render for a non-connectome layer', async () => {
      renderControls([makeVolume('MRI', '/mri.nii')], [makeSettings()]);
      await userEvent.click(screen.getByRole('button', { name: /expand.*mri/i }));
      expect(screen.queryByLabelText(/electrodeDisplayMode/i)).not.toBeInTheDocument();
    });

    describe('auto-selecting Voltage the first time a snapshot arrives', () => {
      it('calls onSettingChange with voltage once hasVoltageSnapshot flips from false to true', () => {
        const onSettingChange = vi.fn();
        const { rerender } = renderControls(
          [makeElectrodeLayer({ hasVoltageSnapshot: false })],
          [makeSettings({ electrodeDisplayMode: 'none' })],
          onSettingChange
        );
        expect(onSettingChange).not.toHaveBeenCalled();

        rerender(
          <ImagingControls
            entries={toEntries(
              [makeElectrodeLayer({ hasVoltageSnapshot: true })],
              [makeSettings({ electrodeDisplayMode: 'none' })]
            )}
            onSettingChange={onSettingChange}
            onDeleteLayer={vi.fn()}
          />
        );

        expect(onSettingChange).toHaveBeenCalledTimes(1);
        expect(onSettingChange).toHaveBeenCalledWith(
          '__electrodes__',
          'electrodeDisplayMode',
          'voltage'
        );
      });

      it('does not fire when a layer already has a snapshot on its very first render', () => {
        const onSettingChange = vi.fn();
        renderControls(
          [makeElectrodeLayer({ hasVoltageSnapshot: true })],
          [makeSettings({ electrodeDisplayMode: 'voltage' })],
          onSettingChange
        );
        // Only asserts the auto-select fired once for the initial mount, not that it never
        // fires at all — see the "flips true" test above for that transition.
        expect(onSettingChange).toHaveBeenCalledTimes(1);
      });

      it("leaves a scene's display mode alone", () => {
        const onSettingChange = vi.fn();
        render(
          <ImagingControls
            entries={toEntries(
              [makeElectrodeLayer({ hasVoltageSnapshot: true })],
              [makeSettings({ electrodeDisplayMode: 'none' })]
            )}
            onSettingChange={onSettingChange}
            onDeleteLayer={vi.fn()}
            autoSelectVoltage={false}
          />
        );
        expect(onSettingChange).not.toHaveBeenCalled();
      });

      it('does not re-fire on a later snapshot once the user has picked a different mode', () => {
        const onSettingChange = vi.fn();
        const { rerender } = renderControls(
          [makeElectrodeLayer({ hasVoltageSnapshot: true })],
          [makeSettings({ electrodeDisplayMode: 'none' })],
          onSettingChange
        );
        expect(onSettingChange).toHaveBeenCalledTimes(1); // the initial auto-select
        onSettingChange.mockClear();

        // Simulate the user having since picked a metric, then a fresh voltage snapshot
        // arriving (a new electrodeLayer object, still hasVoltageSnapshot: true).
        rerender(
          <ImagingControls
            entries={toEntries(
              [makeElectrodeLayer({ hasVoltageSnapshot: true, availableMetrics: ['spike_count'] })],
              [makeSettings({ electrodeDisplayMode: 'spike_count' })]
            )}
            onSettingChange={onSettingChange}
            onDeleteLayer={vi.fn()}
          />
        );

        expect(onSettingChange).not.toHaveBeenCalled();
      });
    });
  });

  describe('Electrode connectome colorbar toggle', () => {
    const makeElectrodeLayer = (overrides = {}) => ({
      kind: 'connectome',
      type: 'Electrodes',
      subtype: 'Intracranial EEG',
      url: '__electrodes__',
      hasVoltageSnapshot: false,
      availableMetrics: [],
      ...overrides,
    });

    // setup does two things: renders one Electrodes layer and expands it.
    const setup = async (layer, settings, onSettingChange = vi.fn()) => {
      renderControls([layer], [settings], onSettingChange);
      await userEvent.click(
        screen.getByRole('button', { name: /expand.*electrodes - intracranial eeg/i })
      );
      return { onSettingChange };
    };

    it('renders a Colorbar toggle for the electrode connectome layer', async () => {
      await setup(
        makeElectrodeLayer({ hasVoltageSnapshot: true }),
        makeSettings({ electrodeDisplayMode: 'voltage' })
      );
      expect(screen.getByRole('switch', { name: /colorbar/i })).toBeInTheDocument();
    });

    it('disables the toggle when electrodeDisplayMode is None', async () => {
      await setup(makeElectrodeLayer(), makeSettings({ electrodeDisplayMode: 'none' }));
      expect(screen.getByRole('switch', { name: /colorbar/i })).toBeDisabled();
    });

    it('enables the toggle once a metric is selected', async () => {
      await setup(
        makeElectrodeLayer({ hasVoltageSnapshot: true }),
        makeSettings({ electrodeDisplayMode: 'voltage' })
      );
      expect(screen.getByRole('switch', { name: /colorbar/i })).not.toBeDisabled();
    });

    it('calls onSettingChange with showColorbar when toggled on', async () => {
      const { onSettingChange } = await setup(
        makeElectrodeLayer({ hasVoltageSnapshot: true }),
        makeSettings({ electrodeDisplayMode: 'voltage', showColorbar: false })
      );
      await userEvent.click(screen.getByRole('switch', { name: /colorbar/i }));
      expect(onSettingChange).toHaveBeenCalledWith('__electrodes__', 'showColorbar', true);
    });

    it('does nothing when clicked while disabled', async () => {
      const { onSettingChange } = await setup(
        makeElectrodeLayer(),
        makeSettings({ electrodeDisplayMode: 'none' })
      );
      await userEvent.click(screen.getByRole('switch', { name: /colorbar/i }));
      expect(onSettingChange).not.toHaveBeenCalled();
    });

    describe('auto-resetting showColorbar off when electrodeDisplayMode is None', () => {
      it('resets on mount if the mode is already None but showColorbar was left on', async () => {
        const onSettingChange = vi.fn();
        await setup(
          makeElectrodeLayer(),
          makeSettings({ electrodeDisplayMode: 'none', showColorbar: true }),
          onSettingChange
        );
        expect(onSettingChange).toHaveBeenCalledWith('__electrodes__', 'showColorbar', false);
      });

      it('resets when the mode transitions to None while showColorbar was on', () => {
        const onSettingChange = vi.fn();
        const { rerender } = renderControls(
          [makeElectrodeLayer()],
          [makeSettings({ electrodeDisplayMode: 'voltage', showColorbar: true })],
          onSettingChange
        );
        expect(onSettingChange).not.toHaveBeenCalled();

        rerender(
          <ImagingControls
            entries={toEntries(
              [makeElectrodeLayer()],
              [makeSettings({ electrodeDisplayMode: 'none', showColorbar: true })]
            )}
            onSettingChange={onSettingChange}
            onDeleteLayer={vi.fn()}
          />
        );

        expect(onSettingChange).toHaveBeenCalledWith('__electrodes__', 'showColorbar', false);
      });

      it('does not fire when the mode is None and showColorbar is already off', async () => {
        const onSettingChange = vi.fn();
        await setup(
          makeElectrodeLayer(),
          makeSettings({ electrodeDisplayMode: 'none', showColorbar: false }),
          onSettingChange
        );
        expect(onSettingChange).not.toHaveBeenCalled();
      });
    });
  });
});
