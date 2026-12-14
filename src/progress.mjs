export const REVIEW_OUTCOMES = ['assisted', 'self_reported', 'skipped'];

export function progressOf({ steps, index }) {
  const counts = { independent: 0, assisted: 0, self_reported: 0, skipped: 0 };
  for (const { outcome } of steps) {
    if (Object.hasOwn(counts, outcome)) counts[outcome] += 1;
  }
  return {
    current: Math.min(index + 1, steps.length), total: steps.length,
    independent: counts.independent, assisted: counts.assisted,
    selfReported: counts.self_reported, skipped: counts.skipped,
    reviewCount: REVIEW_OUTCOMES.reduce((sum, outcome) => sum + counts[outcome], 0),
  };
}
