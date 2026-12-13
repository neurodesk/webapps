let nextError = 0;
const errors = new WeakMap();

export function clearFieldError(field) {
  errors.get(field)?.clear();
}

// A preset or a related field can clear a custom validity message without
// dispatching input on the original field. Keep app-only validation separate.
export function clearResolvedFieldErrors(controls) {
  for (const field of controls.querySelectorAll('[aria-invalid="true"]')) {
    const error = errors.get(field);
    if (error?.native && field.validity.valid) error.clear();
  }
}

/** Reveal a validation error without rebuilding the form or changing its values. */
export function showFieldError(field, message, { focus = true } = {}) {
  if (!field) return;
  clearFieldError(field);
  const doc = field.ownerDocument;
  const note = doc.createElement('p');
  note.id = `nd-field-error-${++nextError}`;
  note.className = 'nd-field-error';
  note.textContent = message;
  const previous = field.getAttribute('aria-invalid');
  field.setAttribute('aria-invalid', 'true');
  field.setAttribute('aria-describedby', [field.getAttribute('aria-describedby'), note.id].filter(Boolean).join(' '));
  const container = field.closest('.nd-field') ?? field.parentElement;
  container.append(note);
  for (let node = field.closest('details'); node; node = node.parentElement?.closest('details')) node.open = true;

  function clear() {
    note.remove();
    const ids = (field.getAttribute('aria-describedby') || '').split(/\s+/).filter(id => id && id !== note.id);
    if (ids.length) field.setAttribute('aria-describedby', ids.join(' '));
    else field.removeAttribute('aria-describedby');
    if (previous === null) field.removeAttribute('aria-invalid');
    else field.setAttribute('aria-invalid', previous);
    field.removeEventListener('input', clear);
    field.removeEventListener('change', clear);
    errors.delete(field);
  }
  errors.set(field, { clear, native: field.validity?.valid === false });
  field.addEventListener('input', clear);
  field.addEventListener('change', clear);
  if (focus) field.focus();
}
