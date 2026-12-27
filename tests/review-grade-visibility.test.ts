import Database from "better-sqlite3-node"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { applyMigrations } from "../electron/main/database/migrations.js"
import { MatchesRepository } from "../electron/main/database/matches-repo.js"
import { ParticipantsRepository } from "../electron/main/database/participants-repo.js"
import { ReviewRepository } from "../electron/main/database/review-repo.js"
import { ReviewService } from "../electron/main/review/review-service.js"
import type { LcuTimelineService } from "../electron/main/lcu-timeline-service.js"
import type { ParticipantRow } from "../electron/main/matches/types.js"
import {
  storeLegacyMatchGrade,
  storeLegacyParticipantGrades,
} from "./fixtures/legacy-grade-cache.js"
import { buildMatchRow } from "./fixtures/matches.js"

const PUUID = "test-puuid"

let db: InstanceType<typeof Database>
let matches: MatchesRepository
let participants: ParticipantsRepository
let reviews: ReviewRepository
let service: ReviewService

beforeEach(() => {
  db = new Database(":memory:")
  applyMigrations(db)
  matches = new MatchesRepository(db)
  participants = new ParticipantsRepository(db)
  reviews = new ReviewRepository(db)
  service = new ReviewService(
    db,
    matches,
    participants,
    reviews,
    { get: () => undefined } as unknown as LcuTimelineService,
    undefined,
  )
})

afterEach(() => db.close())

const player = (overrides: Partial<ParticipantRow> = {}): ParticipantRow => ({
  gameId: 1,
  puuid: PUUID,
  participantId: 1,
  teamId: 100,
  isPlayer: 0,
  championId: 84,
  win: 1,
  summonerName: "Someone#NA1",
  profileIcon: 0,
  spell1Id: 4,
  spell2Id: 14,
  items: [0, 0, 0, 0, 0, 0, 0],
  perkPrimaryStyle: 0,
  perkSubStyle: 0,
  perks: [0, 0, 0, 0, 0, 0],
  champLevel: 18,
  kills: 2,
  deaths: 2,
  assists: 2,
  goldEarned: 10000,
  goldSpent: 9000,
  damageToChampions: 10000,
  totalDamageDealt: 50000,
  magicDamageToChampions: 0,
  physicalDamageToChampions: 0,
  trueDamageToChampions: 0,
  damageTaken: 10000,
  damageSelfMitigated: 5000,
  totalHeal: 1000,
  totalUnitsHealed: 1,
  timeCcingOthers: 5,
  largestKillingSpree: 1,
  largestMultiKill: 1,
  doubleKills: 0,
  tripleKills: 0,
  quadraKills: 0,
  pentaKills: 0,
  totalMinionsKilled: 50,
  neutralMinions: 0,
  visionScore: 10,
  wardsPlaced: 1,
  wardsKilled: 0,
  controlWards: 0,
  damageObjectives: 1000,
  damageTurrets: 500,
  turretKills: 0,
  inhibitorKills: 0,
  longestTimeLiving: 200,
  firstBlood: 0,
  firstTower: 0,
  ...overrides,
})

const lobby = (gameId: number) =>
  Array.from({ length: 10 }, (_, index) =>
    player({
      gameId,
      participantId: index + 1,
      teamId: index < 5 ? 100 : 200,
      isPlayer: index === 0 ? 1 : 0,
    }),
  )

/** A grade saved before the canonical recipe selection exists. */
const staleGrade = (gameId: number) => {
  storeLegacyParticipantGrades(db, {
    gameId,
    puuid: PUUID,
    storagePartition: 2,
    grades: [{
      participantId: 1,
      grade: "B",
      score: 0,
      compositePercentile: 0.5,
      components: [],
    }],
  })
  storeLegacyMatchGrade(db, {
    gameId, puuid: PUUID, grade: "B", score: 0,
  })
}

