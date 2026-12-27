import Database from "better-sqlite3-node"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { ActiveGameRepository } from "../electron/main/database/active-game-repo.js"
import { MatchesRepository } from "../electron/main/database/matches-repo.js"
import { applyMigrations } from "../electron/main/database/migrations.js"
import { MinimapTelemetryRepository } from "../electron/main/database/minimap-telemetry-repo.js"
import { ParticipantsRepository } from "../electron/main/database/participants-repo.js"
import { mapParticipants } from "../electron/main/matches/map-participants.js"
import { PostGamePathingAnalysisService } from "../electron/main/pathing/postgame-pathing-analysis-service.js"
import { bindMinimapParticipants, unifiedPlaybackPositionAt } from "../src/helpers/unified-playback"
import type { ChampionTemplateDescriptor } from "../src/shared/minimap/contracts.js"
import type { ParticipantRow } from "../src/types/stats"
import { buildMatchRow } from "./fixtures/matches.js"

const gameId = 77
const puuid = "owner"
const policy = { gameId, matchCompleted: true, livePhase: "PostGame" as const }
const input = { gameId, puuid, policy }
const idle = { livePhase: "Idle" as const, gameActive: false, collectionDisabled: false }
const match = buildMatchRow({
  gameId, puuid, mapId: 11, queueId: 420, mode: "sr_ranked_solo", modeFamily: "sr", gameMode: "CLASSIC",
})

function saveTrack(
  repository: MinimapTelemetryRepository,
  participant: Partial<ChampionTemplateDescriptor> = {},
  startMs = 1_000,
) {
  for (const frame of [1, 2, 3]) {
    repository.appendChampionObservation(puuid, {
      gameId,
      participantKey: "ally:riot:owner#na1",
      championName: "Ashe",
      isLocal: true,
      team: "ally",
      ...participant,
      gameTimeMs: startMs + frame * 250,
      frameSequence: frame,
      position: { x: .2 + frame * .01, y: .7 },
      identityConfidence: .96,
      positionConfidence: .96,
      source: "minimap_cv",
      detectorVersion: 4,
      continuity: "continuous",
    })
  }
  repository.flushAll()
}

