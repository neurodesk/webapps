import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promiseRules, typedProjectFor } from './typed-projects.mjs';

// Exclude committed compiler output and third-party distributions by exact path.
// Scientific ports and imported app sources still receive the correctness rules.
export const exclusions = {
  'apps/qsmbly/niivue/index.js': 'Bundled third-party NiiVue distribution.',
  'apps/qsmbly/tagify/tagify.js': 'Third-party Tagify distribution.',
  'packages/runtime-support/src/niimath/niimath.js': 'Generated Emscripten glue.',
  'packages/runtime-support/src/nifti-js/index.js': 'Vendored third-party UMD distribution.',
  'packages/mri2vid/src/vendor/mp4-muxer.js': 'Third-party muxer distribution.',
  'apps/mri2vid/web/js/vendor/niivue.js': 'Third-party NiiVue distribution.',
  'packages/mri2vid/src/vendor/webm-muxer.js': 'Third-party muxer distribution.',
  'packages/easy-mp2rage/wasm/mp2rage_wasm.js': 'Generated wasm-bindgen glue, rebuilt by WASM parity CI.',
  'packages/nii2tvx/wasm/nii2tvx.mjs': 'Generated Emscripten glue, rebuilt by make.',
  'packages/ants-denoise/wasm/ants-denoise.mjs': 'Generated Emscripten glue, rebuilt by scripts/build.sh in that package.',
  'packages/laynii/wasm/laynii.mjs': 'Generated Emscripten glue, rebuilt by scripts/build.sh in that package.',
  'packages/n4/wasm/n4-bias.mjs': 'Generated Emscripten glue, rebuilt by scripts/build.sh in that package.',
  'packages/hmc-registration/wasm/hmc-registration.mjs': 'Generated Emscripten glue, rebuilt by scripts/build.sh in that package.',
  'packages/registration/wasm/syncro-registration.mjs': 'Generated Emscripten glue.',
  'packages/vesselboost/preprocessing/preprocessing.js': 'Generated wasm-bindgen glue.',
  'apps/brainchomp/public/brainchomp/brainchomp.js': 'Generated Emscripten glue from neuroneural/brainchomp-lib.',
  'apps/brainchomp/public/brainchomp/brainchomp-gl.js': 'Generated Emscripten glue from neuroneural/brainchomp-lib.',
  'apps/brainchomp/public/brainchomp/brainchomp-gpu.js': 'Generated Emscripten glue from neuroneural/brainchomp-lib.',
  'apps/brainchomp/vendor/brainchomp/index.js': 'Vendored third-party brainchomp-lib bundle, upstream-owned.',
  'packages/brainchomp/wasm/brainchomp.js': 'Generated Emscripten glue from neuroneural/brainchomp-lib.',
  'packages/niftyreg/wasm/niftyreg.mjs': 'Generated Emscripten glue, rebuilt by scripts/build.sh in that package.',
  'packages/hippunfold/ants2d/wasm/ants2d.mjs': 'Generated Emscripten glue, rebuilt by ants2d/scripts/build.sh in that package.',
  'packages/hippunfold/wasm/hippunfold_wasm.js': 'Generated wasm-bindgen glue, rebuilt by the hippunfold wasm build script.',
};

export function sourceInventory(cwd) {
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd, encoding: 'utf8' });
  return [...new Set(files.split('\0'))]
    .filter((file) => /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/.test(file))
    // Declarations have no executable behavior. Type checking owns them.
    .filter((file) => !/\.d\.[cm]?ts$/.test(file) && !Object.hasOwn(exclusions, file))
    .filter((file) => existsSync(join(cwd, file)))
    .sort();
}

export const focusedTestSelectors = [
  {
    selector: 'MemberExpression:matches([computed=false][property.name="only"], [computed=true][property.type="Literal"][property.value="only"]):matches([object.type="Identifier"][object.name=/^(test|it|describe|suite|context)$/], [object.type="MemberExpression"][object.computed=false][object.property.name=/^(describe|suite|parallel|serial|concurrent|sequential|shuffle)$/], [object.type="MemberExpression"][object.computed=true][object.property.type="Literal"][object.property.value=/^(describe|suite|parallel|serial|concurrent|sequential|shuffle)$/])',
    message: 'Focused tests (.only) must not be committed.',
  },
  {
    selector: 'CallExpression:matches([callee.type="Identifier"][callee.name=/^(test|it|describe|suite)$/], [callee.type="MemberExpression"][callee.computed=false][callee.property.name="test"], [callee.type="MemberExpression"][callee.computed=true][callee.property.type="Literal"][callee.property.value="test"]) > ObjectExpression > Property:matches([computed=false][key.name="only"], [key.type="Literal"][key.value="only"])[value.value=true]',
    message: 'Focused tests ({ only: true }) must not be committed.',
  },
];

