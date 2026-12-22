import { node, action, box, note, field, group, disclose, codeBlock, status } from './study-tools.js';
import { topic } from './study-bank.js';
import { faults } from './world.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import {
  rehearse,
  revisionPack,
  learningReport,
  latestEvidence,
} from './teaching-simulator.js';

const options = (a) => a.map((n) => [n, n]);
const weeks = Array.from({ length: 14 }, (_, i) => [i + 1, 'Week ' + (i + 1) + ' · ' + topic(i + 1)]);
const save = (name, text) => downloadFile(new File([text], name + '.txt', { type: 'text/plain' }));

export function classSimulation(plan, choices, readWorks) {
  const result = box();
  const message = status('semesterMessage');
  const label = (id) => choices.find(([k]) => k === id)?.[1] || id;
  let n = 30,
    accuracy = 70,
    drop = 20,
    fault = 1;
  const run = action('simulateSession', 'Rehearse the whole lecture', () => {
    const steps = rehearse(plan, n, accuracy, drop, fault, readWorks());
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
  return disclose(
    'Simulate a class · Week ' + plan.week,
    note('Try different attendance and connection settings. This creates no room or records.'),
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
