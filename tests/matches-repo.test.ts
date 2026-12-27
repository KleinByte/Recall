import Database from "better-sqlite3-node"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { applyMigrations } from "../electron/main/database/migrations.js"
import { MatchesRepository } from "../electron/main/database/matches-repo.js"
import { buildMatchRow } from "./fixtures/matches.js"

const PUUID = "test-puuid"

let repo: MatchesRepository
let db: InstanceType<typeof Database>

beforeEach(() => {
  db = new Database(":memory:")
  applyMigrations(db)
  repo = new MatchesRepository(db)
})

describe("MatchesRepository", () => {
  it("reuses record summaries by account and filter until the evidence changes", () => {
    repo.insertMany([
      buildMatchRow({ gameId: 1, championId: 1, kills: 5 }),
      buildMatchRow({ gameId: 2, championId: 2, kills: 12 }),
      buildMatchRow({ gameId: 2, puuid: "other", championId: 2, kills: 8 }),
    ])
    const reads = vi.spyOn(repo, "getRecentMatches")
    const kills = (puuid = PUUID, championIds?: number[]) =>
      repo.getRecords({ puuid, championIds }).find((record) => record.key === "kills")!
    const first = kills()
    expect(first.value).toBe(12)
    first.value = 0
    expect(kills().value).toBe(12)
    expect(reads).toHaveBeenCalledTimes(1)
    expect(kills(PUUID, [1]).value).toBe(5)
    expect(kills("other").value).toBe(8)
    expect(() => db.transaction(() => {
      db.prepare("UPDATE matches SET kills = 50 WHERE game_id = 1").run()
      expect(kills().value).toBe(50)
      throw new Error("rollback")
    })()).toThrow("rollback")
    expect(kills().value).toBe(12)
    repo.insertMany([buildMatchRow({ gameId: 3, kills: 18 })])
    expect(kills().value).toBe(18)
  })

  it("invalidates records after a worker commits on another connection", () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), "recall-records-"))
    const file = path.join(folder, "test.db")
    const reader = new Database(file)
    const worker = new Database(file)
    try {
      reader.pragma("journal_mode = WAL")
      applyMigrations(reader)
      const repository = new MatchesRepository(reader)
      repository.insertMany([buildMatchRow({ gameId: 1, kills: 7 })])
      const read = () => repository.getRecords({ puuid: PUUID }).find((record) => record.key === "kills")?.value
      expect(read()).toBe(7)
      worker.prepare("UPDATE matches SET kills = 19 WHERE game_id = 1").run()
      expect(read()).toBe(19)
    } finally {
      worker.close()
      reader.close()
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it("inserts new matches and reports how many were stored", () => {
    const inserted = repo.insertMany([
      buildMatchRow({ gameId: 1 }),
      buildMatchRow({ gameId: 2 }),
      buildMatchRow({ gameId: 3 }),
    ])

    expect(inserted).toBe(3)
    expect(repo.countMatches(PUUID)).toBe(3)
  })

  it("ignores matches it has already stored", () => {
    repo.insertMany([
      buildMatchRow({ gameId: 1 }),
      buildMatchRow({ gameId: 2 }),
      buildMatchRow({ gameId: 3 }),
    ])

    // An overlapping sync window: two already-known games plus one new one.
    const inserted = repo.insertMany([
      buildMatchRow({ gameId: 2 }),
      buildMatchRow({ gameId: 3 }),
      buildMatchRow({ gameId: 4 }),
    ])

    expect(inserted).toBe(1)
    expect(repo.countMatches(PUUID)).toBe(4)
  })

  it("lets authoritative Match-V5 duration validation replace an LCU summary", () => {
    repo.insertMany([buildMatchRow({
      gameId: 9,
      durationSecs: 1_200,
      durationQuality: "source_reported",
    })])

    repo.insertMany([buildMatchRow({
      gameId: 9,
      durationSecs: 600,
      durationQuality: "inconsistent",
      riotMatchId: "NA1_9",
    })])

    expect(repo.getMatch(9, PUUID)).toMatchObject({
      durationSecs: 600,
      durationQuality: "inconsistent",
      riotMatchId: "NA1_9",
    })
  })

  it("retries grading only after an invalid local clock is repaired and preserves independent conflicts", () => {
    repo.insertMany([
      buildMatchRow({ gameId: 81, durationSecs: 0, durationQuality: "invalid" }),
      buildMatchRow({ gameId: 82, durationSecs: 700, durationQuality: "inconsistent" }),
      buildMatchRow({ gameId: 83, durationSecs: 0, durationQuality: "invalid", riotMatchId: "NA1_83" }),
      buildMatchRow({ gameId: 84, durationSecs: 701, durationQuality: "verified" }),
    ])
    expect(repo.storeSummaries([81, 82, 83, 84].map((gameId) => buildMatchRow({
      gameId, durationSecs: 900, durationQuality: "source_reported",
    })))).toEqual({ inserted: 0, repairedDurations: 1 })
    expect(repo.getMatch(81, PUUID)).toMatchObject({ durationSecs: 900, durationQuality: "source_reported" })
    expect(repo.getMatch(82, PUUID)).toMatchObject({ durationSecs: 700, durationQuality: "inconsistent" })
    expect(repo.getMatch(83, PUUID)).toMatchObject({ durationSecs: 0, durationQuality: "invalid" })
    expect(repo.getMatch(84, PUUID)).toMatchObject({ durationSecs: 701, durationQuality: "verified" })
    expect([81, 82, 83, 84].filter((id) => repo.hasPendingGrade(id, PUUID))).toEqual([81])
  })

  it("reconciles independent LCU summary and scoreboard durations before grading", () => {
    repo.insertMany([
      buildMatchRow({ gameId: 10, durationSecs: 1_200, durationQuality: "source_reported" }),
      buildMatchRow({ gameId: 11, durationSecs: 1_200, durationQuality: "source_reported" }),
      buildMatchRow({ gameId: 12, durationSecs: 0, durationQuality: "invalid" }),
      buildMatchRow({ gameId: 13, durationSecs: 1_200, durationQuality: "source_reported" }),
    ])

    expect(repo.reconcileLcuDetailDuration(10, PUUID, 1_201)).toBe("verified")
    expect(repo.reconcileLcuDetailDuration(11, PUUID, 1_300)).toBe("inconsistent")
    expect(repo.reconcileLcuDetailDuration(12, PUUID, 900)).toBe("source_reported")
    expect(repo.reconcileLcuDetailDuration(13, PUUID, 43_201)).toBe("invalid")
    expect(repo.getMatch(10, PUUID)).toMatchObject({
      durationSecs: 1_200,
      durationQuality: "verified",
    })
    expect(repo.getMatch(11, PUUID)?.durationQuality).toBe("inconsistent")
    expect(repo.getMatch(12, PUUID)).toMatchObject({
      durationSecs: 900,
      durationQuality: "source_reported",
    })
    expect(repo.getMatch(13, PUUID)?.durationQuality).toBe("invalid")
  })

  it("uses the repaired duration for both saved and displayed economy rates", () => {
    repo.insertMany([buildMatchRow({
      gameId: 14, durationSecs: 0, durationQuality: "invalid", totalMinionsKilled: 75,
      neutralMinions: 15, goldEarned: 9000,
    })])
    repo.reconcileLcuDetailDuration(14, PUUID, 900)
    expect(repo.getMatch(14, PUUID)).toMatchObject({ csPerMin: 6, goldPerMin: 600 })
    expect(db.prepare("SELECT cs_per_min, gold_per_min FROM matches").get())
      .toMatchObject({ cs_per_min: 6, gold_per_min: 600 })

    repo.insertMany([buildMatchRow({
      gameId: 14, durationSecs: 1200, durationQuality: "verified", riotMatchId: "NA1_14",
    })])
    expect(db.prepare("SELECT cs_per_min, gold_per_min FROM matches").get())
      .toMatchObject({ cs_per_min: 4.5, gold_per_min: 450 })
    db.prepare("UPDATE matches SET cs_per_min = 6, gold_per_min = 600").run()
    expect(repo.getMatch(14, PUUID)).toMatchObject({ csPerMin: 4.5, goldPerMin: 450 })
    expect(repo.getStyleAverages({ puuid: PUUID })).toMatchObject({ csPerMin: 4.5, goldPerMin: 450 })
  })

  it("keeps the same game separately for different accounts", () => {
    repo.insertMany([
      buildMatchRow({ gameId: 1, puuid: "account-a" }),
      buildMatchRow({ gameId: 1, puuid: "account-b" }),
    ])

    expect(repo.countMatches("account-a")).toBe(1)
    expect(repo.countMatches("account-b")).toBe(1)
  })

  it("reports the oldest recorded match date", () => {
    repo.insertMany([
      buildMatchRow({ gameId: 1, playedAt: 5_000 }),
      buildMatchRow({ gameId: 2, playedAt: 1_000 }),
    ])

    expect(repo.getOldestPlayedAt(PUUID)).toBe(1_000)
  })

  it("reports no oldest date when nothing is stored", () => {
    expect(repo.getOldestPlayedAt(PUUID)).toBeUndefined()
  })
})
