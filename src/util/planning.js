// Count each person's choice once, including in multiple-choice polls.
export function results(post) {
  const votes = Object.values(post.pollVotes || {});
  const options = post.poll.options.map((label,index) => ({
    label, index, count:votes.filter(v => v.choices.includes(index)).length
  }));
  const best = Math.max(...options.map(o => o.count));
  return best ? options.filter(o => o.count === best) : [];
}

export const frequencies = {weekly:'Weekly', fortnightly:'Every two weeks', monthly:'Monthly'};

export function occurrences(start, frequency, count) {
  if (!frequency) return [start];
  if (!Object.hasOwn(frequencies,frequency) || !Number.isInteger(count) || count < 2 || count > 12) {
    throw new Error('Choose between 2 and 12 dates.');
  }
  return Array.from({length:count}, (_, i) => {
    const date = new Date(start);
    if (frequency === 'monthly') {
      // Anchor to the original day so January 31 → February 28 → March 31.
      date.setMonth(start.getMonth() + i + 1, 0);
      date.setDate(Math.min(start.getDate(), date.getDate()));
    } else date.setDate(start.getDate() + i * (frequency === 'weekly' ? 7 : 14));
    return date;
  });
}
