import { describe, expect, it } from "vitest"
import { buildSessions } from "../electron/main/review/sessions.js"
import { recommendChampions } from "../electron/main/review/recommendations.js"
import {
  findTurningPoints,
  mapTimeline,
} from "../electron/main/riot/timeline-mapper.js"
import type { MatchRow } from "../electron/main/matches/types.js"

function match(
  gameId: number,
  playedAt: number,
  durationSecs = 1_800,
  gradeScore = 0,
): MatchRow {
  return {
    gameId,
    playedAt,
    durationSecs,
    gradeScore,
    win: gameId % 2,
    mode: gameId % 2 ? "aram" : "sr_normal",
    championId: gameId,
  } as MatchRow
}

describe("review sessions", () => {
  it("splits at an exact 90 minute idle gap", () => {
    const first = match(1, 0, 1_800)
    const exact = match(2, 1_800_000 + 90 * 60_000)
    const over = match(3, exact.playedAt + 1_800_000 + 90 * 60_000 + 1)
    const sessions = buildSessions([first, exact, over])
    expect(sessions).toHaveLength(3)
    expect(sessions[2].matches.map((entry) => entry.gameId)).toEqual([1])
  })

  it("honors split and join overrides and excludes remakes from results", () => {
    const rows = [match(1, 0, 200), match(2, 300_000), match(3, 20_000_000)]
    const overrides = new Map<number, "split" | "join">([[2, "split"], [3, "join"]])
    const sessions = buildSessions(rows, overrides)
    expect(sessions).toHaveLength(2)
    expect(sessions[0].matches.map((entry) => entry.gameId)).toEqual([2, 3])
    expect(sessions[1].games).toBe(0)
  })

  it("uses the specified first-half/second-half trend thresholds", () => {
    const rows = [0, 0, .3, .3].map((score, index) =>
      match(index + 1, index * 2_000_000, 1_800, score),
    )
    const [session] = buildSessions(rows)
    expect(session.trend).toBe("improved")
    expect(session.trendDelta).toBeCloseTo(.3)
    expect(session.trendUnit).toBe("normal_score")
  })

  it("reports session changes in Recall points, keeping legacy and interrupted games out", () => {
    const rows = [40, 60, 55, 65].map((recallScore, i) => ({
      ...match(i + 1, i * 2_000_000, 1_800, 3 - i), recallScore,
    }))
    const [session] = buildSessions([...rows, match(5, 8_000_000, 1_800, -2),
      { ...match(6, 10_000_000), endedInEarlySurrender: 1, recallScore: 0 },
      { ...match(7, 12_000_000), durationQuality: "inconsistent", recallScore: 5 },
    ])
    expect(session).toMatchObject({ games: 5, trend: "improved", trendUnit: "recall_score", trendDelta: 10 })
    expect(session.matches).toHaveLength(7)
    expect(session.champions).toHaveLength(5)
    expect(session.bestMatch?.gameId).toBe(4)
    expect(session.lowestMatch?.gameId).toBe(1)
    expect(buildSessions([...rows.slice(0, 3), match(4, 6_000_000)])[0].trend).toBeUndefined()
  })
})

describe("champion recommendations", () => {
  const game = (championId: number, win: boolean, playedAt: number, gradeScore = 0) => ({
    championId,
    championName: "",
    win,
    playedAt,
    kills: 5,
    deaths: 5,
    assists: 10,
    gradeScore,
  })

  it("smooths a one-game 100% champion instead of treating it as certainty", () => {
    const ranked = recommendChampions([
      { championId: 1, championName: "A", games: [game(1, true, 1)] },
      {
        championId: 2,
        championName: "B",
        games: Array.from({ length: 20 }, (_, index) => game(2, index < 11, index)),
      },
    ], "best_overall", 100)
    expect(ranked.find((entry) => entry.championId === 1)!.adjustedWinRate)
      .toBeLessThan(1)
    expect(ranked.find((entry) => entry.championId === 1)!.confidence).toBe("thin")
    expect(ranked.find((entry) => entry.championId === 2)!.confidence).toBe("solid")
  })

  it("uses neutral candidate percentiles for one option", () => {
    const [only] = recommendChampions([
      { championId: 1, championName: "Only", games: [game(1, true, 1)] },
    ], "best_overall", 100)
    expect(only.signals.find((signal) => signal.key === "long_term")?.score)
      .toBe(50)
  })

  it("carries average Recall Score for display without changing recommendation scoring", () => {
    const [only] = recommendChampions([{
      championId: 1,
      championName: "Only",
      games: [
        { ...game(1, true, 1, 1), recallScore: 80 },
        { ...game(1, false, 2, -1), recallScore: 60 },
      ],
    }], "best_overall", 100)

    expect(only.averageGrade).toBe(0)
    expect(only.averageRecallScore).toBe(70)
  })

  it("sorts deterministic ties by champion name", () => {
    const ranked = recommendChampions([
      { championId: 2, championName: "Zed", games: [] },
      { championId: 1, championName: "Ahri", games: [] },
    ], "practice", 100)
    expect(ranked.map((entry) => entry.championName)).toEqual(["Ahri", "Zed"])
  })
})

