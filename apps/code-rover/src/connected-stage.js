import {courseEditor,surface} from './obstacle-editor.js';
import {weatherLine} from './shift-replay.js';
import {weatherAt} from './terrain-course.js';
import {lifePanel,disruption} from './colony-life.js';
import {census} from './outpost-season.js';
import {playback,duelPanel,privateDuel} from './race-review.js';
import {cityBrief} from './city-season.js';
import { action, box, codeBlock, disclose, group, node, note, status } from './study-tools.js';
import { terrain, combineAtlas } from './mission-control.js';
import { garages } from './festival.js';
import { settlementView } from './settlement-view.js';
import {
  limit,
  baseline,
  drive,
  cascade,
  connectedRounds,
  programme,
  rule,
  sensors,
  starter,
  stations,
  validPolicy,
} from './connected-games.js';
import { personalReplay } from './control-review.js';

const stateLine = (row) =>
  'Reserve ' +
  row[0] +
  ' · water faults ' +
  row[1] +
  ' · transit backlog ' +
  row[2] +
  ' · radio faults ' +
  row[3];
export function cityModel(e) {
  const rover = e.kind === 'roverConvoy',
    map = terrain(e.atlas);
  const start = [0, 7, 14, 21],
    model = settlementView(map, false, {
      works: e.works,
      grid:e.grid,
      weather:rover?[0,3,1][e.stage]:e.kind==='relayRescue'?[2,0,3][e.stage]:undefined,
      carry: e.carry,
      residents:e.carry?census(e.habitat,e.closed?e.week:e.week-1).residents:0,
      ...(rover ? { sites: start, crewLabels: garages } : {}),
    });
  const steps = (e.history || []).flatMap((v, i) =>
    Array.from({ length: rover ? v[0].length : 6 }, (_, t) => [i, t, rover ? v.map((r) => r[t]) : v[t]]),
  );
  const legend = node('strong', e.carry ? stateLine(e.carry) : '');
  const panel = box(
    model.panel,
    legend,
    note(
      (e.carry?'One greenhouse per twelve residents. Freight advances each hour with power and no transit backlog. ':'')+
        'Weekly batteries · ' +
        [...e.works].join(' · ') +
        ' / three levels each. North and south stacks show Weeks 1–7 and 8–14.',
    ),
  );
  if (steps.length) {
    const scrub = node('input');
    const duel=rover?duelPanel(e,(heat,t)=>{
      scrub.value=String(heat*16+t+1);
      scrub.oninput();
    },share):null;
    let receiving=false;
    function share(){
      if(!receiving&&panel.isConnected&&panel.raceFrame)
        panel.dispatchEvent(new CustomEvent('race-frame',{bubbles:true,detail:panel.raceFrame()}));
    }
    if(duel&&e.closed){
      panel.dataset.raceReplay='';
      panel.raceFrame=()=>[+scrub.value-1,...duel.pair(),model.camera()];
      model.onCamera(share);
      panel.setRaceFrame=v=>{
        if(!Array.isArray(v)||v.length!==4||!v.every((n,i)=>Number.isInteger(n)&&n>=0&&n<(i?4:steps.length)))return;
        receiving=true;
        try{
          duel.select(v[1],v[2]);
          model.camera(v[3]);
          scrub.value=String(1+v[0]);
          scrub.oninput();
        } finally{receiving=false}
      };
    }
    scrub.type = 'range';
    scrub.min = '1';
    scrub.max = scrub.value = String(steps.length);
    scrub.setAttribute('aria-label', 'Replay settled shifts');
    const label = ([i, t, row]) =>
      connectedRounds[e.kind][i] +
      ' · ' +
      (rover ? (i===2?'lap '+(1+Math.floor(t/16))+' · ':'')+'second ' : 'hour ') +
      (t + 1) +
      ' · ' +
      (rover ? row.map((x, j) => garages[j] + ' ' + x + ' m').join(' · ') : stateLine(row)+' · '+disruption(row)+(e.climate?' · '+weatherLine(e.week,i,t):''));
    function show() {
      const frame = steps[+scrub.value - 1],
        row = frame[2];
      legend.textContent = label(frame);
      duel?.show(frame[0],frame[1]);
      share();
      // Scale the entire run to the ideal distance on its own course.
      let reach=0;
      const markers=[];
      if(rover)for(const [i,id] of (e.courses?.[frame[0]]||[]).entries()){
        reach+=limit(id,frame[0]);
        if(i%4===3)markers.push({metres:reach,id,active:frame[1]>=i-3&&frame[1]<=i});
      }
      const distance=reach||64;
      model.update(
        map,
        rover
          ? {
              works: e.works,
              crewLabels: garages,grid:e.grid, heat:frame[0], distances:row, maxDistance:distance, markers,sector:frame[1], weather:[0,3,1][frame[0]],
              sites: row.map((x, j) => j * 7 + Math.round((6 * x) / distance)),
            }
          : { carry: row, weather:e.climate?weatherAt(e.week,frame[0],frame[1]):[2,0,3][frame[0]], hour:frame[1],
              transit:e.history[frame[0]].slice(0,frame[1]+1).filter(([power,,delay])=>power>0&&!delay).length },
      );
    }
    panel.prepend(
      scrub,
      playback(scrub,show,rover?950:1450),
    );
    if(rover&&e.closed)panel.prepend(group(...e.courses.map((_,heat)=>action('replayHeat'+heat,'Heat '+(heat+1),()=>{
      scrub.value=String(heat*16+1);
      scrub.oninput();
    }))));
    panel.append(
      ...(duel?[duel.panel]:[]),
      disclose('Read the replay as text', ...steps.map((s) => note(label(s)))),
    );
    show();
  }
  return panel;
}
export function connectedBoard(e) {
  const rover = e.kind === 'roverConvoy';
  const banner = node('div');
  banner.dataset.celebrate = '';
  const card = box(
    node('strong', (e.closed ? 'Results' : e.stage + 1 + ' / 3') + ' · ' + e.prompt.title),
    banner,
  );
  if (e.reveal) card.append(node('strong', e.reveal));
  if (e.board) card.append(node('strong', e.board.map((r) => garages[r.club] + ' ' + r.points).join(' · ')));
  if (!e.closed) card.append(codeBlock(e.prompt.code));
  if(e.podium){
   const best=e.podium[0].points;
   card.append(node('strong',(e.week===14?'Championship · ':'Qualifying leaders · ')+e.podium.filter(r=>r.points===best).map(r=>garages[r.club]).join(' and '),'rover-title'),
    note('Best three weekly qualifiers divided by three. Week 14 adds twice the best final. Ties share a place.'),
    ...e.podium.map(r=>note(garages[r.club]+' · '+r.qualifying+' + 2 × '+r.finish+' = '+r.points+' / 900')));
  }
  if (e.closed) card.append(node('strong', e.ending));
  if (!rover)
    card.append(
      note(
        'Six hours per shift. Reserve and faults carry forward. Three replies per desk, at least half fully correct overall and a healthy network earn construction.',
      ),
      disclose(
        'Network rules · synthetic units',
        note(
          'Average each desk setting to the nearest integer. A desk below three replies gets reference settings. Each unit of error costs one reserve or adds one fault. Each hour restores two units plus the solar adjustment and one extra unit on a cold restart. Each service clears two faults. Fault counts stay between zero and four.',
        ),
        note(
          'Any radio fault costs one unit. More than two transit delays cost another. An empty reserve adds three pump faults. More than one water fault adds three transit delays. More than one delay adds three radio faults. Each upgraded week adds one unit to capacity, from six up to ten.',
        ),
      ),
    );
  if(rover&&!e.closed)card.append(disclose('Inspect obstacles · every fourth sector',...e.prompt.demand.flatMap((gate,i)=>i%4===3?[note('Sector '+(i+1)+' · '+surface(gate))]:[])));
  if(!rover)card.append(lifePanel(e));
  card.append(note('Tutorial construction · '+cityBrief(e.grid)),cityModel(e));
  return card;
}
export function connectedEntry({ e, me, entry, area, output, run, stop, submit, contribute, player }) {
  const j = (me.id - 1) % 4,
    rover = e.kind === 'roverConvoy',
    cell = area('campaignPython', 'Your Python controller'),
    summary = status('connectedResult'),
    review = node('div');
  cell.value = starter(e);
  const data = rover
    ? Array.from({ length: 12 }, (_, i) => sensors(i).join(',')).join('  ')
    : e.prompt.demand.join('  ');
  let version = 0,previousRace,
    values;
  const test = action('runCampaign', rover ? 'Test rover' : 'Test controller', async () => {
    const id = ++version;
    submit.disabled = test.disabled = true;
    values = null;
    review.replaceChildren();
    summary.textContent = '';
    const res = await run(programme(e, cell.value), output);
    if (id !== version || !cell.isConnected) return;
    test.disabled = false;
    if (!res) return;
    if (!validPolicy(e.kind, res.samples)) {
      summary.textContent = rover
        ? 'Return one integer speed from 0 to 4 for each of the 12 combinations.'
        : 'Return six whole settings from 0 to 9.';
      return;
    }
    values = res.samples;
    if (rover) {
      const race = drive(e, values);
      const duel=privateDuel(race,previousRace);
      previousRace=race;
      summary.textContent =
        'Trial · ' +
        race.rows.at(-1)[3] +
        ' / ' +
        race.rows.at(-1)[4] +
        ' m · ' +
        (race.ok ? 'Target met.' : 'Below 90%.');
      review.append(
        personalReplay(
          player,
          e.week,
          race.rows.map(([i, v, s, x, b, recovery]) => [
            1,
            e.stage,
            i,
            v,
            s,
            'Sensors ' + sensors(i).join(', ') + (recovery?' · recovery stop':'') + ' · distance ' + x + ' / ' + b + ' m',
          ]),
        ),
      );
      review.append(duel);
    } else {
      const expected = baseline(e, j);
      const trial = cascade(
        e,
        stations.map((_, index) => (index === j ? values : baseline(e, index))),
      );
      summary.textContent = 'Reference partners · ' + stateLine(trial.rows.at(-1));
      review.append(
        personalReplay(
          player,
          e.week,
          values.map((v, h) => [
            0,
            e.stage * 4 + j,
            e.prompt.demand[h],
            v,
            expected[h],
            'Load ' + e.prompt.demand[h] + ' · ' + stateLine(trial.rows[h]),
          ]),
        ),
      );
    }
    submit.disabled = false;
  });
  cell.oninput = () => {
    version++;
    stop();
    values = null;
    submit.disabled = true;
    test.disabled = false;
    summary.textContent = output.textContent = '';
    review.replaceChildren();
  };
  submit.disabled = true;
  const editor=rover&&!e.stage?courseEditor():null;
  submit.textContent = rover ? 'Enter this heat' : 'Send six controls';
  submit.onclick = () => {
    if (values) contribute({ values, ...editor?.payload() });
  };
  entry.append(
    node('strong', rover ? garages[j] + ' · autonomous rover' : stations[j] + ' desk'),
    node('p', rule(e, j)),
    note(
      rover
        ? 'Sensor order · slope, load, dust. One decision per combination. Only numbers travel. Standings need three entries from each crew every heat.'
        : 'Only six settings travel. Group outcomes can reveal unanimous choices.',
    ),
    ...(editor?[editor.panel]:[]),
    codeBlock(data),
    cell,
    group(test, action('cancelConnected', 'Stop test', stop)),
    summary,
    review,
  );
  const keep = action('saveClassCity', 'Keep this map on this device', () => {
    const row = (player.data['lens-' + e.week] ??= {});
    row.atlas = combineAtlas(row.atlas, e.atlas);
    player.save();
    keep.textContent = 'Class map added to your local record';
  });
  entry.append(keep);
}
