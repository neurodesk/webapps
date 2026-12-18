import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { node, box, note, field, disclose, codeBlock, group, action, status } from './study-tools.js';
import { notebookCell } from './practice-studio.js';
import { instruments, starter, labProgram, scenarios, assess } from './field-models.js';
import {explainField,fieldLink,testBench} from './engineering-workshop.js';
import {exportSchedule} from './test-bench.js';
import { palette } from './voyage-art.js';

function slider(id, title, [lo, hi, initial], change) {
  const input = node('input');
  input.type = 'range';
  input.id = id;
  input.min = lo;
  input.max = hi;
  input.value = initial;
  const label = node('label');
  label.htmlFor = id;
  const update = () => {
    label.textContent = title + ' · ' + input.value;
  };
  update();
  input.oninput = () => {
    update();
    change(+input.value);
  };
  return group(label, input);
}
const fmt = (x) => Number(x.toFixed(3));
function graph(canvas, t, student, cursor, unit) {
  const c = canvas.getContext('2d'),
    { ref } = t;
  const low = Math.floor(Math.min(0, ...ref, ...student)),
    top = Math.ceil(Math.max(1, ...ref, ...student));
  const y = (v) => 187 - (139 * (v - low)) / (top - low);
  const x = (i) => 82 + 24 * i;
  c.fillStyle = palette[0];
  c.fillRect(0, 0, 680, 232);
  c.font = 'bold 16px monospace';
  c.fillStyle = palette[3];
  c.fillText('MODEL  /  ' + unit, 16, 25);
  c.fillStyle = palette[5];
  if (student.length) c.fillText('YOUR RUN  /  DOTS', 425, 25);
  c.lineWidth = 1;
  for (let j = 0; j <= 2; j++) {
    const value = low + ((top - low) * j) / 2;
    c.strokeStyle = palette[1];
    c.beginPath();
    c.moveTo(76, y(value));
    c.lineTo(646, y(value));
    c.stroke();
    c.fillStyle = palette[2];
    c.fillText(String(value), 6, y(value) + 5, 63);
  }
  for (let i = 0; i < 24; i++) {
    c.fillStyle = palette[i === cursor ? 4 : 7];
    c.fillRect(x(i) - 8, y(0), 16, y(ref[i]) - y(0));
    if (i % 4 === 0 || i === 23) {
      c.fillStyle = palette[2];
      c.fillText(String(i + 1), x(i) - 6, 217);
    }
  }
  c.strokeStyle = palette[4];
  c.strokeRect(x(cursor) - 11, 41, 22, 153);
  c.fillStyle = palette[5];
  student.forEach((v, i) => {
    c.beginPath();
    c.arc(x(i), y(v), 5, 0, 2 * Math.PI);
    c.fill();
  });
}
export function fieldLabs(panel, { week, execute, stop, player, notebook, room }) {
  const lowData = document.getElementById('lowData');
  const saver = node('input');
  saver.id = 'fieldLowData';
  saver.type = 'checkbox';
  saver.checked = lowData.checked;
  saver.onchange = () => {
    lowData.checked = saver.checked;
    lowData.dispatchEvent(new Event('change'));
  };
  const label = node('label', 'Low bandwidth · load Python only when testing');
  label.prepend(saver);
  const bench = node('div', '', 'rover-stack');
  const index = Math.floor((week - 1) / 2);
  let serial = 0;
  function show(id) {
    ++serial;
    stop();
    const m = instruments[id],
      key = 'lens-' + (id + 1);
    const title = node('strong', m.name, 'rover-title'),
      plot = node('canvas', '', 'nd-plot-canvas rover-plot');
    plot.id = 'fieldGraph';
    plot.width = 680;
    plot.height = 232;
    plot.setAttribute('role', 'img');
    plot.setAttribute(
      'aria-label',
      m.name + ' model with 24 readings. Values are listed under Data and results.',
    );
    const line = status('fieldReading'),
      total = note(''),
      table = codeBlock(''),
      out = codeBlock(''),
      feedback = status('fieldResult');
    const badge = note(
      player.data[key]?.fieldFlags & 1 ? 'Passed both scenarios previously.' : 'Try both scenarios.',
    );
    let setting = m.range[2],
      cases = scenarios(id, setting),
      cursor = 0,
      student = [];
    function paint() {
      const t = cases[0],
        { rows, ref } = t;
      graph(plot, t, student, cursor, m.unit);
      line.textContent =
        m.axis +
        ' ' +
        (cursor + 1) +
        ' · ' +
        m.columns.map((k, j) => k + ' = ' + rows[cursor][j]).join(', ') +
        ' → ' +
        fmt(ref[cursor]) +
        ' ' +
        m.unit +
        (student.length ? ' · Your output ' + fmt(student[cursor]) + ' ' + m.unit : '');
      total.textContent =
        (m.describe ? m.describe(rows, setting, ref) + ' · ' : '') +
        'Peak ' +
        fmt(Math.max(...ref)) +
        ' ' +
        m.unit +
        ' · End ' +
        fmt(ref.at(-1)) +
        ' ' +
        m.unit;
      table.textContent = [
        ['#', ...m.columns, 'model (' + m.unit + ')', ...(student.length ? ['your run'] : [])].join(' | '),
        ...rows.map(([x, y], i) =>
          [i + 1, x, y, fmt(ref[i]), ...(student.length ? [fmt(student[i])] : [])].join(' | '),
        ),
      ].join('\n');
    }
    const diagnosis=node('div'),bridge=node('div');
    if(player.data[key]?.schedule)bridge.append(fieldLink(week,player.data[key].schedule));
    function invalidate() {
      diagnosis.replaceChildren();
      ++serial;
      stop();
      run.disabled = false;
      student = [];
      out.textContent = '';
      feedback.textContent = '';
      paint();
    }
    function save(code) {
      (player.data[key] ??= {}).fieldCode = code;
      player.save();
      invalidate();
    }
    const cell = notebookCell(
      'fieldPython',
      'Python model for ' + m.name,
      player.data[key]?.fieldCode ?? starter,
      save,
      10,
    );
    cell.maxLength = 3200;
    cell.onfocus = () => {
      if (!room() && !lowData.checked) void notebook.prepare([]);
    };
    const run = action('runField', 'Test both scenarios', async () => {
      const request = ++serial;
      run.disabled = true;
      feedback.textContent = '';
      diagnosis.replaceChildren();
      student = [];
      paint();
      const result = await execute(labProgram(cell.value, cases), out);
      if (request !== serial || !out.isConnected) return;
      run.disabled = false;
      if (!result) return;
      const values = result.samples || [];
      if (values.length !== 48) {
        feedback.textContent = 'Return 24 finite readings per scenario.';
        return;
      }
      student = values.slice(0, 24);
      paint();
      const miss = assess(id, cases[0], student),
        other = assess(id, cases[1], values.slice(24));
      if (miss || other) {
        diagnosis.replaceChildren(explainField(cell.value,cases[miss?0:1],miss?student:values.slice(24),execute,stop));
        feedback.textContent = miss
          ? 'Current scenario · ' + miss
          : 'Changed data at setting ' + cases[1].setting + ' · ' + other;
        return;
      }
      const row = (player.data[key] ??= {});
      row.fieldCode = cell.value;
      row.schedule=exportSchedule(student);
      bridge.replaceChildren(fieldLink(week,row.schedule));
      row.fieldFlags = (row.fieldFlags || 0) | 1;
      player.save();
      feedback.textContent = 'Both scenarios passed. Change the setting to stress-test your function.';
      badge.textContent = 'Both scenarios passed.';
    });
    const data = action('fieldCSV', 'Download inputs', () => {
      const text = [
        ['index', ...m.columns, 'setting'],
        ...cases[0].rows.map((r, i) => [i + 1, ...r, setting]),
      ]
        .map((r) => r.join(','))
        .join('\n');
      downloadFile(new File([text + '\n'], 'ENGG1001-lab-' + (id + 1) + '.csv', { type: 'text/csv' }));
    });
    bench.replaceChildren(
      title,
      node('p', m.task),
      note(m.assumption),
      box(
        slider('fieldParam', m.dial, m.range, (v) => {
          setting = v;
          cases = scenarios(id, v);
          invalidate();
        }),
        plot,
        total,
        slider('fieldTime', m.axis, [1, 24, 1], (v) => {
          cursor = v - 1;
          paint();
        }),
        line,
        disclose('Data and results', table, data),
      ),
      box(
        node('strong', 'Model it in Python'),
        note(
          'solve(rows, setting) receives pairs of ' +
            m.columns.join(' and ') +
            '. Return 24 numbers. Your function also runs on a second series with a different setting.' +
            (m.score ? '' : ' Absolute tolerance 0.00001.'),
        ),
        label,
        badge,
        cell,
        group(
          run,
          action('stopField', 'Stop', stop),
          action('resetField', 'Restore starter', () => {
            if (cell.value !== starter && confirm('Replace this lab draft with its starter?')) {
              cell.value = starter;
              save(starter);
            }
          }),
        ),
        feedback,
        diagnosis,
        bridge,
        out,
      ),
    );
    paint();
  }
  panel.append(
    field(
      'fieldLab',
      'Engineering lab',
      instruments.map(({ name }, i) => [i, name]),
      index,
      (v) => show(+v),
    ),
    note(
      'Synthetic data for practice. Slider changes run the model immediately. Python runs only when you choose to test it.',
    ),
    bench,
    testBench(week,player,execute,stop),
  );
  show(index);
  return () => {
    ++serial;
    stop();
  };
}
