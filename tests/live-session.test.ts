import { describe, expect, it, vi } from "vitest"
import {
  mergeInProgressSessionMetadata,
  needsInProgressMetadataRefresh,
  readLiveSession,
} from "../electron/main/live-session.js"
import { readFileSync } from "node:fs"

const client = (responses: Record<string, unknown>) => ({
  request: <T>(path: string) =>
    path in responses
      ? Promise.resolve(responses[path] as T)
      : Promise.reject(new Error(`Missing response for ${path}`)),
})

describe("readLiveSession", () => {
  it("rejects a foreign local cell before publishing a draft or resolving names", async () => {
    const api = client({
      "/lol-gameflow/v1/session": { gameData: { gameId: 88 } },
      "/lol-champ-select/v1/session": {
        localPlayerCellId: 0,
        myTeam: [
          { cellId: 0, puuid: "next-owner", summonerId: 8 },
          { cellId: 1, puuid: "mine", summonerId: 9 },
        ],
      },
    })
    const request = vi.spyOn(api, "request")
    const live = await readLiveSession(api as never, "ChampSelect", "mine")
    expect(live).toMatchObject({ ownerMismatch: true, allies: [], enemies: [] })
    expect(live.gameId).toBeUndefined()
    expect(request).toHaveBeenCalledTimes(2)
  })

  it.each([
    [{ cellId: 0, puuid: "mine" }, { cellId: 1, puuid: "other" }],
    [{ cellId: 1, puuid: "other" }],
    [{ cellId: 0, puuid: "00000000-0000-0000-0000-000000000000" }],
    [{ cellId: 0, puuid: "other" }, { cellId: 0, puuid: "mine" }],
  ].map((myTeam) => ({ myTeam })))("allows a matching or unresolved draft slot ($myTeam)", async ({ myTeam }) => {
    const live = await readLiveSession(client({
      "/lol-gameflow/v1/session": { gameData: { gameId: 88 } },
      "/lol-champ-select/v1/session": { localPlayerCellId: 0, myTeam },
    }) as never, "ChampSelect", "mine")
    expect(live.ownerMismatch).toBeUndefined()
    expect(live.gameId).toBe(88)
  })

  const teamOne = Array.from({ length: 5 }, (_, index) => ({ puuid: `one-${index}` }))
  const teamTwo = Array.from({ length: 5 }, (_, index) => ({ puuid: `two-${index}` }))
  it.each([
    { teamOne, teamTwo, queue: { id: 420 } },
    { teamOne: [{ puuid: "new" }], teamTwo: [], queue: { id: 0, type: "PRACTICETOOL" }, gameMode: "CLASSIC" },
    { teamOne: [{ puuid: "new" }], teamTwo: [], queue: { id: 3140 } },
    { playerChampionSelections: [{ puuid: "new" }], queue: { id: 3140 } },
  ])("confirms an account switch when the known roster omits the owner ($queue)", async (roster) => {
    const api = client({
      "/lol-gameflow/v1/session": { gameData: { ...roster, gameId: 88 } },
      "/lol-summoner/v1/current-summoner": { puuid: "new" },
    })
    const request = vi.spyOn(api, "request")
    const live = await readLiveSession(api as never, "InProgress", "mine", {
      requestTimeoutMs: 400, resolvePlayerNames: false,
    })
    expect(live).toMatchObject({ ownerMismatch: true, allies: [], enemies: [] })
    expect(live.gameId).toBeUndefined()
    expect(request).toHaveBeenCalledWith("/lol-summoner/v1/current-summoner", { timeoutMs: 400 })
  })

  it("preserves spectators and skips account probes for incomplete or redacted lineups", async () => {
    for (const opponents of [teamTwo, teamTwo.slice(1), [...teamTwo.slice(1), { puuid: "" }]]) {
      const api = client({
        "/lol-gameflow/v1/session": { gameData: { gameId: 88, teamOne, teamTwo: opponents } },
        "/lol-summoner/v1/current-summoner": { puuid: "mine" },
      })
      const request = vi.spyOn(api, "request")
      const live = await readLiveSession(api as never, "InProgress", "mine")
      expect(live.ownerMismatch).toBeUndefined()
      expect(live.gameId).toBe(88)
      expect(live.localPlayerCellId).toBeUndefined()
      expect(request).toHaveBeenCalledTimes(opponents === teamTwo ? 2 : 1)
    }
  })

  it.each([
    [{ gameMode: "KIWI" }, "mayhem"],
    [{ gameMode: "KIWI_JADE" }, "mayhem"],
    [{ gameMode: "ARAM" }, "aram"],
    [{ queueId: 450 }, "aram"],
    [{ queueId: 2410, mapId: 12 }, "mayhem"],
    [{ queueId: 3270 }, "mayhem"],
    [{ queueId: 3280 }, "mayhem"],
    [{ queueId: 4400 }, "mayhem"],
    [{ queueId: 3500, gameMode: "KIWI" }, undefined],
    [{ gameMode: "KIWI", mapId: 120 }, undefined],
    [{ queueId: 1900 }, "urf"],
    [{ queueId: 3150, mapId: 11 }, "urf"],
    [{ queueId: 1710 }, undefined],
  ] as const)("uses unambiguous draft mode signals with partial metadata %j", async (gameData, mode) => {
    const live = await readLiveSession(client({
      "/lol-gameflow/v1/session": { gameData },
      "/lol-champ-select/v1/session": { myTeam: [], theirTeam: [], benchChampions: [51] },
    }) as never, "ChampSelect")
    expect(live.mode).toBe(mode)
    expect(live.benchChampionIds).toEqual([51])
  })

  it("keeps polling placeholder metadata without losing known IDs or custom games", async () => {
    const live = await readLiveSession(client({
      "/lol-gameflow/v1/session": { gameData: {
        gameId: 0, mapId: 0, queue: { id: 0 }, teamOne: [null, { championId: -1 }],
      } },
    }) as never, "InProgress")
    expect(live.gameId).toBeUndefined()
    expect(live.mapId).toBeUndefined()
    expect(live.allies.map((row) => row.championId)).toEqual([0])
    const known = { ...live, gameId: 77, mapId: 11 }
    expect(needsInProgressMetadataRefresh(known)).toBe(true)
    expect(needsInProgressMetadataRefresh({ ...known, gameType: "CUSTOM_GAME" })).toBe(false)
    expect(mergeInProgressSessionMetadata({ ...known, queueId: 420 }, live))
      .toMatchObject({ gameId: 77, mapId: 11, queueId: 420 })
  })

  it("publishes critical in-game metadata without waiting for optional names", async () => {
    let identityReads = 0
    const fastClient = {
      request: async <T>(path: string) => {
        if (path === "/lol-gameflow/v1/session") {
          return {
            gameData: {
              gameId: 54,
              gameMode: "CLASSIC",
              mapId: 11,
              queue: { id: 420 },
              teamOne: [{ championId: 154, puuid: "mine", summonerId: 9 }],
              teamTwo: [],
            },
          } as T
        }
        identityReads += 1
        return new Promise<T>(() => undefined)
      },
    }

    const live = await readLiveSession(
      fastClient as never,
      "InProgress",
      "mine",
      { resolvePlayerNames: false, requestTimeoutMs: 25 },
    )

    expect(live).toMatchObject({ gameId: 54, mapId: 11, queueId: 420 })
    expect(live.allies[0]).toMatchObject({ championId: 154, puuid: "mine" })
    expect(identityReads).toBe(0)
  })

  it("keeps polling an eventual InProgress payload until identity and classification are usable", () => {
    expect(needsInProgressMetadataRefresh({
      phase: "InProgress",
      benchChampionIds: [],
      allies: [],
      enemies: [],
      updatedAt: 1,
    })).toBe(true)
    expect(needsInProgressMetadataRefresh({
      phase: "InProgress",
      gameId: 55,
      mapId: 11,
      queueId: 420,
      benchChampionIds: [],
      allies: [],
      enemies: [],
      updatedAt: 1,
    })).toBe(false)
  })

  it("repairs LCU identity immediately without replacing newer Port 2999 data", () => {
    const game = {
      available: true,
      gameTime: 10,
      mapNumber: 11,
      allies: [],
      enemies: [],
      events: [],
      updatedAt: 20,
    }
    expect(mergeInProgressSessionMetadata({
      phase: "InProgress",
      game,
      benchChampionIds: [],
      allies: [],
      enemies: [],
      updatedAt: 20,
    }, {
      phase: "InProgress",
      gameId: 55,
      mapId: 11,
      queueId: 420,
      benchChampionIds: [],
      allies: [],
      enemies: [],
      updatedAt: 15,
    })).toMatchObject({
      gameId: 55,
      mapId: 11,
      queueId: 420,
      game,
      updatedAt: 20,
    })
  })


  it("does not regress already-known metadata when a later LCU read is sparse", () => {
    const previous = {
      phase: "InProgress" as const,
      gameId: 55,
      mapId: 11,
      queueId: 420,
      gameType: "MATCHED_GAME",
      benchChampionIds: [],
      allies: [{ cellId: 0, championId: 154, championPickIntent: 154 }],
      enemies: [],
      updatedAt: 20,
    }
    const merged = mergeInProgressSessionMetadata(previous, {
      phase: "InProgress",
      benchChampionIds: [],
      allies: [],
      enemies: [],
      updatedAt: 21,
    })
    expect(merged).toMatchObject({
      gameId: 55,
      mapId: 11,
      queueId: 420,
      gameType: "MATCHED_GAME",
      allies: previous.allies,
      updatedAt: 21,
    })
  })

  it("maps an ARAM champion-select roster and bench", async () => {
    const live = await readLiveSession(client({
      "/lol-gameflow/v1/session": {
        gameData: { gameId: 55, gameMode: "ARAM", mapId: 12, queue: { id: 450, name: "ARAM" } },
      },
      "/lol-champ-select/v1/session": {
        localPlayerCellId: 2,
        rerollsRemaining: 1,
        benchChampions: [22, 84],
        timer: { adjustedTimeLeftInPhase: 24_200 },
        myTeam: [{ cellId: 2, championId: 64, championPickIntent: 64, summonerId: 9 }],
        theirTeam: [{ cellId: 7, championId: 0, championPickIntent: 157 }],
      },
      "/lol-summoner/v1/summoners/9": {
        gameName: "Local Player",
        tagLine: "NA1",
      },
    }) as never, "ChampSelect")

    expect(live.mode).toBe("aram")
    expect(live.secondsRemaining).toBe(25)
    expect(live.benchChampionIds).toEqual([22, 84])
    expect(live.allies[0].championId).toBe(64)
    expect(live.allies[0].displayName).toBe("Local Player#NA1")
    expect(live.enemies[0].championPickIntent).toBe(157)
  })

  it("keeps the position the client assigned in champion select", async () => {
    const live = await readLiveSession(client({
      "/lol-gameflow/v1/session": {
        gameData: { gameId: 77, gameMode: "CLASSIC", mapId: 11, queue: { id: 420 } },
      },
      "/lol-champ-select/v1/session": {
        localPlayerCellId: 0,
        myTeam: [
          { cellId: 0, championId: 64, assignedPosition: "jungle" },
          { cellId: 1, championId: 17, assignedPosition: "" },
        ],
        theirTeam: [{ cellId: 5, championId: 0, assignedPosition: "utility" }],
      },
    }) as never, "ChampSelect")

    expect(live.allies[0].assignedPosition).toBe("JUNGLE")
    expect(live.allies[1].assignedPosition).toBeUndefined()
    expect(live.enemies[0].assignedPosition).toBe("UTILITY")
  })

  it("uses the champ-select game id when gameflow has not exposed it yet", async () => {
    const live = await readLiveSession(client({
      "/lol-gameflow/v1/session": {
        gameData: { gameMode: "CLASSIC", mapId: 11, queue: { id: 420 } },
      },
      "/lol-champ-select/v1/session": {
        gameId: 88,
        myTeam: [],
        theirTeam: [],
      },
    }) as never, "ChampSelect")

    expect(live.gameId).toBe(88)
  })

  it("keeps Mayhem separate from normal ARAM", async () => {
    const live = await readLiveSession(client({
      "/lol-gameflow/v1/session": {
        gameData: {
          queue: {
            id: 2450,
            gameMode: "KIWI_JADE",
            mapId: 12,
            name: "ARAM: Mayhem Classic-ish",
          },
        },
      },
      "/lol-champ-select/v1/session": { myTeam: [], theirTeam: [] },
    }) as never, "ChampSelect")

    expect(live.mode).toBe("mayhem")
    expect(live.gameMode).toBe("KIWI_JADE")
    expect(live.mapId).toBe(12)
  })

  it("recognizes League Classic during champion select", async () => {
    const live = await readLiveSession(client({
      "/lol-gameflow/v1/session": {
        gameData: {
          queue: {
            id: 4300,
            gameMode: "JADE",
            mapId: 11,
            name: "5v5 Jade",
          },
        },
      },
      "/lol-champ-select/v1/session": { myTeam: [], theirTeam: [] },
    }) as never, "ChampSelect")

    expect(live.mode).toBe("league_classic")
  })

  it("uses both client rosters and resolves in-game Riot IDs locally", async () => {
    const live = await readLiveSession(
      client({
        "/lol-gameflow/v1/session": {
          gameData: {
            gameMode: "ARAM",
            mapId: 12,
            queue: { id: 450, name: "ARAM" },
            teamOne: [
              { championId: 22, puuid: "enemy", summonerId: 1 },
            ],
            teamTwo: [
              { championId: 53, puuid: "mine", summonerId: 2 },
              { championId: 64, puuid: "ally", summonerId: 3 },
            ],
          },
        },
        "/lol-summoner/v1/summoners/1": {
          gameName: "Opponent",
          tagLine: "NA1",
        },
        "/lol-summoner/v1/summoners/2": {
          gameName: "Me",
          tagLine: "TAG",
        },
        "/lol-summoner/v1/summoners/3": {
          gameName: "Ally",
          tagLine: "NA1",
        },
      }) as never,
      "InProgress",
      "mine",
    )

    expect(live.allies.map((entry) => entry.championId)).toEqual([53, 64])
    expect(live.enemies.map((entry) => entry.championId)).toEqual([22])
    expect(live.allies.map((entry) => entry.displayName)).toEqual([
      "Me#TAG",
      "Ally#NA1",
    ])
    expect(live.enemies[0].displayName).toBe("Opponent#NA1")
    expect(live.localPlayerCellId).toBe(live.allies[0].cellId)
  })

  it("preserves Practice queue type separately from CLASSIC game mode", async () => {
    const live = await readLiveSession(client({
      "/lol-gameflow/v1/session": {
        gameData: {
          gameId: 99,
          gameMode: "CLASSIC",
          mapId: 11,
          queue: {
            id: 0,
            gameMode: "CLASSIC",
            type: "PRACTICETOOL",
          },
          teamOne: [],
          teamTwo: [],
        },
      },
    }) as never, "InProgress")

    expect(live.gameMode).toBe("CLASSIC")
    expect(live.gameType).toBe("PRACTICETOOL")
  })

  it("accepts bench records and ignores invalid or duplicate choices", async () => {
    const live = await readLiveSession(client({
      "/lol-gameflow/v1/session": { gameData: { queue: { id: 2400, mapId: 12, gameMode: "KIWI" } } },
      "/lol-champ-select/v1/session": {
        benchChampions: [{ championId: 805 }, 22, { championId: 22 }, -1, 0, null, {}],
      },
    }) as never, "ChampSelect")
    expect(live.benchChampionIds).toEqual([805, 22])
  })

  it("does not select a roster member when the local puuid is unavailable", async () => {
    const live = await readLiveSession(client({
      "/lol-gameflow/v1/session": {
        gameData: { teamOne: [{ championId: 22 }], teamTwo: [{ championId: 9 }] },
      },
    }) as never, "InProgress")
    expect(live.localPlayerCellId).toBeUndefined()
    expect(live.allies[0].championId).toBe(22)
  })

  it.each([{ id: 420 }, { id: 440 }, { id: 4310 }, { id: 5555, isRanked: true }])(
    "does not resolve identities hidden by ranked champion select ($id)", async (queue) => {
    const calls: string[] = []
    const rankedClient = {
      request: async <T>(path: string) => {
        calls.push(path)
        const responses: Record<string, unknown> = {
          "/lol-gameflow/v1/session": {
            gameData: {
              gameMode: "CLASSIC",
              mapId: 11,
              queue,
            },
          },
          "/lol-champ-select/v1/session": {
            myTeam: [{ cellId: 1, championId: 84, summonerId: 99 }],
            theirTeam: [],
          },
        }
        return responses[path] as T
      },
    }

    const live = await readLiveSession(
      rankedClient as never,
      "ChampSelect",
    )

    expect(live.allies[0].displayName).toBeUndefined()
    expect(calls).not.toContain("/lol-summoner/v1/summoners/99")
  })

  it("is empty outside a game", async () => {
    const live = await readLiveSession(client({}) as never, "Idle")
    expect(live).toMatchObject({ phase: "Idle", allies: [], benchChampionIds: [] })
  })

  it("recomputes recommendations when the available bench changes", () => {
    const page = readFileSync("src/pages/LiveGamePage.vue", "utf8")

    expect(page).toContain("availableFor(live.value)")
    expect(page).toContain("recommendationSignature")
    expect(page).toContain("benchChampionIds")
    expect(page).toContain("live.game")
  })
})
