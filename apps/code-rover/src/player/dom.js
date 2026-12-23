export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value === true ? '' : value);
  }
  node.append(...children.flat().filter(child => child !== null && child !== undefined && child !== false));
  return node;
}

export const button = (label, props = {}) => el('button', { type: 'button', class: 'nd-btn nd-btn-secondary', ...props }, label);
export const primary = (label, props = {}) => button(label, { class: 'nd-btn nd-btn-primary', ...props });

// `backticks` mark inline code in any lecture text.
export const inline = text => String(text).split('`').map((part, i) => (i % 2 ? el('code', {}, part) : part));
