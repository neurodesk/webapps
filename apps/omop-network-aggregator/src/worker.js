import { serveOmopAnalysis } from '@neurodesk/omop-core/worker';
import { runNetworkAggregator } from '@neurodesk/omop-core/network-aggregator';

serveOmopAnalysis({
  analyze: (bundle, params) => runNetworkAggregator(bundle, params),
});
