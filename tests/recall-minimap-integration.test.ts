import { describe, expect, it, vi } from "vitest"
import type { ChampionTemplateDescriptor } from "../src/shared/minimap/contracts.js"
import type { MinimapTelemetryContext } from "../electron/main/minimap/minimap-telemetry-coordinator.js"

vi.mock("electron", () => ({
  BrowserWindow: class {},
  desktopCapturer: { getSources: vi.fn() },
  nativeImage: { createFromBuffer: vi.fn() },
}))

vi.mock("../electron/main/vision/vision-worker-client.js", () => ({
  VisionWorkerClient: class {
    readonly restarts = 0
    readonly runtime = { engine: "opencv_js", opencvVersion: "test" }
    readonly state = "ready"
    async initialize() { return this.runtime }
    async setRoster() {}
    async setCampTemplates() {}
    async calibrate() {
      return { diagnostics: { evaluatedCandidates: 0, visuallyValidCandidates: 0 } }
    }
    async processFrame() { throw new Error("no_test_frame") }
    async reset() {}
    async ping() { return this.runtime }
    async close() {}
  },
}))

import {
  hasAuthoritativeCaptureClassification,
  isPracticeToolSession,
  RecallMinimapIntegration,
} from "../electron/main/minimap/recall-minimap-integration.js"

function databaseStub() {
  const sql: string[] = []
  return {
    sql,
    database: {
      prepare: vi.fn((statement: string) => {
        sql.push(statement)
        return {
          run: vi.fn(),
          all: vi.fn(() => []),
          get: vi.fn(),
        }
      }),
    },
  }
}

const practiceSession = {
  phase: "InProgress" as const,
  gameId: 99,
  mapId: 11,
  gameMode: "CLASSIC",
  gameType: "Practice",
}

const normalSession = {
  phase: "InProgress" as const,
  gameId: 100,
  mapId: 11,
  queueId: 420,
  gameMode: "CLASSIC",
}

function unavailableCaptureBackend() {
  return {
    id: "electron_desktop_capture" as const,
    start: vi.fn().mockRejectedValue(new Error("capture_unavailable_in_test")),
    captureFrame: vi.fn().mockRejectedValue(new Error("no_test_frame")),
    stop: vi.fn().mockResolvedValue(undefined),
    getHealth: vi.fn(() => ({ state: "unavailable" as const })),
  }
}

function runningCaptureBackend() {
  return {
    id: "electron_desktop_capture" as const,
    start: vi.fn().mockResolvedValue(undefined),
    captureFrame: vi.fn().mockRejectedValue(new Error("no_test_frame")),
    stop: vi.fn().mockResolvedValue(undefined),
    getHealth: vi.fn(() => ({ state: "healthy" as const })),
  }
}

