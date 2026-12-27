import type {
  CampKey,
  ChampionTemplateDescriptor,
} from "../../../src/shared/minimap/contracts.js"
import type { MinimapCalibrationHints } from "./calibration.js"
import {
  MinimapTelemetryRepository,
  type DatabaseLike,
  type PathingReviewData,
} from "../database/minimap-telemetry-repo.js"
import { PostGamePathingAnalysisService } from "../pathing/postgame-pathing-analysis-service.js"
import type { GameClientRequest } from "../jungle/live-jungle-evidence.js"
import {
  DataDragonTemplateProvider,
  validatedChampionTemplateRoster,
} from "./data-dragon-template-provider.js"
import { ElectronDesktopCaptureBackend } from "./electron-desktop-capture-backend.js"
import type { MinimapCaptureBackend } from "./capture-backend.js"
import { MinimapDebugSampler } from "./minimap-debug-sampler.js"
import {
  MinimapTelemetryCoordinator,
  type MinimapDebugFrameEvent,
  type MinimapTelemetryContext,
} from "./minimap-telemetry-coordinator.js"

interface RecallLiveGamePlayerLike {
  championName: string
  riotId?: string
  isDead: boolean
  isLocal: boolean
}

const CALIBRATION_HINT_REFRESH_MS = 30_000

interface RecallLiveGameLike {
  mapNumber?: number
  gameMode?: string
  gameType?: string
  activePlayer?: { riotId?: string }
  allies: RecallLiveGamePlayerLike[]
  enemies: RecallLiveGamePlayerLike[]
}

export interface RecallLiveSessionLike {
  phase: "Idle" | "ChampSelect" | "InProgress"
  gameId?: number
  mapId?: number
  queueId?: number
  gameMode?: string
  gameType?: string
  game?: RecallLiveGameLike
}

export interface RecallMinimapIntegrationOptions {
  gameClient: GameClientRequest
  database: DatabaseLike
  puuid: string
  getEnabled(): boolean
  getDataDragonVersion(): string | undefined
  onDataDragonVersionResolved?(version: string): void
  onPathingReviewUpdated?(gameId: number): void
  getDebugEnabled?(): boolean
  getDebugOverlayEnabled?(): boolean
  onDebugFrame?(event: MinimapDebugFrameEvent): void
  getCalibrationHints?(): Promise<MinimapCalibrationHints>
  debugDirectory?: string
  getRoutePlan?(session: RecallLiveSessionLike): CampKey[] | undefined
  templateProvider?: Pick<DataDragonTemplateProvider, "load">
  captureBackend?: MinimapCaptureBackend
  templateRetryIntervalMs?: number
}

function normalizedIdentity(value?: string) {
  return value?.trim().toLocaleLowerCase()
}

function participantKey(
  team: "ally" | "enemy",
  player: RecallLiveGamePlayerLike,
  index: number,
) {
  return normalizedIdentity(player.riotId)
    ? `${team}:riot:${normalizedIdentity(player.riotId)}`
    : `${team}:slot:${index}:${player.championName.toLocaleLowerCase()}`
}

function rosterFor(session: RecallLiveSessionLike): ChampionTemplateDescriptor[] {
  const game = session.game
  if (!game) return []
  // While the local player is unresolved GameClient keeps the entire roster
  // in allies. Wait for team assignment before generating identity templates.
  if (!game.enemies.length && !game.allies.some((player) => player.isLocal)) return []
  return [
    ...game.allies.map((player, index) => ({
      participantKey: participantKey("ally", player, index),
      championName: player.championName,
      team: "ally" as const,
      isLocal: player.isLocal,
    })),
    ...game.enemies.map((player, index) => ({
      participantKey: participantKey("enemy", player, index),
      championName: player.championName,
      team: "enemy" as const,
      isLocal: false,
    })),
  ]
}

export function isPracticeToolSession(session: RecallLiveSessionLike) {
  return [
    session.gameType,
    session.game?.gameType,
    session.gameMode,
    session.game?.gameMode,
  ].some((value) => /PRACTICE/i.test(value ?? ""))
}

export function hasAuthoritativeCaptureClassification(
  session: RecallLiveSessionLike,
) {
  if (isPracticeToolSession(session)) return true
  if (session.gameType?.trim() || session.game?.gameType?.trim()) return true
  return session.queueId !== undefined &&
    Number.isSafeInteger(session.queueId) &&
    session.queueId > 0
}

/**
 * Thin adapter around Recall's existing LiveSession/GameClient lifecycle.
 * It captures only rendered minimap observations while a match is active and
 * executes hidden-path reconstruction only through completeMatch().
 */
