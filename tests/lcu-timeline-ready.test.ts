import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import Database from "better-sqlite3-node"
import { describe, expect, it, vi } from "vitest"
import { applyMigrations } from "../electron/main/database/migrations.js"
import { MatchSourceRepository } from "../electron/main/database/match-source-repo.js"
import { TimelineRepository } from "../electron/main/database/timeline-repo.js"
import { MatchesRepository } from "../electron/main/database/matches-repo.js"
import { ParticipantsRepository } from "../electron/main/database/participants-repo.js"
import {
  LCU_TIMELINE_404_GRACE_MS,
  LCU_TIMELINE_LOADING_STALE_MS,
  LCU_TIMELINE_MAX_ATTEMPTS,
  LcuTimelineService,
} from "../electron/main/lcu-timeline-service.js"
import { LcuRequestError } from "../electron/main/lcu-client.js"
import type { ParticipantRow } from "../electron/main/matches/types.js"
import { mapTimeline, TIMELINE_MAPPER_VERSION } from "../electron/main/riot/timeline-mapper.js"
import { buildMatchRow } from "./fixtures/matches.js"
import { hasCompleteSides, rosterGroups } from "../src/helpers/match-roster.js"

const PUUID = "timeline-owner"

const owner = (): ParticipantRow => ({
  gameId: 1,
  puuid: PUUID,
  participantId: 1,
  teamId: 100,
  isPlayer: 1,
  championId: 84,
  win: 1,
  summonerName: "Owner#NA1",
  profileIcon: 501,
  spell1Id: 4,
  spell2Id: 14,
  items: [1001, 3006, 3031, 3072, 3094, 6673, 2055],
  perkPrimaryStyle: 8000,
  perkSubStyle: 8300,
  perks: [8005, 9111, 9104, 8014, 8345, 8347],
  champLevel: 18,
  kills: 5,
  deaths: 3,
  assists: 8,
  goldEarned: 12_000,
  goldSpent: 11_000,
  damageToChampions: 20_000,
  totalDamageDealt: 90_000,
  magicDamageToChampions: 5_000,
  physicalDamageToChampions: 14_000,
  trueDamageToChampions: 1_000,
  damageTaken: 20_000,
  damageSelfMitigated: 10_000,
  totalHeal: 3_000,
  totalUnitsHealed: 1,
  timeCcingOthers: 20,
  largestKillingSpree: 3,
  largestMultiKill: 2,
  doubleKills: 1,
  tripleKills: 0,
  quadraKills: 0,
  pentaKills: 0,
  totalMinionsKilled: 100,
  neutralMinions: 0,
  visionScore: 20,
  wardsPlaced: 8,
  wardsKilled: 2,
  controlWards: 1,
  damageObjectives: 5_000,
  damageTurrets: 2_000,
  turretKills: 1,
  inhibitorKills: 0,
  longestTimeLiving: 400,
  firstBlood: 0,
  firstTower: 0,
  lane: "MIDDLE",
  role: "MIDDLE",
})

const rawTimeline = {
  frames: [{
    timestamp: 0,
    participantFrames: {
      "1": {
        participantId: 1,
        currentGold: 500,
        totalGold: 500,
        level: 1,
        xp: 0,
        minionsKilled: 0,
        jungleMinionsKilled: 0,
        position: { x: 5_000, y: 5_000 },
      },
    },
    events: [],
  }],
}

function database(file = ":memory:") {
  const db = new Database(file)
  applyMigrations(db)
  new MatchesRepository(db).insertMany([buildMatchRow({
    gameId: 1,
    puuid: PUUID,
    riotMatchId: "NA1_1",
  })])
  new ParticipantsRepository(db).insertMany([owner()])
  return db
}

function roster(size = 10) {
  return Array.from({ length: size }, (_, index) => ({
    ...owner(), participantId: index + 1, teamId: index < size / 2 ? 100 : 200,
    isPlayer: Number(index === 0), championId: index + 1,
    extendedMetrics: size === 18 ? {
      playerSubteamId: index % 6 + 1, subteamPlacement: index % 6 + 1,
    } : {},
  }))
}