describe("RecallMinimapIntegration session policy", () => {
  it("does not label the unresolved Live Client roster as all allies", async () => {
    const { database } = databaseStub()
    const load = vi.fn().mockResolvedValue([])
    const integration = new RecallMinimapIntegration({
      gameClient: { request: vi.fn() },
      database,
      puuid: "owner",
      getEnabled: () => true,
      getDataDragonVersion: () => undefined,
      captureBackend: unavailableCaptureBackend(),
      templateProvider: { load },
    })
    const first = { championName: "Zac", isDead: false, isLocal: false, riotId: "Shared#NA1" }
    const second = { championName: "Ahri", isDead: false, isLocal: false, riotId: "Shared#EUW" }
    try {
      await integration.update({ ...normalSession, game: { allies: [first, second], enemies: [] } })
      expect(load).not.toHaveBeenCalled()
      await integration.update({
        ...normalSession,
        game: { allies: [{ ...first, isLocal: true }], enemies: [second] },
      })
      expect(load).toHaveBeenCalledWith([
        expect.objectContaining({ championName: "Zac", team: "ally", isLocal: true }),
        expect.objectContaining({ championName: "Ahri", team: "enemy", isLocal: false }),
      ])
    } finally {
      await integration.stop()
    }
  })

  it("uses matching template and death keys for teammates with duplicate untagged names", async () => {
    const { database } = databaseStub()
    const load = vi.fn(async (roster: ChampionTemplateDescriptor[]) =>
      roster.map((entry) => ({ ...entry, width: 1, height: 1, rgba: new Uint8Array(4) })),
    )
    const integration = new RecallMinimapIntegration({
      gameClient: { request: vi.fn() },
      database,
      puuid: "owner",
      getEnabled: () => true,
      getDataDragonVersion: () => undefined,
      captureBackend: unavailableCaptureBackend(),
      templateProvider: { load },
    })
    const { coordinator } = integration as unknown as {
      coordinator: { context: MinimapTelemetryContext }
    }
    const allies = [
      { championName: "Zac", isDead: true, isLocal: true, riotId: "Shared" },
      { championName: "Ahri", isDead: false, isLocal: false, riotId: " shared " },
      { championName: "Lux", isDead: false, isLocal: false, riotId: "Shared#NA1" },
    ]
    const enemies = [
      { championName: "Jax", isDead: true, isLocal: false, riotId: "Shared" },
      { championName: "Annie", isDead: true, isLocal: false },
    ]
    try {
      await integration.update({ ...normalSession, game: { allies, enemies } })
      expect(load.mock.calls[0][0].map((entry) => entry.participantKey)).toEqual([
        "ally:slot:0:zac", "ally:slot:1:ahri", "ally:riot:shared#na1",
        "enemy:riot:shared", "enemy:slot:1:annie",
      ])
      expect(integration.getHealth()).toMatchObject({ templateCount: 5, localTemplateAvailable: true })
      expect(coordinator.context.localParticipantKey).toBe("ally:slot:0:zac")
      expect(coordinator.context.deadParticipantKeys).toEqual([
        "ally:slot:0:zac", "enemy:riot:shared", "enemy:slot:1:annie",
      ])

      const swapped = allies.map((player) => ({ ...player, isDead: !player.isDead }))
      await integration.update({ ...normalSession, game: { allies: swapped, enemies } })
      expect(load).toHaveBeenCalledOnce()
      expect(coordinator.context.deadParticipantKeys).toEqual([
        "ally:slot:1:ahri", "ally:riot:shared#na1", "enemy:riot:shared", "enemy:slot:1:annie",
      ])
    } finally {
      await integration.stop()
    }
  })

  it("does not sample even one frame if disabled during window acquisition", async () => {
    const { database } = databaseStub()
    const captureBackend = runningCaptureBackend()
    let enabled = true
    let acquired!: () => void
    captureBackend.start.mockImplementationOnce(() => new Promise<void>((resolve) => { acquired = resolve }))
    const integration = new RecallMinimapIntegration({
      gameClient: { request: vi.fn() },
      database,
      puuid: "owner",
      getEnabled: () => enabled,
      getDataDragonVersion: () => undefined,
      captureBackend,
    })
    const loading = integration.update(normalSession)
    await vi.waitFor(() => expect(captureBackend.start).toHaveBeenCalledOnce())
    enabled = false
    const disabling = integration.update(normalSession)
    acquired()
    await Promise.all([loading, disabling])
    expect(captureBackend.captureFrame).not.toHaveBeenCalled()
    expect(captureBackend.stop).toHaveBeenCalledOnce()
    expect(integration.getHealth().state).toBe("idle")
  })

  it("honors a disable while preparing a game and reloads HUD settings on re-enable", async () => {
    const { database } = databaseStub()
    const captureBackend = runningCaptureBackend()
    let enabled = true
    let finishRead!: () => void
    const getCalibrationHints = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { finishRead = () => resolve({}) }))
      .mockResolvedValue({})
    const integration = new RecallMinimapIntegration({
      gameClient: { request: vi.fn() },
      database,
      puuid: "owner",
      getEnabled: () => enabled,
      getDataDragonVersion: () => undefined,
      captureBackend,
      getCalibrationHints,
    })
    try {
      const loading = integration.update(normalSession)
      await vi.waitFor(() => expect(getCalibrationHints).toHaveBeenCalledOnce())
      enabled = false
      const disabling = integration.update(normalSession)
      finishRead()
      await Promise.all([loading, disabling])
      expect(captureBackend.start).not.toHaveBeenCalled()
      enabled = true
      await integration.update(normalSession)
      expect(getCalibrationHints).toHaveBeenCalledTimes(2)
      expect(captureBackend.start).toHaveBeenCalledOnce()
    } finally {
      await integration.stop()
    }
  })

  it("honors a rapid off/on toggle and clears failed-start backoff", async () => {
    const { database } = databaseStub()
    const captureBackend = unavailableCaptureBackend()
    let enabled = true
    const integration = new RecallMinimapIntegration({
      gameClient: { request: vi.fn() },
      database,
      puuid: "owner",
      getEnabled: () => enabled,
      getDataDragonVersion: () => undefined,
      captureBackend,
    })
    try {
      await integration.update(normalSession)
      enabled = false
      const disabling = integration.update(normalSession)
      enabled = true
      await Promise.all([disabling, integration.update(normalSession)])
      expect(captureBackend.start).toHaveBeenCalledTimes(2)
    } finally {
      await integration.stop()
    }
  })

  it("waits for a durable game id before capturing or running postgame analysis", async () => {
    const { database } = databaseStub()
    const captureBackend = unavailableCaptureBackend()
    const onPathingReviewUpdated = vi.fn()
    const integration = new RecallMinimapIntegration({
      gameClient: { request: vi.fn() },
      database,
      puuid: "owner",
      getEnabled: () => true,
      getDataDragonVersion: () => undefined,
      captureBackend,
      onPathingReviewUpdated,
    })
    await integration.update({ ...normalSession, gameId: 0 })
    await integration.completeMatch()
    expect(captureBackend.start).not.toHaveBeenCalled()
    expect(onPathingReviewUpdated).not.toHaveBeenCalled()
  })

  it("admits a CLASSIC Practice session for capture and debug tuning", async () => {
    const { database } = databaseStub()
    const captureBackend = unavailableCaptureBackend()
    const integration = new RecallMinimapIntegration({
      gameClient: { request: vi.fn() },
      database,
      puuid: "owner",
      getEnabled: () => true,
      getDataDragonVersion: () => undefined,
      captureBackend,
    })
    const state = integration as unknown as {
      lastGameId?: number
      lastRosterSignature: string
    }
    state.lastGameId = 98
    state.lastRosterSignature = "stale-normal-game-roster"

    expect(isPracticeToolSession(practiceSession)).toBe(true)
    await integration.update(practiceSession)
    await integration.stop()

    expect(integration.getHealth().state).toBe("idle")
    expect(state.lastGameId).toBeUndefined()
    expect(captureBackend.start).toHaveBeenCalledOnce()
  })

  it("retries calibration hints after a transient read failure", async () => {
    const { database } = databaseStub()
    const getCalibrationHints = vi.fn()
      .mockRejectedValueOnce(new Error("game_cfg_temporarily_locked"))
      .mockResolvedValueOnce({ minimapScale: 1.25 })
    const integration = new RecallMinimapIntegration({
      gameClient: { request: vi.fn() },
      database,
      puuid: "owner",
      getEnabled: () => true,
      getDataDragonVersion: () => undefined,
      getCalibrationHints,
    })
    const classifiedNonCaptureSession = {
      ...normalSession,
      mapId: 12,
      gameType: "MATCHED_GAME",
    }

    await integration.update(classifiedNonCaptureSession)
    await integration.update(classifiedNonCaptureSession)
    await integration.update(classifiedNonCaptureSession)

    expect(getCalibrationHints).toHaveBeenCalledTimes(2)
  })

  it("refreshes HUD settings during a match and survives transient game.cfg locks", async () => {
    const { database } = databaseStub()
    const getCalibrationHints = vi.fn()
      .mockResolvedValueOnce({ placement: "right", minimapScale: 1.25 })
      .mockRejectedValueOnce(new Error("game_cfg_temporarily_locked"))
      .mockResolvedValueOnce({ placement: "left", minimapScale: 1.5 })
    const integration = new RecallMinimapIntegration({
      gameClient: { request: vi.fn() },
      database,
      puuid: "owner",
      getEnabled: () => true,
      getDataDragonVersion: () => undefined,
      getCalibrationHints,
      captureBackend: runningCaptureBackend(),
    })
    const { coordinator } = integration as unknown as {
      coordinator: { calibrationHints: { placement: string; minimapScale: number } }
    }
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000)
    try {
      await integration.update(normalSession)
      await integration.update(normalSession)
      expect(getCalibrationHints).toHaveBeenCalledOnce()
      now.mockReturnValue(31_000)
      await integration.update(normalSession)
      expect(coordinator.calibrationHints).toEqual({ placement: "right", minimapScale: 1.25 })
      now.mockReturnValue(61_000)
      await integration.update(normalSession)
      expect(coordinator.calibrationHints).toEqual({ placement: "left", minimapScale: 1.5 })
      expect(getCalibrationHints).toHaveBeenCalledTimes(3)
    } finally {
      now.mockRestore()
      await integration.stop()
    }
  })

  it("defers CLASSIC capture until game type or a definitive queue is known", async () => {
    const { database } = databaseStub()
    const captureBackend = unavailableCaptureBackend()
    const integration = new RecallMinimapIntegration({
      gameClient: { request: vi.fn() },
      database,
      puuid: "owner",
      getEnabled: () => true,
      getDataDragonVersion: () => undefined,
      captureBackend,
    })
    const unclassified = {
      phase: "InProgress" as const,
      gameId: 101,
      mapId: 11,
      gameMode: "CLASSIC",
    }

    expect(hasAuthoritativeCaptureClassification(unclassified)).toBe(false)
    await integration.update(unclassified)
    expect(captureBackend.start).not.toHaveBeenCalled()

    const classifiedByQueue = { ...unclassified, queueId: 420 }
    expect(hasAuthoritativeCaptureClassification(classifiedByQueue)).toBe(true)
    await integration.update(classifiedByQueue)
    expect(captureBackend.start).toHaveBeenCalledTimes(1)
  })

  it("allows an explicit settings off/on cycle to retry the same failed game", async () => {
    const { database } = databaseStub()
    const captureBackend = unavailableCaptureBackend()
    let enabled = true
    const integration = new RecallMinimapIntegration({
      gameClient: { request: vi.fn() },
      database,
      puuid: "owner",
      getEnabled: () => enabled,
      getDataDragonVersion: () => undefined,
      captureBackend,
    })

    await integration.update(normalSession)
    for (let index = 0; index < 10; index += 1) {
      await integration.update(normalSession)
    }
    expect(captureBackend.start).toHaveBeenCalledTimes(1)

    enabled = false
    await integration.update(normalSession)
    enabled = true
    await integration.update(normalSession)

    expect(captureBackend.start).toHaveBeenCalledTimes(2)
  })

  it("reads the final game id after pending updates settle", async () => {
    const { database, sql } = databaseStub()
    const onPathingReviewUpdated = vi.fn()
    const integration = new RecallMinimapIntegration({
      gameClient: { request: vi.fn() },
      database,
      puuid: "owner",
      getEnabled: () => true,
      getDataDragonVersion: () => undefined,
      onPathingReviewUpdated,
      captureBackend: unavailableCaptureBackend(),
    })

    const pendingUpdate = integration.update(normalSession)
    const pendingCompletion = integration.completeMatch()
    await pendingUpdate
    await pendingCompletion

    expect(sql.some((statement) =>
      /INSERT INTO pathing_analysis_runs/i.test(statement),
    )).toBe(true)
    expect(onPathingReviewUpdated).toHaveBeenCalledWith(normalSession.gameId)
  })

  it("stops the old capture before an InProgress game id change", async () => {
    const { database } = databaseStub()
    const captureBackend = runningCaptureBackend()
    const integration = new RecallMinimapIntegration({
      gameClient: {
        request: vi.fn().mockRejectedValue(new Error("no_live_test_data")),
      },
      database,
      puuid: "owner",
      getEnabled: () => true,
      getDataDragonVersion: () => undefined,
      captureBackend,
    })

    await integration.update(normalSession)
    await integration.update({ ...normalSession, gameId: 102 })

    expect(captureBackend.stop).toHaveBeenCalledTimes(1)
    expect(captureBackend.start).toHaveBeenCalledTimes(2)
    expect(captureBackend.stop.mock.invocationCallOrder[0]).toBeLessThan(
      captureBackend.start.mock.invocationCallOrder[1],
    )
    await integration.stop()
  })

  it("also recognizes Practice metadata from the in-game snapshot", () => {
    expect(isPracticeToolSession({
      phase: "InProgress",
      gameId: 100,
      mapId: 11,
      gameMode: "CLASSIC",
      game: {
        gameMode: "CLASSIC",
        gameType: "Practice",
        allies: [],
        enemies: [],
      },
    })).toBe(true)
    expect(hasAuthoritativeCaptureClassification({
      phase: "InProgress",
      gameId: 100,
      mapId: 11,
      gameMode: "CLASSIC",
      game: {
        gameMode: "CLASSIC",
        gameType: "MATCHED_GAME",
        allies: [],
        enemies: [],
      },
    })).toBe(true)
  })
})
