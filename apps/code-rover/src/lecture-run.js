import { welcome } from './welcome.js';
import { predictionModel } from './prediction-model.js';
import { boardPage, lessons, exampleCode } from './illustrated-lessons.js';
import { notesPanel } from './lesson-guide.js';
import { topic, traceCard } from './study-bank.js';
import { action, box, group, note, node, disclose, codeBlock } from './study-tools.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';

// Custom plans use the suggested time per activity. Timed lectures override it by step.
export const minutes = (id) =>
  ({cityGrid:15,pitLane:15,relayRescue:15,roverConvoy:15,floodWatch:15,smartCity:15,marsWorks:15,designStorm:10,inquiry:12,refute:9,gridOps:12,relayLab:12,examCrew:14,autoRover:15,districts:12,allSystems:18,duelLive:8,cpuRelay:9,orbitalBuild:15,fieldMeet:12,blackBox:12,toolMarket:12,matrixLive:9,stockBots:15,pitchLeague:15,factoryLine:12,detectiveLab:9,earthLift:14,pulse:2,commandDeck:12,heist:9,defenceGrid:12,expo:15,breakLab:12,distortion:9, brief:2,opinion:2,intro:2,cascade:12,bots:12,exchange:12,sabotage:9,inspector:6,decathlon:9,human:9,metropolis:12,energyBid:9,worldCup:9,universe:10,mayday:40, grandTour:12,survival:12,cipher:10,faculty:8,lifeline:13,grandprix:12,fork:5,diagnose: 4, demo: 6, vote: 10, paper: 6, exit: 3, example: 3, explain: 3, check: 2, retry: 2 }[id] || 8);

export const slotMinutes = [8, 5, 12, 17, 8];
const phases = ['Explain', 'Predict', 'Demonstrate', 'Practise', 'Check understanding'];
const lessonSteps = ['brief', 'check', 'demo', 'explain', 'exit'];
const gameMinutes = [4, 4, 7, 4, 15, 5, 6, 5];
const cues = [
  'Introduce the idea. Walk through the diagram and change one input.',
  'Collect a prediction before showing any output.',
  'Run the example locally. Change the input and invite a second prediction.',
  'Work in pairs. Predict the second example, then test a change and compare results.',
  'Run three stages. Leave the last minute for the replay.',
  'Try the same idea with new data and no help.',
  'Ask for a handwritten solution and an edge case.',
  'Close the slide to include the exit ticket in the notes.',
];
export function gamePlan(week, discipline = 0) {
  const task =
    week <= 3 ? 'human' : week === 7 || week === 11 ? 'cityGrid' : week === 6 || week === 13 ? 'pitLane' : week === 8 ? 'floodWatch' : week === 14 || week % 2 ? 'relayRescue' : 'roverConvoy';
  const steps = ['brief', 'check', 'demo', 'explain', task, 'retry', 'paper', 'exit'];
  return timedPlan(week, discipline, steps);
}

export function lecturePlan(week, discipline = 0) {
  return timedPlan(week, discipline, [...lessonSteps]);
}

function timedPlan(week, discipline, steps) {
  const pages = steps.map((id) =>
    id === 'brief'
      ? boardPage(week, 0)
      : id === 'demo'
        ? traceCard(week, 4).code
        : null,
  );
  return { week, discipline, steps, pages, when: '' };
}
export function isPresentation(plan) {
  if (!plan?.pages || ![slotMinutes.length, gameMinutes.length].includes(plan.steps?.length)) return false;
  const sample = plan.steps.length === slotMinutes.length ? lecturePlan(plan.week) : gamePlan(plan.week);
  // Keep the original timings for unedited 19.0 plans without rewriting backups.
  const legacy = 'Week ' + plan.week + ' · ' + topic(plan.week) +
    '\nPredict what changes when we alter one input. Explain the rule, test it in Python and apply it to the class challenge.';
  return sample.steps.every((id, i) => plan.steps[i] === id &&
    (plan.pages[i] === sample.pages[i] || (i === 0 && plan.steps.length === gameMinutes.length && plan.pages[i] === legacy)));
}
export function boardAt(plan, i) {
  if (plan.week === 0) return;
  const part = plan.steps[i];
  if (part === 'explain' && isPresentation(plan)) return 1;
  if (part !== 'brief') return;
  if (i === 0 && plan.opening !== undefined) return plan.opening;
  if (plan.pages?.[i] === boardPage(plan.week, 1)) return 1;
  if (plan.pages?.[i] === boardPage(plan.week, 0) || isPresentation(plan)) return 0;
}
export function isWeeklyLecture(plan) {
  return plan?.steps?.length === slotMinutes.length && isPresentation(plan);
}
export function lectureDurations(plan) {
  if (plan.week === 0) return welcome.map(s => s.minutes);
  if (!isPresentation(plan)) return plan.steps.map(minutes);
  return plan.steps.length === slotMinutes.length ? slotMinutes : gameMinutes;
}
export function stepTitle(plan, index, label) {
  if (plan.week === 0) return welcome[index].title;
  return isWeeklyLecture(plan) ? phases[index] : label(plan.steps[index]);
}
export function teachingCue(plan, index) {
  if (plan.week === 0) return [node('span', 'Lecturer note · ' + welcome[index].cue)];
  const section = plan.steps[index] === 'exit' ? 7 : index;
  return [node('span', cues[section]), notesPanel(plan.week, section)];
}
export function lectureStrip(plan, cursor, label) {
  const index = Math.max(0, cursor - 1);
  const line = group();
  const times = lectureDurations(plan);
  let minute = 0;
  for (const i of plan.steps.keys()) {
    const marker = node(i === index ? 'strong' : 'span', minute + '′ ' + stepTitle(plan, i, label));
    if (i === index) marker.setAttribute('aria-current', 'step');
    line.append(marker);
    minute += times[i];
  }
  return box(
    node('strong', '50-minute lecture · ' + (index + 1) + ' / ' + plan.steps.length + ' · ' + stepTitle(plan, index, label)),
    ...teachingCue(plan, index),
    disclose('Running order', line),
  );
}

