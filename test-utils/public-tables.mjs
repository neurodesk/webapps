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
  'pca-explorer': [344, '-1.95451'],
  'k-means': [344, '1,Adelie,Torgersen,39.1'],
};
