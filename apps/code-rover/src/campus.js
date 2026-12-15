export const classrooms = [
  ['labEscape', 'Python Escape Lab'],
  ['battle', 'Code Battles'],
  ['lecture', 'Interactive lecture slides'],
];
export const inClass = (kind) => classrooms.some(([name]) => name === kind);
export const lectureVersion = (v, stage) => (v + (stage === 2 ? 1 : 0)) % 3;
export const isSnippet = (code) =>
  typeof code === 'string' &&
  !!code.trim() &&
  code.length <= 260 &&
  /^[\x20-\x7E\n\t]+$/.test(code) &&
  JSON.stringify(code).length <= 300;
// Reused on the stage and in the projector. Never copy a role-specific
// object from the transport into a view.
export function campusView(e) {
  const out = { levels: [...e.levels] };
  if (e.kind === 'labEscape') return { ...out, deadline: e.deadline, escaped: e.escaped };
  if (e.kind === 'battle') return { ...out, pairs: e.pairs, finished: e.finished };
  const { code, options, key, why } = e.card;
  return {
    ...out,
    version: e.version,
    card: { code, options: [...options], ...(e.closed || e.stage === 1 ? { key, why } : {}) },
  };
}
export const labTeam = (id) => 1 + Math.floor((id - 1) / 3);
export const openTime = 300000;
export const assistance = 45000;
