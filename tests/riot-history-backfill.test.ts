import Database from "better-sqlite3-node"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MatchesRepository } from "../electron/main/database/matches-repo.js"
import { ParticipantsRepository } from "../electron/main/database/participants-repo.js"
import { RiotBackfillRepository } from "../electron/main/database/riot-backfill-repo.js"
import { MatchSourceRepository } from "../electron/main/database/match-source-repo.js"
import { TimelineRepository } from "../electron/main/database/timeline-repo.js"
import { applyMigrations } from "../electron/main/database/migrations.js"
import { restartHistoryForCutover, RiotHistoryBackfill } from "../electron/main/riot/history-backfill.js"
import { RiotApiError } from "../electron/main/riot/api-client.js"
import { mapRiotMatch, type RiotMatchDto } from "../electron/main/riot/match-mapper.js"
import { MatchGradingService } from "../electron/main/matches/match-grading-service.js"
import {
  mapTimeline,
  TIMELINE_MAPPER_VERSION,
} from "../electron/main/riot/timeline-mapper.js"

const PUUID = "owner"
const MATCH_PUUID = "official-owner-puuid"

function dto(gameId: number, ownerPuuid = PUUID): RiotMatchDto {
  return {
    metadata: { matchId: `NA1_${gameId}` },
    info: {
      gameId,
      gameStartTimestamp: 1_700_000_000_000 - gameId,
      gameDuration: 1_200,
      gameMode: "ARAM",
      gameType: "MATCHED_GAME",
      gameVersion: "16.1",
      queueId: 450,
      mapId: 12,
      participants: Array.from({ length: 10 }, (_, index) => ({
        participantId: index + 1,
        puuid: index === 0 ? ownerPuuid : `other-${index}`,
        championId: 22 + index,
        teamId: index < 5 ? 100 : 200,
        win: index < 5,
        kills: 10 - index,
        deaths: 5 + index,
        assists: 10 + index,
        goldEarned: 12_000 - index * 100,
        totalDamageDealtToChampions: 25_000 - index * 500,
        totalDamageTaken: 10_000 + index * 500,
        totalTimeSpentDead: 90 + index,
      })),
      teams: [
        { teamId: 100, win: true, objectives: {} },
        { teamId: 200, win: false, objectives: {} },
      ],
    },
  }
}

function timelineDto() {
  return {
    info: {
      frames: [{
        timestamp: 1_200_000,
        participantFrames: Object.fromEntries(Array.from({ length: 10 }, (_, index) => [
          String(index + 1),
          {
            participantId: index + 1,
            currentGold: 500,
            totalGold: 500,
            level: 1,
            xp: 0,
            minionsKilled: 0,
            jungleMinionsKilled: 0,
            position: { x: 5_000 + index, y: 5_000 + index },
          },
        ])),
        events: [],
      }],
    },
  }
}

