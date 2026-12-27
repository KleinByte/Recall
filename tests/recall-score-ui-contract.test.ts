import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { MATCH_GRADE_SCORE_THRESHOLDS } from "../electron/main/matches/match-grade-recipe.js"
import {
  recallGradeFromRecallScore,
  recallGradeFromScore,
  RECALL_SCORE_THRESHOLDS,
} from "../src/shared/recall-grade.js"

describe("Recall Score UI contract", () => {
  it("uses the exact authoritative match Grade letter bands", () => {
    expect(RECALL_SCORE_THRESHOLDS).toEqual(MATCH_GRADE_SCORE_THRESHOLDS)
    for (const [index, [grade, minimum]] of MATCH_GRADE_SCORE_THRESHOLDS.entries()) {
      expect(recallGradeFromRecallScore(minimum)).toBe(grade)
      expect(recallGradeFromRecallScore(minimum - 0.001)).toBe(MATCH_GRADE_SCORE_THRESHOLDS[index + 1]?.[0] ?? "D")
    }
  })

  it("distinguishes a valid extreme from a missing or invalid score", () => {
    for (const score of [undefined, null, NaN, Infinity, -Infinity]) {
      expect(recallGradeFromRecallScore(score)).toBeUndefined()
      expect(recallGradeFromScore(score)).toBeUndefined()
    }
    expect(recallGradeFromRecallScore(-0.01)).toBeUndefined()
    expect(recallGradeFromRecallScore(100.01)).toBeUndefined()
    expect(recallGradeFromRecallScore(0)).toBe("D")
    expect(recallGradeFromRecallScore(100)).toBe("S+")
    expect(recallGradeFromScore(-2)).toBe("D")
  })

  it("keeps compatibility-score grade derivation out of visible views", () => {
    const paths = [
      "src/pages/DashboardPage.vue",
      "src/pages/MatchesPage.vue",
      "src/pages/ChampionsPage.vue",
      "src/pages/LiveGamePage.vue",
      "src/pages/ChampionDetailPage.vue",
      "src/components/skill/SkillOverview.vue",
      "src/components/skill/SkillInsights.vue",
    ]
    for (const path of paths) {
      expect(readFileSync(path, "utf8"), path).not.toContain("gradeFromScore")
    }
  })
})
