import Database from "better-sqlite3-node"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { applyMigrations } from "../electron/main/database/migrations.js"
import { MatchesRepository } from "../electron/main/database/matches-repo.js"
import { ParticipantsRepository } from "../electron/main/database/participants-repo.js"
import { ChampSelectRepository } from "../electron/main/database/champ-select-repo.js"
import { MatchSourceRepository } from "../electron/main/database/match-source-repo.js"
import { TimelineRepository } from "../electron/main/database/timeline-repo.js"
import { MatchSync } from "../electron/main/match-sync.js"
import { LcuRequestError } from "../electron/main/lcu-client.js"
import type { LcuGame, ParticipantRow } from "../electron/main/matches/types.js"
import { mapTimeline, TIMELINE_MAPPER_VERSION } from "../electron/main/riot/timeline-mapper.js"

const PUUID = "test-puuid"

const aramGame = (gameId: number, gameMode = "ARAM"): LcuGame =>
  ({
    gameId,
    gameCreation: 1_700_000_000_000 + gameId * 1000,
    gameDuration: 1200,
    gameMode,
    gameType: "MATCHED_GAME",
    gameVersion: "16.14",
    queueId: gameMode === "ARAM" ? 450 : 2400,
    mapId: 12,
    participants: [
      {
        championId: 84,
        stats: {
          win: gameId % 2 === 0,
          kills: 5,
          deaths: 5,
          assists: 5,
          champLevel: 18,
          goldEarned: 12000,
          totalDamageDealtToChampions: 20000,
          totalDamageTaken: 20000,
          damageSelfMitigated: 10000,
          totalHeal: 3000,
          totalUnitsHealed: 1,
          timeCCingOthers: 20,
          largestKillingSpree: 2,
          largestMultiKill: 1,
          doubleKills: 0,
          tripleKills: 0,
          quadraKills: 0,
          pentaKills: 0,
          totalMinionsKilled: 40,
          visionScore: 3,
          gameEndedInSurrender: false,
          gameEndedInEarlySurrender: false,
        },
      },
    ],
  }) as LcuGame

/** Arena is retained under the generic "other" history family. */
const arenaGame = (gameId: number): LcuGame =>
  ({
    ...aramGame(gameId),
    mapId: 30,
    gameMode: "CHERRY",
    queueId: 1700,
  }) as LcuGame

/** A ranked Summoner's Rift game, which is tracked. */
const riftGame = (gameId: number): LcuGame =>
  ({
    ...aramGame(gameId),
    mapId: 11,
    gameMode: "CLASSIC",
    queueId: 420,
  }) as LcuGame

class FakeClient {
  requests: string[] = []
  failDetail = false
  buildDetail: (gameId: number) => unknown = buildLobby
  queues: unknown[] = []

  constructor(private games: LcuGame[]) {}

  setGames(games: LcuGame[]) {
    this.games = games
  }

  request<T>(path: string): Promise<T> {
    this.requests.push(path)

    if (path.includes("/lol-game-queues/")) {
      return Promise.resolve(this.queues as T)
    }

    const detail = path.match(/\/games\/(\d+)$/)
    if (detail) {
      if (this.failDetail) return Promise.reject(new Error("not found"))
      return Promise.resolve(this.buildDetail(Number(detail[1])) as T)
    }

    return Promise.resolve({ games: { games: this.games } } as T)
  }
}

/**
 * A lobby where every player performed identically apart from farming.
 *
 * Creep score counts on Summoner's Rift and is ignored in ARAM, so this lobby
 * separates the two sets of grading weights: the farmer stands out in one and
 * is indistinguishable in the other.
 */
function buildFarmLobby(gameId: number) {
  const participants = Array.from({ length: 10 }, (_, index) => ({
    participantId: index + 1,
    teamId: index < 5 ? 100 : 200,
    stats: {
      kills: 5,
      deaths: 5,
      assists: 10,
      totalDamageDealtToChampions: 20000,
      totalDamageTaken: 20000,
      goldEarned: 12000,
      visionScore: 20,
      damageDealtToObjectives: 5000,
      totalMinionsKilled: index === 0 ? 400 : 100,
      neutralMinionsKilled: 0,
    },
    timeline: { role: "SOLO" },
  }))

  return {
    gameId,
    gameDuration: 1200,
    participantIdentities: participants.map((participant) => ({
      participantId: participant.participantId,
      player: { puuid: participant.participantId === 1 ? PUUID : "other" },
    })),
    participants,
  }
}

