import Database from "better-sqlite3-node"
import { describe, expect, it } from "vitest"
import { applyMigrations } from "../electron/main/database/migrations.js"
import { MatchesRepository } from "../electron/main/database/matches-repo.js"
import { ParticipantsRepository } from "../electron/main/database/participants-repo.js"
import { ReviewRepository } from "../electron/main/database/review-repo.js"
import { TimelineRepository } from "../electron/main/database/timeline-repo.js"
import { ReviewService } from "../electron/main/review/review-service.js"
import type { LcuTimelineService } from "../electron/main/lcu-timeline-service.js"
import { mapTimeline, TIMELINE_MAPPER_VERSION } from "../electron/main/riot/timeline-mapper.js"
import {
  evaluateMatchLabels,
  LABEL_EVALUATOR_VERSION,
  MAX_LABELS_PER_GAME,
} from "../electron/main/matches/labels.js"
import type {
  MatchRow,
  ParticipantRow,
} from "../electron/main/matches/types.js"

const OWNER = "owner"

function match(overrides: Partial<MatchRow> = {}): MatchRow {
  return {
    gameId: 1, puuid: OWNER, queueId: 420, gameMode: "CLASSIC",
    mode: "sr_ranked_solo", isMatched: 1, playedAt: 1_700_000_000_000,
    durationSecs: 1_800, gameVersion: "16.1", championId: 1, win: 1,
    kills: 12, deaths: 0, assists: 16, champLevel: 18, goldEarned: 12_000,
    damageToChampions: 40_000, damageTaken: 20_000, damageSelfMitigated: 5_000,
    totalHeal: 2_000, totalUnitsHealed: 1, timeCcingOthers: 25,
    largestKillingSpree: 12, largestMultiKill: 5, doubleKills: 2,
    tripleKills: 1, quadraKills: 1, pentaKills: 1, totalMinionsKilled: 260,
    visionScore: 35, endedInSurrender: 0, endedInEarlySurrender: 0,
    modeFamily: "sr", isRanked: 1, lane: "MIDDLE", role: "MIDDLE",
    neutralMinions: 10, wardsPlaced: 10, wardsKilled: 7, controlWards: 5,
    damageObjectives: 12_000, damageTurrets: 7_000, turretKills: 3,
    inhibitorKills: 1, firstBlood: 1, csPerMin: 9, goldPerMin: 400,
    ...overrides,
  }
}

function participant(id: number, overrides: Partial<ParticipantRow> = {}): ParticipantRow {
  const mine = id === 1
  return {
    gameId: 1, puuid: OWNER, participantId: id, teamId: id <= 5 ? 100 : 200,
    isPlayer: mine ? 1 : 0, championId: id, win: id <= 5 ? 1 : 0,
    profileIcon: 0, spell1Id: 4, spell2Id: 14, items: Array(7).fill(0),
    perkPrimaryStyle: 0, perkSubStyle: 0, perks: Array(6).fill(0), champLevel: 18,
    kills: mine ? 12 : 4, deaths: mine ? 0 : 6, assists: mine ? 16 : 5,
    goldEarned: mine ? 12_000 : 10_000, goldSpent: 9_000,
    damageToChampions: mine ? 40_000 : 12_000, totalDamageDealt: 100_000,
    magicDamageToChampions: 0, physicalDamageToChampions: 12_000,
    trueDamageToChampions: mine ? 6_000 : 0, damageTaken: mine ? 20_000 : 15_000,
    damageSelfMitigated: 5_000, totalHeal: 2_000, totalUnitsHealed: 1,
    timeCcingOthers: mine ? 25 : 5, largestKillingSpree: mine ? 12 : 2,
    largestMultiKill: mine ? 5 : 1, doubleKills: mine ? 2 : 0,
    tripleKills: mine ? 1 : 0, quadraKills: mine ? 1 : 0,
    pentaKills: mine ? 1 : 0, totalMinionsKilled: mine ? 260 : 150,
    neutralMinions: mine ? 10 : 0, visionScore: mine ? 35 : 15,
    wardsPlaced: mine ? 10 : 4, wardsKilled: mine ? 7 : 1,
    controlWards: mine ? 5 : 1, damageObjectives: mine ? 12_000 : 2_000,
    damageTurrets: mine ? 7_000 : 1_000, turretKills: mine ? 3 : 0,
    inhibitorKills: mine ? 1 : 0, longestTimeLiving: 1_000,
    firstBlood: mine ? 1 : 0, firstTower: mine ? 1 : 0,
    lane: mine ? "MIDDLE" : "TOP", role: mine ? "MIDDLE" : "TOP",
    extendedMetrics: mine ? {
      "challenge.soloKills": 3,
      "challenge.turretPlatesTaken": 4,
      "challenge.turretTakedowns": 5,
      objectivesStolen: 1,
    } : {},
    ...overrides,
  }
}

