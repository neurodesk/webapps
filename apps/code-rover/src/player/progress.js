// A reader's place, choices and edited programs, kept on their own device.
const key = 'engg1001.lectures';

function readAll() {
  try {
    const stored = JSON.parse(localStorage.getItem(key));
    return stored && typeof stored === 'object' ? stored : {};
  } catch {
    return {};
  }
}

export function lectureProgress(id) {
  const entry = readAll()[id];
  if (!entry || typeof entry !== 'object') return null;
  return {
    index: Number.isInteger(entry.index) && entry.index >= 0 ? entry.index : 0,
    done: entry.done === true,
    answers: { ...entry.answers },
    code: { ...entry.code },
  };
}

export const blankProgress = () => ({ index: 0, done: false, answers: {}, code: {} });

export function saveProgress(id, entry) {
  try {
    localStorage.setItem(key, JSON.stringify({ ...readAll(), [id]: entry }));
  } catch { /* A private window can refuse storage. The page still works. */ }
}

export const statusOf = entry => (!entry ? 'Not started' : entry.done ? 'Done' : 'In progress');
