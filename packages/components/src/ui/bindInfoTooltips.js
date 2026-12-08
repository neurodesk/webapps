import { createElement } from '../core/dom.js';

/**
 * Small "i" help icons with a positioned tooltip, as used beside QSMbly's
 * parameter labels. Markup:
 *
 *   <span class="nd-info-icon" tabindex="0" aria-label="About X">i
 *     <span class="nd-info-tooltip" role="tooltip">…</span></span>
 *
 * `bindInfoTooltips(root)` shows the tooltip on hover and keyboard focus and
 * keeps it inside the viewport. Button icons also open on activation.
 * Icons already bound are skipped.
 */
const bound = new WeakSet();
const docControllers = new WeakMap();
const shadowListeners = new WeakSet();

function controllerFor(doc) {
  let controller = docControllers.get(doc);
  if (controller) return controller;
  controller = { active: null };
  doc.addEventListener('pointerdown', (event) => {
    const { active } = controller;
    if (!active) return;
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    const inside = path.length
      ? path.includes(active.icon)
      : event.target instanceof doc.defaultView.Node && active.icon.contains(event.target);
    if (inside) return;
    // Closed shadow roots omit inner nodes from the document's composedPath();
    // defer to the shadow root's own capture listener when the press lands inside its host.
    if (active.rootNode !== doc && active.rootNode?.host && path.includes(active.rootNode.host)) return;
    active.dismiss();
  }, true);
  doc.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') controller.active?.dismiss();
  }, true);
  doc.addEventListener('scroll', () => {
    controller.active?.onScroll();
  }, true);
  doc.defaultView?.addEventListener('resize', () => {
    controller.active?.onScroll();
  });
  docControllers.set(doc, controller);
  return controller;
}

function observeShadowRoot(rootNode, doc, controller) {
  if (!rootNode || rootNode === doc || !rootNode.host || shadowListeners.has(rootNode)) return;
  shadowListeners.add(rootNode);
  rootNode.addEventListener('pointerdown', (event) => {
    const { active } = controller;
    if (!active || active.rootNode !== rootNode) return;
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    const inside = path.length
      ? path.includes(active.icon)
      : event.target instanceof doc.defaultView.Node && active.icon.contains(event.target);
    if (!inside) active.dismiss();
  }, true);
}

export function bindInfoTooltips(root = globalThis.document) {
  for (const icon of root.querySelectorAll('.nd-info-icon')) {
    if (bound.has(icon)) continue;
    const isButton = icon.tagName === 'BUTTON';
    const tooltip = isButton
      ? icon.nextElementSibling?.matches('.nd-info-tooltip') && icon.nextElementSibling
      : icon.querySelector('.nd-info-tooltip');
    if (!tooltip) continue;
    bound.add(icon);
    keepControlName(icon);
    const doc = icon.ownerDocument;
    const win = doc.defaultView;
    const controller = controllerFor(doc);
    const rootNode = typeof icon.getRootNode === 'function' ? icon.getRootNode() : doc;
    observeShadowRoot(rootNode, doc, controller);
    if (!isButton && !icon.hasAttribute('tabindex')) icon.tabIndex = 0;
    tooltip.setAttribute('role', 'tooltip');
    tooltip.id ||= `${icon.id || `ndInfo${Math.random().toString(36).slice(2, 8)}`}Tip`;
    icon.setAttribute('aria-describedby', tooltip.id);
    tooltip.hidden = true;
    let pinned = false;
    let closedByToggle = false;
    const position = () => {
      const iconRect = icon.getBoundingClientRect();
      const tipRect = tooltip.getBoundingClientRect();
      let top = iconRect.top - tipRect.height - 6;
      if (top < 4) top = iconRect.bottom + 6;
      const left = Math.max(4, Math.min(iconRect.left + iconRect.width / 2 - tipRect.width / 2, win.innerWidth - tipRect.width - 4));
      Object.assign(tooltip.style, { top: `${top}px`, left: `${left}px` });
    };
    const hide = () => {
      tooltip.hidden = true;
      if (controller.active === entry) controller.active = null;
    };
    const dismiss = () => {
      pinned = false;
      hide();
    };
    const onScroll = () => {
      if (tooltip.hidden) return;
      if (!icon.isConnected || icon.closest('details:not([open]), [hidden]')) {
        dismiss();
        return;
      }
      const r = icon.getBoundingClientRect();
      const hasBox = r.width > 0 || r.height > 0;
      if (hasBox && (
        r.bottom < 0 || r.top > win.innerHeight || r.right < 0 || r.left > win.innerWidth
        || clippedByAncestor(icon, r, win)
      )) {
        dismiss();
        return;
      }
      position();
    };
    const entry = { icon, rootNode, dismiss, onScroll };
    const show = () => {
      if (controller.active && controller.active !== entry) controller.active.dismiss();
      tooltip.hidden = false;
      position();
      controller.active = entry;
    };
    const staysHovered = (event) => {
      const next = event.relatedTarget;
      return Boolean(next && (next === icon || next === tooltip || icon.contains(next) || tooltip.contains(next)));
    };
    const onMouseLeave = (event) => {
      if (staysHovered(event)) return;
      if (!pinned && (!isButton || closedByToggle || doc.activeElement !== icon)) hide();
    };
    icon.addEventListener('mouseenter', show);
    icon.addEventListener('mouseleave', onMouseLeave);
    tooltip.addEventListener('mouseenter', show);
    tooltip.addEventListener('mouseleave', onMouseLeave);
    if (isButton) {
      icon.addEventListener('click', () => {
        if (pinned && !tooltip.hidden) {
          closedByToggle = true;
          dismiss();
          return;
        }
        // A tap can activate the button without delivering a new focus event.
        closedByToggle = false;
        pinned = true;
        icon.focus();
        show();
      });
    } else if (icon.closest('label')) {
      icon.addEventListener('click', (event) => {
        // Clicking an info icon inside a <label> must open help, not toggle the labelled control.
        event.preventDefault();
        event.stopPropagation();
        icon.focus();
        show();
      });
    }
    icon.addEventListener('focus', () => {
      closedByToggle = false;
      show();
    });
    icon.addEventListener('blur', () => {
      closedByToggle = false;
      dismiss();
    });
  }
}

