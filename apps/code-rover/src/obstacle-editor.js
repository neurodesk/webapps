import { sensors, limit } from './connected-games.js';
import { validGates } from './terrain-course.js';
import { action, disclose, field, node, note, group, box } from './study-tools.js';

export const surface = (i) => {
  const [s, l, d] = sensors(i);
  return ['Flat', 'Rise', 'Climb'][s] + (l ? ' · laden' : ' · empty') + (d ? ' · dust' : ' · clear');
};
function ribbon(values) {
  return group(
    ...values.map((id, i) =>
      box(
        node('strong', 'Gate ' + (i + 1) + ' · ' + surface(id)),
        note('Freight ' + limit(id, 1) + ' · endurance ' + limit(id, 2) + ' m/s'),
      ),
    ),
  );
}
export function courseEditor() {
  const gates = [0, 5, 10, 7],
    preview = node('div'),
    consent = node('input');
  consent.type = 'checkbox';
  consent.id = 'offerCourse';
  const label = node(
    'label',
    'Offer these four gates with my first run. The lecturer may share the design with everyone.',
  );
  label.htmlFor = consent.id;
  const draw = () => {
    preview.replaceChildren(validGates(gates) ? ribbon(gates) : note('Choose four different gates.'));
    consent.checked = false;
    consent.disabled = !validGates(gates);
  };
  const types = Array.from({ length: 12 }, (_, i) => [i, surface(i)]);
  draw();
  return {
    panel: disclose(
      'Design the obstacle course · optional',
      note(
        'Your gates set every fourth sector. Each lap also covers all twelve sensor combinations. The lecturer sees the first twelve distinct offers, without names. Recheck the offer after editing.',
      ),
      group(
        ...gates.map((v, i) =>
          field('gate' + i, 'Gate ' + (i + 1), types, v, (n) => {
            gates[i] = +n;
            draw();
          }),
        ),
      ),
      preview,
      group(consent, label),
    ),
    payload: () => (consent.checked && validGates(gates) ? { consent: true, gates: gates.slice() } : {}),
  };
}
export function selectCircuit(workspace) {
  let choice = -1;
  const message = note(
    'In Lecturer desk → Live, choose a student course before ending the first heat. The default course is ready.',
  );
  workspace.append(message);
  return {
    payload: () => (choice < 0 ? {} : { course: choice }),
    review: (offers) => {
      const preview = node('div');
      const update = () => {
        preview.replaceChildren(
          ...(choice < 0 ? [note('Standard rotating obstacles.')] : [ribbon(offers[choice])]),
        );
        message.textContent =
          choice < 0
            ? 'Standard course selected. Review offers in Lecturer desk → Live.'
            : 'Course ' + (choice + 1) + ' selected. Closing this heat approves it for both remaining heats.';
      };
      const choices = [[-1, 'Standard course'], ...offers.map((_, i) => [i, 'Course ' + (i + 1)])];
      update();
      return box(
        node('strong', 'Obstacle proposals · ' + offers.length + ' / 12'),
        field('reviewCircuit', 'Course to approve on close', choices, choice, (v) => {
          choice = +v;
          update();
        }),
        preview,
        action('useStandardCourse', 'Keep the standard course', () => {
          choice = -1;
          document.getElementById('reviewCircuit').value = '-1';
          update();
        }),
      );
    },
  };
}
