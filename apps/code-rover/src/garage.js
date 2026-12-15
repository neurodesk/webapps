import { completion, score } from './flight.js';
import { landscape } from './landscape.js';
import { missions } from './missions.js';

const $ = id => document.getElementById(id);
export const parts = [
  ['Wheels', ['Basalt', 0], ['Gold rims', 20], ['Plasma hubs', 160]],
  ['Antenna', ['Locator', 0], ['Survey flag', 40], ['Deep space dish', 220]],
  ['Trail', ['Dust', 0], ['Embers', 60], ['Ion sparks', 300]],
  ['Sky', ['Weekly route', 0], ['Meteor shower', 100], ['Polar lights', 400]],
];

export function badges(data) {
  const records = missions.flatMap(m => [data[m.id], data['bug-' + m.week]]).filter(Boolean);
  return [
    ...completion(data),
    ['Rescue engineer', 'Verify all seven capstone systems', missions.slice(7).every(m=>data['base-'+m.week]?.solved)],
    ['Chief detective', 'Close all 14 Python cases', missions.every(m=>data['casebook-'+m.week]?.decoded)],
    ['Puzzle pilot', 'Solve a Scramble', records.some(r => r.scrambled)],
    ['Order restored', 'Solve all 14 Scrambles', records.filter(r => r.scrambled).length === 14],
    ['Back on track', 'Pass after two unsuccessful runs', records.some(r => r.solved && r.misses >= 2)],
    ['Bug detective', 'Repair a Bug Hunt', missions.some(m => data['bug-' + m.week]?.solved)],
    ['Under the hood', 'Replay Python with Visualise', data.explored],
    ['Paper pilot', 'Hand in a paper with every answer filled in', data.exam],
    ['Second opinion', 'Vote before and after a discussion', data.paired],
    ['Rescue crew', 'Land a hit in a class boss victory', data.boss],
    ['Field engineer', 'Collect all 14 playground samples', missions.every(m => data[m.id]?.expedition)],
    ['Settlement founder', 'Bring all 14 stations online', missions.every(m => data['mars-colony-'+m.week]?.solved)],
    ['All hands', 'Open all three station locks, solo or with a squad', data.evacuated || missions.some(m => [0,1,2].every(k=>data['mars-escape-'+m.week+'-'+k]?.solved))],
    ['Mission analyst', 'Review six AI suggestions', Array.from({length:6},(_,i)=>data['audit-'+i]).every(Boolean)],
    ['Signal hunter', 'Decode the signal hidden in the Martian sky', data['mars-vault']?.solved],
    ['Test pilot', 'Expose all eight faulty suggestions', Array.from({ length: 8 }, (_, i) => data['case-' + i]).every(Boolean)],
  ];
}

export function garage(player, view) {
  const render = landscape($('garageArt'));
  let preview;
  function display(moving = false) {
    const xp = score(player.data).xp;
    const goal = Math.max(...parts.map((part, i) => part[preview[i] + 1][1]));
    $('equip').disabled = goal > xp;
    const names = parts.map((part, i) => part[preview[i] + 1][0]).join(' · ');
    $('garageArt').setAttribute('aria-label', 'Preview · ' + names);
    $('garageMessage').textContent = goal > xp ? 'Preview · Earn another ' + (goal - xp) + ' XP to equip this combination.'
      : 'Ready to equip · Your XP stays yours.';
    render(1, moving ? 1 : 0.51, moving, moving, player.data.paint, preview);
  }

  $('toMap').onclick = () => view('map');
  $('testDrive').onclick = () => display(true);
  $('equip').onclick = () => {
    if ($('equip').disabled) return;
    player.data.gear = [...preview];
    player.save();
    $('garageMessage').textContent = 'Equipped! Take your rover on the next mission.';
  };

  return () => {
    preview = parts.map((_, i) => player.data.gear?.[i] || 0);
    const total = score(player.data).xp;
    const earned = badges(player.data);
    $('garageTotal').textContent = total + ' XP · ' + earned.filter(b => b[2]).length + ' / ' + earned.length + ' badges';
    $('upgrades').replaceChildren(...parts.map(([label, ...options], i) => {
      const field = document.createElement('div');
      field.className = 'nd-field';
      const name = document.createElement('label');
      const select = document.createElement('select');
      name.textContent = label;
      name.htmlFor = select.id = 'gear' + i;
      for (const [title, xp] of options) select.add(new Option(title + (xp <= total ? ' · Ready' : ' · ' + xp + ' XP')));
      select.selectedIndex = preview[i];
      select.onchange = () => {
        preview[i] = select.selectedIndex;
        display();
      };
      field.append(name, select);
      return field;
    }));
    $('achievements').replaceChildren(...earned.map(([name, goal, won]) => {
      const item = document.createElement('div');
      item.className = 'rover-badge';
      const title = document.createElement('strong');
      title.textContent = (won ? '★ ' : '☆ ') + name;
      if (won) title.className = 'rover-reward';
      const text = document.createElement('small');
      text.textContent = goal;
      item.append(title, text);
      return item;
    }));
    display();
  };
}
