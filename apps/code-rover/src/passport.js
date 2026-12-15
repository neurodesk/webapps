import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { missions } from './missions.js';
import { chapters, fields } from './orbit-data.js';
import { node, group, box, action, note, disclose, printSheet } from './study-tools.js';
import {projectTask} from './capstone.js';
import { score } from './flight.js';

import { today } from './study-bank.js';
export { today };
export function recall(row, correct, day = today()) {
  row.tries = Math.min(1000000, (row.tries || 0) + 1);
  if (correct) row.hits = Math.min(1000000, (row.hits || 0) + 1);
  if (!correct) {
    row.gap = 0;
    row.due = day + 1;
    row.correctDay = day;
  } else if (row.correctDay !== day) {
    row.gap = Math.min(28, (row.gap || 0) * 2 || 1);
    row.correctDay = day;
    row.due = day + row.gap;
  }
}
export function evidence(data, day = today()) {
  const topics = missions.map((m) => {
    const r = data[m.id] || {};
    const due = r.due && r.due <= day;
    const secure = r.solved && r.gap >= 2 && !due;
    return {
      m,
      r,
      status: due
        ? 'Due now'
        : secure
        ? 'Recalled on separate days'
        : r.tries || r.solved
        ? 'Practising'
        : 'Untried',
      secure,
      due,
    };
  });
  return { topics, ready: topics.filter((x) => x.secure).length, due: topics.filter((x) => x.due).length };
}
export function portfolio(data) {
  const md = (source) => ({ cell_type: 'markdown', metadata: {}, source });
  const cells = [
    md(
      '# ENGG1001 · My coding portfolio\n\nPersonal practice drafts from Code Rover. These cells have no saved output. Inspect code before running it.',
    ),
  ];
  const add = (title, code) => {
    if (!code?.trim()) return;
    cells.push(md('## ' + title), {
      cell_type: 'code',
      source: code,
      outputs: [],
      execution_count: null,
      metadata: {},
    });
  };
  const summary=missions.map(m=>{
    const w=m.week,flight=data['flight-'+w],paper=flight?.transfer;
    const credit=paper?.[1]?[1,2,4].filter(bit=>bit&paper[2]).length+'/3':'—';
    return '| '+w+' · '+m.topic+' | '+(data[m.id]?.solved?'Passed':'—')+' | '+(data['bug-'+w]?.solved?'Repaired':'—')+' | '+(data['book-'+w]?.predicted?'Correct':'—')+' | '+credit+' |';
  });
  cells.push(md(['## Skills and practice milestones','', 'These are local practice results and self-checks.','', '| Week | Mission | Bug hunt | Prediction | Paper |','| --- | --- | --- | --- | --- |',...summary].join('\n')));
  for (const m of missions) {
    const r = data[m.id] || {};
    add('Week ' + m.week + ' · ' + m.topic, r.code);
    add(m.title + ' · engineering playground', r.labCode);
    add(m.title + ' · debugging', data['bug-' + m.week]?.code);
    add(m.title + ' · chapter experiment',data['book-'+m.week]?.code);
    const stage = data['base-'+m.week];
    if(m.week>=8 && stage?.code?.trim()){
      const task=projectTask(data,m.week);
      add('Mars Engineering Capstone · '+task.name,stage.code+task.suffix);
    }
    add(m.title+' · written practice revision',data['paperlab-'+m.week]?.labCode);
    add(m.title + ' · Python to paper',data['flight-'+m.week]?.code);
  }
  ['Biomedical','Civil','Mechanical','Electrical','Environmental'].forEach((label,i)=>{
    const r=data['field-'+(i+1)];
    add(label+' · measured data'+(r?.solved?' · checks passed':''),r?.code);
  });
  for(let i=1;i<=6;i++)add('Engineering project '+i,data['project-'+i]?.code);
  for (const [id, r] of Object.entries(data)) {
    if (!id.startsWith('mars-')) continue;
    const [, mode, k] = id.split('-');
    const title =
      mode === 'project' ? fields[k] : mode === 'colony' ? chapters[k - 1]?.[0] : id.slice(5).replaceAll('-', ' ');
    add('Mission Control · ' + title, r.code);
  }
  return JSON.stringify(
    {
      nbformat: 4,
      nbformat_minor: 4,
      metadata: { kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' } },
      cells,
    },
    null,
    2,
  );
}
export function passport(root, data, open, goMars) {
  const { topics, ready, due } = evidence(data);
  const solved = score(data).solved;
  const built = chapters.filter((_, i) => data['mars-colony-' + (i + 1)]?.solved).length;
  const heading = node('strong', 'Exam practice · ' + ready + ' / 14 topics recalled · ' + due + ' due');
  const track = node('progress');
  track.max = 14;
  track.value = ready;
  track.setAttribute('aria-label', 'Topics solved and recalled on different days');
  const cards = node('div', '', 'rover-routes');
  for (const { m, r, status } of topics) {
    const label = m.week + ' · ' + m.topic + ' · ' + status;
    const card = action('skill' + m.week, label, () => open('guide', m.week));
    card.append(
      node(
        'small',
        (r.solved ? 'Mission ✓' : 'Mission open') +
          ' · ' +
          (r.hits || 0) +
          ' / ' +
          (r.tries || 0) +
          ' predictions' +
          (r.due > today() ? ' · Review in ' + (r.due - today()) + ' d' : '') +
          (r.handScore != null ? ' · Paper ' + r.handScore + '/4' : ''),
      ),
    );
    cards.append(card);
  }
  const save = action('portfolio', 'Download portfolio (.ipynb)', () => {
    downloadFile(new File([portfolio(data)], 'ENGG1001-portfolio.ipynb', { type: 'application/x-ipynb+json' }));
  });
  const award = action('certificate', 'Print graduation certificate', () => {
    const page = node('article');
    page.append(
      node('h1', 'ENGG1001 · Code Rover'),
      node('h2', 'Mars expedition graduate'),
      node('p', 'Awarded to _______________________________________'),
      node('h3', solved + ' weekly missions · ' + built + ' colony systems · ' + score(data).xp + ' XP'),
      node('p', 'For completing a full 14-week practice pathway in Python and engineering.'),
      node('p', new Date().toLocaleDateString('en-AU') + ' · Personal practice record only. No course credit.'),
    );
    printSheet(page);
  });
  award.disabled = solved < 14 && built < 14;
  root.replaceChildren(
    box(
      heading,
      track,
      note(
        'A topic counts after a mission pass and correct recall on different days. Due topics return for review. This is practice coverage, not a grade forecast.',
      ),
      group(
        action('dueNow', 'Review three topics', () => open('revise', 1)),
        action('continueColony', 'Continue on Mars', () =>
          goMars('colony', chapters.findIndex((_, i) => !data['mars-colony-' + (i + 1)]?.solved) + 1 || 1),
        ),
      ),
      disclose('Knowledge map · open a topic to practise', cards),
      group(save, award),
      note(
        'Complete all 14 weekly missions or all 14 colony chapters for the certificate. Your notebook includes private solo code drafts.',
      ),
    ),
  );
}
