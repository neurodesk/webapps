import { downloadFile } from '@neurodesk/webapp-components/file-io';
import {
  node,
  action,
  codeBlock,
  group,
  disclose,
  status,
  field,
  box,
  note,
  paperBody,
  printSheet,
} from './study-tools.js';
import { names } from './recall.js';
import { usableDemo } from './campaign.js';
import { createEditor } from './editor.js';

export function classStudio(initial) {
  let week = initial,
    seed = 1,
    range = 1;
  const info = status('tutorialStatus');
  const generate = (guide) => {
    const topics = Array.from({ length: Math.min(week, range) }, (_, i) => week - i).reverse();
    const paper = paperBody(topics, seed, guide, 'Tutorial · Week ' + week);
    if (!guide)
      paper.append(
        node(
          'p',
          'Swap solutions. Choose a boundary input, trace each other’s program and agree on one improvement.',
        ),
      );
    if (guide)
      paper.append(
        node(
          'p',
          'Pair review · look for the expected result, the first divergence and an explanation of the proposed repair.',
        ),
      );
    info.textContent = printSheet(paper)
      ? 'Opened set ' + seed + '. Use Print to save a PDF.'
      : 'Allow a pop-up for the printable sheet.';
  };
  return disclose(
    'Tutorial sheets and solutions',
    group(
      field('tutorialWeek', 'Ending week', names, week, (v) => (week = +v)),
      field(
        'tutorialLength',
        'Include',
        [
          [1, 'One topic'],
          [2, 'Last two topics'],
          [3, 'Last three topics'],
        ],
        1,
        (v) => (range = +v),
      ),
      field(
        'tutorialSet',
        'Set',
        Array.from({ length: 20 }, (_, i) => [i + 1, i + 1]),
        1,
        (v) => (seed = +v),
      ),
    ),
    group(
      action('tutorialSheet', 'Print student worksheet', () => generate(false)),
      action('tutorialGuide', 'Print private solution guide', () => generate(true)),
    ),
    info,
    note(
      'For an interactive replay, use Staff to create a room, then open Classroom campaign → Code along. Record the published steps and add pauses for students to solve.',
    ),
  );
}

const format = 'ENGG1001-code-demo-1';
const safe = (t, n) =>
  typeof t === 'string' && t.length <= n && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(t.replace(/[\n\t]/g, ''));
export function readRecording(text) {
  const invalid = () => {
    throw new Error('Choose a Code Rover demo with 1–100 valid steps under 1 MB.');
  };
  if (typeof text !== 'string' || text.length > 1000000) invalid();
  const data = JSON.parse(text);
  if (data?.format !== format || !Array.isArray(data.frames) || !data.frames.length || data.frames.length > 100)
    invalid();
  let prev = -1;
  return data.frames.map((f) => {
    if (
      !Number.isInteger(f?.at) ||
      f.at < 0 ||
      f.at > 43200 ||
      f.at < prev ||
      !usableDemo(f.code) ||
      !safe(f.prompt, 250) ||
      !safe(f.output, 500) ||
      Boolean(f.prompt.trim()) !== Boolean(f.output.trim())
    )
      invalid();
    prev = f.at;
    return { at: f.at, code: f.code, prompt: f.prompt.trim(), output: f.output.trim() };
  });
}
export function recordingTools(read) {
  const frames = [];
  let started = 0;
  const progress = status('recordProgress'),
    question = node('input'),
    target = node('textarea', '', 'rover-notes');
  question.id = 'recordPrompt';
  question.placeholder = 'Challenge, e.g. Print twice the voltage';
  question.maxLength = 250;
  question.setAttribute('aria-label', 'Checkpoint prompt');
  target.id = 'recordTarget';
  target.placeholder = 'Expected printed result';
  target.maxLength = 500;
  target.rows = 2;
  target.setAttribute('aria-label', 'Expected printed result');
  function add(code, prompt = '', output = '') {
    if (!started || !usableDemo(code)) return;
    if (frames.length >= 100) {
      progress.textContent = 'Recording full. Download it now.';
      return;
    }
    if (!prompt && frames.at(-1)?.code === code) return;
    const at = Math.min(43200, Math.floor((performance.now() - started) / 1000));
    const next = { at, code, prompt, output };
    if (new Blob([JSON.stringify({ format, frames: [...frames, next] })]).size > 1000000) {
      progress.textContent = 'File limit reached. Download the recording.';
      return;
    }
    frames.push(next);
    progress.textContent =
      'Recorded ' + frames.length + ' steps · ' + frames.filter((f) => f.prompt).length + ' checkpoints.';
  }
  const start = action('recordDemo', 'Record code changes', () => {
    started = performance.now();
    start.disabled = true;
    add(read());
  });
  const file = () =>
    frames.length
      ? new File([JSON.stringify({ format, frames })], 'ENGG1001-replay.json', { type: 'application/json' })
      : null;
  const controls = disclose(
    'Record a coding replay · private screen',
    note(
      'Only code snapshots and checkpoints are recorded. No microphone, camera or class data. Download before leaving the room or reloading. The file includes expected outputs.',
    ),
    start,
    question,
    target,
    group(
      action('recordCheckpoint', 'Insert checkpoint', () => {
        if (!started || !question.value.trim() || !target.value.trim() || !usableDemo(read())) {
          progress.textContent = 'Start recording, then enter code, a task and expected output.';
          return;
        }
        add(read(), question.value.trim(), target.value.trim());
        question.value = '';
        target.value = '';
      }),
      action('recordExport', 'Download replay', () => {
        if (!frames.length) {
          progress.textContent = 'Record at least one step.';
          return;
        }
        downloadFile(file());
      }),
    ),
    progress,
  );
  return { controls, add, file };
}

