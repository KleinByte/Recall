import Database from "better-sqlite3-node"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { ActiveGameRepository } from "../electron/main/database/active-game-repo.js"
import { MatchesRepository } from "../electron/main/database/matches-repo.js"
import { applyMigrations } from "../electron/main/database/migrations.js"
import { MinimapTelemetryRepository } from "../electron/main/database/minimap-telemetry-repo.js"
import type { LiveGameSnapshot } from "../electron/main/game-client.js"
import type { MatchRow } from "../electron/main/matches/types.js"
import { PostGamePathingAnalysisService } from "../electron/main/pathing/postgame-pathing-analysis-service.js"
import type { ChampionTemplateDescriptor } from "../src/shared/minimap/contracts.js"
import { DEFAULT_MINIMAP_PLAYBACK_CONFIDENCE } from "../src/shared/minimap/path-processing.js"
import { buildMatchRow } from "./fixtures/matches.js"

const puuid = "practice-owner"
const playedAt = 1_700_000_000_000
const idle = { livePhase: "Idle" as const, gameActive: false, collectionDisabled: false }

function fixture() {
  const db = new Database(":memory:")
  onTestFinished(() => db.close())
  applyMigrations(db)
  const matches = new MatchesRepository(db)
  const telemetry = new MinimapTelemetryRepository(db)
  function game(gameId: number, overrides: Partial<MatchRow> = {}) {
    matches.insertMany([buildMatchRow({
      gameId, puuid, playedAt, durationSecs: 300, championId: 20, mapId: 11,
      gameMode: "PRACTICETOOL", gameType: "CUSTOM_GAME", queueId: 0,
      mode: "sr_normal", modeFamily: "sr", isMatched: 0, resolvedPosition: "JUNGLE",
      ...overrides,
    })])
  }
  function track(gameId: number, options: Partial<ChampionTemplateDescriptor> & {
    times?: number[]
    owner?: string
    confidence?: number
  } = {}) {
    const { times = [1_000, 1_250, 1_500], owner = puuid, confidence = .98, ...identity } = options
    for (const gameTimeMs of times) {
      telemetry.appendChampionObservation(owner, {
        gameId, gameTimeMs, frameSequence: gameTimeMs / 250, team: "ally",
        championName: "Nunu", participantKey: "ally:riot:synthetic#test", isLocal: true,
        identityConfidence: confidence, positionConfidence: 1, detectorVersion: 4,
        position: { x: .32 + gameTimeMs / 1_000_000, y: .72 },
        source: "minimap_cv", continuity: "continuous", ...identity,
      })
    }
    telemetry.flushAll()
  }
  return { db, matches, telemetry, game, track }
}

