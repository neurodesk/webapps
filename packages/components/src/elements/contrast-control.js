import { createElement } from '../core/dom.js';
import {
  clampWindow,
  computeSliderDomain,
  createNiivueContrastAdapter,
  formatIntensity,
  intensityStep,
  minMaxToWindowLevel,
  windowLevelToMinMax,
} from '../viewer/contrast.js';
import { defineElement } from './define.js';

const SLIDER_STEPS = 1000;
const MODE_STORAGE_KEY = 'nd-contrast-mode';

let nextId = 0;

function readStoredMode(view) {
  try {
    const saved = view?.localStorage?.getItem(MODE_STORAGE_KEY);
    return saved === 'wl' ? 'wl' : 'minmax';
  } catch {
    return 'minmax';
  }
}

function writeStoredMode(view, mode) {
  try {
    view?.localStorage?.setItem(MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

export function defineContrastControl(view = globalThis.window) {
  return defineElement('nd-contrast-control', createContrastControlClass, view);
}

function createContrastControlClass(view) {
  return class NeurodeskContrastControl extends view.HTMLElement {
    #initialized = false;
    #adapter = null;
    #unsubscribe = null;
    #trigger = null;
    #triggerHandler = null;
    #available = true;
    #open = false;
    #layout = 'row';
    #mode = 'minmax';
    #targets = [];
    #activeTargetId = null;
    #domain = null;
    #domainTargetId = null;
    #dragState = null;
    #editGen = 0;
    #refineController = null;
    #refineTargetId = null;
    #pendingDomainTargetId = null;
    #userTouchedTargets = new Set();
    #renderedValues = { first: '', second: '' };
    #dirty = { first: false, second: false };
    #els = null;

    connectedCallback() {
      this.initialize();
      this.#resumeSubscription();
    }

    disconnectedCallback() {
      queueMicrotask(() => {
        if (this.isConnected) return;
        this.#pauseSubscription();
      });
    }

    get isOpen() {
      return this.#open;
    }

    get layout() {
      return this.#layout;
    }

    get targetCount() {
      return this.#targets.length;
    }

    get mode() {
      return this.#mode;
    }

    set mode(value) {
      const next = value === 'wl' ? 'wl' : 'minmax';
      if (this.#mode === next) return;
      this.#mode = next;
      writeStoredMode(view, next);
      if (this.#initialized) {
        this.#renderState(true);
        this.#emit('nd-contrast-mode', { mode: next });
      }
    }

    get adapter() {
      return this.#adapter;
    }

    setLayout(layout) {
      this.initialize();
      const next = layout === 'inline' ? 'inline' : 'row';
      if (this.#layout === next) return;
      const doc = this.ownerDocument;
      const hadFocus = this.contains(doc.activeElement);
      const hadTriggerFocus = Boolean(this.#trigger && doc.activeElement === this.#trigger);
      this.#cancelDrag();
      this.#layout = next;
      this.dataset.contrastLayout = next;
      this.classList.toggle('nd-contrast-inline', next === 'inline');
      this.#syncVisibility();
      this.#renderState(false);
      if (hadFocus && !this.#isVisible() && this.#trigger && !this.#trigger.hidden && !this.#trigger.disabled) {
        this.#trigger.focus?.();
      } else if (hadTriggerFocus && this.#isVisible() && this.#trigger?.hidden) {
        const fallback = !this.#els.firstInput.disabled ? this.#els.firstInput : this.#els.wlBtn;
        fallback?.focus?.();
      }
      if (this.#isVisible()) {
        this.#scheduleBackgroundRefine();
      } else {
        this.#cancelRefine();
      }
    }

    initialize() {
      if (this.#initialized) return;
      this.#initialized = true;
      this.#mode = readStoredMode(view);

      const doc = this.ownerDocument;
      this.id ||= `nd-contrast-control-${++nextId}`;
      this.classList.add('nd-contrast-row');
      this.dataset.contrastLayout = this.#layout;
      this.setAttribute('role', 'group');
      this.setAttribute('aria-label', 'Image contrast');
      this.hidden = !this.#isVisible();

      const targetSelect = createElement('select', {
        className: 'nd-contrast-target',
        'aria-label': 'Contrast image',
        hidden: true,
        ownerDocument: doc,
      });

      const wlBtn = createElement('button', {
        className: 'nd-tool-btn nd-contrast-wl',
        type: 'button',
        dataset: { mode: 'wl', action: 'toggle-wl' },
        title: 'Toggle Window/Level mode',
        'aria-pressed': 'false',
        text: 'W/L',
        ownerDocument: doc,
      });

      const firstLabelText = createElement('span', { className: 'nd-contrast-field-label', text: 'Min', ownerDocument: doc });
      const firstInput = createElement('input', {
        className: 'nd-contrast-input',
        type: 'number',
        step: 'any',
        'aria-label': 'Contrast minimum',
        title: 'Contrast minimum',
        dataset: { role: 'first' },
        ownerDocument: doc,
      });
      const firstField = createElement('label', {
        className: 'nd-contrast-field',
        ownerDocument: doc,
      }, [firstLabelText, firstInput]);

      const track = createElement('div', { className: 'nd-contrast-track', ownerDocument: doc });
      const selected = createElement('div', {
        className: 'nd-contrast-selected',
        title: 'Drag to shift window level',
        ownerDocument: doc,
      });
      const trackArea = createElement('div', {
        className: 'nd-contrast-track-area',
        ownerDocument: doc,
      }, [track, selected]);
      const rangeMin = createElement('input', {
        className: 'nd-contrast-range nd-contrast-range-min',
        type: 'range',
        min: 0,
        max: SLIDER_STEPS,
        step: 1,
        value: 0,
        'aria-label': 'Contrast minimum slider',
        ownerDocument: doc,
      });
      const rangeMax = createElement('input', {
        className: 'nd-contrast-range nd-contrast-range-max',
        type: 'range',
        min: 0,
        max: SLIDER_STEPS,
        step: 1,
        value: SLIDER_STEPS,
        'aria-label': 'Contrast maximum slider',
        ownerDocument: doc,
      });
      const slider = createElement('div', {
        className: 'nd-contrast-slider',
        ownerDocument: doc,
      }, [trackArea, rangeMin, rangeMax]);

      const secondLabelText = createElement('span', { className: 'nd-contrast-field-label', text: 'Max', ownerDocument: doc });
      const secondInput = createElement('input', {
        className: 'nd-contrast-input',
        type: 'number',
        step: 'any',
        'aria-label': 'Contrast maximum',
        title: 'Contrast maximum',
        dataset: { role: 'second' },
        ownerDocument: doc,
      });
      const secondField = createElement('label', {
        className: 'nd-contrast-field',
        ownerDocument: doc,
      }, [secondLabelText, secondInput]);

      const autoBtn = createElement('button', {
        className: 'nd-btn nd-btn-secondary nd-btn-sm',
        type: 'button',
        text: 'Auto',
        title: 'Auto-adjust contrast',
        dataset: { action: 'auto' },
        ownerDocument: doc,
      });
      const resetBtn = createElement('button', {
        className: 'nd-btn nd-btn-secondary nd-btn-sm',
        type: 'button',
        text: 'Reset',
        title: 'Reset to initial display range',
        dataset: { action: 'reset' },
        ownerDocument: doc,
      });
      const actions = createElement('div', {
        className: 'nd-contrast-actions',
        ownerDocument: doc,
      }, [autoBtn, resetBtn]);

      this.append(targetSelect, wlBtn, firstField, slider, secondField, actions);
      this.#els = {
        targetSelect,
        wlBtn,
        firstLabelText,
        firstInput,
        secondLabelText,
        secondInput,
        slider,
        trackArea,
        selected,
        rangeMin,
        rangeMax,
        autoBtn,
        resetBtn,
      };

      this.#bindEvents();
      this.#renderState(true);
    }

    bindTrigger(button) {
      this.initialize();
      if (this.#trigger && this.#triggerHandler) {
        this.#trigger.removeEventListener('click', this.#triggerHandler);
      }
      this.#trigger = button || null;
      if (this.#trigger) {
        this.#trigger.setAttribute('aria-controls', this.id);
        this.#trigger.setAttribute('aria-expanded', String(this.#open));
        this.#triggerHandler = () => this.toggle();
        this.#trigger.addEventListener('click', this.#triggerHandler);
      }
      this.#syncTrigger();
    }

    attach(source, options = {}) {
      this.initialize();
      this.detach();
      if (!source) {
        this.sync();
        return () => {};
      }
      const adapter = createNiivueContrastAdapter(source, options);
      this.#adapter = adapter;
      this.#subscribeAdapter();
      this.sync();
      return () => {
        if (this.#adapter === adapter) this.detach();
      };
    }

    detach() {
      this.#editGen++;
      this.#pauseSubscription();
      this.#adapter = null;
      this.#targets = [];
      this.#activeTargetId = null;
      this.#domain = null;
      this.#domainTargetId = null;
      this.#pendingDomainTargetId = null;
      this.#userTouchedTargets.clear();
      if (this.#initialized) {
        this.#syncVisibility();
        this.#renderState(true);
        this.#emit('nd-contrast-targets', { count: 0 });
      }
    }

    destroy() {
      this.detach();
      if (this.#trigger && this.#triggerHandler) {
        this.#trigger.removeEventListener('click', this.#triggerHandler);
        this.#trigger = null;
        this.#triggerHandler = null;
      }
    }

    setAvailable(available) {
      this.#available = Boolean(available);
      if (this.#initialized) {
        this.#syncVisibility();
        if (this.#isVisible()) this.#scheduleBackgroundRefine();
        else this.#cancelRefine();
      }
    }

    open() {
      this.initialize();
      if (!this.#available || !this.#targets.length) return;
      if (this.#layout === 'inline') {
        this.#scheduleBackgroundRefine();
        return;
      }
      if (this.#open) return;
      this.#open = true;
      this.sync({ recalculateDomain: true });
      this.#renderState(true);
      this.#emit('nd-contrast-toggle', { open: true });
    }

    close({ restoreFocus = false } = {}) {
      this.initialize();
      if (!this.#open) return;
      this.#cancelDrag();
      this.#cancelRefine();
      this.#open = false;
      this.#syncVisibility();
      this.#emit('nd-contrast-toggle', { open: false });
      if (restoreFocus && this.#layout !== 'inline') this.#trigger?.focus?.();
    }

    toggle() {
      if (this.#open) this.close();
      else this.open();
    }

    sync({ activeTargetId, recalculateDomain = false } = {}) {
      this.initialize();
      const prevTargetId = this.#activeTargetId;
      const prevTargetCount = this.#targets.length;
      const hasAsyncStats = typeof this.#adapter?.ensureTargetStats === 'function';
      const wantsSyncSample = !hasAsyncStats && (this.#layout === 'inline' || this.#open);
      this.#targets = this.#adapter ? this.#adapter.getTargets({ sample: wantsSyncSample }) : [];
      if (!this.#targets.length) {
        this.#activeTargetId = null;
        this.#domain = null;
        this.#domainTargetId = null;
        this.#userTouchedTargets.clear();
      } else if (activeTargetId && this.#targets.some((target) => target.id === activeTargetId)) {
        this.#activeTargetId = activeTargetId;
      } else if (!this.#targets.some((target) => target.id === this.#activeTargetId)) {
        this.#activeTargetId = this.#targets[0].id;
      }
      const targetSwitched = prevTargetId !== this.#activeTargetId;
      if (targetSwitched) {
        this.#editGen++;
        this.#cancelDrag();
        this.#cancelRefine();
      }
      if (recalculateDomain) {
        this.#editGen++;
        if (this.#activeTargetId) this.#userTouchedTargets.delete(this.#activeTargetId);
        this.#cancelRefine();
      }
      if (recalculateDomain || targetSwitched) {
        this.#domain = null;
        this.#pendingDomainTargetId = null;
      }
      this.#syncVisibility();
      this.#renderState(targetSwitched);
      if (prevTargetCount !== this.#targets.length) {
        this.#emit('nd-contrast-targets', { count: this.#targets.length });
      }
      if (this.#isVisible()) {
        this.#scheduleBackgroundRefine();
      } else {
        this.#cancelRefine();
      }
    }

    #isVisible() {
      if (!this.#available || !this.#targets.length) return false;
      return this.#layout === 'inline' ? true : this.#open;
    }

    #cancelRefine() {
      if (this.#refineController) {
        this.#refineController.abort();
        this.#refineController = null;
      }
      this.#refineTargetId = null;
    }

    #scheduleBackgroundRefine() {
      if (!this.#isVisible() || typeof this.#adapter?.ensureTargetStats !== 'function') return;
      const target = this.#activeTarget();
      if (!target) return;
      if (this.#refineController && this.#refineTargetId === target.id) return;
      this.#cancelRefine();

      const controller = new AbortController();
      this.#refineController = controller;
      this.#refineTargetId = target.id;
      const targetId = target.id;
      const startGen = this.#editGen;

      this.#adapter.ensureTargetStats(targetId, { signal: controller.signal }).then((refined) => {
        if (this.#refineController === controller) {
          this.#refineController = null;
          this.#refineTargetId = null;
        }
        if (!refined || controller.signal.aborted || this.#activeTarget()?.id !== targetId) return;
        const idx = this.#targets.findIndex((item) => item.id === targetId);
        if (idx < 0) return;
        const current = this.#targets[idx];
        const updated = {
          ...current,
          robustMin: refined.robustMin,
          robustMax: refined.robustMax,
          fullMin: refined.fullMin,
          fullMax: refined.fullMax,
          constant: refined.constant,
        };
        const prevConstant = Boolean(current.constant || this.#domain?.constant);
        const constantChanged = prevConstant !== Boolean(updated.constant);
        this.#targets[idx] = updated;

        const doc = this.ownerDocument;
        const editingInput = doc.activeElement === this.#els?.firstInput || doc.activeElement === this.#els?.secondInput;
        if (constantChanged) {
          if (updated.constant) this.#cancelDrag();
          this.#pendingDomainTargetId = null;
          this.#domain = computeSliderDomain({
            ...updated,
            includeCurrent: this.#userTouchedTargets.has(targetId),
          });
          this.#domainTargetId = targetId;
          this.#renderState(false);
        } else if (
          !this.#dragState
          && startGen === this.#editGen
          && !this.#userTouchedTargets.has(targetId)
        ) {
          if (editingInput) {
            this.#pendingDomainTargetId = targetId;
          } else {
            this.#pendingDomainTargetId = null;
            this.#domain = computeSliderDomain(updated);
            this.#domainTargetId = targetId;
            this.#renderState(false);
          }
        }
      }, () => {
        if (this.#refineController === controller) {
          this.#refineController = null;
          this.#refineTargetId = null;
        }
      });
    }

    #subscribeAdapter() {
      if (!this.#adapter || this.#unsubscribe) return;
      this.#unsubscribe = this.#adapter.subscribe((hint) => {
        this.sync({
          activeTargetId: hint?.activeTargetId,
          recalculateDomain: Boolean(hint?.recalculateDomain),
        });
      });
    }

    #cancelDrag() {
      const drag = this.#dragState;
      if (!drag) return;
      this.#dragState = null;
      this.#els?.selected.classList.remove('dragging');
      if (drag.pointerId !== undefined && this.#els?.slider.hasPointerCapture?.(drag.pointerId)) {
        this.#els.slider.releasePointerCapture(drag.pointerId);
      }
    }

    #pauseSubscription() {
      this.#editGen++;
      this.#cancelRefine();
      if (this.#unsubscribe) {
        this.#unsubscribe();
        this.#unsubscribe = null;
      }
      this.#cancelDrag();
    }

    #resumeSubscription() {
      if (!this.#adapter || this.#unsubscribe) return;
      this.#subscribeAdapter();
      this.sync();
    }

    #syncVisibility() {
      this.hidden = !this.#isVisible();
      this.#syncTrigger();
    }

    #activeTarget() {
      return this.#targets.find((target) => target.id === this.#activeTargetId) || null;
    }

    #ensureDomain(target, { recalculate = false } = {}) {
      if (!target) {
        this.#domain = null;
        this.#domainTargetId = null;
        return null;
      }
      const targetChanged = this.#domainTargetId !== target.id;
      if (recalculate || targetChanged || !this.#domain) {
        this.#domain = computeSliderDomain(target);
        this.#domainTargetId = target.id;
        return this.#domain;
      }
      return this.#domain;
    }

    #trackRect() {
      const trackRect = this.#els.trackArea.getBoundingClientRect();
      return trackRect.width ? trackRect : this.#els.slider.getBoundingClientRect();
    }

    #valueFromClientX(clientX, rect, domain, integer) {
      const frac = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const value = domain.low + frac * domain.span;
      return integer ? Math.round(value) : value;
    }

    #applyEndpointDrag(mode, clientX, drag) {
      const target = this.#activeTarget();
      if (!target) return;
      const value = this.#valueFromClientX(clientX, drag.rect, drag.domain, target.integer);
      const minGap = Math.max(drag.domain.span * 1e-6, target.integer ? 1 : Number.MIN_VALUE);
      if (mode === 'min') {
        const nextMin = Math.min(value, drag.fixedMax - minGap);
        this.#commit(nextMin, drag.fixedMax, 'user');
      } else {
        const nextMax = Math.max(value, drag.fixedMin + minGap);
        this.#commit(drag.fixedMin, nextMax, 'user');
      }
    }

    #bindEvents() {
      const {
        targetSelect,
        wlBtn,
        firstInput,
        secondInput,
        slider,
        selected,
        rangeMin,
        rangeMax,
        autoBtn,
        resetBtn,
      } = this.#els;

      this.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && this.#layout !== 'inline' && this.#open) {
          event.preventDefault();
          this.close({ restoreFocus: true });
        }
      });

      targetSelect.addEventListener('change', () => {
        this.#editGen++;
        this.#cancelDrag();
        this.#cancelRefine();
        this.#activeTargetId = targetSelect.value;
        this.#domain = null;
        this.#renderState(true);
        this.#scheduleBackgroundRefine();
      });

      wlBtn.addEventListener('click', () => {
        this.mode = this.#mode === 'wl' ? 'minmax' : 'wl';
      });

      // Keyboard and programmatic input events on the native range elements preserve the untouched opposite endpoint.
      rangeMin.addEventListener('input', () => {
        const target = this.#activeTarget();
        const domain = this.#ensureDomain(target);
        if (this.#isSliderDisabled(target, domain)) return;
        const minGap = Math.max(domain.span * 1e-6, target.integer ? 1 : Number.MIN_VALUE);
        const nextMin = Math.min(this.#tickToValue(Number(rangeMin.value), domain, target.integer), target.max - minGap);
        this.#commit(nextMin, target.max, 'user');
      });

      rangeMax.addEventListener('input', () => {
        const target = this.#activeTarget();
        const domain = this.#ensureDomain(target);
        if (this.#isSliderDisabled(target, domain)) return;
        const minGap = Math.max(domain.span * 1e-6, target.integer ? 1 : Number.MIN_VALUE);
        const nextMax = Math.max(this.#tickToValue(Number(rangeMax.value), domain, target.integer), target.min + minGap);
        this.#commit(target.min, nextMax, 'user');
      });

      // Unified pointer interaction on the slider container handles mouse and touch deterministically
      // on the very first touch, even when both thumbs overlap on the same tick.
      slider.addEventListener('pointerdown', (event) => {
        if (event.button !== undefined && event.button !== 0) return;
        const target = this.#activeTarget();
        const domain = this.#ensureDomain(target);
        if (this.#isSliderDisabled(target, domain)) return;
        const rect = this.#trackRect();
        if (!rect.width) return;

        event.preventDefault();
        const minFrac = Math.min(1, Math.max(0, (target.min - domain.low) / domain.span));
        const maxFrac = Math.min(1, Math.max(0, (target.max - domain.low) / domain.span));
        const ptrPx = Math.min(rect.width, Math.max(0, event.clientX - rect.left));
        const minPx = minFrac * rect.width;
        const maxPx = maxFrac * rect.width;
        const gapPx = maxPx - minPx;
        const canPan = (target.max - target.min) < domain.span * 0.999;
        const panMargin = Math.min(12, gapPx / 4);

        let mode;
        if (canPan && gapPx >= 28 && ptrPx > minPx + panMargin && ptrPx < maxPx - panMargin) {
          mode = 'pan';
        } else if (gapPx < 14) {
          if (ptrPx < minPx - 2) mode = 'min';
          else if (ptrPx > maxPx + 2) mode = 'max';
          else mode = 'ambiguous';
        } else {
          mode = Math.abs(ptrPx - minPx) <= Math.abs(ptrPx - maxPx) ? 'min' : 'max';
        }

        const drag = {
          pointerId: event.pointerId,
          targetId: target.id,
          mode,
          startX: event.clientX,
          startMin: target.min,
          startMax: target.max,
          fixedMin: target.min,
          fixedMax: target.max,
          width: target.max - target.min,
          domain,
          rect,
        };
        this.#dragState = drag;
        slider.setPointerCapture?.(event.pointerId);

        if (mode === 'pan') {
          selected.classList.add('dragging');
        } else if (mode === 'min' || mode === 'max') {
          // On outlier-dominated volumes where a bound sits outside the robust slider
          // domain, pressing the track pulls that endpoint directly into the robust range.
          (mode === 'min' ? rangeMin : rangeMax).focus?.({ preventScroll: true });
          this.#applyEndpointDrag(mode, event.clientX, drag);
        }
      });

      slider.addEventListener('pointermove', (event) => {
        const drag = this.#dragState;
        if (!drag || (drag.pointerId !== undefined && event.pointerId !== drag.pointerId)) return;
        const target = this.#activeTarget();
        if (!target || target.id !== drag.targetId || this.#isSliderDisabled(target, drag.domain)) {
          this.#cancelDrag();
          return;
        }

        if (drag.mode === 'ambiguous') {
          const dx = event.clientX - drag.startX;
          if (Math.abs(dx) < 2) return;
          drag.mode = dx < 0 ? 'min' : 'max';
          (drag.mode === 'min' ? rangeMin : rangeMax).focus?.({ preventScroll: true });
        }

        if (drag.mode === 'pan') {
          const deltaFrac = (event.clientX - drag.startX) / drag.rect.width;
          const delta = deltaFrac * drag.domain.span;
          let nextMin = drag.startMin + delta;
          let nextMax = drag.startMax + delta;
          if (nextMin < drag.domain.low) {
            nextMin = drag.domain.low;
            nextMax = Math.min(drag.domain.high, nextMin + drag.width);
          } else if (nextMax > drag.domain.high) {
            nextMax = drag.domain.high;
            nextMin = Math.max(drag.domain.low, nextMax - drag.width);
          }
          if (target.integer) {
            nextMin = Math.round(nextMin);
            nextMax = Math.round(nextMax);
          }
          this.#commit(nextMin, nextMax, 'user');
          return;
        }

        this.#applyEndpointDrag(drag.mode, event.clientX, drag);
      });

      const endDrag = (event) => {
        const drag = this.#dragState;
        if (!drag || (drag.pointerId !== undefined && event.pointerId !== drag.pointerId)) return;
        this.#cancelDrag();
      };
      slider.addEventListener('pointerup', endDrag);
      slider.addEventListener('pointercancel', endDrag);
      slider.addEventListener('lostpointercapture', endDrag);

      const handleInputKeydown = (event, role) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          this.#commitInput(role);
          return;
        }
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          const target = this.#activeTarget();
          const domain = this.#ensureDomain(target);
          if (!target || !domain || domain.constant) return;
          event.preventDefault();
          const input = role === 'first' ? firstInput : secondInput;
          const current = Number(input.value);
          if (!Number.isFinite(current)) return;
          const step = intensityStep(domain.span, { integer: target.integer }) * (event.shiftKey ? 10 : 1);
          const next = current + (event.key === 'ArrowUp' ? step : -step);
          input.value = formatIntensity(next, domain.span, { integer: target.integer });
          this.#dirty[role] = true;
          this.#commitInput(role);
        }
      };

      const applyPendingDomainOnBlur = () => {
        const target = this.#activeTarget();
        if (!target || this.#pendingDomainTargetId !== target.id) return;
        this.#pendingDomainTargetId = null;
        if (this.#dragState || this.#userTouchedTargets.has(target.id)) return;
        const firstUnchanged = !this.#dirty.first || firstInput.value.trim() === this.#renderedValues.first;
        const secondUnchanged = !this.#dirty.second || secondInput.value.trim() === this.#renderedValues.second;
        if (!firstUnchanged || !secondUnchanged) return;
        this.#dirty.first = false;
        this.#dirty.second = false;
        this.#domain = computeSliderDomain(target);
        this.#domainTargetId = target.id;
        this.#renderState(false);
      };

      firstInput.addEventListener('input', () => { this.#dirty.first = true; });
      secondInput.addEventListener('input', () => { this.#dirty.second = true; });
      firstInput.addEventListener('keydown', (event) => handleInputKeydown(event, 'first'));
      secondInput.addEventListener('keydown', (event) => handleInputKeydown(event, 'second'));
      firstInput.addEventListener('change', () => this.#commitInput('first'));
      secondInput.addEventListener('change', () => this.#commitInput('second'));
      firstInput.addEventListener('blur', applyPendingDomainOnBlur);
      secondInput.addEventListener('blur', applyPendingDomainOnBlur);

      autoBtn.addEventListener('click', () => {
        const target = this.#activeTarget();
        if (!target || !this.#adapter || (target.constant && !this.#adapter.hasCustomAutoRange)) return;
        const targetId = target.id;
        const gen = ++this.#editGen;
        const applyAuto = (range) => {
          if (!range || this.#editGen !== gen || this.#activeTarget()?.id !== targetId) return;
          // Refresh cached robust/full bounds computed during autoRange so the recalculated
          // slider domain reflects the newly sampled statistics.
          const latest = this.#adapter.getTargets({ sample: false }).find((item) => item.id === targetId);
          if (latest) {
            const idx = this.#targets.findIndex((item) => item.id === targetId);
            if (idx >= 0) {
              this.#targets[idx] = {
                ...this.#targets[idx],
                robustMin: latest.robustMin,
                robustMax: latest.robustMax,
                fullMin: latest.fullMin,
                fullMax: latest.fullMax,
                constant: latest.constant,
              };
            }
          }
          this.#userTouchedTargets.add(targetId);
          this.#domain = null;
          this.#commit(range.min, range.max, 'auto', { recalculateDomain: true });
        };
        if (typeof this.#adapter.autoRange === 'function') {
          const result = this.#adapter.autoRange(targetId);
          if (result && typeof result.then === 'function') {
            result.then(applyAuto, () => {});
          } else {
            applyAuto(result);
          }
        } else if (target.robustMax > target.robustMin) {
          applyAuto({ min: target.robustMin, max: target.robustMax });
        }
      });

      resetBtn.addEventListener('click', () => {
        const target = this.#activeTarget();
        if (!target || !this.#adapter) return;
        const restoreFocus = this.ownerDocument.activeElement === resetBtn;
        const moveFocusIfDisabled = () => {
          if (!restoreFocus || !resetBtn.disabled) return;
          const fallback = !autoBtn.disabled ? autoBtn : (!firstInput.disabled ? firstInput : wlBtn);
          fallback?.focus?.();
        };
        this.#editGen++;
        this.#userTouchedTargets.delete(target.id);
        this.#domain = null;
        if (typeof this.#adapter.reset === 'function') {
          const min = target.initialMin;
          const max = target.initialMax;
          const updated = { ...target, min, max };
          const idx = this.#targets.findIndex((item) => item.id === target.id);
          if (idx >= 0) this.#targets[idx] = updated;
          this.#ensureDomain(updated, { recalculate: true });
          this.#renderState(true);
          moveFocusIfDisabled();
          Promise.resolve(this.#adapter.reset(target.id)).catch(() => this.sync());
          const { width, level } = minMaxToWindowLevel(min, max);
          this.#emit('nd-contrast-change', { targetId: target.id, min, max, width, level, source: 'reset' });
          return;
        }
        this.#commit(target.initialMin, target.initialMax, 'reset', { recalculateDomain: true });
        moveFocusIfDisabled();
      });
    }

    #tickToValue(tick, domain, integer) {
      const value = domain.low + (tick / SLIDER_STEPS) * domain.span;
      return integer ? Math.round(value) : value;
    }

    #valueToTick(value, domain) {
      if (!domain || domain.span <= 0) return 0;
      const frac = Math.min(1, Math.max(0, (value - domain.low) / domain.span));
      return Math.round(frac * SLIDER_STEPS);
    }

    /** Commit only the edited numeric field against the exact unrounded companion value. */
    #commitInput(role) {
      const target = this.#activeTarget();
      const domain = this.#ensureDomain(target);
      if (!target || !domain) return;
      const input = role === 'first' ? this.#els.firstInput : this.#els.secondInput;
      const raw = input.value.trim();
      if (!this.#dirty[role] && raw === this.#renderedValues[role]) return;
      this.#dirty[role] = false;
      if (!raw) {
        this.#renderState(true);
        return;
      }
      const parsed = Number(raw);
      if (!Number.isFinite(parsed)) {
        this.#renderState(true);
        return;
      }

      let nextMin;
      let nextMax;
      if (this.#mode === 'wl') {
        const { width, level } = minMaxToWindowLevel(target.min, target.max);
        if (role === 'first') {
          ({ min: nextMin, max: nextMax } = windowLevelToMinMax(width, parsed));
        } else {
          if (parsed <= 0) {
            this.#renderState(true);
            return;
          }
          ({ min: nextMin, max: nextMax } = windowLevelToMinMax(parsed, level));
        }
      } else if (role === 'first') {
        if (parsed >= target.max) {
          this.#renderState(true);
          return;
        }
        nextMin = parsed;
        nextMax = target.max;
      } else {
        if (parsed <= target.min) {
          this.#renderState(true);
          return;
        }
        nextMin = target.min;
        nextMax = parsed;
      }

      this.#renderedValues[role] = raw;
      this.#commit(nextMin, nextMax, 'user', { allowExpand: true });
    }

    #commit(rawMin, rawMax, source, { recalculateDomain = false, allowExpand = false } = {}) {
      const target = this.#activeTarget();
      if (!target || !this.#adapter) return;
      this.#editGen++;
      this.#pendingDomainTargetId = null;
      if (source === 'user') {
        this.#userTouchedTargets.add(target.id);
      }
      const domain = this.#ensureDomain(target, { recalculate: recalculateDomain });
      let min = rawMin;
      let max = rawMax;
      if (!Number.isFinite(min) || !Number.isFinite(max)) return;
      if (max <= min) {
        const clamped = clampWindow(min, max, domain?.span ?? 1);
        if (!clamped) return;
        ({ min, max } = clamped);
      }

      // Update local target snapshot immediately for responsive dragging.
      const updated = { ...target, min, max };
      const idx = this.#targets.findIndex((item) => item.id === target.id);
      if (idx >= 0) this.#targets[idx] = updated;

      if (recalculateDomain) {
        this.#domain = computeSliderDomain(updated);
        this.#domainTargetId = updated.id;
      } else if (allowExpand && this.#domain && (min < this.#domain.low || max > this.#domain.high)) {
        const low = Math.min(this.#domain.low, min);
        const high = Math.max(this.#domain.high, max);
        this.#domain = { low, high, span: Math.max(high - low, Number.MIN_VALUE), constant: this.#domain.constant };
      }

      this.#renderState(source !== 'user');
      Promise.resolve(this.#adapter.setWindow(target.id, { min, max })).catch(() => {
        // Re-sync from authoritative renderer state if a write fails.
        this.sync();
      });

      const { width, level } = minMaxToWindowLevel(min, max);
      this.#emit('nd-contrast-change', { targetId: target.id, min, max, width, level, source });
    }

    #isSliderDisabled(target, domain) {
      return !target || !domain || domain.constant || Boolean(target.constant) || Boolean(target.disabled);
    }

    #isModified(target) {
      if (!target) return false;
      const span = Math.abs(target.initialMax - target.initialMin);
      const tol = target.integer ? 1e-6 : (span > 0 ? span * 1e-6 : 1e-12);
      return Math.abs(target.min - target.initialMin) > tol || Math.abs(target.max - target.initialMax) > tol;
    }

    #syncTrigger() {
      if (!this.#trigger) return;
      const target = this.#activeTarget();
      const hasTargets = this.#available && this.#targets.length > 0;
      const inline = this.#layout === 'inline';
      this.#trigger.hidden = inline;
      this.#trigger.disabled = !hasTargets;
      this.#trigger.setAttribute('aria-expanded', String(!inline && this.#open && hasTargets));
      const modified = hasTargets && this.#isModified(target);
      this.#trigger.classList.toggle('nd-contrast-modified', modified);
      this.#trigger.title = hasTargets
        ? 'Adjust image contrast (window/level)'
        : 'Load a scalar image to adjust contrast';
    }

    #renderState(forceInputs = false) {
      const {
        targetSelect,
        wlBtn,
        firstLabelText,
        firstInput,
        secondLabelText,
        secondInput,
        selected,
        rangeMin,
        rangeMax,
        autoBtn,
        resetBtn,
      } = this.#els;

      // Target selector (visible only when >1 adjustable target exists).
      targetSelect.hidden = this.#targets.length <= 1;
      const desiredIds = this.#targets.map((target) => target.id);
      const currentIds = [...targetSelect.options].map((opt) => opt.value);
      const optionsChanged = desiredIds.length !== currentIds.length
        || desiredIds.some((id, idx) => id !== currentIds[idx] || targetSelect.options[idx].textContent !== this.#targets[idx].label);
      if (optionsChanged) {
        targetSelect.replaceChildren(
          ...this.#targets.map((target) => createElement('option', {
            value: target.id,
            text: target.label,
            ownerDocument: this.ownerDocument,
          })),
        );
      }
      if (this.#activeTargetId && targetSelect.value !== this.#activeTargetId) {
        targetSelect.value = this.#activeTargetId;
      }

      // Single W/L toggle button and responsive field prefixes.
      const isWL = this.#mode === 'wl';
      const isInline = this.#layout === 'inline';
      wlBtn.setAttribute('aria-pressed', String(isWL));
      firstLabelText.hidden = isInline && !isWL;
      secondLabelText.hidden = isInline && !isWL;
      firstLabelText.textContent = isWL ? (isInline ? 'L' : 'Level') : 'Min';
      secondLabelText.textContent = isWL ? (isInline ? 'W' : 'Width') : 'Max';
      const firstAria = isWL ? 'Window level' : 'Contrast minimum';
      const secondAria = isWL ? 'Window width' : 'Contrast maximum';
      firstInput.setAttribute('aria-label', firstAria);
      secondInput.setAttribute('aria-label', secondAria);
      firstInput.title = firstAria;
      secondInput.title = secondAria;

      const target = this.#activeTarget();
      const domain = this.#ensureDomain(target);
      const controlsDisabled = this.#isSliderDisabled(target, domain);
      if (controlsDisabled) this.#cancelDrag();
      const autoDisabled = !target || Boolean(target.disabled) || (!this.#adapter?.hasCustomAutoRange && controlsDisabled);
      const modified = Boolean(target && domain && this.#isModified(target));

      firstInput.disabled = !target || Boolean(target.disabled);
      secondInput.disabled = !target || Boolean(target.disabled);
      rangeMin.disabled = controlsDisabled;
      rangeMax.disabled = controlsDisabled;
      autoBtn.disabled = autoDisabled;
      resetBtn.disabled = !target || Boolean(target.disabled) || !modified;

      if (target && domain) {
        const fmtOpts = { integer: target.integer };
        const { width, level } = minMaxToWindowLevel(target.min, target.max);
        const firstVal = isWL ? level : target.min;
        const secondVal = isWL ? width : target.max;
        const formattedFirst = formatIntensity(firstVal, domain.span, fmtOpts);
        const formattedSecond = formatIntensity(secondVal, domain.span, fmtOpts);

        const doc = this.ownerDocument;
        if (forceInputs || doc.activeElement !== firstInput) {
          firstInput.value = formattedFirst;
          this.#renderedValues.first = formattedFirst;
          this.#dirty.first = false;
        }
        if (forceInputs || doc.activeElement !== secondInput) {
          secondInput.value = formattedSecond;
          this.#renderedValues.second = formattedSecond;
          this.#dirty.second = false;
        }

        const lowTick = this.#valueToTick(target.min, domain);
        const highTick = this.#valueToTick(target.max, domain);
        rangeMin.value = String(lowTick);
        rangeMax.value = String(highTick);
        rangeMin.setAttribute('aria-valuetext', formatIntensity(target.min, domain.span, fmtOpts));
        rangeMax.setAttribute('aria-valuetext', formatIntensity(target.max, domain.span, fmtOpts));

        const leftPct = (lowTick / SLIDER_STEPS) * 100;
        const widthPct = Math.max(0, ((highTick - lowTick) / SLIDER_STEPS) * 100);
        selected.style.left = `${leftPct}%`;
        selected.style.width = `${widthPct}%`;
        selected.classList.toggle('nd-contrast-selected-narrow', highTick - lowTick < 30);
      } else {
        firstInput.value = '';
        secondInput.value = '';
        this.#renderedValues.first = '';
        this.#renderedValues.second = '';
        this.#dirty.first = false;
        this.#dirty.second = false;
        rangeMin.value = '0';
        rangeMax.value = String(SLIDER_STEPS);
        selected.style.left = '0%';
        selected.style.width = '100%';
        selected.classList.remove('nd-contrast-selected-narrow');
      }

      this.#syncTrigger();
    }

    #emit(name, detail) {
      this.dispatchEvent(new view.CustomEvent(name, { detail, bubbles: true, composed: true }));
    }
  };
}

export function createContrastControl(options = {}, doc = globalThis.document) {
  defineContrastControl(doc.defaultView);
  const element = doc.createElement('nd-contrast-control');
  element.initialize();
  if (options.layout) element.setLayout(options.layout);
  if (options.mode) element.mode = options.mode;
  if (options.trigger) element.bindTrigger(options.trigger);
  if (options.source) element.attach(options.source, options.adapterOptions);
  return element;
}

export function bindViewerContrast(toolbar, source, options = {}) {
  const control = toolbar?.contrast;
  if (!control) {
    throw new Error('Viewer toolbar was created without contrast controls.');
  }
  return control.attach(source, options);
}
