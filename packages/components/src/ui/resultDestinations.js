import { inputFormat } from '../core/resultFile.js';
import { appPath } from '../handoff/index.js';

export function destinations(doc, shell) {
  if (!shell?.appId || !shell.appTitle) return [];
  try {
    const info = doc.querySelector('script[data-neurodesk-app-information]');
    const targets = JSON.parse(info?.textContent || '{}').resultTargets;
    if (!Array.isArray(targets) || new URL(doc.baseURI).origin !== doc.location.origin) return [];
    const own = appPath(doc.baseURI);
    return targets.filter(app => typeof app?.path === 'string' && app.path !== own
      && /^[a-z][a-z0-9-]*$/.test(app.path) && typeof app.title === 'string' && Array.isArray(app.formats));
  } catch {
    return [];
  }
}

export function canOpenResult(doc, format) {
  const shell = doc.querySelector('script[data-neurodesk-app-shell]')?.dataset;
  return destinations(doc, shell).some(app => inputFormat(format, app.formats));
}
