import { action, note, group, codeBlock, disclose } from './study-tools.js';
import { downloadFile } from '@neurodesk/webapp-components/file-io';
import { isRace, inputs, controller, simKind } from './simulator.js';

// A blank worksheet from public inputs, usable before or during a disconnect.
export function worksheet(e) {
  if (!simKind(e?.kind)) return '';
  const race = isRace(e);
  const rows = e.prompt.demand.map((_, i) => inputs(e, i).join('   ') + '     →     __________________');
  return [
    'ENGG1001 · Week ' + e.week + ' · ' + e.prompt.title,
    'Ungraded paper exercise. Work independently, then compare two policies in pairs.',
    e.prompt.code,
    ...(race
      ? [
          'Start with 76 energy. The pace rover starts 0.5 m ahead.',
          'Limit = 5 minus positive rise, absolute bend and 1 for dust or rain.',
          'The pace rover travels 0.5 m less than this limit. Passing requires attack.',
          'Pay speed + positive rise + attack. No movement on insufficient charge or overspeed.',
          'Pit instead of moving to recharge fully. Weather 0 clear, 1 dust, 2 rain.',
          'Record speed (0–5), attack and pit (0 or 1), energy left and total distance.',
          'Turn  Rise  Bend  Weather',
        ]
      : [
          'Start with 2 stored. Solar and twice the generator setting add energy.',
          'Spend one per pump, train and rescue in that order. Store up to 6 left over.',
          'Low water limits trains to one. Missed trips limit teams to one. Rescue serves the oldest calls first.',
          'Record generator (0–5), pumps, trains, teams (0–3), energy left and outstanding calls.',
          'Hour  Solar  Water  Trips  Calls',
        ]),
    ...rows,
    '',
    'Starting controller',
    controller(e),
    '',
    'Change one decision. Where does the first result change? Explain the consequence two steps later.',
    'Keep this page until reconnection. Check your receipt before sending any decisions.',
  ].join('\n');
}
export function sheetPanel(e, id = 'saveFieldSheet') {
  const text = worksheet(e);
  return disclose(
    'Use this forecast on paper',
    note('Contains the public conditions and starter. Your private code stays on this device.'),
    group(
      action(id, 'Save blank worksheet', () =>
        downloadFile(
          new File([text], 'ENGG1001-W' + e.week + '-' + e.kind + '-' + (e.stage + 1) + '.txt', {
            type: 'text/plain;charset=utf-8',
          }),
        ),
      ),
    ),
    codeBlock(text),
  );
}
