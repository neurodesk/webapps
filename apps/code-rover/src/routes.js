import { createExampleSelector } from '@neurodesk/webapp-components/ui';
import { registerAppAutomation } from '@neurodesk/webapp-components/automation';
import examples from '../examples.json';
import { APP } from './config.js';
import { routeLesson, notebook } from './flight.js';

export function exportFile(mission, code) {
  return new File([notebook(mission, code)], 'code-rover-' + mission.id + '.ipynb', {
    type: 'application/x-ipynb+json',
  });
}

async function readRoute(files) {
  if (files.length !== 1 || files[0].size > 512000) throw new Error('Choose one waypoint table under 500 kB.');
  return routeLesson(await files[0].text());
}

export function bindRoutes(input, mount, onStatus, show) {
  let sequence = 0;
  const control = createExampleSelector({
    examples, onStatus,
    onLoad: async (_example, { fetchFiles, assertCurrent }) => {
      const id = ++sequence;
      const files = await fetchFiles();
      assertCurrent();
      const lesson = await readRoute(files);
      assertCurrent();
      if (id === sequence) show(lesson, files[0].name);
    },
  });
  mount.append(control);
  input.addEventListener('change', async () => {
    const files = [...input.files];
    input.value = '';
    control.cancel();
    const id = ++sequence;
    if (!files.length) return;
    try {
      const lesson = await readRoute(files);
      if (id === sequence) show(lesson, files[0].name);
    } catch (error) {
      if (id === sequence) onStatus(error.message, true);
    }
  });
  // A batch request can prepare a notebook from numbers, never execute code.
  registerAppAutomation({
    app: APP.id,
    operations: {
      notebook: async ({ inputs, signal }) => {
        const mission = await readRoute(inputs.dataset);
        signal.throwIfAborted();
        return {
          artifacts: [{ role: 'notebook', file: exportFile(mission, mission.starter) }],
          provenance: { method: 'waypoint-notebook', executed: false },
        };
      },
    },
  });
  return {
    cancel() {
      sequence++;
      control.cancel();
    },
    disable: value => control.setDisabled(value),
    destroy: () => control.destroy(),
  };
}
