import { createElement } from '../core/dom.js';
import { defineElement, upgradeProperties } from './define.js';

let nextId = 0;

// Intrinsic inline contrast minimums (px parts + rem-scaled text/padding parts,
// sized for worst-case W/L labels) paired with a post-layout single-row wrap
// guard to choose between inline controls and the collapsed Contrast button/row.
const INLINE_CONTRAST_FIXED_PX = 272;
const INLINE_CONTRAST_SCALED_PX = 158;
const INLINE_TARGET_FIXED_PX = 116;
const TOOLBAR_CHROME_PX = 36;
const COLLAPSED_MEDIA_QUERY = '(pointer: coarse), (max-width: 780px)';

// A plain toolbar may define the tag before an imaging toolbar in the same window.
const contrastFactories = new WeakMap();

export function defineViewerToolbar(view = globalThis.window, contrastFactory) {
  if (contrastFactory) contrastFactories.set(view, contrastFactory);
  return defineElement('nd-viewer-toolbar', createToolbarClass, view);
}

function createToolbarClass(view) {
  return class NeurodeskViewerToolbar extends view.HTMLElement {
    #initialized = false;
    #options = {};
    #controls = new Map();
    #resizeObserver = null;
    #coarseQuery = null;
    #coarseHandler = null;
    #layoutRaf = 0;
    #measuredInlineMin = new Map();
    #measuredFontPx = 0;

    connectedCallback() {
      upgradeProperties(this, ['options']);
      this.initialize();
      this.#observeContrastLayout();
    }

    disconnectedCallback() {
      queueMicrotask(() => {
        if (this.isConnected) return;
        this.#unobserveContrastLayout();
      });
    }

    get options() { return this.#options; }
    set options(value) {
      if (this.#initialized) throw new Error('Set toolbar options before initialization');
      this.#options = value;
    }

    control(name) {
      this.initialize();
      return this.#controls.get(name) || null;
    }

    updateContrastLayout() {
      this.initialize();
      if (!this.contrast) return;
      const isCompact = Boolean(view.matchMedia?.(COLLAPSED_MEDIA_QUERY)?.matches);
      const width = this.clientWidth;
      const rootFontPx = this.#rootFontSize();
      if (rootFontPx !== this.#measuredFontPx) {
        this.#measuredFontPx = rootFontPx;
        this.#measuredInlineMin.clear();
      }
      const fontScale = Math.max(1, rootFontPx / 16);
      const multiTarget = this.contrast.targetCount > 1;
      const key = multiTarget ? 'multi' : 'single';
      const estimatedContrastMin = INLINE_CONTRAST_FIXED_PX
        + Math.ceil(INLINE_CONTRAST_SCALED_PX * fontScale)
        + (multiTarget ? INLINE_TARGET_FIXED_PX : 0);
      const contrastMin = Math.max(estimatedContrastMin, this.#measuredInlineMin.get(key) || 0);
      const fixedWidth = this.#measureFixedWidth();
      const chrome = this.#measureChromeWidth(fontScale);

      let next = 'collapsed';
      if (!isCompact && width > 0 && width >= fixedWidth + contrastMin + chrome) {
        next = 'inline';
      }
      this.dataset.contrast = next;
      this.contrast.setLayout(next === 'inline' ? 'inline' : 'row');

      // Post-layout guard: if enlarged fonts, zoom, or custom button text still caused
      // the inline row to wrap or overflow horizontally, record the measured floor and
      // immediately fall back to the collapsed Contrast trigger without oscillating.
      if (next === 'inline' && this.#didInlineWrap()) {
        const cRect = this.contrast.getBoundingClientRect();
        const actualContrastW = Math.ceil(Math.max(cRect.width, this.contrast.scrollWidth));
        const wlReserve = this.contrast.mode === 'wl' ? 0 : Math.ceil(36 * fontScale);
        const measuredFloor = Math.max(actualContrastW + wlReserve + 8, Math.ceil(width - fixedWidth - chrome + 12));
        this.#measuredInlineMin.set(key, Math.max(this.#measuredInlineMin.get(key) || 0, measuredFloor));
        this.dataset.contrast = 'collapsed';
        this.contrast.setLayout('row');
      }
    }

    #rootFontSize() {
      const docEl = this.ownerDocument?.documentElement;
      const size = docEl ? parseFloat(view.getComputedStyle?.(docEl)?.fontSize) : NaN;
      return Number.isFinite(size) && size > 0 ? size : 16;
    }

    #measureChromeWidth(fontScale) {
      const cs = view.getComputedStyle?.(this);
      const padL = parseFloat(cs?.paddingLeft);
      const padR = parseFloat(cs?.paddingRight);
      const colGap = parseFloat(cs?.columnGap);
      if (Number.isFinite(padL) && Number.isFinite(padR) && (padL > 0 || padR > 0)) {
        const gap = Number.isFinite(colGap) && colGap > 0 ? colGap : Math.ceil(12 * fontScale);
        return Math.ceil(padL + padR + gap);
      }
      return Math.ceil(TOOLBAR_CHROME_PX * fontScale);
    }

    #childWidth(el) {
      const rectW = el.getBoundingClientRect?.().width;
      return rectW > 0 ? rectW : (el.offsetWidth || 0);
    }

    #measureFixedWidth() {
      const tabsCs = this.viewTabs ? view.getComputedStyle?.(this.viewTabs) : null;
      const tabsGap = Number.isFinite(parseFloat(tabsCs?.columnGap)) ? parseFloat(tabsCs.columnGap) : 2;
      let tabsWidth = 0;
      let visibleTabs = 0;
      for (const child of this.viewTabs?.children || []) {
        if (child.hidden) continue;
        tabsWidth += this.#childWidth(child);
        visibleTabs++;
      }
      if (visibleTabs > 1) tabsWidth += (visibleTabs - 1) * tabsGap;

      const actionsCs = this.actions ? view.getComputedStyle?.(this.actions) : null;
      const actionsGap = Number.isFinite(parseFloat(actionsCs?.columnGap)) ? parseFloat(actionsCs.columnGap) : 8;
      const barCs = view.getComputedStyle?.(this);
      const barGap = Number.isFinite(parseFloat(barCs?.columnGap)) ? parseFloat(barCs.columnGap) : 12;
      const contrastToggle = this.#controls.get('contrastToggle');
      let actionsWidth = 0;
      let visibleActions = 0;
      for (const child of this.actions?.children || []) {
        if (child === contrastToggle || child.hidden) continue;
        actionsWidth += this.#childWidth(child);
        visibleActions++;
      }
      if (visibleActions > 1) actionsWidth += (visibleActions - 1) * actionsGap;
      if (visibleActions > 0) actionsWidth += barGap;

      return Math.ceil(tabsWidth + actionsWidth);
    }

    #didInlineWrap() {
      if (!this.contrast || this.contrast.hidden) return false;
      const cRect = this.contrast.getBoundingClientRect?.();
      if (!cRect || cRect.height <= 0 || cRect.width <= 0) return false;
      if (this.contrast.scrollWidth > this.contrast.clientWidth + 1) return true;
      const contrastToggle = this.#controls.get('contrastToggle');
      const items = [
        ...[...(this.viewTabs?.children || [])].filter((el) => !el.hidden),
        ...[...(this.actions?.children || [])].filter((el) => el !== contrastToggle && !el.hidden),
        this.contrast,
      ].filter((el) => el.offsetWidth > 0 && el.offsetHeight > 0);
      if (items.length <= 1) return false;
      const firstRect = items[0].getBoundingClientRect();
      for (const el of items.slice(1)) {
        const r = el.getBoundingClientRect();
        if (r.top >= firstRect.bottom - 2) return true;
      }
      return false;
    }

    #scheduleContrastLayout() {
      if (this.#layoutRaf) return;
      if (typeof view.requestAnimationFrame === 'function') {
        this.#layoutRaf = view.requestAnimationFrame(() => {
          this.#layoutRaf = 0;
          if (this.isConnected) this.updateContrastLayout();
        });
      } else {
        this.updateContrastLayout();
      }
    }

    #observeContrastLayout() {
      if (!this.contrast) return;
      if (!this.#resizeObserver && typeof view.ResizeObserver === 'function') {
        this.#resizeObserver = new view.ResizeObserver(() => this.#scheduleContrastLayout());
        this.#resizeObserver.observe(this);
        if (this.viewTabs) this.#resizeObserver.observe(this.viewTabs);
        if (this.actions) this.#resizeObserver.observe(this.actions);
      }
      if (!this.#coarseQuery && typeof view.matchMedia === 'function') {
        const query = view.matchMedia(COLLAPSED_MEDIA_QUERY);
        if (query && typeof query.addEventListener === 'function') {
          this.#coarseQuery = query;
          this.#coarseHandler = () => this.updateContrastLayout();
          query.addEventListener('change', this.#coarseHandler);
        }
      }
      this.updateContrastLayout();
    }

    #unobserveContrastLayout() {
      if (this.#layoutRaf) {
        view.cancelAnimationFrame?.(this.#layoutRaf);
        this.#layoutRaf = 0;
      }
      if (this.#resizeObserver) {
        this.#resizeObserver.disconnect();
        this.#resizeObserver = null;
      }
      if (this.#coarseQuery && this.#coarseHandler) {
        this.#coarseQuery.removeEventListener('change', this.#coarseHandler);
        this.#coarseQuery = null;
        this.#coarseHandler = null;
      }
    }

    setActive(id) {
      this.initialize();
      for (const tab of this.viewTabs.querySelectorAll('.nd-view-tab')) {
        const active = tab.dataset.view === id;
        tab.classList.toggle('active', active);
        tab.setAttribute('aria-pressed', String(active));
      }
    }

    initialize() {
      if (this.#initialized) return;
      this.#initialized = true;
      const config = this.#options;
      const doc = this.ownerDocument;
      const root = this;
      this.classList.add('nd-viewer-toolbar');
      // Only defer image tools. Custom actions may be needed to load an image.
      this.toggleAttribute('data-image-tools', config.deferUntilImage ?? (!config.views && !config.actions));
      this.id ||= `nd-viewer-toolbar-${++nextId}`;
      const viewTabs = createElement('div', { className: 'nd-view-tabs', role: 'group', 'aria-label': config.viewsLabel || 'Displayed view', ownerDocument: doc });
      const views = config.views === undefined ? defaultViews() : (config.views || []);
      for (const view of views) {
        viewTabs.appendChild(createElement('button', {
          className: `nd-view-tab ${view.active ? 'active' : ''}`.trim(),
          type: 'button',
          id: view.buttonId,
          dataset: { view: view.id },
          text: view.label,
          disabled: view.disabled,
          hidden: view.hidden,
          ownerDocument: doc,
          onclick: view.onClick
        }));
      }

      const factory = contrastFactories.get(view);
      const hasContrast = Boolean(config.contrast && factory);
      const showWindow = hasContrast ? config.window === true : config.window !== false;
      const contrastToggle = hasContrast ? createElement('button', {
        className: 'nd-btn nd-btn-secondary nd-btn-sm nd-contrast-trigger',
        id: 'contrastToggle',
        type: 'button',
        text: 'Contrast',
        ownerDocument: doc,
      }) : null;
      const actions = createElement('div', { className: 'nd-viewer-actions', ownerDocument: doc }, [
        contrastToggle,
        showWindow ? renderWindowControls(doc) : null,
        config.overlay !== false ? renderOverlayControls(doc) : null,
        config.colormap !== false ? createElement('select', { className: 'nd-colormap-select', id: 'colormapSelect', 'aria-label': 'Colormap', ownerDocument: doc }, [
          createElement('option', { value: 'gray', text: 'Gray', ownerDocument: doc }),
          createElement('option', { value: 'red', text: 'Red', ownerDocument: doc }),
          createElement('option', { value: 'blue', text: 'Blue', ownerDocument: doc })
        ]) : null,
        ...(config.actions || []),
        config.download !== false ? createElement('button', { className: 'nd-btn nd-btn-sm nd-btn-icon', id: 'downloadCurrentVolume', type: 'button', title: 'Download current image as NIfTI', text: 'Download', disabled: true, ownerDocument: doc }) : null,
        config.screenshot !== false ? createElement('button', {
          className: config.screenshotLabel ? 'nd-btn nd-btn-secondary nd-btn-sm' : 'nd-btn nd-btn-sm nd-btn-icon',
          id: 'screenshotViewer',
          type: 'button',
          title: 'Save screenshot as PNG',
          ...(config.screenshotAriaLabel ? { 'aria-label': config.screenshotAriaLabel } : {}),
          text: config.screenshotLabel || 'Shot',
          ownerDocument: doc,
        }) : null,
      ]);
      const contrast = hasContrast ? factory({ trigger: contrastToggle }, doc) : null;
      root.append(viewTabs, actions);
      if (contrast) root.append(contrast);
      this.viewTabs = viewTabs;
      this.actions = actions;
      this.contrast = contrast;
      if (contrast) {
        this.dataset.contrast = 'collapsed';
        contrast.addEventListener('nd-contrast-targets', () => this.updateContrastLayout());
        contrast.addEventListener('nd-contrast-mode', () => this.updateContrastLayout());
        if (config.contrast !== true) {
          contrast.attach(config.contrast, config.contrastOptions);
        }
      }
      for (const control of actions.querySelectorAll('[id]')) {
        // App-supplied actions retain their own IDs.
        if (config.actions?.some(action => action === control || action.contains(control))) continue;
        const name = control.id;
        control.dataset.ndControl = name;
        control.id = `${this.id}-${name}`;
        this.#controls.set(name, control);
      }
      const emit = (name, detail) => this.dispatchEvent(new view.CustomEvent(name, { detail, bubbles: true, composed: true }));
      for (const tab of viewTabs.children) {
        tab.setAttribute('aria-pressed', String(tab.classList.contains('active')));
        tab.addEventListener('click', () => {
          if (!views.find(item => item.id === tab.dataset.view)?.onClick) this.setActive(tab.dataset.view);
          emit('nd-view-change', { value: tab.dataset.view });
        });
      }
      for (const [control, event, name] of [
        ['overlayOpacity', 'input', 'nd-overlay-change'],
        ['colormapSelect', 'change', 'nd-colormap-change'],
        ['downloadCurrentVolume', 'click', 'nd-download'],
        ['screenshotViewer', 'click', 'nd-screenshot'],
        ['resetWindow', 'click', 'nd-window-reset'],
      ]) {
        this.#controls.get(control)?.addEventListener(event, e => {
          const value = control === 'overlayOpacity' ? Number(e.currentTarget.value) : e.currentTarget.value;
          if (control === 'overlayOpacity') this.#controls.get('overlayOpacityValue').textContent = `${Math.round(value * 100)}%`;
          emit(name, { value });
        });
      }
      for (const name of ['windowMin', 'windowMax', 'rangeMin', 'rangeMax']) {
        this.#controls.get(name)?.addEventListener(name.startsWith('range') ? 'input' : 'change', e => {
          emit('nd-window-change', { control: name, value: Number(e.currentTarget.value) });
        });
      }
    }
  };
}

