import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { action, box, disclose, group, node, note, status, codeBlock, printSheet } from './study-tools.js';
import { mergeLeague, mergeSeason, validLeague, validSeason, tutorialRanks } from './outpost-season.js';
import { cityBrief,mergeHeats,validHeats } from './city-season.js';
import { united,validWorks } from './world.js';
import { requires, combineAtlas, validAtlas, emptyAtlas } from './mission-control.js';
import { topic } from './study-bank.js';
import { classClips } from './class-reel.js';
import {validGrid,joinGrid,cityTotals} from './systems-lab.js';
import { subsystem } from './orbit-games.js';
const integer = (x, hi) => Number.isInteger(x) && x >= 0 && x <= hi;
const total = (r) => r.slice(2).reduce((a, b) => a + b, 0);
export function validPortfolio(v) {
  return (
    (v?.format === 'ENGG1001-orbit-1' || v?.format === 'ENGG1001-orbit-2'||v?.format==='ENGG1001-orbit-3'||v?.format==='ENGG1001-orbit-4') &&
    (v.format==='ENGG1001-orbit-4'?validLeague(v.rally)&&validSeason(v.habitat):v.rally===undefined&&v.habitat===undefined) &&
    (['ENGG1001-orbit-3','ENGG1001-orbit-4'].includes(v.format)?validWorks(v.works)&&validHeats(v.heats):v.works===undefined&&v.heats===undefined) &&
    (v.format === 'ENGG1001-orbit-1' ? v.grid === undefined : validGrid(v.grid)) &&
    integer(v.stationBits, 63) &&
    integer(v.stars, 16383) &&
    validAtlas(v.atlas) &&
    Array.isArray(v.meet) &&
    v.meet.length <= 336 &&
    v.meet.every(
      (r) =>
        Array.isArray(r) &&
        r.length === 5 &&
        r.every((n, i) => integer(n, [14, 23, 100, 100, 100][i])) &&
        r[0] > 0,
    )
  );
}
export function portfolio(records) {
  const out = { format: 'ENGG1001-orbit-1', stationBits: 0, stars: 0, atlas: emptyAtlas, meet: [] },
    best = new Map();
  for (const r of records) {
    if (!r) continue;
    if (r.grid) {
      out.format = 'ENGG1001-orbit-2';
      out.grid = joinGrid(out.grid,r.grid);
    }
    out.stationBits |= r.stationBits || 0;
    out.stars |= r.stars || 0;
    out.atlas = combineAtlas(out.atlas, r.atlas);
    for (const row of r.meet || []) {
      const key = row[0] * 24 + row[1],
        prev = best.get(key);
      if (!prev || total(row) > total(prev) || (total(row) === total(prev) && row.join() > prev.join()))
        best.set(key, row.slice());
    }
  }
  if(records.some(r=>r?.works||r?.heats||r?.habitat||r?.rally)){
    out.format='ENGG1001-orbit-3';
    out.grid=joinGrid(out.grid);
    out.works=records.reduce((a,r)=>united(a,r?.works),united());
    out.heats=mergeHeats(...records.map(r=>r?.heats));
  }
  if(records.some(r=>r?.habitat||r?.rally)){
    out.format='ENGG1001-orbit-4';
    out.habitat=mergeSeason(...records.map(r=>r?.habitat));
    out.rally=mergeLeague(...records.map(r=>r?.rally));
  }
  out.meet = [...best.values()].sort((a, b) => a[0] - b[0] || total(b) - total(a) || a[1] - b[1]);
  return out;
}
export function tournamentTools(data, merge, active) {
  const book = portfolio([data.coop, ...Object.values(data.records)]);
  const rankings = book.meet.map(
    (r) =>
      'Week ' + r[0] + ' · Tutorial ' + (r[1] + 1) + ' · ' + total(r) + '/300 · ' + r.slice(2).join(' + '),
  );
  const input = node('input');
  input.type = 'file';
  input.accept = '.json';
  input.dataset.neurodeskInput = 'metadata';
  input.id = 'combineTutorials';
  const label = node('label', 'Combine another tutorial’s progress');
  label.htmlFor = input.id;
  const msg = status('tournamentStatus');
  const busy = () => {
    if (!active()) return false;
    msg.textContent = 'Finish the current class before combining tutorial results.';
    return true;
  };
  input.onchange = async () => {
    try {
      if (busy()) return;
      const f = input.files[0];
      if (!f) return;
      if (f.size > 30000) throw Error();
      const raw = JSON.parse(await f.text());
      if (busy()) return;
      if (!validPortfolio(raw)) throw Error();
      const next = portfolio([book, raw]);
      if (
        confirm(
          'Merge population records, city links, the shared map, batteries, '+(raw.rally?.length||0)+' rover races, systems and ' +
            raw.meet.length +
            ' results? The combined book will hold ' +
            next.meet.length +
            ' weekly results. Older and duplicate scores cannot lower a result.',
        ) &&
        !busy()
      )
        merge(portfolio([raw]));
    } catch {
      msg.textContent = 'Select an ENGG1001 tutorial results file up to 30 KB.';
    } finally {
      input.value = '';
    }
  };
  return disclose(
    'Engineering Olympics and space station',
    node('strong','Inter-tutorial rover league'),
    note('In Autonomous rover league, pick a tutorial before launch. The four crew scores count equally. Best three qualifier weeks divided by three, plus twice the best Week 14 final. Missing weeks score zero. Ties share a place.'),
    ...(book.rally?.length?tutorialRanks(book.rally).map(r=>note('#'+r.place+' · Tutorial '+(r.group+1)+' · '+r.points+'/900 · '+r.qualifying+' from '+(r.top.map(([w,,n])=>'W'+w+' ('+n+')').join(', ')||'no qualifiers')+' + 2 × '+r.finish+' final')):[note('No qualifying races yet. Combine tutorial files here after class.')]),
    node('strong','Tutorial network · '+cityTotals(joinGrid(book.grid))),
    node('strong','Construction challenge · '+cityBrief(book.grid)),
    note('Run the four tutorial cities in the same teaching week. Each successful link builds one span. Combine the four results files here to open the viaduct. It softens later dam surges in the Mars emergency.'),
    note('Power feeds water, water feeds food, food feeds parts, and parts feed power. Import a tutorial file before starting a class.'),
    note(
      'Three disciplines · best full relay per week and tutorial. Entries are practice only and files are editable. Group size does not multiply points.',
    ),
    note(
      'Beacon weeks · ' +
        Array.from({ length: 14 }, (_, i) => i + 1 + (book.stars & (1 << i) ? ' ✓' : ' –')).join(' / '),
    ),
    note(subsystem.map((v, i) => v + (book.stationBits & (1 << i) ? ' online' : ' in bypass')).join(' · ')),
    ...(rankings.length ? rankings.map(note) : [note('No completed tutorial relays yet.')]),
    action('exportTutorials', 'Download tutorial results', () =>
      downloadFile(new File([JSON.stringify(book)], 'ENGG1001-tutorials.json', { type: 'application/json' })),
    ),
    label,
    input,
    msg,
  );
}
const measured = (rows) => rows.filter((x) => x.n >= 3 && x.hits >= 0 && x.hits <= x.n);
export function dependencies(rows) {
  const items = measured(rows),
    buckets = Array.from({ length: 14 }, () => []);
  for (const item of items) buckets[item.week - 1].push(item);
  return buckets.map((list, i) => {
    const weak = list.filter((x) => x.hits * 10 < x.n * 7).sort((a, b) => a.hits / a.n - b.hits / b.n);
    const attempts = list.reduce((a, x) => a + x.n, 0),
      hits = list.reduce((a, x) => a + x.hits, 0);
    const first = weak[0];
    const prompt = first
      ? first.hits * 2 < first.n
        ? 'Slow down · check the prerequisite'
        : 'Demonstrate one example'
      : attempts
        ? 'Advance · try a transfer task'
        : 'Collect a prediction first';
    return { w: i + 1, before: requires[i], weak: first, attempts, hits, prompt };
  });
}
const chain = (r) =>
  (r.w === r.before ? 'Start' : 'W' + r.before + ' ' + topic(r.before)) + ' → W' + r.w + ' ' + topic(r.w);