describe("Review Grade visibility", () => {
  it("paginates older sessions and identifies an invalid adjacent game at a page boundary", () => {
    matches.insertMany(Array.from({ length: 52 }, (_, i) => buildMatchRow({
      gameId: i + 1, playedAt: i * 86_400_000, durationSecs: i === 26 ? 0 : 1_200,
    })))
    const page = service.sessions(PUUID, 1, 25)
    expect(page).toMatchObject({ page: 1, pageSize: 25, total: 52, nextSessionPlayable: false })
    expect(page.rows).toHaveLength(25)
    expect(service.sessions(PUUID, 2, 25)).toMatchObject({ nextSessionPlayable: true })
    const last = service.sessions(PUUID, 4, 25)
    expect(last).toMatchObject({ page: 3, nextSessionPlayable: false })
    expect(last.rows.map((row) => row.id)).toEqual(["2", "1"])
    expect(service.sessions(PUUID, 1, 150)).toMatchObject({ pageSize: 100, total: 52 })
  })

  it("uses prior medians, valid game durations and the same 0–100 score as the grade", () => {
    const previous = [2, 3, 4, 5, 19].map((deaths, index) => buildMatchRow({
      gameId: index + 1, deaths, goldEarned: 10_000, goldPerMin: 77,
      totalMinionsKilled: 70, neutralMinions: 20, csPerMin: 42,
    }))
    matches.insertMany([...previous,
      buildMatchRow({ gameId: 6, durationSecs: 0 }),
      buildMatchRow({ gameId: 7, durationSecs: 299 }),
      buildMatchRow({ gameId: 8, endedInEarlySurrender: 1 }),
      buildMatchRow({ gameId: 9, endOfGameResult: "Abort" }),
      buildMatchRow({ gameId: 10, ownerEligibleForProgression: 0 }),
      buildMatchRow({ gameId: 11, durationQuality: "inconsistent" }),
      buildMatchRow({ gameId: 12, deaths: 2 }),
      buildMatchRow({ gameId: 13, deaths: 32 }),
    ])
    for (const gameId of [1, 2, 3, 4, 5, 12]) {
      storeLegacyMatchGrade(db, { gameId, puuid: PUUID, grade: "A", score: .38 })
      db.prepare("UPDATE matches SET role_fit_score = ? WHERE game_id = ? AND puuid = ?")
        .run(gameId === 12 ? 77 : 65, gameId, PUUID)
    }
    const before = service.match(12, PUUID).baseline!
    expect(before).toMatchObject({ scope: "champion_mode", games: 5 })
    const values = Object.fromEntries(before.metrics.map((m) => [m.key, m]))
    expect(values.grade).toMatchObject({ label: "Recall Score", baseline: 65, current: 77, difference: 12 })
    expect(values.deaths).toMatchObject({ current: 2, baseline: 4, difference: -2, evidenceGames: 5 })
    expect(values.deaths.effect).toBeGreaterThan(0)
    expect(values.cs.baseline).toBe(4.5)
    expect(values.gold.baseline).toBe(500)
    expect(values.vision).toBeUndefined()
    for (const gameId of [5, 6, 7, 8, 9, 10, 11]) expect(service.match(gameId, PUUID).baseline).toBeUndefined()
  })

  it("compares the resolved position before falling back to the whole mode", () => {
    matches.insertMany(Array.from({ length: 12 }, (_, i) => buildMatchRow({
      gameId: i + 1, championId: i + 1, mode: "sr_normal", modeFamily: "sr", queueId: 400,
      role: "SOLO", resolvedPosition: i < 6 ? "MIDDLE" : "TOP", positionResolverVersion: 3,
      deaths: i < 6 ? 10 : 1,
    })))
    const baseline = service.match(12, PUUID).baseline!
    expect(baseline).toMatchObject({ scope: "role_mode", games: 5 })
    expect(baseline.metrics.find((m) => m.key === "deaths")?.baseline).toBe(1)
    expect(baseline.metrics.find((m) => m.key === "grade")).toBeUndefined()
  })

  it("separates rotating queues stored under the same catch-all mode", () => {
    matches.insertMany(Array.from({ length: 10 }, (_, i) => buildMatchRow({
      gameId: i + 1, mode: "other", modeFamily: "other", queueId: i < 6 ? 1740 : 1750,
    })))
    expect(service.match(6, PUUID).baseline?.games).toBe(5)
    expect(service.match(10, PUUID).baseline).toBeUndefined()
  })

  it("does not fabricate canonical review context from a cached legacy grade", () => {
    matches.insertMany([buildMatchRow({ gameId: 1 })])
    participants.insertMany(lobby(1))
    staleGrade(1)

    const review = service.match(1, PUUID)

    expect(review.match.grade).toBe("B")
    expect(review.grade).toBeUndefined()
  })
})