export function createViewerToolbar(config = {}, doc = globalThis.document, contrastFactory) {
  defineViewerToolbar(doc.defaultView, contrastFactory);
  const element = doc.createElement('nd-viewer-toolbar');
  element.options = config;
  element.initialize();
  return element;
}

function defaultViews() {
  return [
    { id: 'multiplanar', label: '3-Plane', active: true },
    { id: 'axial', label: 'Axial' },
    { id: 'coronal', label: 'Coronal' },
    { id: 'sagittal', label: 'Sagittal' },
    { id: 'render', label: '3D' }
  ];
}

function renderWindowControls(doc) {
  return createElement('div', { className: 'nd-window-controls', ownerDocument: doc }, [
    createElement('input', { id: 'windowMin', className: 'nd-window-input', type: 'number', placeholder: 'min', step: 'any', 'aria-label': 'Window minimum', ownerDocument: doc }),
    createElement('div', { className: 'nd-range-slider-container', ownerDocument: doc }, [
      createElement('div', { className: 'nd-range-track', ownerDocument: doc }),
      createElement('div', { className: 'nd-range-selected', id: 'rangeSelected', ownerDocument: doc }),
      createElement('input', { id: 'rangeMin', className: 'nd-range-slider nd-range-min', type: 'range', min: 0, max: 100, value: 0, 'aria-label': 'Window minimum', ownerDocument: doc }),
      createElement('input', { id: 'rangeMax', className: 'nd-range-slider nd-range-max', type: 'range', min: 0, max: 100, value: 100, 'aria-label': 'Window maximum', ownerDocument: doc })
    ]),
    createElement('input', { id: 'windowMax', className: 'nd-window-input', type: 'number', placeholder: 'max', step: 'any', 'aria-label': 'Window maximum', ownerDocument: doc }),
    createElement('button', { className: 'nd-btn nd-btn-sm', id: 'resetWindow', type: 'button', text: 'Auto', ownerDocument: doc })
  ]);
}

function renderOverlayControls(doc) {
  return createElement('label', { className: 'nd-opacity-control', id: 'overlayOpacityControl', ownerDocument: doc }, [
    'Overlay',
    createElement('input', { id: 'overlayOpacity', type: 'range', min: 0, max: 1, step: 0.05, value: 0.5, ownerDocument: doc }),
    createElement('span', { id: 'overlayOpacityValue', text: '50%', ownerDocument: doc })
  ]);
}