const evidence = (r) =>
  r.weak
    ? r.weak.label + ' · ' + r.weak.hits + '/' + r.weak.n + ' correct. ' + r.weak.advice
    : r.attempts
      ? r.hits + '/' + r.attempts + ' correct across recorded tasks.'
      : 'Awaiting a completed check.';
export function classSummary(rows, clips, wall) {
  const problems = dependencies(rows).filter((r) => r.weak);
  return [
    'ENGG1001 · lecturer recap · check published material before sharing',
    'Only shared examples and approved questions. Practice totals combine attempts. A unanimous group may reveal an answer.',
    'Examples',
    ...clips.map((c) => 'Week ' + c.week + '\n' + c.released),
    'Approved questions',
    ...wall.map((q) => q.text),
    'Where to revisit',
    ...problems.map((r) => chain(r) + '\n' + r.prompt + '. ' + evidence(r)),
    'Completed checks',
    ...measured(rows).map((r) => 'W' + r.week + ' ' + r.label + ' · ' + r.hits + '/' + r.n),
  ].join('\n\n');
}
export function termSummary(rows, recall) {
  return [
    'ENGG1001 · semester teaching comparison',
    'Participation counts responses across activities. One student may answer repeatedly. Delayed checks are at least seven days after an initial check. Groups can differ. This does not measure individual progress or teaching effect.',
    ...dependencies(rows).map((r) => {
      const stages = recall[r.w - 1].stages;
      const rates = stages.map(
        ({ votes, correct }, i) =>
          ['Initial', 'Follow-up', 'Delayed'][i] + ' ' + (votes >= 3 ? correct + '/' + votes : '—'),
      );
      return (
        chain(r) +
        '\n' +
        r.attempts +
        ' responses · ' +
        rates.join(' · ') +
        '\n' +
        r.prompt +
        '. ' +
        evidence(r)
      );
    }),
  ].join('\n\n');
}
const txt = (name, text) => downloadFile(new File([text], name + '.txt', { type: 'text/plain' }));
export function semesterComparison(data, findings, recall) {
  const rows = Object.values(data.records).flatMap(findings);
  return disclose(
    'Concept dependencies and delayed recall',
    note(
      'Edges show prerequisite → next topic. Task participation counts responses, including repeats. Each included check needs three replies.',
    ),
    ...dependencies(rows).map((r) => note(chain(r) + ' · ' + r.prompt + '. ' + evidence(r))),
    action('semesterComparison', 'Download semester comparison', () =>
      txt('ENGG1001-semester-comparison', termSummary(rows, recall)),
    ),
  );
}
export function recapButton(id, rows, read) {
  return action(id, 'Download lecture recap', () => {
    const s = read();
    if (!s?.host) return;
    txt(
      'ENGG1001-lecture-recap',
      classSummary(
        rows,
        classClips().filter((c) => c.expires === s.expires),
        s.wall || [],
      ),
    );
  });
}
export function instructorTools(rows, w, read) {
  const map = dependencies(rows),
    focus = map[w - 1],
    clusters = map.filter((r) => r.weak).sort((a, b) => b.weak.n - b.weak.hits - (a.weak.n - a.weak.hits));
  const desc = (r) => box(node('strong', chain(r)), note(r.prompt + ' · ' + evidence(r)));
  return box(
    node('strong', 'Teaching sequence · Week ' + w),
    desc(focus),
    note(
      'Completed checks only. Below 50% prompts a prerequisite check. Below 70% prompts a demo. Use judgement when tasks differ.',
    ),
    disclose(
      'Tutor dispatch · largest groups needing help',
      ...(clusters.length
        ? clusters
            .slice(0, 4)
            .map((r, i) =>
              note(
                'Tutor ' +
                  (i + 1) +
                  ' · W' +
                  r.w +
                  ' · ' +
                  (r.weak.n - r.weak.hits) +
                  ' missed this task. ' +
                  r.weak.advice,
              ),
            )
        : [note('No completed check below 70%.')]),
      note('Suggestions only. Use the private help queue to arrange a visit.'),
    ),
    disclose('Active prerequisite paths', ...map.filter((r) => r.attempts).map(desc)),
    recapButton('downloadClassRecap', rows, read),
    note(
      'Uses published examples from this tab, currently approved questions and aggregate results. Check for personal information before sharing.',
    ),
  );
}
export function emergencyView(text) {
  const dialog = node('dialog', '', 'rover-cell');
  dialog.id = 'paperRescue';
  dialog.setAttribute('aria-label', 'Offline paper activity');
  const close = action('closePaperRescue', 'Back to controls', () => dialog.close());
  const message = status('paperPrintNotice');
  const print = action('printPaperRescue', 'Print student copy', () => {
    const sheet = node('article');
    sheet.append(node('h1', 'Paper activity'), node('pre', text));
    message.textContent = printSheet(sheet)
      ? ''
      : 'Allow pop-ups to print, or use the student sheet on this screen.';
  });
  dialog.append(
    node('strong', 'Local paper mode'),
    note(
      'This sheet works with no connection. Check the room pause when you return. Disconnected devices may still show the previous activity.',
    ),
    codeBlock(text),
    group(print, close),
    message,
  );
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
  close.focus();
}
