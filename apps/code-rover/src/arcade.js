import { missions } from './missions.js';
import { landscape } from './landscape.js';
import { puzzles, shuffle } from './challenges.js';
import { garage } from './garage.js';
import { simulator } from './exam.js';

const $ = id => document.getElementById(id);
export function arcade({ player, view, select, current, notebook, awards, toolbar, sidebar, busy, earn, stopCell }) {
  const car = landscape($('puzzleArt'));
  const showGarage = garage(player, view);
  const names = ['scramble', 'exam', 'garage'];
  let mode = 'scramble', week = 1, order, selected, dragging, work;
  const solved = w => player.data['week-' + w]?.scrambled;
  const puzzle = () => puzzles[week - 1];
  const stop = () => work?.abort();

  // Use the same lab kernel only while this view owns it. A switch, edit or
  // aborted request must never complete a different puzzle or a live round.
  async function execute(job, code, output) {
    if (work || busy()) {
      $('arcadeNote').textContent = 'A Python cell is running. Wait for it to finish first.';
      return;
    }
    const controller = work = new AbortController();
    $('arcadeNote').textContent = '';
    $('stopArcade').hidden = false;
    output.textContent = 'Preparing Python…';
    try {
      const result = await notebook.run(job, code, controller.signal, () => { output.textContent = 'Running in JupyterLite…'; });
      if (!controller.signal.aborted) return result;
    } catch (error) {
      if (!controller.signal.aborted) output.textContent = error.message;
      else if (output.textContent.endsWith('…')) output.textContent = 'Stopped';
    } finally {
      work = null;
      $('stopArcade').hidden = true;
    }
  }
  $('stopArcade').onclick = stop;
  let restoreTools = false;
  const exam = simulator({ execute, stop, earn, lock(active) {
    if (active) {
      stopCell();
      restoreTools = !$('controls').hidden;
      sidebar(false);
    } else if (restoreTools) {
      sidebar(true);
      restoreTools = false;
    }
    // Keep the countdown with its exam title, independently of progress or navigation.
    $('controls').inert = $('arcadeTabs').inert = toolbar.inert = active;
    $('arcadeTabs').hidden = toolbar.hidden = active;
  } });

  function refresh() {
    const n = puzzles.filter(p => solved(p.week)).length;
    $('puzzleCount').textContent = n + ' / 14 solved';
    $('puzzlePrize').textContent = solved(week) ? '✓ +20 XP earned' : '+20 XP';
    $('puzzleWeek').replaceChildren(...puzzles.map(p =>
      new Option((solved(p.week) ? '✓ ' : '') + 'Week ' + p.week + ' · ' + missions[p.week - 1].topic, p.week)));
    $('puzzleWeek').value = week;
  }

  function move(from, to, swap = false) {
    if (!Number.isInteger(from) || to < 0 || to >= order.length) return;
    stop();
    if (swap) [order[from], order[to]] = [order[to], order[from]];
    else order.splice(to, 0, order.splice(from, 1)[0]);
    selected = dragging = null;
    $('puzzleResult').textContent = 'Moved line ' + (from + 1) + ' to ' + (to + 1) + '.';
    display();
    $('pieces').children[to].focus({ preventScroll: true });
  }

  function display() {
    $('pieces').replaceChildren(...order.map((id, i) => {
      const piece = document.createElement('button');
      piece.className = 'nd-btn nd-order-piece';
      piece.draggable = true;
      const handle = document.createElement('span');
      handle.className = 'rover-meta';
      handle.textContent = '⠿  ' + (i + 1);
      const code = document.createElement('code');
      code.className = 'rover-code';
      code.textContent = puzzle().lines[id];
      piece.append(handle, code);
      const spaces = code.textContent.length - code.textContent.trimStart().length;
      piece.setAttribute('aria-label', 'Line ' + (i + 1) + (spaces ? ', ' + spaces + ' spaces, ' : ', ') + code.textContent);
      piece.setAttribute('aria-pressed', 'false');
      piece.onclick = () => {
        piece.focus({ preventScroll: true });
        if (selected != null && selected !== i) return move(selected, i, true);
        selected = selected === i ? null : i;
        piece.setAttribute('aria-pressed', String(selected === i));
      };
      piece.onkeydown = e => {
        if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
        e.preventDefault();
        move(i, i + (e.key === 'ArrowUp' ? -1 : 1));
      };
      piece.ondragstart = e => {
        dragging = i;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', code.textContent);
      };
      piece.ondragover = e => {
        if (dragging == null) return;
        e.preventDefault();
        piece.dataset.drop = 'true';
      };
      piece.ondragleave = () => delete piece.dataset.drop;
      piece.ondragend = () => { dragging = null; };
      piece.ondrop = e => {
        e.preventDefault();
        delete piece.dataset.drop;
        move(dragging, i);
      };
      return piece;
    }));
  }

  function choose(n) {
    stop();
    week = n;
    selected = dragging = null;
    const p = puzzle();
    order = shuffle(p.lines);
    $('puzzleTitle').textContent = 'Week ' + week + ' · ' + p.title;
    $('puzzleGoal').textContent = p.goal;
    $('targetPrint').textContent = p.output;
    $('puzzleResult').textContent = '';
    $('nextPuzzle').textContent = week === puzzles.length ? 'First puzzle →' : 'Next puzzle →';
    car(week, 0, false, false, player.data.paint, player.data.gear);
    refresh();
    display();
  }
  $('puzzleWeek').onchange = () => choose(Number($('puzzleWeek').value));
  $('nextPuzzle').onclick = () => choose(week % puzzles.length + 1);
  $('shufflePieces').onclick = () => choose(week);
  $('puzzleMission').onclick = () => select(missions[week - 1]);
  $('pieceHint').onclick = () => {
    const i = order.findIndex((n, j) => n !== j);
    $('puzzleResult').textContent = i === -1 ? 'Your order looks right. Run it to check.'
      : 'Try this at line ' + (i + 1) + '\n' + puzzle().lines[i];
  };
  $('checkPieces').onclick = async () => {
    const p = puzzle();
    const program = order.map(i => p.lines[i]).join('\n');
    const result = await execute({ checks: [] }, program, $('puzzleResult'));
    if (!result) return;
    const passed = !result.error && result.text.trim() === p.output;
    car(week, passed ? 1 : 0.12, passed, true, player.data.paint, player.data.gear);
    if (!passed) {
      $('puzzleResult').textContent = (result.error || 'Output · ' + (result.text.trim() || 'Nothing printed')) +
        '\nCheck where each name is first defined. Use Hint for the next line.';
      return;
    }
    const first = !solved(week);
    const record = player.data['week-' + week] ??= {};
    record.scrambled = true;
    player.save();
    awards();
    refresh();
    $('puzzleResult').textContent = '✓ Output · ' + p.output + (first ? '\n+20 XP · Check your garage!' : '\nSolved again.');
  };

  function open(next, n) {
    if (exam.active()) return;
    stop();
    mode = next;
    if (mode === 'scramble' && n) choose(n);
    view('arcade');
    $('arcade').scrollTop = 0;
  }
  for (const [i, tab] of [...$('arcadeTabs').children].entries()) tab.onclick = () => open(names[i]);
  $('openGarage').onclick = () => open('garage');
  $('openExam').onclick = () => open('exam');
  $('openScramble').onclick = () => open('scramble', current().week || 1);
  return {
    stop, active: exam.active,
    solution: () => puzzle().lines.join('\n'),
    reset() {
      exam.reset();
      order = null;
      mode = 'scramble';
      $('garageMessage').textContent = $('puzzleResult').textContent = '';
    },
    onView(id) {
      $('answerButton').disabled = Boolean(current()?.custom && !(id === 'arcade' && mode === 'scramble'));
      if (id !== 'arcade') return stop();
      $('arcadeNote').textContent = '';
      names.forEach((name, i) => {
        $(name).hidden = name !== mode;
        $('arcadeTabs').children[i].setAttribute('aria-pressed', String(name === mode));
      });
      if (mode === 'garage') showGarage();
      if (mode === 'scramble' && !order) choose(current().week || 1);
    },
    init(params) {
      // Open the view before the simulator locks navigation. Restore never
      // executes an answer, including when its original deadline has elapsed.
      if (exam.restore(() => open('exam'))) return;
      const start = params.get('arcade');
      if (names.includes(start)) open(start, current().week);
    },
  };
}