export function watchRecording(panel, ctx) {
  let frames = [],
    index = 0,
    editor,
    timer,
    unlocked = false;
  const file = node('input'),
    out = status('watchStatus'),
    stage = node('div', '', 'rover-stack'),
    notice = status('replayProgress');
  file.id = 'loadRecording';
  file.type = 'file';
  file.accept = '.json';
  file.dataset.neurodeskInput = 'metadata';
  file.setAttribute('aria-label', 'Local coding replay');
  const demo = [
    { at: 0, code: 'speed = 4\nprint(speed)', prompt: '', output: '' },
    {
      at: 4,
      code: 'speed = 4\ntime = 3\nprint(speed)',
      prompt: 'Multiply speed by time and print the product.',
      output: '12',
    },
    { at: 9, code: 'speed = 4\ntime = 3\nprint(speed * time)', prompt: '', output: '' },
  ];
  function stop() {
    clearTimeout(timer);
    timer = undefined;
  }
  const play = action('replayAuto', 'Play', () => {
    if (timer !== undefined) {
      stop();
      play.textContent = 'Play';
    } else if (unlocked) show(frames[index].prompt ? index + 1 : index, true);
  });
  const next = action('replayAhead', 'Next step', () => {
    if (!next.disabled) show(index + 1);
  });
  const back = action('replayEarlier', 'Previous step', () => show(index - 1));
  function show(i, auto = false) {
    stop();
    ctx.stop();
    editor?.destroy();
    editor = null;
    index = i;
    const f = frames[i];
    unlocked = !f.prompt;
    notice.textContent = 'Step ' + (i + 1) + ' / ' + frames.length + ' · ' + f.at + ' s';
    play.textContent = 'Play';
    back.disabled = !i;
    out.textContent = '';
    next.disabled = play.disabled = !unlocked || i === frames.length - 1;
    stage.replaceChildren(notice, codeBlock(f.code), group(back, play, next));
    if (f.prompt) {
      const host = node('div'),
        result = status('watchResult');
      let editVersion = 0;
      const check = async () => {
        const ticket = editVersion;
        const response = await ctx.execute(editor.read(), result);
        if (!response || ticket !== editVersion) return;
        unlocked = response.text.trim() === f.output;
        next.disabled = play.disabled = !unlocked || i === frames.length - 1;
        result.textContent =
          (unlocked ? 'Checkpoint passed. ' : 'Check the printed result and try again. ') + response.text;
      };
      stage.append(
        box(node('strong', 'Checkpoint · ' + f.prompt), host, action('runToday', 'Check my edit', check), result),
      );
      editor = createEditor(host, check, () => {
        editVersion++;
        ctx.stop();
        next.disabled = play.disabled = true;
        result.textContent = '';
      });
      editor.open(f.code);
    } else if (i === frames.length - 1) {
      const result = status('watchResult');
      stage.append(
        action('runToday', 'Run the final example', () => ctx.execute(f.code, result)),
        result,
      );
    } else if (auto && !play.disabled) {
      play.textContent = 'Pause';
      timer = setTimeout(() => show(i + 1, true), Math.max(1000, (frames[i + 1].at - f.at) * 1000));
    }
  }
  file.onchange = async () => {
    try {
      const f = file.files[0];
      if (!f) return;
      if (f.size > 1000000) throw Error();
      const data = readRecording(await f.text());
      if (!stage.isConnected) return;
      frames = data;
      show(0);
    } catch {
      out.textContent = 'Unable to open recording. Choose an ENGG1001 replay up to 1 MB.';
    }
    file.value = '';
  };
  panel.append(
    node('strong', 'Coding replay', 'rover-title'),
    note(
      'Choose a lecturer’s JSON recording or try the example. Play stops at each checkpoint. Read imported code before explicitly running it. Use only trusted material.',
    ),
    file,
    action('sampleRecording', 'Try a sample recording', () => {
      frames = demo;
      show(0);
    }),
    out,
    stage,
  );
  return () => {
    stop();
    editor?.destroy();
  };
}
