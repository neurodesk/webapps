// One current choice per temporary seat. These keys live only with the question
// and its result. Neither public serializers nor semester reports copy them.
export function castVote(poll, id, choice) {
  if (!Number.isSafeInteger(id) || id <= 0 ||
      !Number.isInteger(choice) || choice < 0 || choice >= poll.counts.length) return false;
  const picks = poll.picks ??= {};
  const previous = picks[id];
  if (previous === choice) return false;
  if (previous !== undefined) poll.counts[previous]--;
  poll.counts[choice]++;
  picks[id] = choice;
  return true;
}