export function teachingNotes(s, rows) {
  const parts = [
    'ENGG1001 · ' + (s.practiceRoom ? 'Rehearsal · ' : '') + 'Private teaching notes',
    'Completed tasks with at least three responses. The people answering may change.',
  ];
  for (const r of rows.filter((r) => r.n >= 3)) {
    parts.push(
      '',
      'Week ' + r.week + ' · ' + r.label + ' · ' + r.hits + ' / ' + r.n,
      r.hits * 2 < r.n
        ? 'Model one step together. ' + r.advice
        : r.hits * 10 < 7 * r.n
          ? 'Compare two predictions in pairs. ' + r.advice
          : 'Change an input and ask for the new result.',
    );
  }
  for (const [w, version, count, total] of s.patterns || []) {
    if (count < 3) continue;
    const model = predictionModel(w, version);
    parts.push(
      '',
      'Week ' +
        w +
        ' · ' +
        (version === 5 ? 'First check' : 'Retry') +
        ' · ' +
        count +
        ' of ' +
        total +
        ' answers fit a possible pattern. ' +
        model.label +
        '.',
      model.prompt,
    );
  }
  return parts.join('\n');
}

export function lectureReview(s, rows, launch) {
  const area = node('div');
  const charts = node('div');
  const data = rows.filter((r) => r.n >= 3);
  if (!data.length) return area;
  const notes = teachingNotes(s, data);
  for (const r of data.slice(-5)) {
    const bar = node('progress');
    bar.max = r.n;
    bar.value = r.hits;
    const title = 'W' + r.week + ' · ' + r.label + ' · ' + r.hits + ' / ' + r.n + ' correct';
    bar.setAttribute('aria-label', title);
    charts.append(note(title), bar);
  }
  const patterns = (s.patterns || []).filter((r) => r[2] >= 3);
  const recent = patterns.at(-1);
  if (recent) {
    const [w, v, count, total] = recent;
    const model = predictionModel(w, v);
    const variant = traceCard(w, 17);
    charts.append(
      node(
        'strong',
        'Week ' +
          w +
          ' · ' +
          (v === 5 ? 'First check' : 'Retry') +
          ' · ' +
          count +
          ' of ' +
          total +
          ' answers fit “' +
          model.label +
          '”',
      ),
      note('Possible explanation only. ' + model.prompt),
      disclose('Preview a fresh example', codeBlock(variant.code), note('Prints ' + variant.answer)),
      action('patternDemo', 'Teach this variation', () => launch(w, variant.code)),
    );
  }
  area.append(
    disclose(
      'Completed checks · anonymous responses',
      charts,
      disclose('Teaching notes', codeBlock(notes)),
      action('saveLecturePatterns', 'Save private teaching notes', () =>
        downloadFile(new File([notes], 'ENGG1001-teaching-notes.txt', { type: 'text/plain;charset=utf-8' })),
      ),
    ),
  );
  return area;
}

// The participant chooses when to load and run a local copy. Only the existing
// lecturer Publish button can replace the code on the public display.
export function demoVariants(w, editor, host) {
  const info = note('Predict the new output. Loading another example replaces the local draft.');
  const versions = [4, 10, 17];
  const samples = versions.map((v, i) => ['trySlide' + v, 'Example ' + (i + 1), traceCard(w, v).code]);
  for (const [i, item] of lessons[w - 1].entries()) {
    for (const changed of [false, true]) {
      samples.push(['tryFigure' + i + (changed ? 'B' : 'A'), item.title + (changed ? ' · changed' : ''), exampleCode(item, changed)]);
    }
  }
  const choices = samples.map(([id, name, code]) =>
    action(id, name, () => {
      if (
        !editor.hidden &&
        editor.value &&
        editor.value !== code &&
        !samples.some(([, , text]) => editor.value === text) &&
        !confirm('Replace the edits in this local draft?')
      )
        return;
      const sync = document.getElementById('syncDemo');
      if (host && sync) {
        sync.checked = false;
        sync.dispatchEvent(new Event('change'));
      }
      editor.value = code;
      editor.hidden = false;
      if (!host) document.getElementById('runFork').hidden = false;
      editor.dispatchEvent(new Event('input'));
      info.textContent = host
        ? name + ' · Predict first. Run locally or select Publish now.'
        : name + ' · Try changing one input, then run your copy.';
      editor.focus();
    }),
  );
  return disclose('Try another input · ' + topic(w), group(...choices), info);
}
