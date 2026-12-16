export const studioGames = [
  ['lifeline', 'Aster Station · live rescue'],
  ['grandprix', 'Robot championship'],
];
export const inStudio = (kind) => kind === 'grandprix' || kind === 'lifeline';
export const phaseName = (e) =>
  e.kind === 'grandprix'
    ? ['Design a course', 'Qualification', 'Championship results'][e.closed ? 2 : e.stage]
    : ['Predict and vote', 'Code the rescue', 'Paper checkpoint', 'Debrief'][e.closed ? 3 : e.stage];
export const studioButton = (e) =>
  e.kind === 'grandprix'
    ? e.stage
      ? 'Close and play finals'
      : 'Race on the standard course'
    : ['Count votes and begin coding', 'Open paper checkpoint', 'Reveal and debrief'][e.stage];
export function studioScreen(e) {
  const { kind, stage, closed, week, id, entries } = e;
  const out = { kind, stage, closed, week, id, entries };
  if (kind === 'grandprix') {
    out.version = e.version;
    if (stage) out.tracks = e.tracks;
    else out.space = e.space;
    if (closed) out.result = e.result;
  } else {
    out.prior = e.prior;
    if (stage) Object.assign(out, { route: e.route, caseId: e.caseId, firstAnswer: e.firstAnswer });
    if (stage !== 1) out.question = { prompt: e.question.prompt, input: e.question.input };
    if (closed) Object.assign(out, { lastAnswer: e.lastAnswer, outcome: e.outcome });
  }
  return out;
}
export const zones = [
  'Front left',
  'Front centre',
  'Front right',
  'Middle left',
  'Middle centre',
  'Middle right',
  'Back left',
  'Back centre',
  'Back right',
  'Online or elsewhere',
];
export const isWorking = (r) =>
  r.campaign?.kind === 'lifeline' &&
  r.campaign.stage === 1 &&
  !r.campaign.closed &&
  r.campaign.id === r.segment?.id &&
  ['results', 'lobby'].includes(r.phase);
