import { writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import { applyMigrations } from "../../electron/main/database/migrations.js"
import { MatchesRepository } from "../../electron/main/database/matches-repo.js"
import { MinimapTelemetryRepository } from "../../electron/main/database/minimap-telemetry-repo.js"
import { ParticipantsRepository } from "../../electron/main/database/participants-repo.js"
import { ReviewRepository } from "../../electron/main/database/review-repo.js"
import { LcuTimelineService } from "../../electron/main/lcu-timeline-service.js"
import { mapParticipants } from "../../electron/main/matches/map-participants.js"
import { ActiveGameRepository } from "../../electron/main/database/active-game-repo.js"
import { LiveGameCaptureRepository } from "../../electron/main/database/live-game-capture-repo.js"
import { buildMatchRow } from "../fixtures/matches.js"

const Database = createRequire(import.meta.url)("better-sqlite3-node") as typeof import("better-sqlite3")

/** Reach past both old limits and exercise a join across a page boundary. */
export async function saveReviewPages(directory: string) {
  const puuid = "offline-archive"
  const db = new Database(path.join(directory, "stats.db"))
  try {
    applyMigrations(db)
    const days = Array.from({ length: 101 }, (_, index) => buildMatchRow({
      gameId: index + 1, puuid, playedAt: Date.UTC(2026, 0, index + 1),
    }))
    new MatchesRepository(db).insertMany(days)
    const reviews = new ReviewRepository(db)
    db.transaction(() => {
      for (const game of days) {
        reviews.saveAnnotation(game.gameId, puuid, {
          note: `Practice ${game.gameId}`, bookmarked: true, tagIds: [],
        })
      }
    })()
    await writeFile(path.join(directory, "config.json"), JSON.stringify({ "last-puuid": puuid }))
  } finally {
    db.close()
  }
}

/** Synthetic observations only. Exercise the capture codec and saved path analysis offline. */
function saveMinimapPaths(telemetry: MinimapTelemetryRepository, gameId: number, puuid: string) {
  for (let index = 0; index <= 40; index++) {
    const common = {
      gameId, gameTimeMs: 120_000 + index * 250, frameSequence: index + 1,
      identityConfidence: .97, positionConfidence: .96, detectorVersion: 4,
      source: "minimap_cv", continuity: "continuous",
    } as const
    telemetry.appendChampionObservation(puuid, {
      ...common, participantKey: "ally:riot:player 1#test", championName: "Nunu & Willump",
      team: "ally", isLocal: true, position: { x: .206 + index * .003, y: .468 },
    })
    telemetry.appendChampionObservation(puuid, {
      ...common, participantKey: "enemy:riot:player 6#test", championName: "Aatrox",
      team: "enemy", isLocal: false, position: { x: .72, y: .22 + index * .002 },
    })
  }
  telemetry.recordCampClear({
    gameId, puuid, campKey: "west_blue", clearedAtMs: 125_000, respawnAtMs: 425_000,
    source: "minimap_cv", sourceConfidence: .95, attribution: "local",
    attributionConfidence: .94, routeIndex: 0, algorithmVersion: 4,
    evidence: { campTransition: true, localPositionObserved: true, transitionConfidence: .95 },
  })
  telemetry.flushAll()
}

/** Write through the same repositories as a sync, then close the file before Electron reopens it. */
export async function savePlaybackFixture(directory: string, source: "league" | "minimap" | "practice" = "league") {
  const db = new Database(path.join(directory, "stats.db"))
  const puuid = "offline-review-owner"
  const gameId = 77
  const ownerChampion = source === "league" ? 84 : 20
  try {
    applyMigrations(db)
    new MatchesRepository(db).insertMany([buildMatchRow({
      gameId, puuid, playedAt: Date.now() - 2_000_000, gameVersion: "16.24",
      championId: ownerChampion, durationSecs: 1_200,
      queueId: 400, mapId: 11, gameMode: "CLASSIC", mode: "sr_normal", modeFamily: "sr",
      ...(source === "practice" && {
        gameMode: "PRACTICETOOL", gameType: "CUSTOM_GAME", queueId: 3140, isMatched: 0,
      }),
    })])
    await writeFile(path.join(directory, "config.json"), JSON.stringify({ "last-puuid": puuid }))
    if (source === "practice") {
      // Practice Tool has no competitive scoreboard or League timeline.
      saveMinimapPaths(new MinimapTelemetryRepository(db), gameId, puuid)
      return
    }
    const participants = [ownerChampion, 1, 22, 32, 103, 266, 12, 34, 18, 55].map((championId, index) => ({
      participantId: index + 1, championId, teamId: index < 5 ? 100 : 200,
      spell1Id: source === "minimap" && index === 0 ? 11 : 4,
      stats: { win: index < 5, champLevel: 12, kills: 4, deaths: 4, assists: 6 },
    }))
    new ParticipantsRepository(db).insertMany(mapParticipants({
      gameId, participants,
      participantIdentities: participants.map(({ participantId }) => ({
        participantId, player: {
          puuid: participantId === 1 ? puuid : `player-${participantId}`,
          gameName: `Player ${participantId}`, tagLine: "TEST",
        },
      })),
    }, puuid))
    if (source === "minimap") {
      // Simulate a crash after raw chunks landed, before the route was built.
      const captures = new LiveGameCaptureRepository(db)
      for (const gameTime of [121, 123, 127]) {
        captures.record(gameId, puuid, {
          available: true, gameTime, updatedAt: Date.now() - 2_000_000 + gameTime * 1_000,
          allies: [], events: [],
          enemies: [{
            championName: "Aatrox", riotId: "Player 6#TEST", team: "CHAOS", level: 2,
            isDead: gameTime === 123, respawnTimer: gameTime === 123 ? 4 : 0, isLocal: false,
            scores: { kills: 0, deaths: 1, assists: 0, creepScore: 0, wardScore: 0 },
            items: [], summonerSpells: [],
          }],
        })
      }
      const telemetry = new MinimapTelemetryRepository(db)
      telemetry.startCaptureSession({ gameId, puuid, captureBackend: "electron_desktop_capture", detectorVersion: 4 })
      saveMinimapPaths(telemetry, gameId, puuid)
      new ActiveGameRepository(db).save(puuid, {
        phase: "InProgress", gameId, mapId: 11, queueId: 400,
        allies: [], enemies: [], benchChampionIds: [], updatedAt: Date.now() - 900_000,
      }, {
        stage: "tracking", gameId, lcuConnected: true, portAvailable: true,
        startedAt: Date.now() - 2_000_000, lastPortSeenAt: Date.now() - 900_000,
      })
      if (telemetry.getReview(gameId, puuid).analysis) throw new Error("Expected unfinished capture")
      return
    }
    const frames = Array.from({ length: 21 }, (_, minute) => ({
      timestamp: minute * 60_000, events: [],
      participantFrames: Object.fromEntries(participants.map(({ participantId }) => [
        participantId, {
          participantId, currentGold: 500, totalGold: 500 + 300 * minute,
          level: Math.min(minute + 1, 12), xp: 500 * minute,
          minionsKilled: 4 * minute, jungleMinionsKilled: 0,
          position: { x: 1_000 * participantId + 100 * minute, y: 1_000 + 400 * minute },
        },
      ])),
    }))
    const service = new LcuTimelineService(db, () => ({
      request: async <T>() => ({ frames }) as T,
    }), () => undefined)
    const timeline = await service.request(gameId, puuid)
    if (timeline.status !== "ready") throw new Error("Could not seed the test match")
  } finally {
    db.close()
  }
}