describe("reopening historical minimap playback", () => {
  it("filters legacy paths against a confirmed scoreboard even when analysis preceded sync", () => {
    const db = new Database(":memory:")
    try {
      applyMigrations(db)
      const repository = new MinimapTelemetryRepository(db)
      const service = new PostGamePathingAnalysisService(repository)
      saveTrack(repository)
      // The next game reused both the game ID and the local participant key.
      saveTrack(repository, { championName: "Ahri" }, 5_000.4)
      const enemy = { team: "enemy" as const, isLocal: false }
      saveTrack(repository, { ...enemy, participantKey: "valid", championName: "Nunu" })
      saveTrack(repository, { ...enemy, participantKey: "wrong-side", championName: "Lux" })
      saveTrack(repository, { ...enemy, participantKey: "unknown", championName: "Unlisted" })
      const unverified = service.run(input)
      expect(unverified.coverage.observationCount).toBe(15)

      new MatchesRepository(db).insertMany([{ ...match, championId: 22 }])
      const scoreboard = mapParticipants({
        gameId,
        participantIdentities: [{ participantId: 1, player: { puuid } }],
        participants: [60022, 99, 11, 12, 13, 20, 23, 24, 25, 26].map((championId, index) => ({
          participantId: index + 1, championId, teamId: index < 5 ? 100 : 200,
        })),
      }, puuid)
      const participants = new ParticipantsRepository(db)
      participants.insertMany(scoreboard.slice(0, 1))
      // A partial scoreboard cannot establish which champions were opponents.
      expect(repository.loadChampionObservations(gameId, puuid)).toHaveLength(12)
      participants.insertMany(scoreboard.slice(1))
      const review = service.reviewHistory(gameId, puuid, idle)
      expect(review.analysis?.analysisId).toBe(unverified.analysisId)
      expect(review.participants.map((entry) => entry.championName).sort()).toEqual(["Ashe", "Nunu", "Unlisted"])
      expect(review.segments.map((segment) => segment.participantKey)).toEqual([
        "ally:riot:owner#na1", "unknown", "valid",
      ])
      expect(review.segments[0].endTimeMs).toBe(1_750)
      const verified = service.run(input)
      expect(verified.reused).toBe(false)
      expect(verified.coverage.observationCount).toBe(9)
      expect(service.run(input)).toMatchObject({ reused: true, segments: verified.segments })
    } finally {
      db.close()
    }
  })

  it("bounds raw observations and cached paths only for known match durations", () => {
    const db = new Database(":memory:")
    try {
      applyMigrations(db)
      const repository = new MinimapTelemetryRepository(db)
      saveTrack(repository)
      saveTrack(repository, {}, 1_209_500)
      saveTrack(repository, { participantKey: "late" }, 1_300_000)
      new PostGamePathingAnalysisService(repository).run(input)
      new MatchesRepository(db).insertMany([{ ...match, championId: 22, durationSecs: 1_200 }])
      expect(repository.loadChampionObservations(gameId, puuid).map((point) => point.gameTimeMs))
        .toEqual([1_250, 1_500, 1_750, 1_209_750, 1_210_000])
      const review = repository.getReview(gameId, puuid)
      expect(review.participants).toHaveLength(1)
      expect(review.segments.length).toBeGreaterThan(0)
      expect(review.segments.every((row) => row.endTimeMs <= 1_210_000)).toBe(true)
      db.prepare("UPDATE matches SET duration_quality = 'inconsistent'").run()
      expect(repository.loadChampionObservations(gameId, puuid)).toHaveLength(9)
      db.prepare("UPDATE matches SET duration_quality = NULL, map_id = 12").run()
      expect(repository.getReview(gameId, puuid).participants).toHaveLength(2)
      db.prepare("UPDATE matches SET map_id = 11, mode_family = 'other'").run()
      expect(repository.loadChampionObservations(gameId, puuid)).toHaveLength(9)
      // A valid compressed payload must still belong to its enclosing row.
      db.prepare("UPDATE champion_track_chunks SET game_id = ?").run(gameId + 1)
      expect(repository.loadChampionObservations(gameId + 1, puuid)).toEqual([])
    } finally {
      db.close()
    }
  })

  it("repairs flushed observations once after a capture stopped before finalization", () => {
    const db = new Database(":memory:")
    try {
      applyMigrations(db)
      new MatchesRepository(db).insertMany([match])
      const writer = new MinimapTelemetryRepository(db)
      const capture = writer.startCaptureSession({
        gameId, puuid, captureBackend: "electron_desktop_capture", detectorVersion: 4,
      })
      saveTrack(writer)
      const reader = new MinimapTelemetryRepository(db)
      const service = new PostGamePathingAnalysisService(reader)
      const decode = vi.spyOn(reader, "loadChampionObservations")
      expect(service.reviewHistory(gameId, puuid, idle).analysis).toBeUndefined()
      writer.finishCaptureSession({
        sessionId: capture, status: "aborted", processedFrames: 3, droppedFrames: 0, averageProcessingMs: 10,
      })
      const journal = new ActiveGameRepository(db)
      journal.save(puuid, {
        gameId, phase: "InProgress", allies: [], enemies: [], benchChampionIds: [], updatedAt: 1,
      }, { gameId, stage: "suspended", lcuConnected: false, portAvailable: false })
      expect(service.reviewHistory(gameId, puuid, idle).analysis).toBeUndefined()
      journal.clear(puuid)
      for (const context of [
        { ...idle, livePhase: "ChampSelect" as const },
        { ...idle, livePhase: "InProgress" as const },
        { ...idle, gameActive: true },
        { ...idle, collectionDisabled: true },
      ]) expect(service.reviewHistory(gameId, puuid, context).analysis).toBeUndefined()
      expect(decode).not.toHaveBeenCalled()

      const recovered = service.reviewHistory(gameId, puuid, idle)
      expect(recovered.analysis?.status).toBe("complete")
      expect(recovered.segments[0].pointTimesMs).toEqual([1_250, 1_500, 1_750])
      expect(service.reviewHistory(gameId, puuid, idle)).toEqual(recovered)
      expect(decode).toHaveBeenCalledExactlyOnceWith(gameId, puuid)
    } finally {
      db.close()
    }
  })

  it("requires durable tracks and completed history for the same owner and game", () => {
    const db = new Database(":memory:")
    try {
      applyMigrations(db)
      const repository = new MinimapTelemetryRepository(db)
      const history = new MatchesRepository(db)
      const service = new PostGamePathingAnalysisService(repository)
      const decode = vi.spyOn(repository, "loadChampionObservations")
      history.insertMany([{ ...match, puuid: "another-owner" }, { ...match, gameId: 78 }])
      saveTrack(repository)
      expect(service.reviewHistory(78, puuid, idle).analysis).toBeUndefined()
      expect(service.reviewHistory(gameId, "another-owner", idle).analysis).toBeUndefined()
      expect(service.reviewHistory(gameId, puuid, idle).analysis).toBeUndefined()
      history.insertMany([{ ...match, playedAt: Date.now() }])
      expect(service.reviewHistory(gameId, puuid, idle).analysis).toBeUndefined()
      db.prepare("UPDATE matches SET played_at = ?, end_of_game_result = 'TerminatedInError'").run(match.playedAt)
      expect(service.reviewHistory(gameId, puuid, idle).analysis).toBeUndefined()
      db.prepare("UPDATE matches SET is_matched = 0, end_of_game_result = NULL").run()
      expect(service.reviewHistory(gameId, puuid, idle).analysis).toBeUndefined()
      expect(decode).not.toHaveBeenCalled()
    } finally {
      db.close()
    }
  })

  it("keeps camp evidence and backs off across IPC readers when a track chunk is corrupt", () => {
    const db = new Database(":memory:")
    try {
      applyMigrations(db)
      new MatchesRepository(db).insertMany([match])
      const repository = new MinimapTelemetryRepository(db)
      saveTrack(repository)
      repository.recordCampClear({
        gameId, puuid, campKey: "west_blue", clearedAtMs: 125_000, source: "minimap_cv",
        sourceConfidence: .95, attribution: "local", attributionConfidence: .94,
        routeIndex: 0, algorithmVersion: 4,
        evidence: { campTransition: true, localPositionObserved: true, transitionConfidence: .95 },
      })
      db.prepare("UPDATE champion_track_chunks SET payload_sha256 = ?").run("a".repeat(64))
      const decode = vi.spyOn(repository, "loadChampionObservations")
      const saved = new PostGamePathingAnalysisService(repository).reviewHistory(gameId, puuid, idle)
      expect(decode).toHaveBeenCalledOnce()
      expect(saved.campClears).toHaveLength(1)
      expect(saved.segments).toHaveLength(0)
      const next = new MinimapTelemetryRepository(db)
      const repeated = vi.spyOn(next, "loadChampionObservations")
      expect(new PostGamePathingAnalysisService(next).reviewHistory(gameId, puuid, idle)).toEqual(saved)
      expect(repeated).not.toHaveBeenCalled()
    } finally {
      db.close()
    }
  })

  it("selects the complete recording after an interrupted rebuild and keeps analysis reuse exact", () => {
    const directory = mkdtempSync(join(tmpdir(), "recall-playback-"))
    const filename = join(directory, "history.sqlite")
    let db = new Database(filename)
    try {
      applyMigrations(db)
      new MatchesRepository(db).insertMany([match])
      let repository = new MinimapTelemetryRepository(db)
      saveTrack(repository)
      const saved = new PostGamePathingAnalysisService(repository).run(input)
      const newRun = { gameId, puuid, inputHash: "b".repeat(64), graphVersion: 3, modelVersion: 4, coverage: {} }
      const failed = repository.startPathingAnalysis(newRun)
      repository.replacePathSegments(failed, saved.segments)
      repository.failPathingAnalysis(failed, "interrupted")
      repository.startPathingAnalysis({ ...newRun, inputHash: "c".repeat(64) })
      db.close()

      db = new Database(filename)
      repository = new MinimapTelemetryRepository(db)
      const decode = vi.spyOn(repository, "loadChampionObservations")
      const review = new PostGamePathingAnalysisService(repository).reviewHistory(gameId, puuid, idle)
      expect(decode).not.toHaveBeenCalled()
      expect(review.analysis?.analysisId).toBe(saved.analysisId)
      expect(review.segments[0].pointTimesMs).toEqual([1_250, 1_500, 1_750])
      expect(repository.getReview(gameId, puuid, failed).segments).toEqual([])
      expect(repository.getReview(gameId, "another-owner").segments).toEqual([])
      const bindings = bindMinimapParticipants(review, [{
        participantId: 1,
        teamId: 100,
        isPlayer: 1,
        championId: 22,
        summonerName: "Owner#NA1",
      } as ParticipantRow])
      const position = unifiedPlaybackPositionAt({
        frames: [], events: [], minimapReview: review, bindings, participantId: 1,
        timestamp: 1_500, mapId: 11,
      })
      expect(position?.source).toBe("cv_observed")
      expect(position?.point.left).toBeCloseTo(22, 1)

      const newer = repository.startPathingAnalysis({ ...newRun, inputHash: "d".repeat(64) })
      repository.replacePathSegments(newer, [])
      expect(repository.getReview(gameId, puuid).analysis?.analysisId).toBe(newer)
      const reused = new PostGamePathingAnalysisService(repository).run(input)
      expect(reused).toMatchObject({ reused: true, analysisId: saved.analysisId, segments: saved.segments })
    } finally {
      if (db.open) db.close()
      rmSync(directory, { force: true, recursive: true })
    }
  })
})
