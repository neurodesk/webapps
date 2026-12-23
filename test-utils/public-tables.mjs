import assert from 'node:assert/strict';

// Regression checks on the original 344 Palmer LTER observations at default settings.
export const penguinResults = {
  'table-profile': [8, 'species,Text,0,3'],
  'table-cleaner': [344, 'Adelie,Torgersen,39.1,18.7,181,3750,male,2007'],
  'feature-scaling': [344, 'Adelie,Torgersen,-0.883204'],
  'group-summary': [2, 'male,168,0,45.85476'],
  histogram: [10, '32.1,34.85,9,'],
  'outlier-check': [344, 'Within,Adelie,Torgersen,39.1'],
  'correlation-matrix': [5, 'bill_length_mm,1,-0.23505'],
  'linear-regression': [344, '17.561136'],
  'pca-explorer': [344, '-1.84074'],
  'k-means': [344, '1,Adelie,Torgersen,39.1'],
};

function wisconsinClassifier(accuracy) {
  return ['wisconsin-diagnostic', 'prediction', 143, 'Accuracy', accuracy, (lines, summary) => {
    assert.equal(lines[0], 'record,observed,prediction');
    const train = summary.trainingRecords;
    assert.equal(train.length, 426);
    const test = [];
    let correct = 0;
    for (const line of lines.slice(1)) {
      assert.match(line, /^\d+,[01],[01]$/);
      const [record, observed, prediction] = line.split(',');
      test.push(Number(record));
      if (observed === prediction) correct++;
    }
    // Every record must occur exactly once across the two partitions.
    assert.deepEqual([...train, ...test].sort((a, b) => a - b), Array.from({ length: 569 }, (_, i) => i + 1));
    assert.ok(Math.abs(correct / test.length - accuracy) < 1e-9);
  }];
}

// Example id, CSV column, exported rows, summary statistic, reference value and optional CSV check.
export const studyResults = {
  'anomaly-detection': ['palmer-penguins', 'anomaly', 342, 'Flagged', 18],
  anova: ['palmer-penguins', 'df', 1, 'First F', 343.626275205],
  'bootstrap-explorer': ['adelie-mass', 'replicate', 1000, 'Lower', 3631.096854305],
  'chart-studio': ['bike-daily', 'value', 731, 'Displayed', 731],
  'contingency-tables': ['palmer-penguins', 'observed', 6, 'χ²', 0.0486071701],
  'data-wrangler': ['palmer-penguins', 'bill_ratio', 342, 'Filtered', 2],
  dbscan: ['palmer-penguins', 'cluster', 342, 'Noise', 1],
  'decision-trees': wisconsinClassifier(0.8531468531),
  'distribution-plots': ['palmer-penguins', 'median', 3, 'Observations', 342],
  'feature-selection': ['wisconsin-training', 'mutual_information', 3, 'Observations', 426],
  'forecast-studio': ['bike-forecast', 'forecast', 14, 'Next', 4.9054291295],
  'gradient-boosting': wisconsinClassifier(0.9090909091),
  'group-comparison': ['adelie-mass', 'p_value', 1, 'Statistic', -13.1262859235],
  'heatmap-studio': ['palmer-penguins', 'cluster', 342, 'Observations', 342],
  'hierarchical-clustering': ['palmer-penguins', 'cluster', 342, 'Observations', 342],
  'logistic-regression': ['wisconsin-diagnostic', 'probability', 569, 'Pseudo R²', 0.750758249],
  'meta-analysis': ['bcg-trials', 'weight', 14, 'Pooled', -0.7141172221, lines => {
    const [study, estimate] = lines.at(-1).split(',');
    assert.equal(study, 'Pooled');
    assert.ok(Math.abs(Number(estimate) + 0.7141172221) < 1e-5);
  }],
  'model-benchmark': ['wisconsin-diagnostic', 'mean_score', 4, 'Folds', 5],
  'multiple-regression': ['bike-weather-regression', 'leverage', 365, 'R²', 0.654973400],
  'nearest-neighbours': wisconsinClassifier(0.9230769231),
  'network-explorer': ['zachary-karate', 'degree', 34, 'Edges', 78, (lines, summary) => {
    assert.equal(summary.Components, 1);
    assert.equal(lines.slice(1).reduce((sum, row) => sum + Number(row.split(',')[1]), 0), 156);
  }],
  'pivot-tables': ['palmer-penguins', 'species', 3, 'Levels', 3],
  'random-forest': wisconsinClassifier(0.9020979021),
  'reliability-analysis': ['psg-ipa-stages', 'estimate', 1, 'Estimate', 0.7904681285, (lines, summary) => {
    assert.equal(summary['Rated items'], 898);
    assert.equal(lines[0], 'method,estimate,rated_items,ratings');
    assert.match(lines[1], /^Cohen kappa,0\.79046\d*,898,2$/);
  }],
  'roc-explorer': ['wisconsin-scores', 'threshold', 570, 'ROC AUC', 0.9791105121],
  'scatter-explorer': ['palmer-penguins', 'fitted', 342, 'Slope', 49.685566406],
  'signal-explorer': ['mhealth-walk', 'amplitude', 3072, 'Peak Hz', 1.8229166667, (lines, summary) => {
    assert.equal(summary['Nyquist Hz'], 25);
    assert.equal(Number(lines[2].split(',')[0]), 0.02);
  }],
  'support-vector-machines': wisconsinClassifier(0.9230769231),
  'survival-analysis': ['heart-failure-followup', 'survival', 148, 'Events', 96],
  'table-join': ['bike-weather', 'hum', 731, 'Unmatched left', 0],
  'table-stack': ['bike-years', 'source_file', 731, 'Columns', 17],
  'time-series': ['bike-daily', 'seasonal', 731, 'Lag 1', 0.8461804479],
  'tsne-explorer': ['palmer-penguins', 'tsne_1', 342, 'Embedded', 342],
  'umap-explorer': ['palmer-penguins', 'umap_1', 344, 'Embedded', 342],
};
