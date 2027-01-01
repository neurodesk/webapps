import { TestEnvironment } from 'jest-environment-node';
import { JSDOM } from 'jsdom';

// Load jsdom through Node, since Jest 29's VM cannot require ESM-only parse5.
export default class DomEnvironment extends TestEnvironment {
  async setup() {
    await super.setup();
    this.global.JSDOM = JSDOM;
  }
}
