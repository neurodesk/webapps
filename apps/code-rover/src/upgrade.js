// Record what we already imported from the previous release without keeping
// another copy of anyone's code. Both inputs have passed their schema checks.
// Compare independent fields (or a lecturer's whole plan or room record).
function fingerprint(value) {
  const text = JSON.stringify(value);
  let a = 2166136261,
    b = 5381;
  for (let i = 0; i < text.length; i++) {
    const n = text.charCodeAt(i);
    a = Math.imul(a ^ n, 16777619);
    b = Math.imul(b, 33) ^ n;
  }
  return text.length + '/' + (a >>> 0) + '/' + (b >>> 0);
}

export function previousEdits(old, current, saved) {
  let previous;
  try {
    previous = JSON.parse(saved);
  } catch {
    /* Missing stamps never replace existing fields. */
  }
  const stamp = {},
    edits = {};
  function changed(path, field, existing) {
    stamp[path] = fingerprint(field);
    return previous ? stamp[path] !== previous[path] : existing === undefined;
  }
  for (const [key, value] of Object.entries(old)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [field, item] of Object.entries(value)) {
        if (changed(key + '.' + field, item, current[key]?.[field])) (edits[key] ??= {})[field] = item;
      }
    } else if (changed(key, value, current[key])) edits[key] = value;
  }
  return { edits, stamp: JSON.stringify(stamp) };
}
