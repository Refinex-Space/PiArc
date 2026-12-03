// Two rows of Levenshtein state, indexed by the bounded candidate. Stream the sent text.
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function adoptionDistance(prediction: string, sent: string) {
  const a = Array.from(segmenter.segment(prediction), (g) => g.segment);
  let prior = Array.from({ length: a.length + 1 }, (_, i) => i);
  let next = [...prior];
  let count = 0;
  for (const { segment } of segmenter.segment(sent)) {
    next[0] = ++count;
    for (let i = 1; i <= a.length; i++)
      next[i] = Math.min(
        (next[i - 1] ?? 0) + 1,
        (prior[i] ?? 0) + 1,
        (prior[i - 1] ?? 0) + Number(a[i - 1] !== segment),
      );
    [prior, next] = [next, prior];
  }
  const distance = prior[a.length] ?? 0;
  return {
    distance,
    normalized: distance / Math.max(1, count, a.length),
    estimatedSaved: Math.max(0, a.length - distance - 1),
  };
}
