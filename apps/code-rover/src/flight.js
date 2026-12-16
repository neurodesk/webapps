import { missions } from './missions.js';

export const ranks = ['Cadet', 'Navigator', 'Pilot', 'Commander'];
export const score = progress => {
  const solved = missions.filter(m => progress[m.id]?.solved).length;
  const predicted = missions.filter(m => progress[m.id]?.predicted).length;
  const huntXp = missions.reduce((total, mission) => {
    const entry = progress['bug-' + mission.week];
    return total + (entry?.solved ? 30 : 0) + (entry?.predicted ? 10 : 0);
  }, 0);
  const capstoneXp = missions.reduce((sum,{week})=>{
    const r=progress['casebook-'+week];
    return sum + (week>=8 && progress['base-'+week]?.solved?40:0) + (r?.decoded?15:0) + (r?.guided?5:0) + (r?.practised?10:0);
  },0);
  const labXp=Object.keys(progress).filter(key=>/^(sortie|teaching|drill|circuit|soccer|fauna|odyssey|crossing|peer|assignment|ai|sim|time|job[0-4]|academy)-/.test(key)&&progress[key]?.solved).length*20;
  const medals=missions.reduce((sum,m)=>sum+5*Math.min(4,progress['cup-'+m.week]?.best||0),0);
  const puzzleXp = missions.filter(m => progress[m.id]?.scrambled).length * 20;
  const fieldXp = missions.filter(m => progress[m.id]?.expedition).length * 40;
  const colonyXp = Object.keys(progress).filter(k => /^(mars|lab|project)-/.test(k) && progress[k]?.solved).length * 25
    + missions.filter(m=>progress['log-'+m.week]?.decoded).length*15;
  return {
    solved, predicted, xp: 50 * solved + 10 * predicted + huntXp + puzzleXp + fieldXp + colonyXp + capstoneXp + labXp + medals,
    rank: ranks[Number(solved >= 3) + Number(solved >= 8) + Number(solved === missions.length)],
  };
};

export function completion(progress) {
  return [
    ['First tracks', 'Complete a mission', score(progress).solved > 0],
    ['Signal scout', 'Solve five predictions', score(progress).predicted >= 5],
    ['Mechanic', 'Complete weeks 1–7', missions.slice(0, 7).every(m => progress[m.id]?.solved)],
    ['Data explorer', 'Complete weeks 8–11', missions.slice(7, 11).every(m => progress[m.id]?.solved)],
    ['Fleet captain', 'Complete weeks 12–14', missions.slice(11).every(m => progress[m.id]?.solved)],
  ];
}

export function routeLesson(text) {
  const [header, ...rows] = text.trim().split(/\r?\n/);
  const delimiter = header.includes('\t') ? '\t' : ',';
  const fields = header.split(delimiter).map(v => v.trim().toLowerCase());
  const indices = ['x', 'y'].map(v => fields.indexOf(v));
  if (indices.includes(-1) || rows.length < 2 || rows.length > 1000) {
    throw new Error('Use a CSV or TSV with x and y columns and 2–1000 waypoints.');
  }
  const points = rows.map((row, i) => {
    const columns = row.split(delimiter);
    return indices.map(index => {
      const value = columns[index]?.trim();
      if (!value || !Number.isFinite(Number(value)) || Math.abs(Number(value)) > 1e9) {
        throw new Error('Check the x and y coordinates in row ' + (i + 2) + '.');
      }
      return Number(value);
    });
  });
  const total = points.slice(1).reduce((sum, [x, y], i) => sum + Math.hypot(x - points[i][0], y - points[i][1]), 0);
  const solution = `from math import dist

def travel(points):
    total = 0
    for i in range(1, len(points)):
        total += dist(points[i - 1], points[i])
    return total

length = travel(points)
print(round(length, 2))`;
  return {
    id: 'route', title: 'Scan the slide', site: 'Microscope station', topic: 'Bonus lab',
    goal: 'Compute the path through ' + points.length + ' spots in order. Use the sum of straight-line distances.',
    idea: 'The microscope stage moves between (x, y) pairs. The list points comes from your table.',
    setup: 'points = ' + JSON.stringify(points), starter: solution, solution,
    checks: [['Follow the supplied route', 'abs(length - ' + total + ') < 1e-6 + 1e-9 * ' + total], ['A 3–4–5 step has length 5', 'travel([(0,0),(3,4)]) == 5']],
    predict: ['How many moves connect five spots?', ['3', '4', '5'], 1, 'The first point is the starting position.'],
    hints: ['Print points[:3] to see the first three positions.', 'Compare each point with the one at i - 1, starting at i = 1.'],
    why: 'dist measures the straight segment between two points. Summing segments gives travel in the original coordinate units.',
    pair: 'Can you reorder the points to shorten the route without losing any spots?',
    paper: ['Find the path length for (0, 0), (0, 3), (4, 3).', '3 + 4 = 7 units. The direct distance of 5 skips the middle point.'],
  };
}

export function notebook(mission, code) {
  const markdown = source => ({ cell_type: mission.custom ? 'raw' : 'markdown', metadata: {}, source });
  const cell = source => ({ cell_type: 'code', metadata: {}, source, execution_count: null, outputs: [] });
  const cells = [
    markdown('# ENGG1001 · ' + mission.title + '\n\n' + mission.goal + '\n\n' + mission.idea),
    ...(mission.setup ? [cell(mission.setup)] : []),
    cell(code),
    markdown('### Check your work\nRun the next cell after your answer.'),
    cell(mission.checks.map(([label, expr]) => 'assert (' + expr + '), ' + JSON.stringify(label)).join('\n') + '\nprint("All checks passed!")'),
    markdown('### Discuss with a partner\n' + mission.pair + '\n\n### On paper\n' + mission.paper[0]),
  ];
  return JSON.stringify({
    nbformat: 4, nbformat_minor: 4,
    metadata: { kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' } },
    cells,
  }, null, 2);
}

export function explainError(error) {
  if (error.includes('IndentationError')) return 'Indent the lines inside a loop, condition or function by four spaces.';
  if (error.includes('SyntaxError')) return 'Check brackets, quotes and the colon after a function, loop or condition.';
  if (error.includes('NameError')) return 'Check spelling and capital letters. Define the name before you use it.';
  if (error.includes('TypeError')) return 'Print type(value) for each input. Check for text, numbers or a missing return.';
  if (error.includes('IndexError')) return 'Positions start at zero. The last index is len(items) - 1.';
  if (error.includes('ZeroDivisionError')) return 'Check for a zero denominator before dividing.';
  if (error.includes('ModuleNotFoundError')) return 'This lab includes standard Python, NumPy and Matplotlib. Check the import name.';
  return 'Read the last line, then try the smallest input that reproduces the error.';
}
