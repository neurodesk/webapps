// This tab only. Retain only material the lecturer has already put on stage.
// No room identifier, roster, solutions, submissions or private help messages.
const clips = [];
export function rememberStage(s) {
  const demo = s.campaign?.kind === 'demo' ? s.campaign : null;
  const slide = s.segment?.part === 'brief' ? s.segment : null;
  const released = demo?.code ?? slide?.page;
  if (typeof released !== 'string' || !released.trim() || released.length > 3200) return;
  const week = (demo || slide).week;
  if (!Number.isInteger(week) || week < 1 || week > 14) return;
  const type = demo ? 'code' : 'text';
  // Step numbers repeat in other rooms. Scope them to this room's lifetime.
  const step = (demo || slide).id;
  const prior = clips.find(
    (c) => c.expires === s.expires && c.step === step && c.type === type && c.week === week,
  );
  if (prior) {
    if (prior.released === released) return;
    if (!prior.edited && prior.copy === prior.released) prior.copy = released;
    prior.released = released;
    prior.onPublish?.();
    return;
  }
  clips.push({ expires: s.expires, step, week, type, released, copy: released, note: '' });
  if (clips.length > 30) clips.shift();
}
export const classClips = () => clips.slice();
export function clearClips() {
  clips.length = 0;
}
export function reelNotebook() {
  const cells = [];
  for (const c of clips) {
    cells.push({ cell_type: 'raw', metadata: {}, source: ['Week ' + c.week + '\n' + c.note] });
    if (c.type === 'code')
      cells.push({ cell_type: 'code', metadata: {}, source: [c.copy], execution_count: null, outputs: [] });
    else cells.push({ cell_type: 'raw', metadata: {}, source: [c.released] });
  }
  return JSON.stringify({
    nbformat: 4,
    nbformat_minor: 4,
    metadata: { kernelspec: { name: 'python3', language: 'python', display_name: 'Python 3' } },
    cells,
  });
}
