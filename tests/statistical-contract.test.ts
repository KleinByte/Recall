import { describe, expect, it } from "vitest"
import {
  bootstrapSessionArithmeticMean, interpolatedQuantile, keyedRandom, wilson95,
} from "../electron/main/matches/statistics.js"
import { benjaminiHochberg, conditionFinding } from "../electron/main/matches/statistical-contract.js"

describe("statistics contract", () => {
  it("returns truthful Wilson intervals including zero and n=1", () => {
    expect(wilson95(0, 0)).toMatchObject({ value: null, interval: null })
    expect(wilson95(0, 1)).toMatchObject({ numerator: 0, denominator: 1, value: 0 })
    expect(wilson95(1, 1).interval?.high).toBe(1)
  })

  it("bootstraps a game-weighted arithmetic mean by session deterministically", () => {
    const input = [
      { sessionId: "a", value: 0 }, { sessionId: "a", value: 0 },
      { sessionId: "a", value: 9 }, { sessionId: "b", value: 1 },
      { sessionId: "c", value: 2 },
    ]
    const first = bootstrapSessionArithmeticMean(input, "chart-mean:test:bucket")
    const second = bootstrapSessionArithmeticMean(input, "chart-mean:test:bucket")
    expect(first).toEqual(second)
    expect(first.mean).toBe(2.4)
    expect(first.draws).toBe(2_000)
  })

  it("uses a disjoint complement and session-cluster bootstrap", () => {
    const values = Array.from({ length: 16 }, (_, index) => ({
      id: index, sessionId: Math.floor(index / 2), selected: index < 8,
      gradeScore: index < 8 ? 1 : 0,
    }))
    const finding = conditionFinding(values, "fixture")
    expect(finding).toMatchObject({ status: "ready", selectedGames: 8,
      complementGames: 8, sessions: 8, effect: 1, draws: 2_000 })
    expect(finding.interval?.low).toBe(1)
  })

  it("applies Benjamini-Hochberg to one report family", () => {
    expect(benjaminiHochberg([
      { key: "a", pValue: .01 }, { key: "b", pValue: .04 },
      { key: "c", pValue: .2 }, { key: "d", pValue: .9 },
    ]).map((entry) => entry.passes)).toEqual([true, true, false, false])
  })

  it("never promotes invalid p-values or merges duplicate labels", () => {
    const corrected = benjaminiHochberg([
      { key: "same", pValue: .001 }, { key: "same", pValue: .9 },
      { key: "invalid", pValue: Number.NaN }, { key: "invalid", pValue: -1 },
    ])
    expect(corrected.map((entry) => entry.passes)).toEqual([true, false, false, false])
    expect(corrected.map((entry) => entry.adjustedPValue)).toEqual([.002, .9, 1, 1])
  })

  it("keeps games from the same session together when bootstrapping the median", () => {
    const values = Array.from({ length: 16 }, (_, index) => ({
      id: index, sessionId: index % 2, selected: index < 8,
      gradeScore: index < 8 ? (index % 2 ? 100 : 40) : (index % 2 ? 80 : 20),
    }))
    const result = conditionFinding(values, "paired", 2000, "median_difference")
    expect(result).toMatchObject({ status: "ready", effect: 20, interval: { low: 20, high: 20 } })
    expect(conditionFinding([...values].reverse(), "paired", 2000, "median_difference")).toEqual(result)
    expect(conditionFinding(values.map((row) => ({ ...row, sessionId: row.selected ? 0 : 1 })),
      "single")).toMatchObject({ status: "insufficient_evidence", interval: null, pValue: null })
    expect(() => conditionFinding(values, "bad", 0)).toThrow()
  })

  it("matches direct resampling of unequal, overlapping sessions across a large history", () => {
    const groups = Array.from({ length: 600 }, (_, session) =>
      Array.from({ length: 1 + (session % 6) }, (_, ordinal) => ({
        id: session * 10 + ordinal,
        sessionId: String(session).padStart(3, "0"),
        gradeScore: (session * 79 + ordinal * 31) % 101,
        selected: (session + ordinal) % 3 === 0,
      })))
    const result = conditionFinding(groups.flat(), "mixed", 200, "median_difference")
    const rng = keyedRandom(result.seedKey)
    const differences = Array.from({ length: 200 }, () => {
      const sample = groups.flatMap(() => groups[Math.floor(rng() * groups.length)])
      const median = (selected: boolean) => interpolatedQuantile(
        sample.filter((row) => row.selected === selected).map((row) => row.gradeScore), .5,
      )!
      return median(true) - median(false)
    })
    const tail = Math.min(
      differences.filter((delta) => delta <= 0).length,
      differences.filter((delta) => delta >= 0).length,
    )
    expect(result).toMatchObject({
      sessions: 600, draws: 200, status: "ready",
      interval: {
        low: interpolatedQuantile(differences, .025),
        high: interpolatedQuantile(differences, .975),
      },
      pValue: Math.min(1, 2 * tail / differences.length),
    })
  })
})
