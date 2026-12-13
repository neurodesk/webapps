const key = 'engg1001:rover:v1';

export function journal(remember, label) {
  let data = {};
  try {
    const raw = localStorage.getItem(key);
    remember.checked = raw !== 'off';
    if (raw && raw !== 'off') {
      const parsed = JSON.parse(raw);
      if (Number.isInteger(parsed.paint)) data.paint = parsed.paint;
      if (Array.isArray(parsed.gear)) data.gear = parsed.gear.slice(0, 4).map(i => [1, 2].includes(i) ? i : 0);
      for (const badge of ['exam', 'explored', 'paired', 'boss']) {
        if (parsed[badge] === true) data[badge] = true;
      }
      for (const [id, saved] of Object.entries(parsed)) {
        if (!/^(week|bug)-\d+$/.test(id) || !saved) continue;
        data[id] = {
          code: typeof saved.code === 'string' ? saved.code : undefined,
          notes: typeof saved.notes === 'string' ? saved.notes : '',
          predicted: saved.predicted === true, solved: saved.solved === true, scrambled: saved.scrambled === true,
          misses: Number.isSafeInteger(saved.misses) && saved.misses > 0 ? saved.misses : 0,
          misread: saved.misread === true, guided: saved.guided === true,
          stretched: saved.stretched === true, needsReview: saved.needsReview === true,
        };
      }
    }
  } catch {
    remember.checked = false;
  }

  function save() {
    label.textContent = remember.checked ? 'Saved on this device' : 'This session only';
    try {
      localStorage.setItem(key, remember.checked ? JSON.stringify(data) : 'off');
    } catch {
      label.textContent = 'Storage unavailable · download your work';
    }
  }
  remember.onchange = save;
  save();
  return {
    data,
    save,
    clear() {
      for (const id of Object.keys(data)) delete data[id];
      save();
    },
  };
}
