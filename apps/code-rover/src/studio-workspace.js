import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { action, box, codeBlock, disclose, field, group, node, note, status } from './study-tools.js';
import { notebookCell } from './practice-studio.js';
import { studios, notebookExport, unfinishedStudio } from './studio-projects.js';

export function projectBench(panel, { player, execute, stop, week, selectedStudio, selectStudio }) {
  const resume = unfinishedStudio(player.data);
  let active = selectedStudio ?? (resume >= 0 ? resume : Math.floor((week - 1) / 2));
  const display = node('div', '', 'rover-stack');
  function download(all) {
    const book = notebookExport(player.data, all ? undefined : [active]);
    downloadFile(
      new File(
        [JSON.stringify(book, null, 2)],
        'ENGG1001-' + (all ? 'engineering-portfolio' : 'project-' + (active + 1)) + '.ipynb',
        { type: 'application/x-ipynb+json' },
      ),
    );
  }
  panel.append(
    field(
      'studioSelect',
      'Engineering notebook',
      studios.map((p, i) => [i, p.title]),
      active,
      (v) => {
        stop();
        active = Number(v);
        selectStudio(active);
        show();
      },
    ),
    display,
  );
  function show() {
    const p = studios[active];
    const key = 'studio-' + (active + 1);
    const draft = () => (player.data[key] ??= {});
    const msg = status('studioStatus');
    const heading = node('strong', p.title, 'rover-title');
    let revision = 0;
    const outputs = p.stages.map(() => node('div', '', 'rover-stack'));
    const buttons = [];
    const editors = [];
    const pins = [];
    function mark() {
      pins.forEach((pin, i) => {
        pin.textContent =
          'W' + p.weeks[i] + '  ·  Cell ' + (i + 1) + (player.data[key]?.medals & (1 << i) ? '  ·  previously passed' : '');
      });
    }
    async function through(last) {
      const version = revision;
      const cells = editors.slice(0, last + 1).map((el, i) => ({
        source: (i ? '' : p.data + '\n') + el.value,
        check: p.stages[i].check,
      }));
      function changed() {
        if (cells.every((_, i) => editors[i].value === (player.data[key]?.['cell' + i] ?? p.stages[i].start)))
          return false;
        msg.textContent = 'This project changed in another tab. Reopen it to review the latest cells.';
        return true;
      }
      if (changed()) return;
      buttons.forEach((b) => (b.disabled = true));
      outputs.forEach((o) => o.replaceChildren());
      try {
        const results = await execute(cells.map((c) => c.source).join('\n'), msg, [], false, cells);
        if (!msg.isConnected || revision !== version || changed()) return;
        if (!results) {
          if (!msg.textContent) msg.textContent = 'Finish your current run, then try again.';
          return;
        }
        let passed = 0;
        results.forEach((result, i) => {
          const el = outputs[i];
          if (result.text) el.append(codeBlock(result.text));
          if (result.image) {
            const chart = node('img', '', 'rover-plot');
            chart.alt = 'Notebook figure for ' + p.stages[i].goal;
            chart.src = 'data:image/png;base64,' + result.image;
            el.append(chart);
          }
          if (result.passed) passed |= 1 << i;
          el.append(
            note(result.error || (result.passed ? 'Passed this run' : 'Check the result. ' + p.stages[i].hint)),
          );
        });
        if (passed) {
          const row = draft();
          row.medals = (row.medals || 0) | passed;
          player.save();
          mark();
        }
        msg.textContent = results.every((r) => r.passed)
          ? last === 3
            ? 'Project verified from a clean start.'
            : 'Passed through cell ' + (last + 1) + '.'
          : 'Stopped at cell ' + results.length + '. Review that cell before continuing.';
      } finally {
        buttons.forEach((b) => (b.disabled = false));
      }
    }
    const steps = p.stages.map((cell, i) => {
      const label = node('strong');
      pins.push(label);
      const editor = notebookCell(
        'studioCell' + i,
        'Cell ' + (i + 1) + ' · ' + cell.goal,
        player.data[key]?.['cell' + i] ?? cell.start,
        (text) => {
          revision++;
          stop();
          draft()['cell' + i] = text;
          player.save();
          outputs.slice(i).forEach((o) => o.replaceChildren());
          msg.textContent = 'Edited cell ' + (i + 1) + '. Run again to refresh dependent outputs.';
        },
        6,
      );
      editor.maxLength = 3200;
      editors.push(editor);
      const run = action('studioRun' + i, 'Run 1–' + (i + 1), () => through(i));
      if (!i) run.textContent = 'Run cell 1';
      buttons.push(run);
      return box(
        label,
        note(cell.goal),
        editor,
        group(run, action('studioStop' + i, 'Stop', stop)),
        outputs[i],
        disclose('Hint', note(cell.hint)),
        disclose('Compare an approach', codeBlock(cell.answer)),
      );
    });
    mark();
    display.replaceChildren(
      box(
        heading,
        note(p.mission),
        codeBlock(p.data),
        note('Synthetic data. Review earlier cells before running. Every run starts fresh.'),
        msg,
      ),
      ...steps,
      group(
        action('studioExport', 'Download this notebook', () => download(false)),
        action('studioPortfolio', 'Export all seven notebooks as one portfolio', () => download(true)),
      ),
      note('Exports contain your code, including unfinished cells. Outputs are cleared.'),
    );
  }
  show();
  return stop;
}