export class RecallMinimapIntegration {
  private readonly repository: MinimapTelemetryRepository
  private readonly coordinator: MinimapTelemetryCoordinator
  private readonly templates: Pick<DataDragonTemplateProvider, "load">
  private readonly postGame: PostGamePathingAnalysisService
  private lastRosterSignature = ""
  private activeTemplateRosterSignature = ""
  private lastTemplateAttemptSignature = ""
  private lastGameId?: number
  private activeCaptureGameId?: number
  private lastCalibrationHintsGameId?: number
  private nextCalibrationHintRefreshAt = 0
  private nextTemplateRetryAt = 0
  private captureRevision = 0
  private operation = Promise.resolve()

  constructor(private readonly options: RecallMinimapIntegrationOptions) {
    this.repository = new MinimapTelemetryRepository(options.database)
    this.repository.reconcileOrphanedCaptureSessions()
    const debugSampler = options.debugDirectory
      ? new MinimapDebugSampler(options.debugDirectory)
      : undefined
    this.coordinator = new MinimapTelemetryCoordinator(
      options.captureBackend ?? new ElectronDesktopCaptureBackend(),
      options.gameClient,
      this.repository,
      undefined,
      {},
      debugSampler,
      options.onDebugFrame,
    )
    this.templates = options.templateProvider ?? new DataDragonTemplateProvider()
    this.postGame = new PostGamePathingAnalysisService(this.repository)
  }

  update(session: RecallLiveSessionLike) {
    // Observe toggles when requested. A later "on" must not erase a pending
    // "off", even if the previous HUD or template read is still in flight.
    if (!this.options.getEnabled()) return this.stop()
    const revision = this.captureRevision
    this.operation = this.operation
      .catch(() => undefined)
      .then(() => {
        if (revision !== this.captureRevision) return
        if (!this.options.getEnabled()) return this.abortCapture()
        return this.applySession(session, revision)
      })
    return this.operation
  }

  completeMatch() {
    this.operation = this.operation
      .catch(() => undefined)
      .then(async () => {
        const gameId = this.lastGameId
        await this.coordinator.stop("complete")
        this.activeCaptureGameId = undefined
        this.lastCalibrationHintsGameId = undefined
        this.lastGameId = undefined
        if (gameId === undefined) return
        this.postGame.run({
          gameId,
          puuid: this.options.puuid,
          policy: { gameId, livePhase: "PostGame", matchCompleted: true },
        })
        this.options.onPathingReviewUpdated?.(gameId)
      })
    return this.operation
  }

  stop() {
    this.captureRevision++
    // Signal cancellation immediately, including while a window is being
    // acquired. Future updates still wait for both operations to settle.
    this.operation = Promise.all([
      this.operation.catch(() => undefined),
      this.abortCapture(),
    ]).then(() => undefined)
    return this.operation
  }

  private async abortCapture() {
    await this.coordinator.stop("aborted")
    this.lastGameId = undefined
    this.activeCaptureGameId = undefined
    this.lastCalibrationHintsGameId = undefined
    this.nextTemplateRetryAt = 0
  }

  getHealth() {
    return this.coordinator.getHealth()
  }

  getReview(gameId: number): PathingReviewData {
    return this.postGame.review(gameId, this.options.puuid)
  }

