import { missions } from './missions.js';

// One smaller concept check and one transfer task per week. These never
// change mission points. The student can always choose another week.
export const practice = [
  [
    ['Three 2 m jumps. How many metres?', 6, 'Add 2 three times.'],
    ['Drive for 2 s at 4 m/s, then 5 s at 3 m/s. Total metres?', 23, 'Find each leg separately before adding.'],
  ],
  [
    ['Evaluate int("7") + 2.', 9, 'Convert the single digit first.'],
    ['Evaluate int("3" + "5") - int("8").', 27, 'The first plus sign joins text.'],
  ],
  [
    ['If f(x) returns x + 2, what does f(3) return?', 5, 'Substitute 3 for the parameter x.'],
    ['If f(x) returns 2*x + 1, what is f(f(3))?', 15, 'Use the inner result as the next input.'],
  ],
  [
    ['How many complete pairs fit in 7 units?', 3, 'Take 2 away until you cannot make another pair.'],
    ['Start at 13. While energy >= 4, spend 3. How much remains?', 1, 'Check the condition before each subtraction, including at 4.'],
  ],
  [
    ['What is [8, 2, 9][1]?', 2, 'The first position is zero.'],
    ['a = [3, 2, 7], b = a[:], then b[0] = 9. What is sum(a)?', 12, 'Does a slice share the list itself?'],
  ],
  [
    ['What is len("  OK ".strip())?', 2, 'Count characters after removing outer spaces.'],
    ['How many of ["Ok", "OK!", " oK ", "NOT OK"] equal "OK" after strip().upper()?', 2, 'Punctuation and words inside the line remain.'],
  ],
  [
    ['For an empty dictionary d, what is d.get("a", 4)?', 4, 'The second argument supplies the fallback.'],
    ['Tally A, B, A, C, C, A. What is counts["A"] * len(counts)?', 9, 'The dictionary length counts unique keys.'],
  ],
  [
    ['A table has shape (4, 3). How many rows?', 4, 'The first axis indexes rows.'],
    ['A NumPy array has shape (7, 4). How many elements in a[1::2, :2]?', 6, 'Rows 1, 3 and 5 each contain two selected columns.'],
  ],
  [
    ['How many entries in [39, 40, 41] are strictly above 40?', 1, 'A strict comparison excludes 40.'],
    ['For x = [38, 40, 41, 43, 44], how many satisfy 40 <= x < 44?', 3, 'Include the lower endpoint only.'],
  ],
  [
    ['An estimate misses by 2 m out of 10 m. What percentage is that?', 20, 'Divide the miss by the reference, then multiply by 100.'],
    ['Predict [20, 40] and measure [16, 44]. What is the mean absolute percentage error relative to the predictions?', 15, 'Average 4/20 and 4/40 as percentages.'],
  ],
  [
    ['The rover moves 12 m in 6 seconds. How many m/s?', 2, 'Divide change in distance by elapsed time.'],
    ['Times [0, 2, 5] and positions [0, 6, 21]. What is the maximum interval speed?', 5, 'The two intervals last different amounts of time.'],
  ],
  [
    ['A rover starts at 3 and adds 4 to self.x. New position?', 7, 'The change is stored in the instance.'],
    ['a starts at 1. Set b = a. Move a by 2 and b by 5. What is a.x?', 8, 'Count the instances, not the names.'],
  ],
  [
    ['At zero grip, how many of 8 steps move the rover?', 0, 'No draw is below zero.'],
    ['Grip is 0.25. What is the expected number of moves over 80 steps?', 20, 'Multiply the number of trials by their success probability.'],
  ],
  [
    ['With charge 4, how many legs in [4, 1] can you pay for in order?', 1, 'An exact fit is affordable.'],
    ['At charge 8, follow [2, 3, 4, 1] until blocked. How much charge remains?', 3, 'Stop at the first blocked leg. Do not skip it.'],
  ],
];

const prerequisite = [0, 1, 2, 3, 2, 4, 6, 5, 8, 8, 10, 3, 4, 4];
const stuck = r => r && (r.needsReview || (!r.guided && ((r.misses || 0) >= 2 || r.misread)));

export function drill(r) {
  if (stuck(r)) return 'guided';
  if (r?.solved && !r.stretched) return 'stretched';
  return null;
}

export function recommendation(data, here = 1) {
  const records = m => data[m.id] || {};
  const target = missions.find(m => stuck(records(m)))
    || missions.find(m => !records(m).solved && (records(m).misses || records(m).guided))
    || missions[here - 1];
  const r = records(target);
  const prior = prerequisite[target.week - 1];
  if (!r.solved && r.misses >= 3 && prior && !data['week-' + prior]?.solved) {
    return [missions[prior - 1], 'Practise this foundation before returning to week ' + target.week + '.'];
  }
  if (stuck(r)) return [target, 'Start with a smaller question on the idea that caught you out.'];
  if (!r.solved && (r.misses || r.guided)) return [target, 'Try the mission again with the idea you just practised.'];
  if (r.solved && !r.stretched) return [target, 'You passed the code checks. Try a harder transfer question.'];
  const next = missions.find(m => !records(m).solved);
  if (next) return [next, 'Keep building your Python skills at your own pace.'];
  const harder = missions.find(m => !records(m).stretched);
  return harder ? [harder, 'Finish your remaining stretch questions.'] : [missions[13], 'All missions and stretch questions complete. Try the revision problem on paper.'];
}
