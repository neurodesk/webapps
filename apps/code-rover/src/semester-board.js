import { node, action, box, note, field, group, disclose, codeBlock, status } from './study-tools.js';
import { topic } from './study-bank.js';
import { lectureDurations } from './lecture-run.js';
import { faults } from './world.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import {
  simulationPlan,
  rehearse,
  revisionPack,
  learningReport,
  latestEvidence,
} from './teaching-simulator.js';

const options = (a) => a.map((n) => [n, n]);
const weeks = Array.from({ length: 14 }, (_, i) => [i + 1, 'Week ' + (i + 1) + ' · ' + topic(i + 1)]);
const save = (name, text) => downloadFile(new File([text], name + '.txt', { type: 'text/plain' }));

export function semesterBoard(plans, current, choices, edit, commit, readWorks) {
  const table = node('div', '', 'rover-stack'),
    result = box(),
    message = status('semesterMessage');
  const label = (id) => choices.find(([k]) => k === id)?.[1] || id;
  let from = current,
    to = current === 14 ? 13 : current + 1;
  let n = 30,
    accuracy = 70,
    drop = 20,
    fault = 1;
  function swap(a, b) {
    if (a === b || !Number.isInteger(a) || a < 1 || a > 14) return;
    const left = plans(a),
      right = plans(b);
    if (
      !confirm(
        'Exchange the activities, slides and branches for weeks ' +
          a +
          ' and ' +
          b +
          '? Dates stay in place.',
      )
    )
      return;
    commit({ [a]: { ...right, when: left.when }, [b]: { ...left, when: right.when } });
  }
  const rows = new Map();
  function refresh(week) {
    for (const [w, { row, title, sequence }] of rows) {
      if (week && week !== w) continue;
      const p = plans(w);
      const duration = lectureDurations(p).reduce((n, t) => n + t, 0);
      row.firstElementChild.textContent = title + ' · ' + duration + ' min' + (p.when ? ' · ' + p.when : '');
      sequence.textContent = p.steps.map(label).join(' → ');
    }
  }
  for (const [w, title] of weeks) {
    const editWeek = action('planWeek' + w, title, () => edit(w));
    const sequence = note('');
    const row = disclose('', sequence, editWeek);
    rows.set(w, { row, title, sequence });
    row.draggable = true;
    row.ondragstart = (e) => e.dataTransfer.setData('application/x-course-week', String(w));
    row.ondragover = (e) => {
      if (e.dataTransfer.types.includes('application/x-course-week')) e.preventDefault();
    };
    row.ondrop = (e) => {
      if (!e.dataTransfer.types.includes('application/x-course-week')) return;
      e.preventDefault();
      swap(+e.dataTransfer.getData('application/x-course-week'), w);
    };
    table.append(row);
  }
  refresh();
  const replace = action('networkSequence', 'Use the network sequence this week', () => {
    const p = plans(current);
    if (
      !confirm(
        'Replace Week ' +
          current +
          ' activities and slides with the network sequence? The date stays in place.',
      )
    )
      return;
    commit({
      [current]: { week: current, when: p.when, discipline: p.discipline, steps: simulationPlan(current) },
    });
  });
  const run = action('simulateSession', 'Rehearse the whole lecture', () => {
    const steps = rehearse(plans(current), n, accuracy, drop, fault, readWorks());
    result.replaceChildren(
      node('strong', 'Simulation only · ' + n + ' seats · ' + steps.at(-1).end + ' min'),
      note(
        'The selected fraction disconnects for the middle step. Students return at the next step. A branch uses the last simulated response rate and a 70% threshold.',
      ),
    );
    for (const s of steps) {
      const row = box(
        node('strong', s.start + '–' + s.end + ' min · ' + (s.fork ? 'Branch → ' : '') + label(s.id)),
      );
      if (s.interrupted) row.append(note('Practise paper fallback and reconnect now.'));
      if (typeof s.detail === 'string') row.append(codeBlock(s.detail));
      for (const r of s.rows)
        row.append(
          note(
            (r.label ? r.label + ' · ' : '') +
              r.n +
              ' present' +
              (r.hits === null ? '' : r.n >= 3 ? ' · ' + r.hits + ' simulated successes' : ' · small group') +
              (r.note ? ' · ' + r.note : ''),
          ),
        );
      result.append(row);
    }
    message.textContent = 'Rehearsal complete. No live room or records created.';
  });
  const panel = disclose(
    'Semester designer and classroom digital twin',
    note(
      'Drag one week onto another to swap activities, or use the selectors. Review copied slides and week-specific examples.',
    ),
    group(
      field('sourceWeek', 'From', weeks, from, (v) => (from = +v)),
      field('targetWeek', 'To', weeks, to, (v) => (to = +v)),
      action('swapWeeks', 'Swap activities', () => swap(from, to)),
    ),
    table,
    replace,
    note(simulationPlan(current).map(label).join(' → ')),
    node('strong', 'Rehearse Week ' + current),
    note(
      'Simulated responses use your assumptions. Network activities use the engineering model and saved Mars battery upgrades. The storm vote rehearses an early disruption with standard traffic and defaults to a cloudburst. Venue readiness requires real devices.',
    ),
    group(
      field('simSize', 'Seats', options([1, 20, 23, 30, 100, 300, 800, 1200]), n, (v) => (n = +v)),
      field(
        'simAccuracy',
        'Successful responses (%)',
        options([20, 40, 60, 70, 80, 100]),
        accuracy,
        (v) => (accuracy = +v),
      ),
      field(
        'simOffline',
        'Disconnected mid-class (%)',
        options([0, 10, 20, 50, 100]),
        drop,
        (v) => (drop = +v),
      ),
      field(
        'simIncident',
        'Network event',
        faults.map((f, i) => [i, f]),
        fault,
        (v) => (fault = +v),
      ),
    ),
    run,
    message,
    result,
  );
  return { panel, refresh };
}
export function classHeat(items, week, prefix = 'desk') {
  const rows = latestEvidence(items);
  const block = disclose('Anonymous misconception heatmap · ' + rows.length + ' completed checks');
  if (!rows.length)
    block.append(
      note(
        'Waiting for a completed check with at least three responses. Practice sheets use the selected week until then.',
      ),
    );
  for (const r of rows) {
    const percent = Math.round((r.hits / r.n) * 100);
    const intervention =
      r.hits * 2 < r.n ? 'Work an example' : r.hits * 10 < r.n * 7 ? 'Compare in pairs' : 'Change one input';
    const band = node('meter');
    band.min = 0;
    band.max = 1;
    band.low = 0.5;
    band.high = 0.7;
    band.optimum = 1;
    band.value = r.hits / r.n;
    const label = 'W' + r.week + ' · ' + r.label + ' · ' + r.hits + '/' + r.n;
    band.setAttribute('aria-label', label);
    block.append(
      disclose(label, group(band, node('strong', percent + '% · ' + intervention)), note(r.advice)),
    );
  }
  const pack = revisionPack(rows, week);
  block.append(
    group(
      action(prefix + 'Revision', 'Download student revision pack', () => save('ENGG1001-practice', pack)),
      action(prefix + 'Key', 'Download separate teaching key', () =>
        save('ENGG1001-teacher', revisionPack(rows, week, true)),
      ),
    ),
  );
  return block;
}
export function semesterEvidence(data,findings) {
  const report = learningReport(data);
  const evidence=Object.keys(data.records).sort().flatMap(id=>findings(data.records[id]));
  const details=note('');
  let week=evidence.at(-1)?.week||1;
  function focus(){
    return latestEvidence(evidence.filter(r=>r.week===week)).filter(r=>r.hits*10<r.n*7).slice(0,5);
  }
  function choose(w){
    week=Number(w);
    const topics=focus().map(r=>r.label);
    details.textContent=topics.length?'Practice targets · '+topics.join(' · '):'No current check below 70% with three replies. The sheet uses general practice for this week.';
  }
  choose(week);
  const pack=key=>save('ENGG1001-W'+week+(key?'-key':'-practice'),revisionPack(focus(),week,key));
  return disclose(
    'Initial, follow-up and delayed recall',
    node('strong','Weekly practice from completed checks'),
    field('packWeek','Revision week',weeks,week,choose),details,
    group(action('weekSheet','Download student sheet',()=>pack(false)),action('weekKey','Download separate lecturer key',()=>pack(true))),
    codeBlock(report),
    action('compareRecall', 'Download semester teaching report', () =>
      save('ENGG1001-semester-report', report),
    ),
  );
}
