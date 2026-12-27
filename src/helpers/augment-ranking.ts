import type { OwnerAugmentSummary } from "../types/review"

// Use the same 0–100 Recall scale as the card's tier. The existing eight-game
// horizon applies to graded games only. A single result is pulled toward 50.
export function augmentRecommendationScore(summary: OwnerAugmentSummary) {
  const score = summary.averageRecallScore
  if (score === undefined || !Number.isFinite(score) || score < 0 || score > 100 ||
      !Number.isSafeInteger(summary.gradedGames) || summary.gradedGames <= 0) return undefined
  const confidence = Math.min(1, summary.gradedGames / 8)
  return 50 + (score - 50) * confidence
}

export function compareAugments(left: OwnerAugmentSummary, right: OwnerAugmentSummary) {
  const a = augmentRecommendationScore(left)
  const b = augmentRecommendationScore(right)
  return (b ?? -1) - (a ?? -1) ||
    right.gradedGames - left.gradedGames ||
    right.games - left.games ||
    right.kda - left.kda ||
    right.damagePerMinute - left.damagePerMinute ||
    left.augmentId - right.augmentId
}