describe("RiotHistoryBackfill", () => {
  let db: Database.Database
  let matches: MatchesRepository
  let participants: ParticipantsRepository
  let progress: RiotBackfillRepository

  it("advances the durable coverage boundary only after a rolling job completes", () => {
    const first = progress.start(PUUID, "americas", true, 1_700_000_000_000)
    const completed = progress.complete(PUUID, "americas", 1_700_000_100_000)
    expect(completed.coverageThroughSeconds).toBe(first.endTimeSeconds)

    const rolling = progress.start(
      PUUID,
      "americas",
      true,
      1_700_100_000_000,
      completed.coverageThroughSeconds! - 86_400,
    )
    expect(rolling.coverageThroughSeconds).toBe(first.endTimeSeconds)
    expect(rolling.startTimeSeconds).toBe(
      completed.coverageThroughSeconds! - 86_400,
    )

    const refreshed = progress.complete(PUUID, "americas", 1_700_100_100_000)
    expect(refreshed.coverageThroughSeconds).toBe(rolling.endTimeSeconds)
  })

  beforeEach(() => {
    db = new Database(":memory:")
    applyMigrations(db as never)
    matches = new MatchesRepository(db as never)
    participants = new ParticipantsRepository(db as never)
    progress = new RiotBackfillRepository(db as never)
  })

  afterEach(() => db.close())

  function importer(get: (path: string) => Promise<unknown>, onDataChanged = () => {}) {
    return new RiotHistoryBackfill(
      "key", "americas", PUUID, matches, participants, new Map(), progress, {
        api: { get } as never,
        sourceRepository: new MatchSourceRepository(db as never),
        onDataChanged,
      },
    )
  }

  it("resumes failed incremental scans inside their original frozen bounds", async () => {
    progress.start(PUUID, "americas", true, 1_700_000_000_000)
    progress.complete(PUUID, "americas", 1_700_000_000_000)
    const rolling = progress.start(PUUID, "americas", true, 1_700_002_000_000, 1_699_913_600)
    progress.advance(PUUID, "americas", 41, {
      idsScanned: 41, matchesDownloaded: 22, matchesImported: 22, matchesSkipped: 0,
    })
    progress.stop(PUUID, "americas", "error", "offline")
    const api = vi.fn(async (_path: string) => [])
    const state = await importer(api).run(false)
    expect(api.mock.calls[0][0]).toContain("start=41&count=100&endTime=1700002000&startTime=1699913600")
    expect(state).toMatchObject({
      nextOffset: 41, matchesImported: 22, coverageThroughSeconds: rolling.endTimeSeconds,
    })
  })

  it.each(["detail", "timeline"])("recovers a failed %s grade without redownloading evidence", async (stage) => {
    const complete = (gameId: number) => {
      const detail = dto(gameId)
      for (const row of detail.info!.participants!) Object.assign(row, {
        totalMinionsKilled: 30, neutralMinionsKilled: 0, damageDealtToObjectives: 500,
        damageDealtToTurrets: 250, timeCCingOthers: 20, visionScore: 0, eligibleForProgression: true,
      })
      return detail
    }
    for (let id = 10; id < 20; id++) {
      const mapped = mapRiotMatch(complete(id), PUUID)!
      matches.insertMany([mapped.match])
      participants.insertMany(mapped.participants)
    }
    const recall = new MatchGradingService(db)
    const frozen = recall.ensureFrozenReference({ path: "verified-test.db", sha256: "b".repeat(64) })
    expect(frozen).toMatchObject({ ready: 10 })
    expect(recall.repairPendingGrades()).toBe(0)

    const get = vi.fn(async (path: string) => {
      if (path.includes("/ids?")) return ["NA1_9"]
      if (path.endsWith("/timeline")) {
        if (stage === "detail") throw new RiotApiError("missing", 404)
        return timelineDto()
      }
      const detail = complete(9)
      // A successfully mapped source may legitimately lack this optional fact.
      delete detail.info!.participants![0].totalTimeSpentDead
      return detail
    })
    const importHistory = () => new RiotHistoryBackfill(
      "key", "americas", PUUID, matches, participants, new Map(), progress, {
        api: { get } as never, sourceRepository: new MatchSourceRepository(db), recall,
      },
    )
    const failAt = stage === "detail" ? 1 : 2
    const grade = recall.gradeStoredMatch.bind(recall)
    let calls = 0
    vi.spyOn(recall, "gradeStoredMatch").mockImplementation((gameId, owner) => {
      if (++calls === failAt) throw new Error("interrupted grade")
      return grade(gameId, owner)
    })
    await expect(importHistory().run(true)).rejects.toThrow("interrupted grade")
    expect(progress.get(PUUID, "americas")).toMatchObject({ status: "error", nextOffset: 0 })
    expect(matches.hasPendingGrade(9, PUUID)).toBe(true)
    expect(matches.hasPendingGrade(9, "other-owner")).toBe(false)
    expect(await importHistory().run(false)).toMatchObject({ status: "complete", nextOffset: 1 })
    expect(matches.getMatch(9, PUUID)).toMatchObject({ gradeStatus: "ready", gradeRecipeId: frozen.recipeId })
    expect(matches.hasPendingGrade(9, PUUID)).toBe(false)

    expect(get.mock.calls.map(([path]) => path).filter((path) => !path.includes("/ids?"))).toEqual([
      "/lol/match/v5/matches/NA1_9", "/lol/match/v5/matches/NA1_9/timeline",
    ])
    // An explicit scan may retry an unavailable timeline, but has no stale grades.
    await importHistory().run(true)
    expect(calls).toBe(failAt + 1)
  })

  it("stops an endlessly repeated full page without advancing the coverage boundary", async () => {
    const get = vi.fn(async (path: string) => {
      if (path.includes("/ids?")) return Array(100).fill("NA1_9")
      throw new RiotApiError("missing", 404)
    })
    await expect(importer(get).run(true)).rejects.toThrow("repeated a full history page")
    expect(get).toHaveBeenCalledTimes(3)
    expect(progress.get(PUUID, "americas")).toMatchObject({
      status: "error", nextOffset: 100, coverageThroughSeconds: null,
    })
  })

  it("keeps importing after an unreadable timeline or a timeline for another region", async () => {
    const state = await importer(async (path) => {
      if (path.includes("/ids?")) return ["NA1_9", "NA1_8", "NA1_7"]
      if (path.endsWith("/timeline")) {
        if (path.includes("NA1_9")) return { info: { frames: [null] } }
        if (path.includes("NA1_8")) return { metadata: { matchId: "BR1_8" }, ...timelineDto() }
        return timelineDto()
      }
      return dto(Number(path.match(/(\d+)$/)![1]))
    }).run(true)
    expect(state).toMatchObject({ status: "complete", matchesImported: 3 })
    expect(db.prepare("SELECT game_id FROM selected_match_timelines").all()).toEqual([{ game_id: 7 }])
  })

  it("keeps the original regional identity, labels and timeline through duplicate and conflicting IDs", async () => {
    const get = vi.fn(async (path: string) => {
      if (path.includes("/ids?")) return ["NA1_9", "NA1_9", "BR1_9", "NA1_8"]
      if (path.endsWith("/timeline")) return timelineDto()
      return dto(9)
    })
    const changed = vi.fn()
    const state = await importer(get, changed).run(true)
    expect(state).toMatchObject({ matchesImported: 1, matchesSkipped: 3, idsScanned: 4 })
    expect(changed).toHaveBeenCalled()
    expect(matches.getMatch(9, PUUID)?.riotMatchId).toBe("NA1_9")
    expect(matches.getMatch(8, PUUID)).toBeUndefined()
    expect(get.mock.calls.filter(([path]) => path.endsWith("/timeline"))).toHaveLength(1)
    db.prepare("DELETE FROM match_label_evaluations WHERE game_id = 9").run()
    const idsOnly = vi.fn(async () => ["NA1_9"])
    const refresh = vi.fn()
    await importer(idsOnly, refresh).run(true)
    expect(idsOnly).toHaveBeenCalledOnce()
    expect(refresh).toHaveBeenCalledOnce()
    expect(matches.needsLabelEvaluation(9, PUUID)).toBe(false)
  })

  it("uses a newly captured timeline and keeps its labels on cached and full detail refreshes", async () => {
    const detail = dto(9)
    Object.assign(detail.info!, { gameMode: "CLASSIC", mapId: 11, queueId: 420 })
    const timeline = { info: { frames: [{
      ...timelineDto().info.frames[0],
      events: [{
        type: "CHAMPION_KILL", timestamp: 80_000, killerId: 2, victimId: 6, assistingParticipantIds: [1],
      }],
    }] } }
    const get = vi.fn(async (path: string) => {
      if (path.includes("/ids?")) return ["NA1_9"]
      return path.endsWith("/timeline") ? timeline : detail
    })
    const firstBlood = () => matches.getPerformanceLabels(9, PUUID)
      .find((label) => label.id === "first_blood_assist")
    await importer(get).run(true)
    expect(firstBlood()).toMatchObject({ source: "timeline", evidence: { timestamp: 80_000 } })

    // A v2 summary-only evaluation could be recorded as complete.
    matches.replacePerformanceLabels(9, PUUID, [], 2)
    get.mockClear()
    await importer(get).run(true)
    expect(get).toHaveBeenCalledOnce()
    expect(firstBlood()).toMatchObject({ source: "timeline", evidence: { timestamp: 80_000 } })

    db.prepare("UPDATE match_participants SET detail_version = 1").run()
    Object.assign(detail.info!.participants![0], { pentaKills: 1 })
    get.mockClear()
    await importer(get).run(true)
    expect(get.mock.calls.map(([path]) => path)).toEqual([
      expect.stringContaining("/ids?"), "/lol/match/v5/matches/NA1_9",
    ])
    expect(firstBlood()).toMatchObject({ source: "timeline", evidence: { timestamp: 80_000 } })
    expect(matches.getPerformanceLabels(9, PUUID)[0].id).toBe("pentakill")
  })

  it("remaps a retained Match-V5 timeline without a new download after a failed upgrade", async () => {
    await importer(async (path) => {
      if (path.includes("/ids?")) return ["NA1_9"]
      return path.endsWith("/timeline") ? timelineDto() : dto(9)
    }).run(true)
    db.prepare("UPDATE match_timeline_sources SET mapper_version = ?").run(TIMELINE_MAPPER_VERSION - 1)
    const read = () => db.prepare("SELECT * FROM match_timeline_sources WHERE game_id = 9").get()
    const ready = read()
    new TimelineRepository(db as never).persistStatus({
      gameId: 9, puuid: PUUID, source: "match_v5", sourceMatchId: "NA1_9",
      mapperVersion: TIMELINE_MAPPER_VERSION, status: "unavailable", capturedAt: Date.now(),
    })
    expect(read()).toEqual(ready)
    const idsOnly = vi.fn(async () => ["NA1_9"])
    const changed = vi.fn()
    await importer(idsOnly, changed).run(true)
    expect(idsOnly).toHaveBeenCalledOnce()
    expect(changed).toHaveBeenCalledOnce()
    expect(read()).toMatchObject({ mapper_version: TIMELINE_MAPPER_VERSION, status: "ready" })
  })

  it("does not replace a full scoreboard with an incomplete retry", async () => {
    await importer(async (path) => {
      if (path.includes("/ids?")) return ["NA1_9"]
      return path.endsWith("/timeline") ? timelineDto() : dto(9)
    }).run(true)
    db.prepare("UPDATE match_participants SET detail_version = 1").run()
    const partial = dto(9)
    partial.info!.participants = [{ ...partial.info!.participants![0], kills: 0 }]
    const state = await importer(async (path) => path.includes("/ids?") ? ["NA1_9"] : partial).run(true)
    expect(state.matchesSkipped).toBe(1)
    const rows = participants.getMatchDetail(9, PUUID).participants
    expect(rows).toHaveLength(10)
    expect(rows.find((row) => row.isPlayer === 1)?.kills).toBe(10)
  })

  it.each(["ids", "detail", "timeline"])("pauses without committing a late %s response", async (phase) => {
    const abort = new AbortController()
    const state = await importer(async (path) => {
      const scope = path.includes("/ids?") ? "ids" : path.endsWith("/timeline") ? "timeline" : "detail"
      if (scope === phase) abort.abort()
      if (scope === "ids") return phase === "ids" ? [] : ["NA1_9"]
      return scope === "timeline" ? timelineDto() : dto(9)
    }).run(true, abort.signal)
    expect(state).toMatchObject({ status: "paused", nextOffset: 0, idsScanned: 0 })
    expect(matches.countMatches(PUUID)).toBe(phase === "timeline" ? 1 : 0)
    expect(db.prepare("SELECT COUNT(*) AS count FROM match_timeline_sources").get()).toEqual({ count: 0 })
  })

  it("freezes endTime at the current second, never in the future", () => {
    const state = progress.start(PUUID, "americas", true, 1_999)

    expect(state.endTimeSeconds).toBe(1)
  })

  it("imports every returned ID and completes at the oldest page", async () => {
    const api = {
      get: vi.fn(async (path: string) => {
        if (path.includes("/ids?")) return ["NA1_1", "NA1_2"]
        return dto(Number(path.match(/(\d+)$/)![1]))
      }),
    }
    const updates: string[] = []
    const backfill = new RiotHistoryBackfill(
      "key",
      "americas",
      PUUID,
      matches,
      participants,
      new Map(),
      progress,
      {
        api: api as never,
        onProgress: (state) => updates.push(state.status),
      },
    )

    const state = await backfill.run(true)

    expect(state).toMatchObject({
      status: "complete",
      nextOffset: 2,
      idsScanned: 2,
      matchesDownloaded: 2,
      matchesImported: 2,
    })
    expect(matches.countMatches(PUUID)).toBe(2)
    expect(participants.getMatchDetail(1, PUUID).participants).toHaveLength(10)
    expect(participants.hasCurrentLobby(2, PUUID)).toBe(true)
    expect(updates).toEqual(["running", "running", "running", "complete"])
  })

  it("continues past the League client's latest 20 games and across Match-V5 pages", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => `NA1_${index + 1}`)
    const api = {
      get: vi.fn(async (path: string) => {
        if (path.includes("/ids?")) {
          return path.includes("start=100") ? ["NA1_101"] : firstPage
        }
        return dto(Number(path.match(/(\d+)$/)![1]))
      }),
    }
    const backfill = new RiotHistoryBackfill(
      "key",
      "americas",
      PUUID,
      matches,
      participants,
      new Map(),
      progress,
      { api: api as never },
    )

    const state = await backfill.run(true)
    const idRequests = api.get.mock.calls
      .map(([path]) => String(path))
      .filter((path) => path.includes("/ids?"))

    expect(idRequests).toHaveLength(2)
    expect(idRequests[0]).toContain("start=0&count=100")
    expect(idRequests[1]).toContain("start=100&count=100")
    expect(state).toMatchObject({
      status: "complete",
      idsScanned: 101,
      matchesImported: 101,
      nextOffset: 101,
    })
    expect(matches.countMatches(PUUID)).toBe(101)
  })

  it("counts bot games as skipped instead of importing them", async () => {
    const api = {
      get: vi.fn(async (path: string) => {
        if (path.includes("/ids?")) return ["NA1_890"]
        const bot = dto(890)
        bot.info!.queueId = 890
        bot.info!.gameMode = "CLASSIC"
        bot.info!.mapId = 11
        return bot
      }),
    }
    const backfill = new RiotHistoryBackfill(
      "key",
      "americas",
      PUUID,
      matches,
      participants,
      new Map(),
      progress,
      { api: api as never },
    )

    const state = await backfill.run(true)

    expect(state).toMatchObject({
      matchesImported: 0,
      matchesSkipped: 1,
    })
    expect(matches.countMatches(PUUID)).toBe(0)
    expect(db.prepare(`
      SELECT COUNT(DISTINCT game_id) AS total
      FROM match_participants WHERE puuid = ?
    `).get(PUUID)).toEqual({ total: 0 })
  })

  it("refreshes the Match-V5 PUUID from the signed-in Riot ID", async () => {
    const api = {
      get: vi.fn(async (path: string) => {
        if (path.includes("/riot/account/")) return { puuid: MATCH_PUUID }
        if (path.includes("/ids?")) return ["NA1_7"]
        return dto(7, MATCH_PUUID)
      }),
    }
    const resolved = vi.fn()
    const backfill = new RiotHistoryBackfill(
      "key",
      "americas",
      PUUID,
      matches,
      participants,
      new Map(),
      progress,
      {
        api: api as never,
        matchPuuid: "stale-match-puuid",
        riotId: { gameName: "Recall Player", tagLine: "NA1" },
        onAccountResolved: resolved,
      },
    )

    await backfill.run(true)

    expect(api.get.mock.calls[0][0]).toBe(
      "/riot/account/v1/accounts/by-riot-id/Recall%20Player/NA1",
    )
    expect(api.get.mock.calls[1][0]).toContain(
      `/by-puuid/${MATCH_PUUID}/ids?`,
    )
    expect(api.get.mock.calls[1][0]).not.toContain("stale-match-puuid")
    expect(resolved).toHaveBeenCalledWith(MATCH_PUUID)
    expect(matches.countMatches(PUUID)).toBe(1)
    expect(participants.getMatchDetail(7, PUUID).participants[0]).toMatchObject({
      isPlayer: 1,
    })
  })

  it.each(["paused", "running", "error"] as const)("resumes a %s full cutover scan across reconnections", async (state) => {
    const initial = progress.start(PUUID, "americas", true, 1_700_000_123_000)
    progress.advance(PUUID, "americas", 107, {
      idsScanned: 107, matchesDownloaded: 107, matchesImported: 96, matchesSkipped: 11,
    })
    if (state !== "running") progress.stop(PUUID, "americas", state)
    const api = { get: vi.fn(async (_path: string) => []) }
    const backfill = new RiotHistoryBackfill(
      "key", "americas", PUUID, matches, participants, new Map(), progress, { api: api as never },
    )
    const result = await backfill.run(restartHistoryForCutover(progress.get(PUUID, "americas")))
    expect(api.get.mock.calls[0][0]).toContain(`start=107&count=100&endTime=${initial.endTimeSeconds}`)
    expect(result).toMatchObject({ status: "complete", idsScanned: 107, matchesImported: 96 })
  })

  it("starts a fresh full cutover scan for completed or incremental imports", () => {
    expect(restartHistoryForCutover()).toBe(true)
    progress.start(PUUID, "americas", true)
    expect(restartHistoryForCutover(progress.complete(PUUID, "americas"))).toBe(true)
    progress.start(PUUID, "americas", true, Date.now(), 1_700_000_123)
    expect(restartHistoryForCutover(progress.stop(PUUID, "americas", "paused"))).toBe(true)
  })

  it("resumes the durable offset without replaying completed pages", async () => {
    progress.start(PUUID, "americas", true, 1)
    progress.advance(
      PUUID,
      "americas",
      100,
      {
        idsScanned: 100,
        matchesDownloaded: 90,
        matchesImported: 80,
        matchesSkipped: 10,
      },
      2,
    )
    progress.stop(PUUID, "americas", "paused", undefined, 3)

    const api = {
      get: vi.fn(async () => []),
    }
    const backfill = new RiotHistoryBackfill(
      "key",
      "americas",
      PUUID,
      matches,
      participants,
      new Map(),
      progress,
      { api: api as never },
    )

    const state = await backfill.run(false)

    expect(api.get.mock.calls[0][0]).toContain("start=100")
    expect(api.get.mock.calls[0][0]).toContain("endTime=")
    expect(state.status).toBe("complete")
    expect(state.idsScanned).toBe(100)
  })

  it("does not call Riot again after a completed automatic resume", async () => {
    progress.start(PUUID, "americas", true)
    progress.complete(PUUID, "americas")
    const api = { get: vi.fn() }
    const backfill = new RiotHistoryBackfill(
      "key",
      "americas",
      PUUID,
      matches,
      participants,
      new Map(),
      progress,
      { api: api as never, riotId: { gameName: "Test", tagLine: "NA1" } },
    )

    await expect(backfill.run(false)).resolves.toMatchObject({
      status: "complete",
    })
    expect(api.get).not.toHaveBeenCalled()
  })

  it("resumes at the exact match after an interrupted page", async () => {
    const firstApi = {
      get: vi.fn(async (path: string) => {
        if (path.includes("/ids?")) return ["NA1_20", "NA1_19"]
        if (path.endsWith("NA1_20")) return dto(20)
        throw new Error("network stopped")
      }),
    }
    const first = new RiotHistoryBackfill(
      "key",
      "americas",
      PUUID,
      matches,
      participants,
      new Map(),
      progress,
      { api: firstApi as never },
    )

    await expect(first.run(true)).rejects.toThrow("network stopped")
    const interrupted = progress.get(PUUID, "americas")!
    expect(interrupted).toMatchObject({
      status: "error",
      nextOffset: 1,
      idsScanned: 1,
    })

    const secondApi = {
      get: vi.fn(async (path: string) =>
        path.includes("/ids?") ? ["NA1_19"] : dto(19),
      ),
    }
    const second = new RiotHistoryBackfill(
      "replacement-key",
      "americas",
      PUUID,
      matches,
      participants,
      new Map(),
      progress,
      { api: secondApi as never },
    )
    const completed = await second.run(false)

    expect(secondApi.get.mock.calls[0][0]).toContain("start=1")
    expect(secondApi.get.mock.calls[0][0]).toContain(
      `endTime=${interrupted.endTimeSeconds}`,
    )
    expect(completed.status).toBe("complete")
    expect(matches.countMatches(PUUID)).toBe(2)
  })

  it("skips detail requests for matches with a complete local lobby", async () => {
    const firstApi = {
      get: vi.fn(async (path: string) =>
        path.includes("/ids?") ? ["NA1_9"] : dto(9),
      ),
    }
    await new RiotHistoryBackfill(
      "key",
      "americas",
      PUUID,
      matches,
      participants,
      new Map(),
      progress,
      { api: firstApi as never },
    ).run(true)

    const secondApi = {
      get: vi.fn(async (path: string) =>
        path.includes("/ids?") ? ["NA1_9"] : dto(9),
      ),
    }
    await new RiotHistoryBackfill(
      "key",
      "americas",
      PUUID,
      matches,
      participants,
      new Map(),
      progress,
      { api: secondApi as never },
    ).run(true)

    expect(secondApi.get).toHaveBeenCalledOnce()
    expect(secondApi.get.mock.calls[0][0]).toContain("/ids?")
  })

  it("enriches missing extended facts and persists a preferred Match-V5 timeline", async () => {
    const initialApi = {
      get: vi.fn(async (path: string) =>
        path.includes("/ids?") ? ["NA1_9"] : dto(9),
      ),
    }
    await new RiotHistoryBackfill(
      "key",
      "americas",
      PUUID,
      matches,
      participants,
      new Map(),
      progress,
      { api: initialApi as never },
    ).run(true)
    db.prepare(`
      UPDATE match_participants SET extended_metrics_json = '{}'
      WHERE game_id = 9 AND puuid = ? AND is_player = 1
    `).run(PUUID)

    const api = {
      get: vi.fn(async (path: string) => {
        if (path.includes("/ids?")) return ["NA1_9"]
        if (path.endsWith("/timeline")) return timelineDto()
        return dto(9)
      }),
    }
    const sources = new MatchSourceRepository(db as never)
    await new RiotHistoryBackfill(
      "key",
      "americas",
      PUUID,
      matches,
      participants,
      new Map(),
      progress,
      { api: api as never, sourceRepository: sources },
    ).run(true)

    expect(api.get.mock.calls.map(([path]) => String(path))).toEqual([
      expect.stringContaining("/ids?"),
      "/lol/match/v5/matches/NA1_9",
      "/lol/match/v5/matches/NA1_9/timeline",
    ])
    expect(participants.getMatchDetail(9, PUUID).participants
      .find((participant) => participant.isPlayer === 1)?.extendedMetrics)
      .toMatchObject({ totalTimeSpentDead: 90 })
    expect(db.prepare(`
      SELECT status, mapper_version AS mapperVersion
      FROM match_timeline_sources
      WHERE game_id = 9 AND puuid = ? AND source = 'match_v5'
    `).get(PUUID)).toEqual({ status: "ready", mapperVersion: TIMELINE_MAPPER_VERSION })
    expect(db.prepare(`
      SELECT status, mapper_version AS mapperVersion
      FROM selected_match_timelines WHERE game_id = 9 AND puuid = ?
    `).get(PUUID)).toEqual({ status: "ready", mapperVersion: TIMELINE_MAPPER_VERSION })
  })

  it("retries a previously unavailable Match-V5 timeline on explicit reimport", async () => {
    const initialApi = {
      get: vi.fn(async (path: string) =>
        path.includes("/ids?") ? ["NA1_9"] : dto(9),
      ),
    }
    await new RiotHistoryBackfill(
      "key", "americas", PUUID, matches, participants, new Map(), progress,
      { api: initialApi as never },
    ).run(true)
    const sources = new MatchSourceRepository(db as never)
    const missingApi = {
      get: vi.fn(async (path: string) => {
        if (path.includes("/ids?")) return ["NA1_9"]
        throw new RiotApiError("missing", 404)
      }),
    }
    await new RiotHistoryBackfill(
      "key", "americas", PUUID, matches, participants, new Map(), progress,
      { api: missingApi as never, sourceRepository: sources },
    ).run(true)
    expect(db.prepare(`
      SELECT status FROM match_timeline_sources
      WHERE game_id = 9 AND puuid = ? AND source = 'match_v5'
        AND mapper_version = ?
    `).get(PUUID, TIMELINE_MAPPER_VERSION)).toEqual({ status: "unavailable" })

    const recoveredApi = {
      get: vi.fn(async (path: string) =>
        path.includes("/ids?") ? ["NA1_9"] : timelineDto(),
      ),
    }
    await new RiotHistoryBackfill(
      "key", "americas", PUUID, matches, participants, new Map(), progress,
      { api: recoveredApi as never, sourceRepository: sources },
    ).run(true)

    expect(recoveredApi.get).toHaveBeenCalledTimes(2)
    expect(db.prepare(`
      SELECT status FROM match_timeline_sources
      WHERE game_id = 9 AND puuid = ? AND source = 'match_v5'
        AND mapper_version = ?
    `).get(PUUID, TIMELINE_MAPPER_VERSION)).toEqual({ status: "ready" })
  })

  it("does not let an incomplete Match-V5 timeline displace a ready LCU source", async () => {
    const initialApi = {
      get: vi.fn(async (path: string) =>
        path.includes("/ids?") ? ["NA1_9"] : dto(9),
      ),
    }
    await new RiotHistoryBackfill(
      "key", "americas", PUUID, matches, participants, new Map(), progress,
      { api: initialApi as never },
    ).run(true)
    const sources = new MatchSourceRepository(db as never)
    const stored = participants.getMatchDetail(9, PUUID).participants
    const local = mapTimeline(
      timelineDto().info.frames,
      1,
      new Map(stored.map((entry) => [entry.participantId, entry.teamId])),
    )
    sources.persistTimelineSource({
      gameId: 9,
      puuid: PUUID,
      source: "league_client",
      sourceMatchId: "9",
      mapperVersion: TIMELINE_MAPPER_VERSION,
      timeline: local,
      capturedAt: 1,
    })
    const incomplete = {
      info: {
        frames: [{
          timestamp: 1_200_000,
          participantFrames: {
            "1": timelineDto().info.frames[0].participantFrames["1"],
          },
          events: [],
        }],
      },
    }
    const api = {
      get: vi.fn(async (path: string) =>
        path.includes("/ids?") ? ["NA1_9"] : incomplete,
      ),
    }
    await new RiotHistoryBackfill(
      "key", "americas", PUUID, matches, participants, new Map(), progress,
      { api: api as never, sourceRepository: sources },
    ).run(true)

    expect(db.prepare(`
      SELECT status FROM match_timeline_sources
      WHERE game_id = 9 AND puuid = ? AND source = 'match_v5'
        AND mapper_version = ?
    `).get(PUUID, TIMELINE_MAPPER_VERSION)).toEqual({ status: "unavailable" })
    expect(db.prepare(`
      SELECT selected.data_json = source.data_json AS sameData
      FROM selected_match_timelines selected
      JOIN match_timeline_sources source
        ON source.game_id = selected.game_id AND source.puuid = selected.puuid
       AND source.source = 'league_client' AND source.mapper_version = ?
      WHERE selected.game_id = 9 AND selected.puuid = ?
    `).get(TIMELINE_MAPPER_VERSION, PUUID)).toEqual({ sameData: 1 })
  })
})
