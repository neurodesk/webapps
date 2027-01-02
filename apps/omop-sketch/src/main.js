import '@neurodesk/webapp-components/styles/imaging-workspace.css';
import { mountOmopWorkspace } from '@neurodesk/omop-core/workspace';
import workerUrl from './worker.js?worker&url';
import contract from '../automation.json';
import examples from '../examples.json';
import pkg from '../package.json';

mountOmopWorkspace({
  contract,
  examples,
  workerUrl,
  version: pkg.version,
  tableLabel: 'OmopSketch clinical domain readiness profile',
  extraArtifacts: ({ result, stem }) => ({
    readinessPacket: {
      description: 'DARWIN EU OmopSketch network-readiness packet (JSON)',
      file: new File([result.readinessJson], `${stem}_omop_sketch_readiness.json`, { type: 'application/json' }),
      handoffFile: null,
      viewable: false,
    },
  }),
});
