import { describe, expect, it } from "vitest"
import { REVIEW_METRIC_FLOORS } from "../electron/main/review/review-service.js"
import { recommendChampions, recommendationDirection, recommendationGame } from "../electron/main/review/recommendations.js"

describe("review contract", () => {
  it("pins a positive finite robust floor for every review metric", () => {
    expect(Object.keys(REVIEW_METRIC_FLOORS).sort()).toEqual([
      "cs", "damage", "deaths", "gold", "grade", "kda", "objectives", "vision",
    ])
    expect(Object.values(REVIEW_METRIC_FLOORS).every((value) =>
      Number.isFinite(value) && value > 0)).toBe(true)
  })
})

describe("recommendation direction", () => {
  const recentGames = (perSession: number) => Array.from({ length: 20 }, (_, index) => ({
    gameId: index + 1,
    championId: 1,
    championName: "A",
    playedAt: 1_700_000_000_000 - index * 1_800_000 - Math.floor(index / perSession) * 86_400_000,
    durationSecs: 1_200,
    win: index < 10,
    kills: 1,
    deaths: 1,
    assists: 1,
    gradeScore: index < 10 ? 1 : -1,
  }))

  it.each([20, 10])("withholds a trend with only one session per window (%i games per session)", (size) => {
    const games = recentGames(size)
    for (const sign of [1, -1]) {
      const sample = games.map((game) => ({ ...game, gradeScore: sign * game.gradeScore }))
      expect(recommendationDirection(sample, "sr", 1, 0)).toEqual({
        direction: "unknown", latestGames: 10, precedingGames: 10,
        interval: null, delta: null, draws: 0,
      })
    }
  })

  it.each([0, 10])("requires graded support in two sessions on each side (offset %i)", (offset) => {
    const games = recentGames(5).map((game, index) =>
      index >= offset && index < offset + 5 ? { ...game, gradeScore: NaN } : game)
    expect(recommendationDirection(games, "sr", 1, 0)).toMatchObject({
      direction: "unknown", latestGames: offset === 0 ? 5 : 10,
      precedingGames: offset === 10 ? 5 : 10, interval: null, draws: 0,
    })
  })

  it("keeps invalid durations in their original window without bootstrapping them as sessions", () => {
    const games = recentGames(5).map((game, index) =>
      index < 5 ? { ...game, durationSecs: [undefined, NaN, 0, -1, 43_201][index] } : game)
    games.push({ ...games[19], gameId: 21, playedAt: games[19].playedAt - 86_400_000 })
    expect(recommendationDirection(games, "sr", 1, 0)).toMatchObject({
      direction: "unknown", latestGames: 5, precedingGames: 10, interval: null, draws: 0,
    })
  })

  it("excludes invalid starts and nonfinite priors from interval evidence", () => {
    const games = recentGames(5).map((game, index) => index >= 15
      ? { ...game, playedAt: [NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1][index - 15] }
      : game)
    expect(recommendationDirection(games, "sr", 1, 0)).toMatchObject({
      direction: "unknown", latestGames: 10, precedingGames: 5, interval: null, draws: 0,
    })
    expect(recommendationDirection(recentGames(5), "sr", 1, NaN)).toMatchObject({
      direction: "unknown", delta: null, interval: null, draws: 0,
    })
  })

  it("keeps valid ungraded games as session links without counting them toward either posterior", () => {
    // Every hour, two ungraded games bridge a three-hour gap between grades.
    const games = recentGames(20).map((game, index) => ({
      ...game,
      playedAt: 1_700_000_000_000 - index * 3_600_000,
      gradeScore: index === 4 || index === 5 || index === 14 || index === 15 ? undefined : game.gradeScore,
    }))
    expect(recommendationDirection(games, "sr", 1, 0)).toMatchObject({
      direction: "unknown", latestGames: 8, precedingGames: 8, interval: null, draws: 0,
    })
  })

  it("keeps averages, scoring and trend intervals finite when some grades are unavailable", () => {
    const games = recentGames(5).map((game, index) => ({
      ...game,
      gradeScore: index === 0 ? NaN : index === 10 ? Infinity : game.gradeScore,
      recallScore: index === 0 ? NaN : index === 10 ? -Infinity : 0,
    }))
    const [choice] = recommendChampions([{ championId: 1, championName: "A", games }], "recent_form")
    expect(choice).toMatchObject({ averageGrade: 0, averageRecallScore: 0, recentDirection: "up" })
    expect(choice.recentInterval?.low).toBeGreaterThan(0)
    expect(Number.isFinite(choice.recentInterval?.high)).toBe(true)
    const falling = games.map((game) => ({ ...game, gradeScore: -game.gradeScore }))
    expect(recommendationDirection(falling, "sr", 1, 0)).toMatchObject({
      direction: "down", latestGames: 9, precedingGames: 9, draws: 2_000,
    })
  })

  it("keeps clusters of matches together from the live IPC conversion through the recent form label", () => {
    const games = Array.from({ length: 20 }, (_, index) => {
      const day = Math.floor(index / 5)
      return recommendationGame({
        gameId: 1 + index, championId: 1, durationSecs: 1_200,
        playedAt: 1_700_000_000_000 + day * 86_400_000 + (index % 5) * 1_800_000,
        win: 1, kills: 1, deaths: 1, assists: 1, gradeScore: [0, 1, 1, 2][day],
      })
    })
    expect(games[0]).toMatchObject({ gameId: 1, durationSecs: 1_200, win: true })
    const [choice] = recommendChampions([{ championId: 1, championName: "A", games }], "recent_form")
    expect(choice.recentDirection).toBe("stable")
    expect(choice.recentInterval?.low).toBe(0)
    expect(choice.recentInterval?.high).toBeGreaterThan(1)
  })

  it("uses fixed latest and preceding slices and requires interval evidence", () => {
    const games = recentGames(1)
    expect(recommendationDirection(games, "sr", 1, 0)).toMatchObject({
      direction: "up", latestGames: 10, precedingGames: 10, draws: 2_000,
    })
    expect(recommendationDirection(games.slice(0, 14), "sr", 1, 0).direction)
      .toBe("unknown")
  })
})