/** A full ten-player lobby where our player is participant 1. */
function buildLobby(gameId: number) {
  const participants = Array.from({ length: 10 }, (_, index) => ({
    participantId: index + 1,
    teamId: index < 5 ? 100 : 200,
    stats: {
      kills: index === 0 ? 20 : 4,
      deaths: index === 0 ? 2 : 6,
      assists: index === 0 ? 20 : 8,
      totalDamageDealtToChampions: index === 0 ? 50000 : 18000,
      totalDamageTaken: 20000,
      goldEarned: index === 0 ? 15000 : 9000,
    },
  }))

  return {
    gameId,
    participantIdentities: participants.map((participant) => ({
      participantId: participant.participantId,
      player: { puuid: participant.participantId === 1 ? PUUID : "other" },
    })),
    participants,
  }
}

let repo: MatchesRepository
let participants: ParticipantsRepository
let db: InstanceType<typeof Database>

function countStoredLobbies(puuid: string): number {
  const row = db.prepare(
    "SELECT COUNT(DISTINCT game_id) AS total FROM match_participants WHERE puuid = ?",
  ).get(puuid) as { total: number }
  return row.total
}

beforeEach(() => {
  db = new Database(":memory:")
  applyMigrations(db)
  repo = new MatchesRepository(db)
  participants = new ParticipantsRepository(db)
})

afterEach(() => vi.restoreAllMocks())

