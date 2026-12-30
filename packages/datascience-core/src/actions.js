import { createFileField, renderSidebarSection } from '@neurodesk/webapp-components/ui';
import { downloadFile } from '@neurodesk/webapp-components/file-io/download';

function action(label, handle) {
  const button = document.createElement('button');
  button.className = 'nd-btn nd-btn-secondary';
  button.type = 'button';
  button.textContent = label;
  button.onclick = handle;
  return button;
}

export function installSettings({ app, version, read, validate, current, restore, progress }) {
  const save = action('Save settings', async () => {
    try {
      const parameters = read();
      await validate(parameters);
      const text = JSON.stringify({ app, version, parameters }, null, 2);
      downloadFile(new File([text], app + '_settings.json', { type: 'application/json' }));
    } catch (error) {
      progress.setError(error.message);
    }
  });
  let generation = 0;
  const load = createFileField({
    id: 'settingsInput', text: 'Load settings or summary', kind: 'metadata', accept: '.json', multiple: false,
  }).onFiles(async files => {
    const source = current();
    const id = ++generation;
    try {
      const [file] = await files;
      if (!file) return;
      if (file.size > 4 * 1024 ** 2) throw new Error('Choose a settings file up to 4 MiB.');
      const settings = JSON.parse(await file.text());
      if (id !== generation || current() !== source) return;
      if (settings?.app !== app || !settings.parameters) throw new Error('Choose settings saved by this app.');
      if (Object.keys(read()).some(key => !Object.hasOwn(settings.parameters, key))) {
        throw new Error('Settings are incomplete. Check the app version.');
      }
      await validate(settings.parameters);
      if (id !== generation || current() !== source) return;
      restore(settings.parameters);
      progress.reset('Settings restored');
    } catch (error) {
      if (id === generation && current() === source) progress.setError(error.message);
    } finally {
      if (id === generation) load.input.value = '';
    }
  });
  const { root } = renderSidebarSection({
    id: 'settingsSection', title: 'Reuse settings', collapsed: true, content: [save, load],
  });
  document.getElementById('outputSection').after(root);
}

export function installOutputActions({ exportChart }) {
  const output = document.getElementById('resultList');
  const figures = document.createElement('div');
  figures.className = 'nd-row';
  for (const extension of ['svg', 'pdf', 'png']) {
    figures.append(action(extension.toUpperCase(), () => exportChart(extension)));
  }
  output.after(figures);
  figures.hidden = true;
  return {
    reset() {
      figures.hidden = true;
    },
    show(result) {
      figures.hidden = !result.plot;
    },
  };
}