function clippedByAncestor(icon, rect, win) {
  const doc = icon.ownerDocument;
  let node = icon.parentElement || (icon.parentNode?.nodeType === 11 ? icon.parentNode.host : null);
  while (node && node !== doc.body && node !== doc.documentElement) {
    const style = win?.getComputedStyle?.(node);
    const clipsX = Boolean(style && /(auto|scroll|hidden|clip)/.test(style.overflowX || style.overflow || ''));
    const clipsY = Boolean(style && /(auto|scroll|hidden|clip)/.test(style.overflowY || style.overflow || ''));
    if (clipsX || clipsY) {
      const box = node.getBoundingClientRect();
      if (box.width > 0 || box.height > 0) {
        if (clipsY && (rect.bottom <= box.top || rect.top >= box.bottom)) return true;
        if (clipsX && (rect.right <= box.left || rect.left >= box.right)) return true;
      }
    }
    node = node.parentElement || (node.parentNode?.nodeType === 11 ? node.parentNode.host : null);
  }
  return false;
}

// An icon inside a <label> would otherwise join the control's accessible
// name ("Zoom level About zoom levels"). Name the control from the label's
// own text instead, unless the app already named it.
function keepControlName(icon) {
  const label = icon.closest('label');
  const control = label?.control;
  if (!control || control.hasAttribute('aria-label') || control.hasAttribute('aria-labelledby')) return;
  const text = [...label.childNodes]
    .filter((node) => node !== icon
      && !(node.contains && node.contains(icon))
      && node !== control
      && !(node.nodeType === 1 && node.getAttribute('aria-hidden') === 'true'))
    .map((node) => node.textContent)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text) control.setAttribute('aria-label', text);
}

export function renderInfoIcon(text, config = {}, doc = globalThis.document) {
  const tooltip = createElement('span', { className: 'nd-info-tooltip', text, ownerDocument: doc });
  const props = {
    className: 'nd-info-icon',
    'aria-label': config.label || 'More information',
    id: config.id,
    ownerDocument: doc,
  };
  if (config.button) {
    const button = createElement('button', { ...props, type: 'button' }, ['i']);
    return createElement('span', { ownerDocument: doc }, [button, tooltip]);
  }
  return createElement('span', { ...props, tabindex: '0' }, ['i', tooltip]);
}
