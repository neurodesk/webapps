// Lecture 0 is a stand-alone introduction. It never occupies a weekly plan slot.
// Only the current brief or three-choice question travels over the room protocol.
const draft = 'speed_m_s = 2\nminutes = 3\nprint(speed_m_s * minutes)';
const fixed = 'speed_m_s = 2\nminutes = 3\nseconds = minutes * 60\nprint(speed_m_s * seconds)';

export const welcomeTitle = 'Why learn to program when AI can write code?';
export const welcome = [
  {
    title: welcomeTitle, minutes: 3, journey: ['2 m/s', '1 min', '2 min', '3 min', '? m'],
    lead: 'An AI assistant writes a navigation program. You have to decide whether its answer is safe to use. Today you will learn to read the code, test it and catch a mistake that Python accepts.',
    task: 'Turn to a neighbour. What evidence would you want before sending the rover out?',
    solo: 'What evidence would you want before sending the rover out?',
    cue: 'Invite a guess from someone who has never coded. Write down units, a hand calculation and a test run if they come up. No AI account or coding experience is needed.',
  },
  {
    title: 'Where are we starting?', minutes: 3,
    poll: ['Which best describes your programming experience in any language?',
      'I have never written a program', 'I have edited examples or followed a tutorial', 'I have built a program from my own idea'],
    cue: 'Explain how to join using the QR code or Join class. Participation is optional. If many are new, say each line aloud. Invite experienced students to explain a decision without taking over.',
  },
  {
    title: 'How familiar is Python?', minutes: 3,
    poll: ['What have you done in Python so far?',
      'I have not tried Python yet', 'I have run or changed existing Python code', 'I have written and tested my own Python code'],
    cue: 'This question is specific to Python. A student can be experienced in another language and completely new to Python. If needed, demonstrate what a cell and the Run button do.',
  },
  {
    title: 'Define the job before asking for code', minutes: 3,
    lead: 'The rover travels at a constant 2 metres per second for 3 minutes. We want the distance travelled in metres.',
    lines: [['Inputs', 'Speed in m/s and time in minutes'], ['Output', 'Distance in metres']],
    task: 'Estimate the distance before reading any code. Keep your number as an independent check.',
    cue: 'Ask pairs to draw a timeline. Hold back the conversion and answer. Listen for estimates closer to hundreds of metres than single digits.',
  },
  {
    title: 'Read the suggested program', minutes: 4,
    lead: 'Here is an example of a plausible AI draft. Each name on the left stores a value. The star multiplies two values.',
    code: draft,
    task: 'Read it line by line. Is what Python will print the same as what the engineer asked for?',
    cue: 'Point to the two assignments. Explain that print displays the value inside the brackets. Give everyone quiet thinking time before the next vote.',
  },
  {
    title: 'Predict before running', minutes: 3,
    poll: ['What will Python do with this draft?', 'Print 6', 'Print 360', 'Report a Python error'],
    code: draft,
    cue: 'Separate the output prediction from the distance calculation. Close the poll, hear one explanation, then advance to the worked result. The majority does not decide the answer.',
  },
  {
    title: 'It runs. Is the distance right?', minutes: 5, journey: ['2 m/s', '60 s', '120 s', '180 s', '360 m'],
    lead: 'The draft prints 6. Python multiplies 2 by 3 exactly as written. A name like minutes does not convert a number into seconds.',
    lines: [['Time', '3 min × 60 s/min = 180 s'], ['Distance', '2 m/s × 180 s = 360 m']],
    task: 'The draft underestimates the distance by a factor of 60. Try a repair in Code Rover. Which line would you change?',
    practice: { label: 'Repair the draft', code: draft },
    cue: 'Ask a student to cancel the seconds on the board. Discuss why rerunning the same code, or asking the same assistant if it is right, is weaker than a check with units.',
  },
  {
    title: 'Make the units agree', minutes: 4,
    lead: 'Convert time once. The corrected program prints 360 and agrees with the hand calculation.',
    code: fixed,
    practice: { label: 'Test the repair', code: fixed },
    task: 'In pairs, change only minutes. Predict the distance for zero minutes and for half a minute.',
    solo: 'Predict the distance for zero minutes and half a minute. Try setting minutes to 0, then 0.5.',
    cue: 'Give pairs a minute to try the two inputs in the classroom cell. Ask one partner to trace the values and the other to run the code. Anyone can follow by calculating the seconds mentally.',
  },
  {
    title: 'What can you already debug?', minutes: 3,
    poll: ['When a program gives a surprising result, what can you do independently today?',
      'I need help getting started', 'I can trace the values one line at a time', 'I can design tests to locate the problem'],
    cue: 'If many need help, model a trace table in the next step. If most can test, ask for a test that would pass even with the bug. Do not ask anyone to identify their vote.',
  },
  {
    title: 'Choose a test that can catch the bug', minutes: 4,
    lead: 'A good test can tell two possible programs apart. Keep the speed at 2 m/s.',
    lines: [['0 minutes', 'Both versions give 0 m. This test alone misses the bug.'],
      ['0.5 minutes', 'The draft gives 1.0. The repair gives 60.0 m, just as 30 seconds of driving should.']],
    task: 'Design one more test. Tell your partner what it should give before either of you runs it.',
    solo: 'The first line of output is the draft, the second is the repair. Try a different time. Can you predict both numbers?',
    practice: { label: 'Compare the draft and repair', code: 'speed_m_s = 2\nminutes = 0.5\nseconds = minutes * 60\nprint(speed_m_s * minutes)\nprint(speed_m_s * seconds)' },
    cue: 'For one minute the expected distance is 120 m. A further check is that doubling speed doubles distance. That relationship alone also holds in the buggy program.',
  },
  {
    title: 'How to work with an AI assistant', minutes: 4,
    lead: 'Knowing how to program lets you question an AI answer, adapt it when the problem changes and defend the result. You are responsible for what you use.',
    lines: [['Ask', '“Suggest two inputs that would expose a minutes-to-seconds error. Explain why.”'],
      ['Verify', 'Calculate expected values yourself. Run the code, inspect the difference and explain the fix.']],
    task: 'If you cannot explain a line, change an input and trace it. Follow each task’s AI rules and keep private data out of prompts.',
    cue: 'Have pairs improve the prompt by adding a unit or a constraint. Distinguish checking an answer from copying an explanation. No live AI tool is required.',
  },
  {
    title: 'How ENGG1001 builds that skill', minutes: 4,
    lead: 'Each week you predict an outcome, watch a worked example, practise in Python and explain how you know it works.',
    lines: [['Weeks 1–4', 'Calculate with units, name values, write functions and make decisions.'],
      ['Weeks 5–9', 'Process lists and files, test code, then use NumPy and plots to inspect measurements.'],
      ['Weeks 10–14', 'Compare models with data, build objects, simulate uncertainty and defend a result.']],
    cue: 'Connect the unit mistake to sensor files and plots. Ask how a graph could look smooth even if every value is wrong by the same factor.',
  },
  {
    title: 'Find your way around Code Rover', minutes: 4,
    lead: 'Use the room code in Join class to follow the lecturer and answer live questions. Return to class brings you back after exploring.',
    lines: [['Learn', 'Choose a week. Predict, edit a Python cell and run it. Show hint gives a clue.'],
      ['Revise', 'Revisit mistakes, practise a fresh question or try a timed paper.'],
      ['More', 'Open Games library for extra challenges or Tools to save a backup.']],
    task: 'To try this example again, go to Learn → Week 1 → Lesson materials → Lecture 0. You can practise here without joining a room.',
    cue: 'Show Learn on a student device. Point out the week selector and the practice in Lesson materials. Keep the lecturer desk private.',
  },
  {
    title: 'Your first mission', minutes: 3, journey: ['4 m/s', '1 s', '2 s', '3 s', '? m'],
    code: 'distance = 4 + 3\nprint(distance)',
    lead: 'Open Learn → Week 1 → Reach the beacon. This time the rover drives at 4 m/s for 3 seconds. The starter uses addition.',
    task: 'Predict what the starter prints. Which operator should change? Run your repair, then check what happens at zero seconds.',
    cue: 'The starter prints 7. Multiplying gives 12 m and a zero-duration trip gives 0 m. Invite one question. Ask why a test at zero seconds also catches this new mistake.',
  },
];

export const welcomePages = welcome.map(s => s.poll || [s.title, s.lead, s.code, s.task].filter(Boolean).join('\n'));
export function welcomePlan() {
  return { week: 0, steps: welcome.map(s => s.poll ? 'opinion' : 'brief'), pages: structuredClone(welcomePages), discipline: 0, when: '' };
}
export function isWelcome(segment) {
  return segment?.week === 0 && ['brief', 'opinion', 'showTotals'].includes(segment.part);
}
export function welcomeIndex(segment) {
  if (!isWelcome(segment)) return -1;
  const { part, page } = segment;
  return welcomePages.findIndex(p => part === 'brief' ? typeof p === 'string' && p === page :
    Array.isArray(p) && Array.isArray(page) && page.length === p.length && p.every((s, i) => s === page[i]));
}
