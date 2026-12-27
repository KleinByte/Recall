import { describe, expect, it } from "vitest"
import { augmentRecommendationScore, compareAugments } from "../src/helpers/augment-ranking"
import type { OwnerAugmentSummary } from "../src/types/review"

function sample(changes: Partial<OwnerAugmentSummary> = {}): OwnerAugmentSummary {
  return {
    augmentId: 1, games: 8, gradedGames: 8, firstPlayedAt: 0, lastPlayedAt: 10,
    kda: 3, damagePerMinute: 700, averageRecallScore: 70, champions: [], ...changes,
  }
}

describe("Mayhem augment ranking", () => {
  it("compares the visible Recall scale and counts only graded observations toward confidence", () => {
    const noisy = sample({ augmentId: 2, gradedGames: 1, averageRecallScore: 90, averageGrade: 2 })
    const consistent = sample({ averageGrade: -0.1 })
    expect(augmentRecommendationScore(noisy)).toBe(55)
    expect(augmentRecommendationScore(consistent)).toBe(70)
    expect([noisy, consistent].sort(compareAugments)[0]).toBe(consistent)
  })

  it("keeps ungraded choices distinct from a measured zero and breaks ties deterministically", () => {
    const ungraded = sample({ augmentId: 4, averageRecallScore: undefined, gradedGames: 0 })
    const zero = sample({ augmentId: 3, averageRecallScore: 0 })
    const first = sample({ augmentId: 1, kda: 5 })
    const second = sample({ augmentId: 2, kda: 4 })
    expect(augmentRecommendationScore(ungraded)).toBeUndefined()
    expect(augmentRecommendationScore(zero)).toBe(0)
    expect([ungraded, second, zero, first].sort(compareAugments).map((row) => row.augmentId))
      .toEqual([1, 2, 3, 4])
  })
})
