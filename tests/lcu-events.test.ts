import { describe, expect, it, vi } from "vitest"
import { LcuEvents } from "../electron/main/lcu-events.js"
import { LCUEvents } from "../electron/main/interface.js"

const credentials = {
  address: "127.0.0.1",
  port: 50329,
  username: "riot",
  password: "local-secret",
  protocol: "https",
}

function message(phase: string) {
  return JSON.stringify([8, LCUEvents.GameSession, {
    data: {
      phase,
      gameData: { gameId: 1, playerChampionSelections: [] },
    },
  }])
}

describe("LcuEvents gameflow semantics", () => {
  it("tracks a bench swap without actions and clears a dodged or deselected pick", () => {
    const events = new LcuEvents(credentials)
    const picks: (number | null)[] = []
    const draft = vi.fn()
    events.on("pick", (id) => picks.push(id))
    events.on("champ-select", draft)
    const handle = (events as unknown as { handleMessage(raw: string): void }).handleMessage.bind(events)
    const send = (data: unknown, eventType = "Update") =>
      handle(JSON.stringify([8, LCUEvents.ChampSelectSession, { data, eventType }]))
    send({ localPlayerCellId: 0, actions: [[null, {
      type: "pick", championId: 84, actorCellId: 0, isAllyAction: true,
    }]] })
    send({ localPlayerCellId: 0, myTeam: [null, { cellId: 0, championId: 22 }] })
    send({ localPlayerCellId: 0, myTeam: [{ cellId: 0, championId: 0 }] })
    send({ localPlayerCellId: 0, myTeam: [{ cellId: 0, championId: 0, championPickIntent: 103 }] })
    send(null, "Delete")
    handle(message("InProgress"))
    send({ localPlayerCellId: 0, myTeam: [{ cellId: 0, championId: 22 }] })
    expect(picks).toEqual([84, 22, null, 103, null])
    expect(draft).toHaveBeenCalledTimes(4)
    events.stop()
  })

  it("ignores deletion and non-event payloads for the end-of-game stats block", () => {
    const events = new LcuEvents(credentials)
    const end = vi.fn()
    events.on("end-of-game", end)
    const handle = (events as unknown as { handleMessage(raw: string): void }).handleMessage.bind(events)
    handle(JSON.stringify([8, LCUEvents.EndOfGameStats, { eventType: "Delete", data: { gameId: 99 } }]))
    handle(JSON.stringify([5, LCUEvents.EndOfGameStats, { data: { gameId: 99 } }]))
    handle("null")
    expect(end).not.toHaveBeenCalled()
    events.stop()
  })

  it("does not turn Reconnect into game end and deduplicates InProgress start", () => {
    const events = new LcuEvents(credentials)
    const start = vi.fn()
    const legacyEnd = vi.fn()
    const phases: string[] = []
    events.on("game-start", start)
    events.on("game-end", legacyEnd)
    events.on("phase", (phase) => phases.push(phase))
    const handle = (events as unknown as { handleMessage(raw: string): void })
      .handleMessage.bind(events)

    handle(message("InProgress"))
    handle(message("InProgress"))
    handle(message("Reconnect"))
    handle(message("InProgress"))

    expect(start).toHaveBeenCalledOnce()
    expect(legacyEnd).not.toHaveBeenCalled()
    expect(phases).toEqual(["InProgress", "InProgress", "Reconnect", "InProgress"])
    events.stop()
  })

  it("reconciles a missed terminal phase before the next game starts", () => {
    const events = new LcuEvents(credentials)
    const start = vi.fn()
    events.on("game-start", start)
    const handle = (events as unknown as { handleMessage(raw: string): void })
      .handleMessage.bind(events)

    handle(message("InProgress"))
    events.reconcilePhase("Lobby")
    handle(message("InProgress"))

    expect(start).toHaveBeenCalledTimes(2)
    events.stop()
  })

  it("retains the game identity when InProgress repeats for a different game", () => {
    const events = new LcuEvents(credentials)
    const phases: number[] = []
    events.on("phase", (_phase, data) => phases.push(data.gameData.gameId))
    const handle = (events as unknown as { handleMessage(raw: string): void }).handleMessage.bind(events)
    handle(message("InProgress"))
    handle(JSON.stringify([8, LCUEvents.GameSession, {
      data: { phase: "InProgress", gameData: { gameId: 2 } },
    }]))
    expect(phases).toEqual([1, 2])
    events.stop()
  })

  it("forwards end-of-game identity so delayed terminal events can be rejected", () => {
    const events = new LcuEvents(credentials)
    const end = vi.fn()
    events.on("end-of-game", end)
    const handle = (events as unknown as { handleMessage(raw: string): void })
      .handleMessage.bind(events)

    handle(JSON.stringify([8, LCUEvents.EndOfGameStats, {
      data: { gameId: 77 },
    }]))

    expect(end).toHaveBeenCalledWith({ gameId: 77 })
    events.stop()
  })
})
