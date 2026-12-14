// On-device multinomial Naive Bayes. Each row supplies training phrases and a
// specific hint ladder. Unknown vocabulary produces no confident prediction.
export const topics = [
  [
    'Indentation',
    'indent indentation indentationerror whitespace tabs spaces block colon nested syntax syntaxerror bracket quotes parentheses',
    'Which line opens a block? Mark the lines that belong inside it.',
    'Match each colon with an indented body. Align statements that should repeat together.',
  ],
  [
    'Names and scope',
    'nameerror unboundlocalerror undefined variable name bound spelled spelling global local scope parameter parameters argument arguments shadowing',
    'Point to the first assignment to the name. Is it reached before you use it?',
    'Open Visualise. Check the local names inside the function separately from the cell variables.',
  ],
  [
    'Types and input',
    'typeerror valueerror integer int str string concatenate input float cast convert conversion text number types incompatible add subtract multiply numeric',
    'Which value comes from input()? Predict its type before doing any arithmetic.',
    'Print type on both operands. Choose the conversion that matches the units, including any fractional part.',
  ],
  [
    'Indexing and slices',
    'indexerror keyerror index indexing bounds range length last first slice offset key dictionary list position negative',
    'Number each item starting at zero. What is the final legal position?',
    'For a sequence of length n, compare your index with n − 1. For a dictionary, inspect the actual keys.',
  ],
  [
    'Loops and stops',
    'while loop loops infinite forever repeat repeating stuck hang hangs timeout time limit iterate iteration increment stop condition off by one',
    'Write down the state before the first two passes. Which value moves towards the stopping condition?',
    'Try a tiny input. Check whether every path through the body updates the loop state.',
  ],
  [
    'Arithmetic',
    'zerodivisionerror zero denominator divide division precision percent percentage rounding units arithmetic formula difference average mean',
    'Check the units and compute one tiny example by hand.',
    'Identify the denominator and test an empty or zero input separately. Compare rounded values only at the end.',
  ],
  [
    'References and mutation',
    'alias aliases reference references mutate mutating changes change copy append object instance attributeerror class self method shared modify mutable both lists change list other change',
    'Do both names point to the same object? Follow the arrows in Visualise.',
    'Compare a new list or instance with a second assignment to an existing object. Which change should be shared?',
  ],
  [
    'Arrays and plots',
    'numpy np ndarray axis axes plot matplotlib graph array arrays mask shape shapes dimension broadcast broadcasting vector boolean chart operands broadcast shapes',
    'Write the shape beside each intermediate value. Which dimension should disappear?',
    'Reduce the example to a two-by-three array. Label each axis and check the length of each plotted series.',
  ],
  [
    'Functions and results',
    'def function return returns none print output result missing prints calling call callable pass failed check test',
    'What value does the caller receive? A printed message and a returned value serve different purposes.',
    'Store the result of one call in a name, then inspect the name in Visualise. Trace all branches to a return.',
  ],
];
const tokens = (text) =>
  String(text)
    .toLowerCase()
    .match(/[a-z]+/g) || [];
const lexicon = new Set();
const training = topics.map(([title, text]) => {
  const words = tokens(title + ' ' + text);
  const counts = new Map();
  for (const w of words) {
    lexicon.add(w);
    counts.set(w, (counts.get(w) || 0) + 1);
  }
  return { counts, total: words.length };
});
export function infer(text) {
  const words = [...new Set(tokens(text).filter((w) => lexicon.has(w)))];
  if (!words.length) return -1;
  const ranked = training
    .map(({ counts, total }, i) => ({
      i,
      score: words.reduce((n, w) => n + Math.log(((counts.get(w) || 0) + 0.1) / (total + lexicon.size * 0.1)), 0),
    }))
    .sort((a, b) => b.score - a.score);
  return ranked[0].score - ranked[1].score < 0.25 ? -1 : ranked[0].i;
}
export const errorKinds = [
  'Indentation or syntax',
  'Name or scope',
  'Data type',
  'Index or key',
  'Loop limit',
  'Arithmetic',
  'Object or attribute',
  'Arrays',
  'Check not met',
];
export function classify(error = '') {
  const name = error.split(':')[0];
  if (/Time limit/.test(name)) return 4;
  if (/shape|broadcast|axis/.test(error)) return 7;
  return (
    {
      SyntaxError: 0,
      IndentationError: 0,
      TabError: 0,
      NameError: 1,
      UnboundLocalError: 1,
      TypeError: 2,
      ValueError: 2,
      KeyError: 3,
      IndexError: 3,
      ZeroDivisionError: 5,
      OverflowError: 5,
      AttributeError: 6,
    }[name] ?? 8
  );
}