describe("Practice Tool recordings", () => {
  it("recognizes historical mode text and the current Practice queue when mode is missing", () => {
    const { game, track, telemetry } = fixture()
    game(71, { gameMode: " PracticeTool " })
    game(72, { queueId: 3140, gameMode: "" })
    track(71)
    track(72)
    expect(telemetry.listPracticeRecordings(puuid).map((row) => row.gameId)).toEqual([72, 71])
  })

  it("lists only the owner's completed paths newest first, without player data or a scoreboard", () => {
    const { game, track, telemetry } = fixture()
    game(11)
    track(11)
    game(10, { playedAt: playedAt + 600_000, championId: 62 })
    track(10, { championName: "MonkeyKing" })
    game(12)
    track(12, { owner: "other" })
    game(12, { puuid: "other" })
    const newest = { gameId: 10, playedAt: playedAt + 600_000, durationSecs: 300, championId: 62 }
    expect(telemetry.listPracticeRecordings(puuid)).toEqual([
      newest, { gameId: 11, playedAt, durationSecs: 300, championId: 20 },
    ])
    expect(telemetry.listPracticeRecordings(puuid, 10)).toEqual([newest])
    expect(telemetry.listPracticeRecordings(puuid, 12)).toEqual([])
    expect(telemetry.listPracticeRecordings("other").map((row) => row.gameId)).toEqual([12])
    expect(telemetry.listPracticeRecordings(puuid, NaN)).toEqual([])
    expect(telemetry.canRepairPathing(12, puuid)).toBe(false)
  })

  it("excludes unrelated custom and unfinished games without changing ordinary stats or recovery", () => {
    const { game, track, telemetry, matches } = fixture()
    const excluded: Partial<MatchRow>[] = [
      { gameMode: "CLASSIC", gameType: "PRACTICETOOL" }, { mapId: 12 }, { modeFamily: "other" },
      { durationSecs: 0 }, { durationQuality: "inconsistent" }, { playedAt: Date.now() },
      { gameEndTimestamp: Date.now() + 60_000 }, { endOfGameResult: "TerminatedInError" },
      { endedInEarlySurrender: 1 },
    ]
    excluded.forEach((overrides, index) => {
      game(index + 1, overrides)
      track(index + 1)
      expect(telemetry.canRepairPathing(index + 1, puuid)).toBe(false)
    })
    game(20)
    track(20)
    game(21, { gameMode: "CLASSIC", gameType: "MATCHED_GAME", isMatched: 1, queueId: 400 })
    track(21)
    expect(telemetry.listPracticeRecordings(puuid).map((row) => row.gameId)).toEqual([20])
    expect(telemetry.canRepairPathing(21, puuid)).toBe(true)
    expect(matches.getSummary({ puuid }).games).toBe(1)
    expect(telemetry.getChampionJungleClearStats(puuid, 20).jungleGames).toBe(1)
  })

  it("rejects ambiguous, mismatched, missing or unplayable local tracks", () => {
    const { game, track, telemetry } = fixture()
    for (let id = 1; id <= 9; id++) game(id)
    track(1, { isLocal: false })
    track(2, { team: "enemy" })
    track(3, { championName: "Ahri" })
    track(4)
    track(4, { participantKey: "different-local" })
    track(5)
    track(5, { championName: "Unknown", times: [2_000, 2_250] })
    track(6, { times: [2_000] })
    track(7, { times: [400_000, 400_250] })
    track(8, { times: [2_000, 2_000] })
    expect(telemetry.listPracticeRecordings(puuid)).toEqual([])
    for (let id = 1; id <= 9; id++) expect(telemetry.canRepairPathing(id, puuid)).toBe(false)
  })

  it("requires two visible endpoints and skips weak early positions", () => {
    const { game, track, telemetry } = fixture()
    for (const id of [31, 32]) {
      game(id)
      track(id, { confidence: DEFAULT_MINIMAP_PLAYBACK_CONFIDENCE - .01 })
    }
    track(32, { times: [2_000, 2_250], confidence: DEFAULT_MINIMAP_PLAYBACK_CONFIDENCE })
    game(33)
    track(33, { times: [1_000, 10_000] })
    game(34)
    track(34, { participantKey: "enemy:riot:synthetic#test" })
    game(35)
    track(35, { participantKey: "ally:slot:0:ahri" })
    expect(telemetry.listPracticeRecordings(puuid).map((row) => row.gameId)).toEqual([32])
    expect(telemetry.canRepairPathing(31, puuid)).toBe(false)
  })

  it("keeps an independently confirmed local clear when there is no continuous path", () => {
    const { telemetry, game, track } = fixture()
    for (const gameId of [36, 37, 38, 39]) {
      game(gameId)
      track(gameId, { confidence: .65 })
      telemetry.recordCampClear({
        gameId, puuid, campKey: "west_blue", clearedAtMs: gameId === 39 ? 900_000 : 110_000,
        source: "live_client_inference", sourceConfidence: .91,
        attribution: gameId === 37 ? "uncertain" : "local",
        attributionConfidence: gameId === 38 ? .4 : .91, algorithmVersion: 4,
        evidence: { campTransition: false, localPositionObserved: true, transitionConfidence: .91 },
      })
    }
    expect(telemetry.listPracticeRecordings(puuid).map((recording) => recording.gameId)).toEqual([36])
    const service = new PostGamePathingAnalysisService(telemetry)
    const playback = service.reviewPractice(36, puuid, idle, { listSnapshots: () => [] })
    expect(playback.segments).toEqual([])
    expect(playback.campClears).toMatchObject([{ campKey: "west_blue", clearedAtMs: 110_000 }])
  })

  it("authorizes practice review before reading life intervals and returns only the local path", () => {
    const { game, track, telemetry } = fixture()
    game(50)
    track(50)
    track(50, { championName: "Nunu & Willump", times: [1_750, 2_000] })
    track(50, { championName: "Ahri", team: "enemy", isLocal: false, participantKey: "enemy" })
    game(51, { gameMode: "CLASSIC" })
    track(51)
    const service = new PostGamePathingAnalysisService(telemetry)
    const snapshot = (gameTime: number, respawnTimer: number): LiveGameSnapshot => ({
      available: true, gameTime, localTeam: "ORDER", updatedAt: playedAt + gameTime * 1_000,
      events: [], enemies: [], allies: [{
        championName: "Nunu", isLocal: true, team: "ORDER", level: 4,
        isDead: respawnTimer > 0, respawnTimer, items: [], summonerSpells: [],
        scores: { kills: 0, deaths: 1, assists: 0, creepScore: 0, wardScore: 0 },
      }],
    })
    const listSnapshots = vi.fn(() => [snapshot(30, 0), snapshot(35, 10), snapshot(46, 0)])
    const captures = { listSnapshots }
    expect(() => service.reviewPractice(50, "other", idle, captures)).toThrow(/no longer available/i)
    expect(() => service.reviewPractice(51, puuid, idle, captures)).toThrow(/no longer available/i)
    expect(() => service.reviewPractice(50, puuid, { ...idle, collectionDisabled: true }, captures))
      .toThrow(/maintenance/i)
    for (const context of [
      { ...idle, livePhase: "InProgress" as const }, { ...idle, gameActive: true },
      { ...idle, livePhase: "ChampSelect" as const },
    ]) expect(() => service.reviewPractice(50, puuid, context, captures)).toThrow(/current game/i)
    expect(listSnapshots).not.toHaveBeenCalled()
    expect(telemetry.getReview(50, puuid).analysis).toBeUndefined()
    const review = service.reviewPractice(50, puuid, idle, captures)
    expect(listSnapshots).toHaveBeenCalledExactlyOnceWith(50, puuid)
    expect(review.recording).toEqual({ gameId: 50, playedAt, durationSecs: 300, championId: 20 })
    expect(review.participants).toMatchObject([{ team: "ally", isLocal: true }])
    expect(review.segments.length).toBeGreaterThan(0)
    expect(review.segments.every((entry) => entry.participantKey === review.participants?.[0].participantKey)).toBe(true)
    expect(review.lifeIntervals).toEqual([{ participantId: 1, diedAtMs: 35_000, respawnAtMs: 45_000 }])
  })

  it("recovers an interrupted recording only after the writer, journal and live gates clear", () => {
    const { db, game, track, telemetry } = fixture()
    const gameId = 30
    game(gameId)
    const sessionId = telemetry.startCaptureSession({
      gameId, puuid, captureBackend: "electron_desktop_capture", detectorVersion: 4,
    })
    track(gameId)
    track(gameId, { times: [450_000, 450_250] })
    const service = new PostGamePathingAnalysisService(telemetry)
    const read = vi.spyOn(telemetry, "loadChampionObservations")
    expect(telemetry.listPracticeRecordings(puuid)).toEqual([])
    expect(service.reviewHistory(gameId, puuid, idle).analysis).toBeUndefined()
    telemetry.finishCaptureSession({
      sessionId, status: "aborted", processedFrames: 5, droppedFrames: 0, averageProcessingMs: 2,
    })
    const active = new ActiveGameRepository(db)
    active.save(puuid, {
      gameId, phase: "InProgress", allies: [], enemies: [], benchChampionIds: [], updatedAt: playedAt,
    }, { gameId, stage: "suspended", lcuConnected: false, portAvailable: false })
    expect(telemetry.listPracticeRecordings(puuid)).toEqual([])
    expect(service.reviewHistory(gameId, puuid, idle).analysis).toBeUndefined()
    active.clear(puuid)
    expect(telemetry.listPracticeRecordings(puuid)).toHaveLength(1)
    for (const context of [
      { ...idle, livePhase: "InProgress" as const }, { ...idle, gameActive: true },
      { ...idle, collectionDisabled: true },
    ]) expect(service.reviewHistory(gameId, puuid, context).analysis).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
    const result = service.reviewHistory(gameId, puuid, idle)
    expect(result.analysis?.status).toBe("complete")
    expect(result.segments).toMatchObject([{ kind: "observed", pointTimesMs: [1_000, 1_250, 1_500] }])
    expect(service.reviewHistory(gameId, puuid, idle)).toEqual(result)
    expect(read).toHaveBeenCalledOnce()
  })

  it("skips corrupt chunks independently and finds usable later positions without a full repair", () => {
    const { db, game, track, telemetry } = fixture()
    for (const id of [40, 41, 42]) {
      game(id)
      track(id)
    }
    track(41, { times: [2_000] })
    track(41, { times: [2_250] })
    db.prepare("UPDATE champion_track_chunks SET payload_sha256 = ? WHERE game_id IN (40, 41) AND chunk_start_ms = 1000")
      .run("a".repeat(64))
    const read = vi.spyOn(telemetry, "loadChampionObservations")
    expect(telemetry.listPracticeRecordings(puuid).map((row) => row.gameId)).toEqual([42, 41])
    expect(read).not.toHaveBeenCalled()
    const recovered = new PostGamePathingAnalysisService(telemetry).reviewHistory(41, puuid, idle)
    expect(recovered.segments).toMatchObject([{ kind: "observed", pointTimesMs: [2_000, 2_250] }])
  })
})
