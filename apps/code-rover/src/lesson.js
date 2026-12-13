// Shared between the authoring form, classroom and Worker. Room content is
// data, never arbitrary Python. The only variable in a starter is numeric x.
// Generate the function and its test expressions here from validated inputs.
export const sample = {
  title: 'Recharge the rover',
  question: 'Three panels each collect 4 units. The motor uses 2 units. How many remain?',
  choices: ['10', '14', '6'], correct: 0,
  reason: 'Multiply panels by energy per panel before subtracting the motor cost.',
  goal: 'Write solve(x) to return the energy left after x panels each supply 4 units and the motor uses 2.',
  starter: 'x + 4 - 2', hint: 'How many groups of 4 are there?',
  cases: [[1, 2], [3, 10], [7, 26]],
  finish: 'How many units remain with 9 panels?', answer: 34,
};

function invalid(message) {
  throw new Error(message);
}

function field(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || [...value].some(c => c.charCodeAt(0) < 32)) {
    invalid(label + ' needs 1–' + max + ' characters on one line.');
  }
  return value.trim();
}

export function formula(value) {
  const source = field(value, 'Formula', 96);
  const tokens = source.match(/(?:0|[1-9]\d*)(?:\.\d+)?|\/\/|[^ ]/g);
  let operand = true, depth = 0;
  const fail = () => invalid('Use x, decimal numbers, parentheses and + - * / // % only. Example · 4 * x - 2');
  for (const t of tokens) {
    if (operand) {
      if (t === '(') depth++;
      else if (t === 'x' || /^\d/.test(t)) operand = false;
      else if (t !== '-' && t !== '+') fail();
    } else if (t === ')' && depth > 0) depth--;
    else if (['+', '-', '*', '/', '//', '%'].includes(t)) operand = true;
    else fail();
  }
  if (depth || operand) fail();
  return source;
}

function assignment(raw) {
  if (!Array.isArray(raw.cases) || raw.cases.length !== 3 ||
      !raw.cases.every(row => Array.isArray(row) && row.length === 2 && row.every(n => Number.isFinite(n) && Math.abs(n) <= 1e6)) ||
      new Set(raw.cases.map(row => row[0])).size !== 3) invalid('Enter three different inputs and numeric results between −1,000,000 and 1,000,000.');
  return {
    title: field(raw.title, 'Title', 60), goal: field(raw.goal, 'Task', 300),
    hint: field(raw.hint, 'Hint', 180), starter: formula(raw.starter),
    cases: raw.cases.map(([input, result]) => [input, result]),
  };
}

export function validateLesson(raw) {
  if (!raw || !Array.isArray(raw.choices) || raw.choices.length !== 3 || ![0, 1, 2].includes(raw.correct)) {
    invalid('Provide three poll choices and select the correct one.');
  }
  const choices = raw.choices.map(s => field(s, 'Poll option', 96));
  if (new Set(choices).size !== 3) invalid('Use three different choices.');
  if (!Number.isInteger(raw.answer) || raw.answer < 0 || raw.answer > 9999) invalid('The finish answer must be an integer from 0 to 9999.');
  return {
    ...assignment(raw), question: field(raw.question, 'Question', 220), choices,
    correct: raw.correct, reason: field(raw.reason, 'Explanation', 220),
    finish: field(raw.finish, 'Finish question', 160), answer: raw.answer,
  };
}

export function brief(lesson) {
  return assignment(lesson);
}

export function customMission(raw, poll = raw) {
  const data = assignment(raw);
  const { title, goal, hint, cases, starter } = data;
  const code = 'def solve(x):\n    return ' + starter + '\n\nprint(solve(' + cases[0][0] + '))';
  return {
    id: 'class-task', custom: true, title, goal, site: 'Lecturer mission', topic: 'Function practice',
    idea: hint, why: 'Your function passed the three lecturer examples.', starter: code,
    checks: cases.map(([x, y]) => ['solve(' + x + ') → ' + y, 'abs(solve(' + x + ') - (' + y + ')) <= 1e-8']),
    hints: [hint], pair: 'Try a fourth input. Compare your result with your partner’s prediction.',
    predict: [poll.question, poll.choices, poll.correct ?? poll.answer, poll.reason],
    paper: [goal, hint],
  };
}