describe("timeline mapping", () => {
  it("keeps supported events, ignores unknown events, and maps owner state", () => {
    const timeline = mapTimeline([
      {
        timestamp: 60_000,
        participantFrames: {
          "1": { participantId: 1, currentGold: 450, totalGold: 1_000, level: 2, xp: 300, minionsKilled: 7, position: { x: 4_000, y: 8_000 } },
          "6": { participantId: 6, totalGold: 900 },
        },
        events: [
          { type: "ITEM_PURCHASED", timestamp: 60_000, participantId: 1, itemId: 1001 },
          { type: "WARD_PLACED", timestamp: 61_000, participantId: 1 },
        ],
      },
    ], 1, new Map([[1, 100], [6, 200]]))
    expect(timeline.frames[0]).toMatchObject({ ownerGold: 1_000, ownerCs: 7 })
    expect(timeline.frames[0].participants[0]).toMatchObject({
      participantId: 1,
      teamId: 100,
      currentGold: 450,
      position: { x: 4_000, y: 8_000 },
    })
    expect(timeline.events.map((event) => event.type)).toEqual([
      "ITEM_PURCHASED",
      "WARD_PLACED",
    ])
    expect(timeline.events[0]).toMatchObject({
      category: "item",
      participantId: 1,
      itemId: 1001,
    })
    expect(timeline.events[0].eventId).toContain("ITEM_PURCHASED")
    expect(timeline.events[1].category).toBe("vision")
  })

  it("retains missing frame fields separately from observed zero", () => {
    const timeline = mapTimeline([{
      timestamp: 10 * 60_000,
      participantFrames: {
        "1": {
          participantId: 1,
          currentGold: 0,
          totalGold: 0,
          level: 1,
          minionsKilled: 0,
          jungleMinionsKilled: 0,
          // XP is deliberately absent.
        },
        "6": {
          participantId: 6,
          // Every measured field is deliberately absent.
        },
      },
    }], 1, new Map([[1, 100], [6, 200]]))

    expect(timeline.frames[0]).toMatchObject({
      blueGold: 0,
      redGold: 0,
      teamGoldComplete: false,
    })
    expect(timeline.frames[0].participants[0]).toMatchObject({
      totalGold: 0,
      xp: 0,
      missingFields: ["xp"],
    })
    expect(timeline.frames[0].participants[1].missingFields).toEqual([
      "currentGold", "totalGold", "level", "xp", "minionsKilled",
      "jungleMinionsKilled",
    ])
  })

  it("accepts both historical item transform event names", () => {
    const timeline = mapTimeline([{
      timestamp: 60_000,
      events: [
        { type: "ITEM_TRANSFORM", participantId: 1, beforeId: 1001, afterId: 3006 },
        { type: "ITEM_TRANSFORMED", participantId: 2, beforeId: 1001, afterId: 3006 },
      ],
    }], 1, new Map([[1, 100], [2, 100]]))

    expect(timeline.events.map((event) => event.type)).toEqual([
      "ITEM_TRANSFORM",
      "ITEM_TRANSFORMED",
    ])
    expect(timeline.events.every((event) => event.category === "item")).toBe(true)
  })

  it("uses killer and creator identities when Riot emits zero participant ids", () => {
    const timeline = mapTimeline([{
      timestamp: 60_000,
      events: [
        {
          type: "CHAMPION_KILL",
          timestamp: 61_000,
          participantId: 0,
          killerId: 2,
          victimId: 7,
        },
        {
          type: "ELITE_MONSTER_KILL",
          timestamp: 62_000,
          participantId: 0,
          killerId: 3,
          teamId: 0,
          monsterSubType: "",
          monsterType: "BARON_NASHOR",
        },
        {
          type: "WARD_PLACED",
          timestamp: 63_000,
          participantId: 0,
          creatorId: 4,
          wardType: "YELLOW_TRINKET",
        },
      ],
    }], 1, new Map([[2, 100], [3, 100], [4, 100], [7, 200]]))

    expect(timeline.events).toEqual([
      expect.objectContaining({
        type: "CHAMPION_KILL",
        participantId: 2,
        targetId: 7,
        teamId: 100,
      }),
      expect.objectContaining({
        type: "ELITE_MONSTER_KILL",
        participantId: 3,
        teamId: 100,
        objective: "BARON_NASHOR",
      }),
      expect.objectContaining({
        type: "WARD_PLACED",
        participantId: 4,
        teamId: 100,
      }),
    ])
  })

  it("deduplicates repeated LCU events and drops synthetic undefined ward placements", () => {
    const duplicatedWard = {
      type: "WARD_PLACED",
      timestamp: 61_000,
      participantId: 1,
      wardType: "YELLOW_TRINKET",
    }
    const timeline = mapTimeline([{
      timestamp: 60_000,
      participantFrames: {
        "1": { participantId: 1, totalGold: 1_000 },
      },
      events: [
        duplicatedWard,
        duplicatedWard,
        { ...duplicatedWard, wardType: "UNDEFINED" },
        { ...duplicatedWard, wardType: "UNDEFINED" },
      ],
    }], 1, new Map([[1, 100]]))

    expect(timeline.events).toHaveLength(1)
    expect(timeline.events[0]).toMatchObject({
      type: "WARD_PLACED",
      participantId: 1,
      wardType: "YELLOW_TRINKET",
    })
  })

  it("reconstructs missing level milestones from periodic participant frames", () => {
    const timeline = mapTimeline([
      {
        timestamp: 0,
        participantFrames: {
          "1": { participantId: 1, level: 1 },
          "6": { participantId: 6, level: 1 },
        },
      },
      {
        timestamp: 60_000,
        participantFrames: {
          "1": { participantId: 1, level: 3 },
          "6": { participantId: 6, level: 2 },
        },
      },
    ], 1, new Map([[1, 100], [6, 200]]))

    expect(timeline.events).toEqual([
      expect.objectContaining({
        type: "LEVEL_UP",
        category: "level",
        participantId: 1,
        teamId: 100,
        level: 2,
        timestamp: 60_000,
        approximate: true,
      }),
      expect.objectContaining({ participantId: 1, level: 3 }),
      expect.objectContaining({ participantId: 6, teamId: 200, level: 2 }),
    ])
  })

  it("does not duplicate an exact level event reconstructed from a frame", () => {
    const timeline = mapTimeline([
      {
        timestamp: 0,
        participantFrames: { "1": { participantId: 1, level: 1 } },
      },
      {
        timestamp: 60_000,
        participantFrames: { "1": { participantId: 1, level: 2 } },
        events: [{ type: "LEVEL_UP", participantId: 1, level: 2, timestamp: 55_000 }],
      },
    ], 1, new Map([[1, 100]]))

    expect(timeline.events.filter((event) =>
      event.type === "LEVEL_UP" && event.participantId === 1 && event.level === 2,
    )).toHaveLength(1)
    expect(timeline.events[0].approximate).toBeUndefined()
  })

  it("selects at most three separated two-minute gold swings", () => {
    const frames = Array.from({ length: 12 }, (_, index) => ({
      timestamp: index * 60_000,
      blueGold: index % 4 < 2 ? index * 1_500 : 0,
      redGold: index % 4 < 2 ? 0 : index * 1_500,
      ownerGold: 0,
      ownerLevel: 0,
      ownerXp: 0,
      ownerCs: 0,
      participants: [],
    }))
    const points = findTurningPoints(frames)
    expect(points.length).toBeLessThanOrEqual(3)
    for (let index = 1; index < points.length; index += 1) {
      expect(points[index].timestamp - points[index - 1].timestamp)
        .toBeGreaterThanOrEqual(180_000)
    }
  })
})