// One attempt fails a browser suite whenever a CI runner briefly loses the example host.
export const exampleLoadSelector = {
  selector: 'CallExpression[callee.property.name="toHaveAttribute"]:not([callee.object.property.name="not"])[arguments.0.value="data-example-state"][arguments.1.value="ready"]',
  message: 'Load examples with selectExample from test-utils/load-example.mjs, which retries when the host cannot be reached.',
};

// The desktop checks load the example only to run the app on it, so any pick by hand is a single attempt.
const examplePicker = ':matches(Literal[value=/\\[data-neurodesk-example\\]/], CallExpression[callee.property.name="getByLabel"] > Literal[value="Input"], CallExpression[callee.property.name="getByRole"] Property[key.name="name"][value.value="Input"])';
export const examplePickSelector = {
  selector: `:matches(CallExpression[callee.property.name="selectOption"], VariableDeclarator > CallExpression.init) ${examplePicker}`,
  message: exampleLoadSelector.message,
};

export const jestFocusGlobals = ['fit', 'fdescribe'];
export const jestFocusGlobalObjects = ['globalThis', 'window', 'global'];

const qsmblyJestTest = /^apps\/qsmbly\/js\/.*\.test\.js$/;

function restrictedSyntaxSelectors(ruleEntry) {
  return (ruleEntry ?? []).slice(1).map((item) => typeof item === 'string' ? item : item?.selector);
}

export async function assertCoverage(eslint, files) {
  for (const file of files) {
    const config = await eslint.calculateConfigForFile(file);
    const required = ['no-unreachable', 'no-dupe-keys', 'no-constant-condition', 'eqeqeq', 'no-restricted-syntax'];
    if (!/\.[cm]?tsx?$/.test(file)) required.push('no-undef');
    const typed = typedProjectFor(file);
    if (typed) required.push(...promiseRules);
    if (!config || required.some((rule) => config.rules?.[rule]?.[0] !== 2)) {
      throw new Error(`No effective correctness rules for ${file}`);
    }
    if (config.rules.eqeqeq[1] !== 'smart') {
      throw new Error(`${file} must enforce eqeqeq in "smart" mode`);
    }
    const selectors = restrictedSyntaxSelectors(config.rules['no-restricted-syntax']);
    if (focusedTestSelectors.some(({ selector }) => !selectors.includes(selector))) {
      throw new Error(`${file} must retain all focused-test restrictions`);
    }
    if (qsmblyJestTest.test(file)) {
      const globalsRule = config.rules['no-restricted-globals'];
      const propsRule = config.rules['no-restricted-properties'];
      const importsRule = config.rules['no-restricted-imports'];
      const bannedGlobals = (globalsRule ?? []).slice(1).map((item) => typeof item === 'string' ? item : item?.name);
      const bannedProps = (propsRule ?? []).slice(1);
      const bannedPaths = (importsRule?.[1]?.paths ?? []);
      if (globalsRule?.[0] !== 2 || jestFocusGlobals.some((name) => !bannedGlobals.includes(name))) {
        throw new Error(`${file} must forbid Jest focused test globals`);
      }
      if (propsRule?.[0] !== 2 || jestFocusGlobals.some((property) => !bannedProps.some((entry) => entry?.object === 'globalThis' && entry?.property === property))) {
        throw new Error(`${file} must forbid Jest focused test global properties`);
      }
      if (importsRule?.[0] !== 2 || !bannedPaths.some((entry) => entry?.name === '@jest/globals' && jestFocusGlobals.every((name) => entry?.importNames?.includes(name)))) {
        throw new Error(`${file} must forbid Jest focused test imports`);
      }
    }
    if (typed && config.rules['@typescript-eslint/no-floating-promises'][1]?.ignoreVoid !== false) {
      throw new Error(`${file} must not accept \`void promise\` as handled`);
    }
    // Promise rules are only as good as the program that types them.
    const project = [config.languageOptions?.parserOptions?.project ?? []].flat();
    if (typed && (project.length !== 1 || project[0].replace(/^\.\//, '') !== typed.tsconfig)) {
      throw new Error(`${file} must be typed by ${typed.tsconfig}`);
    }
  }
}
