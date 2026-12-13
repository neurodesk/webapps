import { createFileField, renderSidebarSection } from '@neurodesk/webapp-components/ui';
import { sendHandoff } from '@neurodesk/webapp-components/handoff';
import { downloadFile } from '@neurodesk/webapp-components/file-io';

function action(label, handle) {
  const button = document.createElement('button');
  button.className = 'nd-btn nd-btn-secondary';
  button.type = 'button';
  button.textContent = label;
  button.onclick = handle;
  return button;
}

export function installSettings({ app, version, read, validate, current, restore, progress }) {
  const save = action('Save settings', () => {
    try {
      const parameters = read();
      validate(parameters);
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
      validate(settings.parameters);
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

export function installOutputActions({ app, title, getResult, exportChart, progress }) {
  const output = document.getElementById('resultList');
  const figures = document.createElement('div');
  figures.className = 'nd-row';
  for (const extension of ['svg', 'pdf', 'png']) {
    figures.append(action(extension.toUpperCase(), () => exportChart(extension)));
  }
  const information = document.querySelector('script[data-neurodesk-app-information]');
  const targets = JSON.parse(information?.textContent ?? '{}').tableTargets ?? [];
  const menu = document.createElement('select');
  menu.id = 'openTableIn';
  menu.setAttribute('aria-label', 'Open CSV in another app');
  menu.add(new Option('Open CSV in another app…', ''));
  for (const item of targets.sort((a, b) => a.title.localeCompare(b.title))) {
    menu.add(new Option(item.title, item.path));
  }
  let pending;
  menu.onchange = async () => {
    const target = menu.value;
    const result = getResult();
    if (!result || !target) return;
    pending = new AbortController();
    menu.disabled = true;
    try {
      const file = result.transferCsv
        ? new File([result.transferCsv], result.table.name, { type: result.table.type })
        : result.table;
      await sendHandoff({ target, files: [file], source: { app, title }, signal: pending.signal });
    } catch (error) {
      if (getResult() === result) progress.setError(error.message.replaceAll('the image', 'the table'));
    } finally {
      if (getResult() === result) {
        menu.disabled = false;
        menu.value = '';
      }
    }
  };
  output.after(figures, menu);
  menu.hidden = figures.hidden = true;
  return {
    canTransfer: targets.length > 0,
    reset() {
      pending?.abort();
      menu.hidden = figures.hidden = true;
      menu.disabled = false;
      menu.value = '';
    },
    show(result) {
      figures.hidden = !result.plot;
      menu.hidden = !targets.length || !result.count;
    },
  };
}
