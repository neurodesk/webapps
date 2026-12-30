import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  SHADOW_STYLESHEET,
  extractShadowStyles,
  shadowStyles,
} from '../scripts/freebrowse-workspace-styles.mjs';

test('the committed FreeBrowse styles match the shared stylesheets', async () => {
  const committed = (await readFile(SHADOW_STYLESHEET, 'utf8')).replaceAll('\r\n', '\n');
  assert.equal(
    committed,
    await shadowStyles(),
    'run pnpm --filter @neurodesk/runtime-support build:freebrowse-styles and commit the result',
  );
});

test('only rules that can match inside the shadow root survive, in source order', () => {
  const styles = extractShadowStyles([`
    @import url('./base.css');
    :root { --ink: black; }
    *, *::before { margin: 0; }
    html, body { height: 100%; }
    /* a comment with { braces } */
    .nd-btn, [hidden] { display: none; }
    :where(:root[data-shell]) :not(.nd-workspace):has(> .nd-controls) { display: grid; }
    .dicompare-table th { font-weight: 600; }
    nd-console { display: block; }
    :is(.nd-a, input):focus-visible { outline: 0; }
    @media (pointer: coarse) { .nd-btn { min-height: 44px; } }
    @container nd-freebrowse (max-width: 700px) { .nd-freebrowse .some-tailwind-name { gap: 4px; } }
    @keyframes unused { from { opacity: 0; } }
  `]);
  assert.equal(styles.replace(/^\/\*[\s\S]*?\*\/\n/, ''), [
    '*,',
    '*::before {',
    '  margin: 0;',
    '}',
    '[hidden] {',
    '  display: none;',
    '}',
    ':is(.nd-a, input):focus-visible {',
    '  outline: 0;',
    '}',
    '@container nd-freebrowse (max-width: 700px) {',
    '  .nd-freebrowse .some-tailwind-name {',
    '    gap: 4px;',
    '  }',
    '}',
    '',
  ].join('\n'));
});
