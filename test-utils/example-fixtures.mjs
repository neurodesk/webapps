// Historical numerical references are separate from the public cases. A
// selector receives a fixture only in the Playwright page that requests it.
import { readFileSync } from 'node:fs';

export function regressionFixtures(id) {
  return JSON.parse(readFileSync(new URL('../test/example-fixtures/' + id + '.json', import.meta.url), 'utf8'));
}

export async function addRegressionFixture(page, fixture) {
  const control = page.locator('nd-example-selector');
  await control.locator('select[data-neurodesk-example]').waitFor({ state: 'attached' });
  await control.evaluate((element, example) => {
    if (!element.examples.some(item => item.id === example.id)) {
      element.examples = [...element.examples, example];
    }
  }, fixture);
}
