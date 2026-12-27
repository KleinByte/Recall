import Database from "better-sqlite3-node"
import { beforeEach, describe, expect, it } from "vitest"
import { applyMigrations, executeMigration, migrations } from "../electron/main/database/migrations.js"
import { ChallengesRepository } from "../electron/main/database/challenges-repo.js"
import { mapChallengeRow } from "../electron/main/challenges/map-challenge.js"
import type { LcuChallenge } from "../electron/main/challenges/types.js"

const PUUID = "test-puuid"

let repo: ChallengesRepository

beforeEach(() => {
  const db = new Database(":memory:")
  applyMigrations(db)
  repo = new ChallengesRepository(db)
})

const raw = (overrides: Partial<LcuChallenge> = {}): LcuChallenge =>
  ({
    id: 1,
    name: "Challenge",
    description: "d",
    descriptionShort: "d",
    category: "TEAMWORK",
    idListType: "NONE",
    gameModes: [],
    currentLevel: "GOLD",
    currentValue: 10,
    thresholds: {},
    pointsAwarded: 5,
    isCapstone: false,
    isApex: false,
    retireTimestamp: 0,
    completedIds: [],
    availableIds: [],
    ...overrides,
  }) as LcuChallenge

const row = (overrides: Partial<LcuChallenge> = {}) =>
  mapChallengeRow(raw(overrides), PUUID)

describe("ChallengesRepository", () => {
  it("preserves pre-v38 completions and history without guessing eligibility", () => {
    const db = new Database(":memory:")
    for (const migration of migrations.filter(({ version }) => version <= 37)) {
      executeMigration(db, migration)
    }
    db.pragma("user_version = 37")
    db.prepare(`
      INSERT INTO challenges (
        challenge_id, puuid, name, description, category, id_list_type, game_modes,
        current_level, current_value, thresholds, completed_ids, updated_at
      ) VALUES (1, ?, 'Challenge', 'd', 'TEAMWORK', 'CHAMPION', '[]',
                'GOLD', 10, '{}', '[22]', 100)
    `).run(PUUID)
    db.prepare("INSERT INTO challenge_history VALUES (1, ?, 100, 10, 'GOLD')").run(PUUID)
    applyMigrations(db)
    const upgraded = new ChallengesRepository(db)
    expect(upgraded.getById(1, PUUID)).toMatchObject({
      availableIds: null, completedIds: "[22]", isReverseDirection: 0, updatedAt: 100,
    })
    upgraded.saveSnapshot([row({
      idListType: "CHAMPION", completedIds: [22], availableIds: [], isReverseDirection: true,
    })], [])
    expect(upgraded.getById(1, PUUID)).toMatchObject({
      availableIds: "[]", completedIds: "[22]", isReverseDirection: 1,
    })
    expect(upgraded.getHistory(1, PUUID)).toHaveLength(1)
    db.close()
  })

  it("stores challenges", () => {
    repo.saveSnapshot([row({ id: 1 }), row({ id: 2 })], [])

    expect(repo.countChallenges(PUUID)).toBe(2)
  })

  it("updates an existing challenge rather than duplicating it", () => {
    repo.saveSnapshot([row({ id: 1, currentValue: 10 })], [])
    repo.saveSnapshot([row({ id: 1, currentValue: 42, currentLevel: "PLATINUM" })], [])

    expect(repo.countChallenges(PUUID)).toBe(1)

    const stored = repo.getById(1, PUUID)
    expect(stored?.currentValue).toBe(42)
    expect(stored?.currentLevel).toBe("PLATINUM")
  })

  it("hides retired challenges unless asked for them", () => {
    repo.saveSnapshot([
      row({ id: 1 }),
      row({ id: 2, retireTimestamp: 1_700_000 }),
    ], [])

    expect(repo.getAll({ puuid: PUUID })).toHaveLength(1)
    expect(
      repo.getAll({ puuid: PUUID, includeRetired: true }),
    ).toHaveLength(2)
  })

  it("filters by category, level and list type", () => {
    repo.saveSnapshot([
      row({ id: 1, category: "TEAMWORK", currentLevel: "GOLD" }),
      row({ id: 2, category: "COLLECTION", currentLevel: "IRON" }),
      row({ id: 3, category: "COLLECTION", idListType: "CHAMPION" }),
    ], [])

    expect(repo.getAll({ puuid: PUUID, category: "COLLECTION" })).toHaveLength(2)
    expect(repo.getAll({ puuid: PUUID, level: "IRON" })).toHaveLength(1)
    expect(
      repo.getAll({ puuid: PUUID, idListType: "CHAMPION" }),
    ).toHaveLength(1)
  })

  it("searches by name and description", () => {
    repo.saveSnapshot([
      row({ id: 1, name: "All Random All Champions" }),
      row({ id: 2, name: "Perfectionist" }),
    ], [])

    expect(repo.getAll({ puuid: PUUID, search: "Random" })).toHaveLength(1)
  })

  it("reports stored progress for change detection", () => {
    repo.saveSnapshot([
      row({ id: 1, currentValue: 10, currentLevel: "GOLD" }),
      row({ id: 2, currentValue: 3, currentLevel: "IRON" }),
    ], [])

    const snapshot = repo.getProgressSnapshot(PUUID)

    expect(snapshot.get(1)).toEqual({ currentValue: 10, currentLevel: "GOLD" })
    expect(snapshot.size).toBe(2)
  })

  it("keeps history in chronological order", () => {
    repo.saveSnapshot([row({ id: 1 })], [
      {
        challengeId: 1,
        puuid: PUUID,
        recordedAt: 200,
        currentValue: 12,
        currentLevel: "GOLD",
      },
      {
        challengeId: 1,
        puuid: PUUID,
        recordedAt: 100,
        currentValue: 10,
        currentLevel: "GOLD",
      },
    ])

    const history = repo.getHistory(1, PUUID)

    expect(history.map((entry) => entry.recordedAt)).toEqual([100, 200])
  })

  it("ignores a duplicate history entry for the same instant", () => {
    const entry = {
      challengeId: 1,
      puuid: PUUID,
      recordedAt: 100,
      currentValue: 10,
      currentLevel: "GOLD",
    }

    repo.saveSnapshot([row({ id: 1 })], [entry])
    repo.saveSnapshot([row({ id: 1 })], [entry])

    expect(repo.getHistory(1, PUUID)).toHaveLength(1)
  })
})
