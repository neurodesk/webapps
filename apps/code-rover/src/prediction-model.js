// One plausible alternative per trace. A match is a discussion prompt, not a diagnosis.
export function predictionModel(w, version) {
  const n = version + 3,
    k = 2 + (version % 4);
  const [value, label, prompt] = [
    [n * k, 'Spare unit omitted', 'Circle the last addition after multiplying the packs.'],
    [n + k - 1, 'Adding as numbers', 'Track the quotation marks until int converts the joined text.'],
    [n + k, 'Only one addition', 'Draw one box for the local argument and one for the outer x.'],
    [Math.floor(n / k), 'Counting complete groups', 'Run one more pass while any units remain.'],
    [k, 'Updating the slice', 'Draw the sliced list separately from the two names for the original.'],
    [k, 'Skipping padded text', 'Strip the spaces before testing the digits.'],
    [k, 'Resetting a known key', 'Read the existing count before adding to it.'],
    [
      (2 + k) * k,
      'Selecting a row',
      'Contrast a[1, :] with a[:, 1]. The colon keeps every row in the second expression.',
    ],
    [n + k, 'Dropping equality', 'Check the reading on the threshold as well as the one above.'],
    [
      Math.round((100 * n) / (20 + n)),
      'Using the measured denominator',
      'Use the prediction as the reference for this comparison.',
    ],
    [n * k, 'Reporting displacement', 'Mark the two times and divide the displacement by their difference.'],
    [n, 'Treating assignment as a copy', 'Draw two names pointing to the same Cart.'],
    [n * k - 4, 'Including the boundary', 'Check whether a draw of exactly two passes the strict test.'],
    [n - k - 1, 'Continuing past a break', 'Cross out every remaining leg after the first unaffordable one.'],
  ][w - 1];
  return { value, label, prompt };
}
