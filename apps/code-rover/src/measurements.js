// Short extracts from the named R datasets. The offline exercises use recorded
// observations, never a live request, imputed reading or generated patient.
export const series = [
  [
    'Biomedical',
    'lh',
    'First 12 hormone signal readings · 10 minutes apart',
    [2.4, 2.4, 2.4, 2.2, 2.1, 1.5, 2.3, 2.3, 2.5, 2, 1.9, 1.7],
    'Smooth the signal using each pair of neighbours. Return 11 means.',
    '[(a+b)/2 for a,b in zip(values, values[1:])]',
    (v) => v.slice(1).map((x, i) => (x + v[i]) / 2),
    'Compare the change around sample six before and after smoothing.',
  ],
  [
    'Civil',
    'Nile',
    'Annual flow at Aswan · 1871–1882 · units of 100 million m³',
    [1120, 1160, 963, 1210, 1160, 1160, 813, 1230, 1370, 1140, 995, 935],
    'Find the annual change in flow. Subtract each previous value from the next one.',
    '[b-a for a,b in zip(values,values[1:])]',
    (v) => v.slice(1).map((x, i) => x - v[i]),
    'Which year shows the strongest rebound?',
  ],
  [
    'Mechanical',
    'cars',
    'Stopping distance in feet · first 12 observations · 1920s',
    [2, 10, 4, 22, 16, 10, 18, 26, 34, 17, 28, 14],
    'Convert distances to metres using 0.3048 metres per foot. Keep every observation.',
    '[feet * 0.3048 for feet in values]',
    (v) => v.map((x) => x * 0.3048),
    'What happens to the relative order after a change of units?',
  ],
  [
    'Electrical',
    'airquality',
    'New York · 1–12 May 1973 · solar radiation in Langleys',
    [190, 118, 149, 313, null, null, 299, 99, 19, 194, null, 256],
    'For a sensor display, cap each available reading at 200. Omit missing values.',
    '[min(x,200) for x in values if x is not None]',
    (v) => v.filter((x) => x != null).map((x) => Math.min(x, 200)),
    'Which readings can no longer be distinguished?',
  ],
  [
    'Environmental',
    'airquality',
    'New York · 1–12 May 1973 · ozone in ppb',
    [41, 36, 12, 18, null, 28, 23, 19, 8, null, 7, 16],
    'Return the day numbers for recorded values above 20. Start May at day 1. Skip missing readings without shifting the dates.',
    '[i for i,x in enumerate(values,1) if x is not None and x>20]',
    (v) => v.flatMap((x, i) => (x != null && x > 20 ? [i + 1] : [])),
    'How would deleting all missing readings first change the dates?',
  ],
].map(([name, source, title, values, prompt, expr, model, question]) => ({
  name,
  source,
  title,
  values,
  prompt,
  question,
  expected: model(values),
  starter:
    'values = ' +
    JSON.stringify(values).replaceAll('null', 'None') +
    '\nsamples = []\n# Return a list in samples\n',
  solution: 'samples = ' + expr,
}));
