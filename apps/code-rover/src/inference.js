// The order is shared with saved error categories and live class reports.
// Each Python error has a title, a short report label and two written clues.
export const topics = [
  [
    'Indentation',
    'Indentation or syntax',
    'Which line opens a block? Mark the lines that belong inside it.',
    'Match each colon with an indented body. Align statements that should repeat together.',
  ],
  [
    'Names and scope',
    'Name or scope',
    'Point to the first assignment to the name. Is it reached before you use it?',
    'Open Visualise. Check the local names inside the function separately from the cell variables.',
  ],
  [
    'Types and input',
    'Data type',
    'Which value comes from input()? Predict its type before doing any arithmetic.',
    'Print type on both operands. Choose the conversion that matches the units, including any fractional part.',
  ],
  [
    'Indexing and slices',
    'Index or key',
    'Number each item starting at zero. What is the final legal position?',
    'For a sequence of length n, compare your index with n − 1. For a dictionary, inspect the actual keys.',
  ],
  [
    'Loops and stops',
    'Loop limit',
    'Write down the state before the first two passes. Which value moves towards the stopping condition?',
    'Try a tiny input. Check whether every path through the body updates the loop state.',
  ],
  [
    'Arithmetic',
    'Arithmetic',
    'Check the units and compute one tiny example by hand.',
    'Identify the denominator and test an empty or zero input separately. Compare rounded values only at the end.',
  ],
  [
    'References and mutation',
    'Object or attribute',
    'Do both names point to the same object? Follow the arrows in Visualise.',
    'Compare a new list or instance with a second assignment to an existing object. Which change should be shared?',
  ],
  [
    'Arrays and plots',
    'Arrays',
    'Write the shape beside each intermediate value. Which dimension should disappear?',
    'Reduce the example to a two-by-three array. Label each axis and check the length of each plotted series.',
  ],
  [
    'Functions and results',
    'Check not met',
    'What value does the caller receive? A printed message and a returned value serve different purposes.',
    'Store the result of one call in a name, then inspect the name in Visualise. Trace all branches to a return.',
  ],
];
export const errorKinds = topics.map(([, label]) => label);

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