function scoreboard(count = 10) {
  return Array.from({ length: count }, (_, index) => participant(2, {
    participantId: index + 1,
    isPlayer: index === 0 ? 1 : 0,
    teamId: index < count / 2 ? 100 : 200,
    kills: index === 0 ? 10 : 2, assists: 5, deaths: 3,
    damageToChampions: index === 0 ? 5_600 : 1_000, damageTaken: 5_000,
  }))
}

describe("Match-V5 performance labels", () => {
  it("preserves individual achievements while withholding incomplete rankings and team ratios", () => {
    const lobby = scoreboard()
    const ids = (participants: ParticipantRow[]) => evaluateMatchLabels({
      match: match(), player: participants[0], participants,
    }).map((label) => label.id)
    expect(ids(lobby)).toEqual(["top_damage", "rampage", "team_player"])
    expect(ids([lobby[0], lobby[5]])).toEqual(["rampage"])
    expect(ids(lobby.slice(0, 9))).toEqual(["rampage"])
    expect(ids([...lobby.slice(0, 9), lobby[8]])).toEqual(["rampage"])
    lobby[0].assists = 9
    expect(ids(lobby)).toEqual(["top_damage", "rampage"])
  })

  it.each([[1740, 6, 3], [1750, 8, 2], [1700, 5, 2]])(
    "does not treat Arena queue %i with %i squads of %i as a two-team lobby",
    (queueId, groups, size) => {
      const participants = scoreboard(groups * size)
      participants.forEach((row, index) => {
        row.extendedMetrics = { playerSubteamId: Math.floor(index / size) + 1 }
        if (index > 0) row.kills = 1
      })
      const labels = evaluateMatchLabels({
        match: match({ modeFamily: "other", queueId, gameMode: "CHERRY" }),
        player: participants[0], participants,
      })
      expect(labels.map((label) => label.id)).toEqual(["rampage"])
    },
  )

  it("updates stale labels only for visible match cards and leaves current empty evaluations alone", () => {
    const db = new Database(":memory:")
    applyMigrations(db)
    const repository = new MatchesRepository(db)
    const lobby = scoreboard()
    const [oldLabel] = evaluateMatchLabels({ match: match(), player: lobby[0], participants: lobby })
    repository.insertMany([match(), match({ gameId: 2 }), match({ gameId: 3 })])
    repository.replacePerformanceLabels(1, OWNER, [oldLabel], LABEL_EVALUATOR_VERSION - 1)
    repository.replacePerformanceLabels(2, OWNER, [])
    repository.replacePerformanceLabels(3, OWNER, [oldLabel], LABEL_EVALUATOR_VERSION - 1)
    expect(repository.getPerformanceLabels(1, OWNER)).toEqual([])
    const page = repository.listMatches({ puuid: OWNER }, 1, 20)
    expect(page.rows.every((row) => !row.labelNames?.length)).toBe(true)
    const cards = page.rows.filter((row) => row.gameId !== 3).map((row) => ({
      ...row, participants: [lobby[0], lobby[5]],
    }))
    const updated = repository.refreshMatchCardLabels(cards)
    expect(updated.find((card) => card.gameId === 1)?.labelNames).toEqual(["Double-Digit Menace"])
    expect(updated.find((card) => card.gameId === 2)?.labelNames).toBeUndefined()
    expect(repository.needsLabelEvaluation(1, OWNER)).toBe(false)
    expect(repository.needsLabelEvaluation(3, OWNER)).toBe(true)
    expect(repository.refreshMatchCardLabels(updated)).toBe(updated)
    db.close()
  })

  it("reads offline repairs before refreshing old labels and returning review evidence", () => {
    const db = new Database(":memory:")
    applyMigrations(db)
    const matches = new MatchesRepository(db)
    const participants = new ParticipantsRepository(db)
    matches.insertMany([match()])
    participants.insertMany(scoreboard())
    matches.replacePerformanceLabels(1, OWNER, [], LABEL_EVALUATOR_VERSION - 1)
    const timelines = {
      get() {
        expect(matches.needsLabelEvaluation(1, OWNER)).toBe(true)
        db.prepare("UPDATE match_participants SET penta_kills = 1 WHERE is_player = 1").run()
        return { status: "unavailable" }
      },
    } as unknown as LcuTimelineService
    const review = new ReviewService(db, matches, participants, new ReviewRepository(db), timelines)
      .match(1, OWNER)
    expect(review.labels[0].id).toBe("pentakill")
    expect(review.timeline.status).toBe("unavailable")
    expect(matches.needsLabelEvaluation(1, OWNER)).toBe(false)
    db.close()
  })

  it("prefers current ally healing and shielding, including zero, to legacy and extended fields", () => {
    const db = new Database(":memory:")
    applyMigrations(db)
    const matches = new MatchesRepository(db)
    const participants = new ParticipantsRepository(db)
    matches.insertMany([match()])
    const lobby = scoreboard()
    Object.assign(lobby[0], { totalHealsOnTeammates: 5_500, totalDamageShieldedOnTeammates: 6_000 })
    participants.insertMany(lobby)
    db.prepare("UPDATE match_participants SET total_heal_on_teammates = 9_000 WHERE is_player = 1").run()
    const records = () => matches.getRecords({ puuid: OWNER }).filter((row) => row.key.startsWith("ally_"))
    const labels = () => {
      matches.refreshPerformanceLabels(match(), participants.getMatchDetail(1, OWNER).participants)
      return matches.getPerformanceLabels(1, OWNER).map((label) => label.id)
    }
    expect(records().map((row) => row.value)).toEqual([5_500, 6_000])
    expect(labels()).toEqual(expect.arrayContaining(["ally_healer", "shield_wall"]))
    db.prepare(`UPDATE match_participants SET total_heals_on_teammates = 0,
      total_damage_shielded_on_teammates = 0, extended_metrics_json = ? WHERE is_player = 1`)
      .run(JSON.stringify({ totalHealsOnTeammates: 6_300, totalDamageShieldedOnTeammates: 8_400 }))
    expect(records()).toEqual([])
    expect(labels()).not.toContain("ally_healer")
    expect(labels()).not.toContain("shield_wall")
    db.prepare(`UPDATE match_participants SET total_heals_on_teammates = NULL,
      total_damage_shielded_on_teammates = NULL WHERE is_player = 1`).run()
    expect(records().map((row) => row.value)).toEqual([6_300, 8_400])
    db.prepare("UPDATE match_participants SET extended_metrics_json = '{}' WHERE is_player = 1").run()
    expect(records().map((row) => row.value)).toEqual([9_000])
    db.close()
  })

  it("uses stored Match-V5 lane evidence ahead of assigned positions for lane records", () => {
    const db = new Database(":memory:")
    applyMigrations(db)
    const matches = new MatchesRepository(db)
    matches.insertMany([match()])
    const lobby = scoreboard()
    lobby[0].matchV5TeamPosition = "MIDDLE"
    lobby[0].assignedPosition = "TOP"
    lobby[5].matchV5IndividualPosition = "MIDDLE"
    new ParticipantsRepository(db).insertMany(lobby)
    const timeline = mapTimeline([600_000, 1_800_000].map((timestamp) => ({
      timestamp,
      participantFrames: Object.fromEntries(lobby.map(({ participantId }) => [
        participantId, { participantId, totalGold: participantId === 1 ? 4_000 : 3_500 },
      ])),
    })), 1, new Map(lobby.map((row) => [row.participantId, row.teamId])))
    new TimelineRepository(db).persistReady({
      gameId: 1, puuid: OWNER, mapperVersion: TIMELINE_MAPPER_VERSION,
      capturedAt: Date.now(), source: "league_client", sourceMatchId: "1", timeline,
    })
    expect(matches.getRecords({ puuid: OWNER }).find((row) => row.key === "lane_gold_10")?.value)
      .toBe(500)
    db.close()
  })

  it("selects a readable, suppressed set of high-value labels", () => {
    const participants = Array.from({ length: 10 }, (_, index) => participant(index + 1))
    const labels = evaluateMatchLabels({
      match: match(), player: participants[0], participants,
    })

    expect(labels).toHaveLength(MAX_LABELS_PER_GAME)
    expect(labels.map((label) => label.id)).toContain("pentakill")
    expect(labels.map((label) => label.id)).not.toContain("quadra_kill")
    expect(labels.map((label) => label.id)).not.toContain("triple_kill")
    expect(labels.every((label) => Object.keys(label.evidence).length > 0)).toBe(true)
  })

  it("does not claim telemetry Match-V5 summaries cannot observe", () => {
    const participants = Array.from({ length: 10 }, (_, index) => participant(index + 1))
    const ids = evaluateMatchLabels({
      match: match(), player: participants[0], participants,
    }).map((label) => label.id)

    expect(ids).not.toContain("facecheck_fatality")
    expect(ids).not.toContain("died_with_flash")
    expect(ids).not.toContain("ultimate_whiff")
    expect(ids).not.toContain("bad_recall")
  })

  it("suppresses overlapping summary labels and removes stale evidence on a timeline source change", () => {
    const db = new Database(":memory:")
    applyMigrations(db)
    const repository = new MatchesRepository(db)
    const timelines = new TimelineRepository(db)
    const game = match({ riotMatchId: "NA1_1" })
    repository.insertMany([game])
    const lobby = Array.from({ length: 10 }, (_, index) => participant(index + 1))
    lobby[0] = participant(2, { participantId: 1, isPlayer: 1, damageObjectives: 8_000 })
    const teams = new Map(lobby.map((row) => [row.participantId, row.teamId]))
    const frame = {
      timestamp: game.durationSecs * 1_000,
      participantFrames: Object.fromEntries(lobby.map(({ participantId }) => [
        participantId, { participantId, totalGold: 12_000 },
      ])),
    }
    const events = [420_000, 780_000, 1_200_000].map((timestamp) => ({
      type: "ELITE_MONSTER_KILL", killerId: 1, monsterType: "DRAGON", timestamp,
    }))
    const source = {
      gameId: 1, puuid: OWNER, mapperVersion: TIMELINE_MAPPER_VERSION, capturedAt: Date.now(),
    }
    timelines.persistReady({
      ...source, source: "league_client", sourceMatchId: "1",
      timeline: mapTimeline([{ ...frame, events }], 1, teams),
    })
    const refresh = () => {
      repository.refreshPerformanceLabels(game, lobby)
      return repository.getPerformanceLabels(1, OWNER).map((label) => label.id)
    }
    const local = refresh()
    expect(local).toContain("objective_master")
    expect(local).not.toContain("objective_force")
    timelines.persistReady({
      ...source, source: "match_v5", sourceMatchId: "NA1_1",
      timeline: mapTimeline([frame], 1, teams),
    })
    const riot = refresh()
    expect(riot).not.toContain("objective_master")
    expect(riot).toContain("objective_force")
    db.close()
  })

  it("persists evidence and remembers an empty completed evaluation", () => {
    const db = new Database(":memory:")
    applyMigrations(db)
    const repository = new MatchesRepository(db)
    repository.insertMany([match()])
    const label = evaluateMatchLabels({
      match: match(), player: participant(1),
      participants: Array.from({ length: 10 }, (_, index) => participant(index + 1)),
    })[0]

    repository.replacePerformanceLabels(1, OWNER, [label])
    expect(repository.needsLabelEvaluation(1, OWNER, LABEL_EVALUATOR_VERSION)).toBe(false)
    expect(repository.getPerformanceLabels(1, OWNER)[0]).toMatchObject({
      id: label.id,
      evidence: label.evidence,
    })

    repository.replacePerformanceLabels(1, OWNER, [])
    expect(repository.getPerformanceLabels(1, OWNER)).toEqual([])
    expect(repository.needsLabelEvaluation(1, OWNER)).toBe(false)
  })
})