describe("MatchSync", () => {
  it("repairs a premature Practice summary once without adding a scored match", async () => {
    const game = {
      ...riftGame(42), queueId: 3140, gameMode: "PRACTICETOOL",
      gameType: "CUSTOM_GAME", gameDuration: 0,
    }
    const client = new FakeClient([game])
    const sync = new MatchSync(client as never, repo, PUUID, participants)
    expect(await sync.syncNow()).toMatchObject({ inserted: 1, lobbies: 0 })
    client.setGames([{ ...game, gameDuration: 300 }])
    expect(await sync.syncNow()).toMatchObject({
      inserted: 0, repairedDurations: 1, lobbies: 0, postGameId: undefined,
    })
    expect(repo.getMatch(42, PUUID)).toMatchObject({
      isMatched: 0, durationSecs: 300, goldPerMin: 2_400, csPerMin: 8, durationQuality: "source_reported",
    })
    expect(repo.hasPendingGrade(42, PUUID)).toBe(false)
    client.setGames([{ ...game, gameDuration: 290 }])
    expect((await sync.syncNow()).repairedDurations).toBeUndefined()
    expect(repo.getMatch(42, PUUID)?.durationSecs).toBe(300)
    expect(repo.getAllMatches(PUUID)).toEqual([])
  })

  it("announces the just-finished match once without treating old imports as live records", async () => {
    const client = new FakeClient([aramGame(1)])
    const sync = new MatchSync(client as never, repo, PUUID)
    expect((await sync.syncNow()).postGameId).toBeUndefined()
    const recent = { ...aramGame(2), gameCreation: Date.now() - 1_210_000 }
    client.setGames([aramGame(1), recent])
    expect((await sync.syncNow()).postGameId).toBe(2)
    client.setGames([recent, aramGame(3)])
    expect(await sync.syncNow()).toMatchObject({ inserted: 1, postGameId: undefined })
  })

  it("does not store a stale history response after the session is closed", async () => {
    const client = new FakeClient([aramGame(1)])
    let current = true
    const sync = new MatchSync(client as never, repo, PUUID, participants, undefined, undefined,
      new MatchSourceRepository(db), undefined, () => current)
    const pending = sync.syncNow()
    current = false
    expect((await pending).inserted).toBe(0)
    expect(repo.getMatch(1, PUUID)).toBeUndefined()
  })

  it("uses the current-summoner route only when it can confirm ownership", async () => {
    let owner = PUUID
    const request = vi.fn(async (path: string) => {
      if (path.includes("game-queues")) return []
      if (!path.includes("/current-summoner/")) throw new LcuRequestError(404, path)
      const game = aramGame(1)
      game.participants[0].participantId = 7
      game.participantIdentities = [{ participantId: 7, player: { puuid: owner } }]
      return { games: { games: [game] } }
    })
    const sources = new MatchSourceRepository(db)
    const sync = new MatchSync({ request } as never, repo, PUUID, undefined, undefined, undefined, sources)
    expect(await sync.syncNow()).toMatchObject({ inserted: 1, fetched: 1 })
    expect(request).toHaveBeenCalledWith(
      "/lol-match-history/v1/products/lol/current-summoner/matches?begIndex=0&endIndex=19",
    )
    owner = "different-player"
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    expect(await sync.syncNow()).toMatchObject({ inserted: 0, historyUnavailable: true })
    expect(db.prepare("SELECT count(*) AS n FROM match_source_payloads WHERE kind = 'history_page'").get())
      .toEqual({ n: 1 })
  })

  it("coalesces overlapping polls, skips a missing detail and retries it on the next sync", async () => {
    const client = new FakeClient([aramGame(1), aramGame(2)])
    let skip = true
    client.buildDetail = (gameId) => {
      if (skip) {
        skip = false
        throw new LcuRequestError(404, "unavailable")
      }
      return buildLobby(gameId)
    }
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const sync = new MatchSync(client as never, repo, PUUID, participants)
    const pending = sync.syncNow()
    expect(sync.syncNow()).toBe(pending)
    expect(await pending).toMatchObject({ inserted: 2, lobbies: 1 })
    expect(await sync.syncNow()).toMatchObject({ inserted: 0, lobbies: 1 })
    expect(countStoredLobbies(PUUID)).toBe(2)
  })

  it("stores every mode without losing Arena or rotating games", () => {
    const games = [
      ...[1, 2, 3, 4].map((id) => aramGame(id)),
      ...[5, 6].map((id) => aramGame(id, "KIWI")),
      ...[7, 8].map(riftGame),
      ...[9, 10].map(arenaGame),
    ]
    const client = new FakeClient(games)
    const sync = new MatchSync(client as never, repo, PUUID)

    return sync.syncNow().then((result) => {
      expect(result.fetched).toBe(10)
      // Four ARAM, two Mayhem, two Rift and two other-mode games.
      expect(result.inserted).toBe(10)
      expect(repo.countMatches(PUUID)).toBe(10)
    })
  })

  it("inserts nothing when the same window is synced again", async () => {
    const client = new FakeClient([1, 2, 3].map((id) => aramGame(id)))
    const sync = new MatchSync(client as never, repo, PUUID)

    await sync.syncNow()
    const second = await sync.syncNow()

    expect(second.fetched).toBe(3)
    expect(second.inserted).toBe(0)
    expect(repo.countMatches(PUUID)).toBe(3)
  })

  it("stores an unchanged history window once across repeated polling", async () => {
    const client = new FakeClient([1, 2, 3].map((id) => aramGame(id)))
    const sources = new MatchSourceRepository(db)
    const sync = new MatchSync(
      client as never,
      repo,
      PUUID,
      undefined,
      undefined,
      undefined,
      sources,
    )

    await sync.syncNow()
    await sync.syncNow()

    expect(db.prepare(`
      SELECT COUNT(*) AS count, observation_count AS observations
      FROM match_source_payloads
      WHERE owner_puuid = ? AND source = 'league_client'
        AND source_match_id = 'recent:0:19' AND kind = 'history_page'
    `).get(PUUID)).toEqual({ count: 1, observations: 2 })
  })

  it("adds only the newly played games when the window slides", async () => {
    const client = new FakeClient([1, 2, 3].map((id) => aramGame(id)))
    const sync = new MatchSync(client as never, repo, PUUID)
    await sync.syncNow()

    // Two new games pushed the oldest out of the client's window.
    client.setGames([3, 4, 5].map((id) => aramGame(id)))
    const result = await sync.syncNow()

    expect(result.inserted).toBe(2)
    expect(repo.countMatches(PUUID)).toBe(5)
  })

  it("reports an empty result instead of throwing when the client is unreachable", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const failing = {
      request: () => Promise.reject(new Error("ECONNREFUSED")),
    }
    const sync = new MatchSync(failing as never, repo, PUUID)

    await expect(sync.syncNow()).resolves.toEqual({
      historyUnavailable: true,
      fetched: 0,
      inserted: 0,
      graded: 0,
      lobbies: 0,
    })
    expect(warning).toHaveBeenCalledWith("Could not read queue metadata: ECONNREFUSED")
    expect(warning).toHaveBeenCalledWith("Match history sync skipped: ECONNREFUSED")
  })

  it("delegates every newly stored full lobby to Recall", async () => {
    const client = new FakeClient([1, 2].map((id) => aramGame(id)))
    const gradeStoredMatch = vi.fn(() => "ready" as const)
    const sync = new MatchSync(
      client as never, repo, PUUID, participants,
      undefined, undefined, undefined, { gradeStoredMatch } as never,
    )

    const result = await sync.syncNow()

    expect(result.graded).toBe(2)
    expect(gradeStoredMatch.mock.calls).toEqual([
      [1, PUUID],
      [2, PUUID],
    ])
    expect(countStoredLobbies(PUUID)).toBe(2)
  })

  it("does not regrade matches that already have a grade", async () => {
    const client = new FakeClient([1].map((id) => aramGame(id)))
    const gradeStoredMatch = vi.fn(() => "ready" as const)
    const sync = new MatchSync(
      client as never, repo, PUUID, participants,
      undefined, undefined, undefined, { gradeStoredMatch } as never,
    )

    await sync.syncNow()
    const second = await sync.syncNow()

    expect(second.graded).toBe(0)
    expect(gradeStoredMatch).toHaveBeenCalledOnce()
  })

  it("does not abandon later lobbies or their labels after a grade transaction fails", async () => {
    const client = new FakeClient([aramGame(1), aramGame(2)])
    const gradeStoredMatch = vi.fn((gameId: number) => {
      if (gameId === 1) throw new Error("simulated interruption")
      return "ready"
    })
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const sync = new MatchSync(client as never, repo, PUUID, participants,
      undefined, undefined, new MatchSourceRepository(db), { gradeStoredMatch } as never)
    expect(await sync.syncNow()).toMatchObject({ inserted: 2, graded: 1, lobbies: 2 })
    expect(warning).toHaveBeenCalledWith("Could not grade stored game 1: simulated interruption")
    expect(gradeStoredMatch).toHaveBeenCalledWith(2, PUUID)
    expect(repo.needsLabelEvaluation(1, PUUID)).toBe(false)
    expect(db.prepare(`
      SELECT COUNT(*) AS n FROM match_source_payloads
      WHERE kind = 'scoreboard_detail' AND mapping_status = 'mapped'
    `).get()).toEqual({ n: 2 })
  })

  it("retries an owner-only scoreboard while leaving complete lobbies untouched", async () => {
    const client = new FakeClient([aramGame(1), riftGame(2)])
    client.buildDetail = (gameId) => {
      const detail = buildLobby(gameId)
      if (gameId === 1) detail.participants = detail.participants.slice(0, 1)
      return detail
    }
    const sync = new MatchSync(client as never, repo, PUUID, participants)
    await sync.syncNow()
    expect(participants.getMatchDetail(1, PUUID).participants).toHaveLength(1)
    client.buildDetail = buildLobby
    await sync.syncNow()
    expect(participants.getMatchDetail(1, PUUID).participants).toHaveLength(10)
    await sync.syncNow()
    expect(client.requests.filter((path) => path.endsWith("/games/1"))).toHaveLength(2)
    expect(client.requests.filter((path) => path.endsWith("/games/2"))).toHaveLength(1)
  })

  it("still records matches when grading fails", async () => {
    const client = new FakeClient([1, 2].map((id) => aramGame(id)))
    client.failDetail = true
    const sync = new MatchSync(client as never, repo, PUUID)

    const result = await sync.syncNow()

    expect(result.inserted).toBe(2)
    expect(result.graded).toBe(0)
    expect(repo.countMatches(PUUID)).toBe(2)
  })

  it("retains bot summaries as raw history but does not fetch or grade their lobby", async () => {
    const bot = riftGame(1)
    bot.queueId = 890
    const client = new FakeClient([bot])
    const sync = new MatchSync(client as never, repo, PUUID, participants)

    const result = await sync.syncNow()

    expect(result).toMatchObject({ fetched: 1, inserted: 1, graded: 0, lobbies: 0 })
    expect(repo.countMatches(PUUID)).toBe(1)
    expect(countStoredLobbies(PUUID)).toBe(0)
  })

  it("delegates a complete Rift lobby to the grading coordinator", async () => {
    const client = new FakeClient([riftGame(1)])
    client.buildDetail = buildFarmLobby
    const gradeStoredMatch = vi.fn(() => "ready" as const)
    const sync = new MatchSync(
      client as never, repo, PUUID, participants,
      undefined, undefined, undefined, { gradeStoredMatch } as never,
    )

    const result = await sync.syncNow()

    expect(result.graded).toBe(1)
    expect(gradeStoredMatch).toHaveBeenCalledWith(1, PUUID)
  })

  it("records an LCU duration conflict before handing the lobby to grading", async () => {
    const client = new FakeClient([riftGame(1)])
    client.buildDetail = (gameId) => ({ ...buildFarmLobby(gameId), gameDuration: 1_300 })
    const gradeStoredMatch = vi.fn(() => {
      expect(repo.getMatch(1, PUUID)?.durationQuality).toBe("inconsistent")
      return "invalid_duration" as const
    })
    const sync = new MatchSync(
      client as never, repo, PUUID, participants,
      undefined, undefined, undefined, { gradeStoredMatch } as never,
    )

    await sync.syncNow()

    expect(gradeStoredMatch).toHaveBeenCalledWith(1, PUUID)
    expect(repo.getMatch(1, PUUID)?.durationQuality).toBe("inconsistent")
  })

  it("delegates a complete ARAM lobby to the same grading coordinator", async () => {
    const client = new FakeClient([aramGame(1)])
    client.buildDetail = buildFarmLobby
    const gradeStoredMatch = vi.fn(() => "ready" as const)
    const sync = new MatchSync(
      client as never, repo, PUUID, participants,
      undefined, undefined, undefined, { gradeStoredMatch } as never,
    )

    const result = await sync.syncNow()

    expect(result.graded).toBe(1)
    expect(gradeStoredMatch).toHaveBeenCalledWith(1, PUUID)
  })

  it("keeps the lobby it already fetched for grading", async () => {
    const client = new FakeClient([1, 2].map((id) => aramGame(id)))
    const sync = new MatchSync(client as never, repo, PUUID, participants)

    await sync.syncNow()

    expect(countStoredLobbies(PUUID)).toBe(2)
  })

  it("re-evaluates local detail with the selected timeline and retained Match-V5 evidence", async () => {
    const client = new FakeClient([riftGame(1)])
    const sync = new MatchSync(client as never, repo, PUUID, participants)
    await sync.syncNow()
    const lobby = participants.getMatchDetail(1, PUUID).participants
    const teams = new Map(lobby.map((row) => [row.participantId, row.teamId]))
    const timeline = mapTimeline([{
      timestamp: 1_200_000,
      participantFrames: Object.fromEntries(lobby.map(({ participantId }) => [
        participantId, { participantId, totalGold: 12_000 },
      ])),
      events: [{
        type: "CHAMPION_KILL", timestamp: 90_000, killerId: 2, victimId: 6, assistingParticipantIds: [1],
      }],
    }], 1, teams)
    new TimelineRepository(db).persistReady({
      gameId: 1, puuid: PUUID, source: "league_client", sourceMatchId: "1",
      mapperVersion: TIMELINE_MAPPER_VERSION, timeline, capturedAt: Date.now(),
    })
    db.prepare(`
      UPDATE match_participants SET detail_version = 1, extended_metrics_json = '{"objectivesStolen":1}'
      WHERE game_id = 1 AND is_player = 1
    `).run()
    await sync.syncNow()
    const labels = repo.getPerformanceLabels(1, PUUID)
    expect(labels.find((label) => label.id === "first_blood_assist")).toMatchObject({
      source: "timeline", evidence: { timestamp: 90_000 },
    })
    expect(labels.find((label) => label.id === "objective_thief")).toMatchObject({
      source: "match_v5", evidence: { objectivesStolen: 1 },
    })
  })

  it("does not fetch a game twice to store its lobby", async () => {
    const client = new FakeClient([aramGame(1)])
    const sync = new MatchSync(client as never, repo, PUUID, participants)

    await sync.syncNow()

    const detailRequests = client.requests.filter((path) =>
      path.includes("/games/"),
    )
    expect(detailRequests).toHaveLength(1)
  })

  it("backfills the lobby for a game graded before lobbies were kept", async () => {
    // A game already recorded and graded, with no lobby stored.
    const client = new FakeClient([aramGame(1)])
    await new MatchSync(client as never, repo, PUUID).syncNow()
    expect(countStoredLobbies(PUUID)).toBe(0)

    const result = await new MatchSync(
      client as never,
      repo,
      PUUID,
      participants,
    ).syncNow()

    expect(result.lobbies).toBe(1)
    expect(countStoredLobbies(PUUID)).toBe(1)
  })

  it("stamps champion select assignments onto the player's own team", async () => {
    const client = new FakeClient([riftGame(1)])
    client.buildDetail = (gameId) => {
      const detail = buildLobby(gameId)
      detail.participants.forEach((participant, index) => {
        Object.assign(participant, { championId: 100 + index })
      })
      return detail
    }
    const champSelect = new ChampSelectRepository(db)
    // Champion 105 sits on the enemy team, so its assignment must be ignored.
    champSelect.record(1, PUUID, [
      { championId: 100, position: "UTILITY" },
      { championId: 105, position: "TOP" },
    ])

    await new MatchSync(
      client as never,
      repo,
      PUUID,
      participants,
      champSelect,
    ).syncNow()

    const stored = participants.getMatchDetail(1, PUUID).participants
    expect(stored.find((row) => row.championId === 100)?.assignedPosition).toBe("UTILITY")
    expect(stored.find((row) => row.championId === 105)?.assignedPosition).toBeUndefined()
  })

  it("merges captured in-game rune shards before storing an LCU lobby", async () => {
    const client = new FakeClient([riftGame(1)])
    const liveCaptures = {
      repairStoredPositions: vi.fn(),
      repairStoredRunes: vi.fn(),
      stampPositions: vi.fn(),
      stampRunes: vi.fn((_gameId: number, _puuid: string, rows: ParticipantRow[]) => {
        const owner = rows.find((row) => row.isPlayer === 1)!
        owner.runeSelections = [
          { runeId: 5005, slot: 6, var1: 0, var2: 0, var3: 0, kind: "modern" },
          { runeId: 5008, slot: 7, var1: 0, var2: 0, var3: 0, kind: "modern" },
          { runeId: 5001, slot: 8, var1: 0, var2: 0, var3: 0, kind: "modern" },
        ]
        return 1
      }),
    }

    await new MatchSync(
      client as never,
      repo,
      PUUID,
      participants,
      undefined,
      liveCaptures as never,
    ).syncNow()

    expect(liveCaptures.stampRunes).toHaveBeenCalledWith(1, PUUID, expect.any(Array))
    expect(
      participants.getMatchDetail(1, PUUID).participants
        .find((row) => row.isPlayer === 1)?.runeSelections
        ?.map((selection) => selection.runeId),
    ).toEqual([5005, 5008, 5001])
  })

  it("records the queue name the client reports", async () => {
    const client = new FakeClient([aramGame(1, "KIWI")])
    client.queues = [
      {
        id: 2400,
        name: "ARAM: Mayhem",
        shortName: "ARAM: Mayhem",
        gameMode: "KIWI",
        mapId: 12,
        isRanked: false,
      },
    ]
    const sync = new MatchSync(client as never, repo, PUUID)

    await sync.syncNow()

    expect(repo.getRecentMatches({ puuid: PUUID }, 1)[0].queueName).toBe(
      "ARAM: Mayhem",
    )
  })
})
