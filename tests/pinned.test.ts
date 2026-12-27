import { describe, expect, it } from "vitest"
import {
  championStatusFor,
  isChampionChallenge,
} from "../electron/main/challenges/pinned.js"
import type { ChallengeRow } from "../electron/main/challenges/types.js"

const challenge = (overrides: Partial<ChallengeRow> = {}): ChallengeRow =>
  ({
    challengeId: 101_301,
    puuid: "p",
    name: "All Random All Champions",
    description: "Win with different champions in ARAM",
    category: "COLLECTION",
    idListType: "CHAMPION",
    gameModes: "[]",
    currentLevel: "SILVER",
    nextLevel: "GOLD",
    currentValue: 40,
    currentThreshold: 30,
    nextThreshold: 60,
    thresholds: "{}",
    percentile: 0.4,
    pointsAwarded: 15,
    isCapstone: 0,
    isApex: 0,
    isRetired: 0,
    parentId: null,
    iconPath: null,
    completedIds: "[84,22]",
    availableIds: "[]",
    isReverseDirection: 0,
    updatedAt: 0,
    ...overrides,
  }) as ChallengeRow

describe("isChampionChallenge", () => {
  it("recognises a challenge tracked per champion", () => {
    expect(isChampionChallenge(challenge())).toBe(true)
  })

  it("rejects one measured by a running total", () => {
    expect(isChampionChallenge(challenge({ idListType: "NONE" }))).toBe(false)
  })
})

describe("championStatusFor", () => {
  it("reports a champion already done", () => {
    const status = championStatusFor(challenge(), 84)

    expect(status).toEqual({
      challengeId: 101_301,
      name: "All Random All Champions",
      completed: true,
      completedCount: 2,
    })
  })

  it("reports a champion still needed", () => {
    expect(championStatusFor(challenge(), 64)?.completed).toBe(false)
  })

  it("says nothing about a challenge that is not per champion", () => {
    expect(championStatusFor(challenge({ idListType: "NONE" }), 84)).toBeUndefined()
  })

  it("withholds guesses when eligibility or completion data is unavailable", () => {
    expect(championStatusFor(challenge({ completedIds: "not json" }), 84)).toBeUndefined()
    expect(championStatusFor(challenge({ availableIds: null }), 64)).toBeUndefined()
    expect(championStatusFor(challenge({ availableIds: "[0]" }), 64)).toBeUndefined()
    expect(championStatusFor(challenge({ availableIds: null }), 84)?.completed).toBe(true)
  })

  it("checks both the eligible pool and mode for the champion in hand", () => {
    const trap = challenge({
      name: "It's a Trap",
      availableIds: "[115,35,51,41,57,202,76,222,143]",
      completedIds: "[35]",
      gameModes: '["CLASSIC","SWIFTPLAY"]',
    })
    expect(championStatusFor(trap, 35, "sr_ranked_solo")?.completed).toBe(true)
    expect(championStatusFor(trap, 51, "sr_swiftplay")?.completed).toBe(false)
    expect(championStatusFor(trap, 22, "CLASSIC")).toBeUndefined()
    expect(championStatusFor(trap, 51, "mayhem")).toBeUndefined()
    expect(championStatusFor(trap, 35, "ARAM")).toBeUndefined()
    const aram = challenge({ gameModes: '["ARAM","KIWI","KIWI_JADE"]' })
    expect(championStatusFor(aram, 51, "mayhem")?.completed).toBe(false)
    expect(championStatusFor(aram, 51, "sr_normal")).toBeUndefined()
  })

  it("does not conflate Classic aliases with modern picks or discard past completions", () => {
    expect(championStatusFor(challenge(), 60022)).toBeUndefined()
    expect(championStatusFor(challenge({ completedIds: "[60022]" }), 60022)?.completed).toBe(true)
    const explicit = challenge({ availableIds: "[22,60022]", gameModes: '["CLASSIC"]' })
    expect(championStatusFor(explicit, 60022, "league_classic")?.completed).toBe(false)
    expect(championStatusFor(explicit, 22, "league_classic")).toBeUndefined()
  })

  it("copes with an empty completed list", () => {
    const status = championStatusFor(challenge({ completedIds: "[]" }), 84)

    expect(status?.completed).toBe(false)
    expect(status?.completedCount).toBe(0)
  })
})