function lobbyFrames(players: ParticipantRow[]) {
  return { frames: [0, 1_200_000].map((timestamp) => ({
    timestamp,
    participantFrames: Object.fromEntries(players.map(({ participantId, teamId }) => [
      participantId, { participantId, totalGold: timestamp ? (teamId === 100 ? 10_000 : 9_000) : 500 },
    ])),
    events: timestamp ? [{ type: "CHAMPION_KILL", killerId: 6, victimId: 1, timestamp: 540_000 }] : [],
  })) }
}

describe("LCU timeline ready integration", () => {
  it("reserves the writer before reading the raw timeline link during concurrent grading", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "recall-timeline-"))
    const file = path.join(root, "test.db")
    const db = database(file)
    db.pragma("journal_mode = WAL")
    const worker = new Database(file, { timeout: 0 })
    const persist = TimelineRepository.prototype.persistReady
    let blocked = false
    const attempt = vi.spyOn(TimelineRepository.prototype, "persistReady")
      .mockImplementationOnce(function (this: TimelineRepository, input) {
        // Force the same race as a worker committing between the SELECT
        // that verifies a raw link and the INSERT of a compact timeline.
        db.prepare("SELECT 1 FROM match_source_payloads LIMIT 1").get()
        try {
          worker.prepare("UPDATE matches SET kills = kills + 1 WHERE game_id = 1").run()
        } catch (error) {
          if ((error as { code?: string }).code !== "SQLITE_BUSY") throw error
          blocked = true
        }
        return persist.call(this, input)
      })
    try {
      const request = vi.fn().mockResolvedValue(rawTimeline)
      const service = new LcuTimelineService(db, () => ({ request }), () => undefined)
      await expect(service.request(1, PUUID)).resolves.toMatchObject({ status: "ready" })
      expect(blocked).toBe(true)
      expect(request).toHaveBeenCalledOnce()
      expect(attempt).toHaveBeenCalledOnce()
      expect(worker.prepare("SELECT mapping_status FROM match_source_payloads").get())
        .toEqual({ mapping_status: "mapped" })
      expect(worker.prepare("UPDATE matches SET kills = kills + 1 WHERE game_id = 1").run().changes).toBe(1)
    } finally {
      attempt.mockRestore()
      worker.close()
      db.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("recovers retained timelines misclassified by an earlier database lock even offline", () => {
    const db = database()
    const sources = new MatchSourceRepository(db)
    const raw = sources.persistRawPayload({
      ownerPuuid: PUUID, gameId: 1, kind: "timeline", source: "league_client",
      sourceMatchId: "1", mapperVersion: TIMELINE_MAPPER_VERSION, body: rawTimeline, fetchedAt: 500,
    })
    sources.setMappingResult(raw, "unmappable", 510, { gameId: 1, error: "database is locked" })
    const service = new LcuTimelineService(db, () => undefined, () => undefined)
    expect(service.get(1, PUUID)).toMatchObject({ status: "ready", fetchedAt: 500 })
    expect(db.prepare("SELECT mapping_status, mapping_error FROM match_source_payloads").get())
      .toEqual({ mapping_status: "mapped", mapping_error: null })
    db.close()
  })

  it("retries a busy local commit from the archive without repeating a League request", async () => {
    const db = database()
    const request = vi.fn().mockResolvedValue(rawTimeline)
    const ready = vi.fn()
    const service = new LcuTimelineService(db, () => ({ request }), () => undefined, ready)
    const attempt = vi.spyOn(MatchSourceRepository.prototype, "setMappingResult")
      .mockImplementationOnce(() => {
        throw Object.assign(new Error("writer busy"), { code: "SQLITE_BUSY_SNAPSHOT" })
      })
    try {
      await expect(service.request(1, PUUID)).resolves.toMatchObject({ status: "ready" })
      expect(request).toHaveBeenCalledOnce()
      expect(ready).toHaveBeenCalledOnce()
      expect(db.prepare("SELECT mapping_status, observation_count FROM match_source_payloads").get())
        .toEqual({ mapping_status: "mapped", observation_count: 1 })
    } finally {
      attempt.mockRestore()
      db.close()
    }
  })

  it("repairs team evidence immediately after a partial scoreboard fills in without losing events or raw links", async () => {
    const db = database()
    const players = roster()
    const request = vi.fn().mockResolvedValue(lobbyFrames(players))
    const service = new LcuTimelineService(db, () => ({ request }), () => undefined)
    const timelines = new TimelineRepository(db)
    await service.queueRecentMatches(PUUID)
    const before = timelines.selected(1, PUUID)!
    expect(before.summary.frames[1]).toMatchObject({ teamGoldComplete: false })
    expect(before.summary.turningPoints).toEqual([])
    const participants = new ParticipantsRepository(db)
    participants.insertMany(players.slice(1))
    const after = timelines.selected(1, PUUID)!
    expect(after.summary.frames[1]).toMatchObject({
      teamGoldComplete: true, blueGold: 50_000, redGold: 45_000,
    })
    expect(after.summary.frames[1].participants.every((row) => row.teamId)).toBe(true)
    expect(after.summary.events[0]).toMatchObject({ eventId: before.summary.events[0].eventId, teamId: 200 })
    expect(after.summary.turningPoints[0].swing).toBe(5_000)
    expect(after.dataSha256).not.toBe(before.dataSha256)
    expect(after.sourcePayloadSha256).toBe(before.sourcePayloadSha256)
    expect(after.capturedAt).toBe(before.capturedAt)
    participants.insertMany(players)
    await service.queueRecentMatches(PUUID)
    expect(timelines.selected(1, PUUID)).toEqual(after)
    expect(request).toHaveBeenCalledOnce()
    db.close()
  })

  it.each(["offline review", "account drain"])("repairs old compact rows once at %s without a raw payload", async (entry) => {
    const db = database()
    const players = roster()
    new ParticipantsRepository(db).insertMany(players)
    const timelines = new TimelineRepository(db)
    const legacy = mapTimeline(lobbyFrames(players).frames, 1, new Map([[1, 100]]))
    Object.assign(legacy.frames[1], { teamGoldComplete: true, blueGold: 10_000, redGold: 0 })
    legacy.participantLifeIntervals = [{ participantId: 1, diedAtMs: 540_000, respawnAtMs: 570_000 }]
    timelines.persistReady({
      gameId: 1, puuid: PUUID, source: "league_client", sourceMatchId: "1",
      mapperVersion: TIMELINE_MAPPER_VERSION, timeline: legacy, capturedAt: 1234,
    })
    db.prepare("UPDATE match_timeline_sources SET evidence_counts_json = '{}'").run()
    const ready = vi.fn()
    const request = vi.fn()
    const service = new LcuTimelineService(db, () => entry === "offline review" ? undefined : { request },
      () => undefined, ready)
    if (entry === "account drain") await service.queueRecentMatches(PUUID)
    else service.get(1, PUUID)
    const repaired = timelines.selected(1, PUUID)!
    expect(repaired.summary.frames[1]).toMatchObject({ blueGold: 50_000, redGold: 45_000 })
    expect(repaired.summary.participantLifeIntervals).toEqual(legacy.participantLifeIntervals)
    expect(repaired.capturedAt).toBe(1234)
    service.get(1, PUUID)
    await service.queueRecentMatches(PUUID)
    expect(ready).toHaveBeenCalledOnce()
    expect(request).not.toHaveBeenCalled()
    expect(timelines.legacyRosterCandidates(PUUID)).toEqual([])
    db.close()
  })

  it("keeps the recorded events but removes old artificial Arena gold swings, including with ten players", async () => {
    const db = database()
    db.prepare("UPDATE matches SET mode = 'other', mode_family = 'other', game_mode = 'CHERRY', queue_id = 1740").run()
    const players = roster()
    new ParticipantsRepository(db).insertMany(players)
    const timelines = new TimelineRepository(db)
    const teams = new Map(players.map((row) => [row.participantId, row.teamId]))
    const legacy = mapTimeline(lobbyFrames(players).frames, 1, teams)
    expect(legacy.turningPoints).toHaveLength(1)
    timelines.persistReady({
      gameId: 1, puuid: PUUID, source: "match_v5", sourceMatchId: "NA1_1",
      mapperVersion: TIMELINE_MAPPER_VERSION, timeline: legacy, capturedAt: 1234,
    })
    db.prepare("UPDATE match_timeline_sources SET evidence_counts_json = '{}'").run()
    const service = new LcuTimelineService(db, () => undefined, () => undefined)
    const repaired = service.get(1, PUUID).summary!
    expect(repaired.events).toEqual(legacy.events)
    expect(repaired.frames[1]).toMatchObject({ ownerGold: 10_000, teamGoldComplete: false, blueGold: 0, redGold: 0 })
    expect(repaired.turningPoints).toEqual([])
    expect(timelines.selected(1, PUUID)?.source).toBe("match_v5")
    db.close()
  })

  it.each([1700, 1740, 1750, 9999])("captures Arena events for queue %i without combining six trios into two sides", async (queueId) => {
    const db = database()
    db.prepare(`UPDATE matches SET mode = 'other', mode_family = 'other', queue_id = ?, game_mode = ?`)
      .run(queueId, queueId === 9999 ? "CHERRY" : "")
    const players = roster(18)
    const participants = new ParticipantsRepository(db)
    participants.insertMany(players)
    const match = new MatchesRepository(db).getMatch(1, PUUID)!
    const saved = participants.getMatchDetail(1, PUUID).participants
    expect(rosterGroups(match, saved).map((group) => group.rows.length)).toEqual([3, 3, 3, 3, 3, 3])
    expect(hasCompleteSides(match, saved)).toBe(false)
    const request = vi.fn().mockResolvedValue(lobbyFrames(players))
    const service = new LcuTimelineService(db, () => ({ request }), () => undefined)
    await service.queueRecentMatches(PUUID)
    const summary = service.get(1, PUUID).summary!
    expect(summary.events).toHaveLength(1)
    expect(summary.frames[1]).toMatchObject({
      ownerGold: 10_000, teamGoldComplete: false, blueGold: 0, redGold: 0,
    })
    expect(summary.frames[1].participants).toHaveLength(18)
    expect(summary.turningPoints).toEqual([])
    expect(request).toHaveBeenCalledOnce()
    db.close()
  })

  it("captures URF with real 5v5 sides and still excludes unmatched or ownerless games", async () => {
    const db = database()
    const players = roster()
    new ParticipantsRepository(db).insertMany(players)
    db.prepare("UPDATE matches SET mode = 'urf', mode_family = 'other', game_mode = 'URF', queue_id = 900").run()
    const request = vi.fn().mockResolvedValue(lobbyFrames(players))
    const service = new LcuTimelineService(db, () => ({ request }), () => undefined)
    db.prepare("UPDATE matches SET is_matched = 0").run()
    await service.queueRecentMatches(PUUID)
    db.prepare("UPDATE matches SET is_matched = 1").run()
    db.prepare("UPDATE match_participants SET is_player = 0").run()
    await service.queueRecentMatches(PUUID)
    expect(request).not.toHaveBeenCalled()
    db.prepare("UPDATE match_participants SET is_player = 1 WHERE participant_id = 1").run()
    await service.queueRecentMatches(PUUID)
    expect(service.get(1, PUUID).summary?.frames[1]).toMatchObject({
      teamGoldComplete: true, blueGold: 50_000, redGold: 45_000,
    })
    expect(request).toHaveBeenCalledOnce()
    db.close()
  })

  it("joins overlapping review and bookmark requests for the same game", async () => {
    const db = database()
    const request = vi.fn().mockResolvedValue(rawTimeline)
    const ready = vi.fn()
    const service = new LcuTimelineService(db, () => ({ request }), () => undefined, ready)
    const both = await Promise.all([service.request(1, PUUID), service.request(1, PUUID)])
    expect(both.every((result) => result.status === "ready")).toBe(true)
    expect(request).toHaveBeenCalledOnce()
    expect(ready).toHaveBeenCalledOnce()
    db.close()
  })

  it("rebuilds retained Match-V5 history offline, preserving valid local fallback data", async () => {
    const db = database()
    const sources = new MatchSourceRepository(db)
    const timelines = new TimelineRepository(db)
    const service = new LcuTimelineService(db, () => undefined, () => undefined)
    const base = {
      ownerPuuid: PUUID, gameId: 1, kind: "timeline" as const,
      mapperVersion: TIMELINE_MAPPER_VERSION - 1, fetchedAt: 1_000,
    }
    sources.persistRawPayload({
      ...base, source: "league_client", sourceMatchId: "1", body: rawTimeline,
    })
    const riot = { ...base, source: "match_v5" as const, sourceMatchId: "NA1_1" }
    sources.persistRawPayload({ ...riot, body: { info: rawTimeline } })
    expect(service.get(1, PUUID).status).toBe("ready")
    expect(timelines.selected(1, PUUID)?.source).toBe("league_client")

    const body = { info: { frames: [
      rawTimeline.frames[0],
      { ...rawTimeline.frames[0], timestamp: 1_200_000 },
    ] } }
    sources.persistRawPayload({ ...riot, body, sourceMatchId: "EUW1_1" })
    sources.persistRawPayload({ ...riot, body: { ...body, metadata: { matchId: "EUW1_1" } } })
    expect(service.get(1, PUUID).summary?.frames).toHaveLength(1)
    const raw = sources.persistRawPayload({ ...riot, body, fetchedAt: 2_000 })
    sources.persistRawPayload({ ...riot, body: { info: { frames: [] } }, fetchedAt: 3_000 })
    const recovered = await service.request(1, PUUID)
    expect(recovered.status).toBe("ready")
    expect(recovered.summary?.frames).toHaveLength(2)
    expect(timelines.selected(1, PUUID)).toMatchObject({
      source: "match_v5", sourcePayloadSha256: raw.sha256, capturedAt: 2_000,
    })
    expect(timelines.source(1, PUUID, "league_client")?.status).toBe("ready")
    db.close()
  })

  it("runs onReady only after the selected compact timeline is durable", async () => {
    const db = database()
    const observedStatus: string[] = []
    const onReady = vi.fn(() => {
      const row = db.prepare(`
        SELECT status, mapper_version AS mapperVersion, data_json AS dataJson
        FROM selected_match_timelines WHERE game_id = 1 AND puuid = ?
      `).get(PUUID) as { status: string; mapperVersion: number; dataJson: string }
      observedStatus.push(`${row.status}:${row.mapperVersion}:${Boolean(row.dataJson)}`)
    })
    const service = new LcuTimelineService(
      db,
      () => ({ request: vi.fn().mockResolvedValue(rawTimeline) }),
      () => undefined,
      onReady,
    )

    const result = await service.request(1, PUUID)

    expect(result.status).toBe("ready")
    expect(onReady).toHaveBeenCalledOnce()
    expect(onReady).toHaveBeenCalledWith(
      1,
      PUUID,
      expect.objectContaining({ frames: expect.any(Array), events: expect.any(Array) }),
    )
    expect(observedStatus).toEqual([`ready:${TIMELINE_MAPPER_VERSION}:true`])
  })

  it("retries transient local timeline failures within a bounded attempt count", async () => {
    const db = database()
    const request = vi.fn()
      .mockRejectedValueOnce(new LcuRequestError(503, "/timeline"))
      .mockResolvedValue(rawTimeline)
    const service = new LcuTimelineService(
      db,
      () => ({ request }),
      () => undefined,
    )

    await expect(service.request(1, PUUID)).resolves.toMatchObject({ status: "ready" })
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls.length).toBeLessThanOrEqual(LCU_TIMELINE_MAX_ATTEMPTS)
  })

  it("retries a local 404 without making the missing timeline permanently sticky", async () => {
    const db = database()
    const match = db.prepare(`SELECT played_at AS playedAt, duration_secs AS durationSecs
      FROM matches WHERE game_id = 1 AND puuid = ?`).get(PUUID) as {
        playedAt: number
        durationSecs: number
      }
    const justFinished = match.playedAt + match.durationSecs * 1000 + 1_000
    const request = vi.fn().mockRejectedValue(new LcuRequestError(404, "/timeline"))
    const service = new LcuTimelineService(
      db,
      () => ({ request }),
      () => undefined,
      undefined,
      undefined,
      () => justFinished,
    )

    await expect(service.request(1, PUUID)).resolves.toMatchObject({ status: "error" })
    expect(request).toHaveBeenCalledTimes(LCU_TIMELINE_MAX_ATTEMPTS)

    request.mockResolvedValueOnce(rawTimeline)
    await expect(service.request(1, PUUID)).resolves.toMatchObject({ status: "ready" })
  })

  it("stops retrying a 404 after the local post-game grace window", async () => {
    const db = database()
    const match = db.prepare(`SELECT played_at AS playedAt, duration_secs AS durationSecs
      FROM matches WHERE game_id = 1 AND puuid = ?`).get(PUUID) as {
        playedAt: number
        durationSecs: number
      }
    const request = vi.fn().mockRejectedValue(new LcuRequestError(404, "/timeline"))
    const service = new LcuTimelineService(
      db,
      () => ({ request }),
      () => undefined,
      undefined,
      undefined,
      () => match.playedAt + match.durationSecs * 1000 + LCU_TIMELINE_404_GRACE_MS + 1,
    )

    await expect(service.request(1, PUUID)).resolves.toMatchObject({ status: "unavailable" })
    expect(request).toHaveBeenCalledTimes(LCU_TIMELINE_MAX_ATTEMPTS)
    await expect(service.request(1, PUUID)).resolves.toMatchObject({ status: "unavailable" })
    expect(request).toHaveBeenCalledTimes(LCU_TIMELINE_MAX_ATTEMPTS)
  })

  it("remaps an outdated compact timeline from its durable raw payload", async () => {
    const db = database()
    const request = vi.fn().mockResolvedValue(rawTimeline)
    const service = new LcuTimelineService(
      db,
      () => ({ request }),
      () => undefined,
    )
    await service.request(1, PUUID)
    // v32 prunes old compact generations. Their canonical raw body remains
    // sufficient for a local rebuild without another client request.
    db.prepare(`
      DELETE FROM match_timeline_sources
      WHERE game_id = 1 AND puuid = ? AND source = 'league_client'
    `).run(PUUID)

    request.mockClear()
    await service.queueRecentMatches(PUUID)
    expect(db.prepare(`
      SELECT mapper_version AS mapperVersion, status
      FROM match_timeline_sources
      WHERE game_id = 1 AND puuid = ? AND source = 'league_client'
    `).get(PUUID)).toEqual({ mapperVersion: TIMELINE_MAPPER_VERSION, status: "ready" })
    expect(request).not.toHaveBeenCalled()
  })

  it("recovers a stale loading row during the account drain", async () => {
    const db = database()
    const now = 1_000_000
    db.prepare(`
      INSERT INTO match_timeline_sources
        (game_id, puuid, source, source_match_id, status, mapper_version,
         event_categories_json, evidence_counts_json, captured_at, updated_at)
      VALUES (1, ?, 'league_client', '1', 'loading', ?, '[]', '{}', ?, ?)
    `).run(
      PUUID,
      TIMELINE_MAPPER_VERSION,
      now - LCU_TIMELINE_LOADING_STALE_MS - 1,
      now - LCU_TIMELINE_LOADING_STALE_MS - 1,
    )
    const request = vi.fn().mockResolvedValue(rawTimeline)
    const service = new LcuTimelineService(
      db,
      () => ({ request }),
      () => undefined,
      undefined,
      undefined,
      () => now,
    )

    expect(service.get(1, PUUID)).toMatchObject({
      status: "error",
      error: expect.stringContaining("interrupted"),
    })
    await service.queueRecentMatches(PUUID)

    expect(request).toHaveBeenCalledOnce()
    expect(service.get(1, PUUID)).toMatchObject({ status: "ready" })
  })

  it("times out a hung local request after bounded attempts", async () => {
    const db = database()
    const request = vi.fn(() => new Promise(() => undefined))
    const service = new LcuTimelineService(
      db,
      () => ({ request }),
      () => undefined,
      undefined,
      undefined,
      Date.now,
      1,
    )

    await expect(service.request(1, PUUID)).resolves.toMatchObject({
      status: "error",
      error: "League Client timeline request timed out",
    })
    expect(request).toHaveBeenCalledTimes(LCU_TIMELINE_MAX_ATTEMPTS)
  })

  it("makes a structurally incomplete payload terminal for the current mapper", async () => {
    const db = database()
    const request = vi.fn().mockResolvedValue({ frames: [] })
    const service = new LcuTimelineService(
      db,
      () => ({ request }),
      () => undefined,
    )

    await expect(service.request(1, PUUID)).resolves.toMatchObject({
      status: "unavailable",
      error: "League Client timeline data is incomplete",
    })
    await service.queueRecentMatches(PUUID)
    expect(request).toHaveBeenCalledOnce()
    expect(db.prepare(`
      SELECT mapper_version AS mapperVersion, mapping_status AS mappingStatus
      FROM match_source_payloads
      WHERE owner_puuid = ? AND source = 'league_client' AND kind = 'timeline'
    `).get(PUUID)).toEqual({
      mapperVersion: TIMELINE_MAPPER_VERSION,
      mappingStatus: "unmappable",
    })
  })
})
