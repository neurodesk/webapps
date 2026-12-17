// Historical numerical references are separate from the public cases. A
// selector receives a fixture only in the Playwright page that requests it.
import { readFileSync } from 'node:fs';

export function regressionFixtures(id) {
  return JSON.parse(readFileSync(new URL('../test/example-fixtures/' + id + '.json', import.meta.url), 'utf8'));
}

// Portable checks run in Node and can reference either manifest by case ID.
// Keep this lookup out of the browser picker and the offline inventory.
// Callers keep the literal manifest URL so portable CI can isolate its inputs.
export function validationExample(app, published, id) {
  const match = example => example.id === id;
  const example = published.find(match) ?? regressionFixtures(app).find(match);
  if (!example) throw new Error(`Missing validation example ${app}/${id}`);
  return example;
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