  private async applySession(session: RecallLiveSessionLike, revision: number) {
    const roster = rosterFor(session)
    const gameMode = session.gameMode ?? session.game?.gameMode
    const gameType = session.gameType ?? session.game?.gameType
    const isPracticeTool = isPracticeToolSession(session)
    const captureClassificationReady =
      hasAuthoritativeCaptureClassification(session)
    const mapNumber = session.game?.mapNumber ?? session.mapId
    const validGameId = session.gameId !== undefined &&
      Number.isSafeInteger(session.gameId) && session.gameId > 0
    const nextCaptureGameId = session.phase === "InProgress" &&
        validGameId && mapNumber === 11 &&
        captureClassificationReady
      ? session.gameId
      : undefined

    if (this.activeCaptureGameId !== undefined &&
        this.activeCaptureGameId !== nextCaptureGameId) {
      await this.coordinator.stop("complete")
      this.activeCaptureGameId = undefined
    }
    if (session.phase === "InProgress" && validGameId &&
        captureClassificationReady &&
        (this.lastCalibrationHintsGameId !== session.gameId ||
          Date.now() >= this.nextCalibrationHintRefreshAt)) {
      // League can persist a new HUD scale or placement during a match.
      // Refresh on the same cadence as full-frame capture, not every live poll.
      this.nextCalibrationHintRefreshAt = Date.now() + CALIBRATION_HINT_REFRESH_MS
      try {
        const hints = await this.options.getCalibrationHints?.() ?? {}
        if (revision !== this.captureRevision) return
        this.coordinator.setCalibrationHints(hints)
        this.lastCalibrationHintsGameId = session.gameId
      } catch {
        if (revision !== this.captureRevision) return
        // A transient lock must not discard verified hints for this game.
        if (this.lastCalibrationHintsGameId !== session.gameId) {
          this.coordinator.setCalibrationHints({})
        }
      }
    }
    if (revision !== this.captureRevision || !this.options.getEnabled()) return
    const rosterSignature = JSON.stringify({
      gameId: session.gameId ?? null,
      roster: roster.map((entry) => [
        entry.participantKey,
        entry.championName,
        entry.team,
        entry.isLocal,
      ]),
    })
    const localParticipantKey = roster.find((entry) => entry.isLocal)?.participantKey
    if (rosterSignature !== this.activeTemplateRosterSignature) {
      // Templates carry participant keys as well as champion pixels. Never let a
      // previous match's identities remain active while the next roster is
      // incomplete or Data Dragon is being retried.
      this.activeTemplateRosterSignature = rosterSignature
      this.lastRosterSignature = ""
      this.coordinator.setTemplates([], {
        rosterCount: roster.length,
        localParticipantKey,
        errorCode: roster.length === 0 && session.phase === "InProgress"
          ? "live_roster_unavailable"
          : undefined,
      })
    }
    if (rosterSignature !== this.lastTemplateAttemptSignature) {
      this.lastTemplateAttemptSignature = rosterSignature
      this.nextTemplateRetryAt = 0
    }
    if (roster.length > 0 && rosterSignature !== this.lastRosterSignature &&
        Date.now() >= this.nextTemplateRetryAt) {
      try {
        const templates = validatedChampionTemplateRoster(
          roster,
          await this.templates.load(roster),
        )
        if (revision !== this.captureRevision) return
        const complete = templates.length === roster.length
        this.coordinator.setTemplates(templates, {
          rosterCount: roster.length,
          localParticipantKey,
          errorCode: complete ? undefined : "ddragon_templates_incomplete",
        })
        if (complete) {
          this.lastRosterSignature = rosterSignature
          this.nextTemplateRetryAt = 0
        } else {
          this.nextTemplateRetryAt = Date.now() +
            (this.options.templateRetryIntervalMs ?? 5_000)
        }
      } catch (error) {
        if (revision !== this.captureRevision) return
        this.coordinator.setTemplateStatus({
          rosterCount: roster.length,
          localParticipantKey,
          errorCode: error instanceof Error ? error.message : "ddragon_templates_failed",
        })
        this.nextTemplateRetryAt = Date.now() +
          (this.options.templateRetryIntervalMs ?? 5_000)
      }
    }
    if (revision !== this.captureRevision || !this.options.getEnabled()) return
    if (session.phase === "InProgress") {
      this.lastGameId = nextCaptureGameId
    }
    const local = roster.find((entry) => entry.isLocal)
    const gamePlayers = session.game
      ? [...session.game.allies, ...session.game.enemies]
      : []
    const deadParticipantKeys = gamePlayers.flatMap((player, index) => {
      if (!player.isDead) return []
      const team = index < (session.game?.allies.length ?? 0) ? "ally" : "enemy"
      const teamIndex = team === "ally"
        ? index
        : index - (session.game?.allies.length ?? 0)
      return [participantKey(team, player, teamIndex)]
    })
    const context: MinimapTelemetryContext = {
      phase: session.phase,
      gameId: session.gameId,
      mapNumber,
      gameMode,
      gameType,
      captureClassificationReady,
      isPracticeTool,
      debugEnabled: captureClassificationReady &&
        this.options.getDebugEnabled?.() === true,
      debugOverlayEnabled: captureClassificationReady &&
        this.options.getDebugOverlayEnabled?.() === true,
      puuid: this.options.puuid,
      localRiotId: session.game?.activePlayer?.riotId,
      localParticipantKey: local?.participantKey,
      deadParticipantKeys,
      routePlan: this.options.getRoutePlan?.(session),
    }
    await this.coordinator.updateContext(context)
    if (revision === this.captureRevision) this.activeCaptureGameId = nextCaptureGameId
  }
}

export function createRecallMinimapIntegration(options: RecallMinimapIntegrationOptions) {
  return new RecallMinimapIntegration(options)
}
