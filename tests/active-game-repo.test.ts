import Database from "better-sqlite3-node"
import { describe, expect, it } from "vitest"
import { applyMigrations } from "../electron/main/database/migrations.js"
import { ActiveGameRepository, confirmedGameJournal } from "../electron/main/database/active-game-repo.js"
import { MatchesRepository } from "../electron/main/database/matches-repo.js"
import { buildMatchRow } from "./fixtures/matches.js"

describe("ActiveGameRepository", () => {
  it("restores only the small logical-game journal and can clear it idempotently", () => {
    const db = new Database(":memory:")
    applyMigrations(db)
    const repository = new ActiveGameRepository(db)
    repository.save("owner", {
      phase: "InProgress",
      gameId: 42,
      mapId: 11,
      queueId: 420,
      benchChampionIds: [],
      allies: [{ cellId: 0, championId: 154, championPickIntent: 154 }],
      enemies: [],
      game: {
        available: true,
        gameTime: 10,
        allies: [],
        enemies: [],
        events: [],
        updatedAt: 10,
      },
      updatedAt: 10,
    }, {
      stage: "tracking",
      gameId: 42,
      lcuConnected: true,
      portAvailable: true,
      startedAt: 1,
      trackingStartedAt: 2,
      lastLcuSeenAt: 8,
      lastPortSeenAt: 9,
    })

    expect(repository.getLatest()).toMatchObject({
      ownerPuuid: "owner",
      session: { phase: "InProgress", gameId: 42, mapId: 11, queueId: 420 },
      lifecycle: {
        stage: "tracking",
        gameId: 42,
        lcuConnected: false,
        portAvailable: false,
        trackingStartedAt: 2,
        lastLcuSeenAt: 8,
        lastPortSeenAt: 9,
      },
    })
    expect(repository.getLatest()?.session.game).toBeUndefined()

    repository.clear("owner")
    repository.clear("owner")
    expect(repository.getLatest()).toBeUndefined()
    db.close()
  })

  it("requires the newly signed-in owner and a fresh matching ID even with complete saved metadata", () => {
    const db = new Database(":memory:")
    applyMigrations(db)
    const repo = new ActiveGameRepository(db)
    const game = {
      phase: "InProgress" as const, gameId: 101, mapId: 11, queueId: 420,
      allies: [], enemies: [], benchChampionIds: [], updatedAt: 12,
    }
    for (const owner of ["owner", "other"]) {
      repo.save(owner, game, {
        stage: "tracking", gameId: 101, lcuConnected: true, portAvailable: true,
        startedAt: 5, lastPortSeenAt: 12,
      })
    }
    const saved = repo.get("owner")!
    expect(confirmedGameJournal(saved, "owner", game)).toBe(saved)
    expect(confirmedGameJournal(saved, "other", game)).toBeUndefined()
    expect(confirmedGameJournal(saved, "owner", { ...game, phase: "ChampSelect" })).toBeUndefined()
    for (const gameId of [102, 0, undefined, NaN]) {
      expect(confirmedGameJournal(saved, "owner", { ...game, gameId })).toBeUndefined()
    }
    new MatchesRepository(db).insertMany([buildMatchRow({
      gameId: 101, puuid: "owner", playedAt: 100, durationSecs: 1_200,
    })])
    repo.clearCompleted(100_000)
    expect(repo.get("owner")).toBeDefined()
    repo.clearCompleted(1_300_000)
    expect(repo.get("owner")).toBeUndefined()
    expect(repo.get("other")).toBeDefined()
    db.close()
  })
})
