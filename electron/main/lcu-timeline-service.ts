import type { Database } from "better-sqlite3"
import type {
  LiveCaptureParticipant,
  LiveGameCaptureRepository,
} from "./database/live-game-capture-repo.js"
import { LcuRequestError, type LcuClient } from "./lcu-client.js"
import {
  completeMappedTimeline,
  mapTimeline,
  TIMELINE_MAPPER_VERSION,
  type CompactTimeline,
} from "./riot/timeline-mapper.js"
import {
  MatchSourceRepository,
  type RawPayloadIdentity,
} from "./database/match-source-repo.js"
import {
  TimelineRepository,
  type TimelineState,
} from "./database/timeline-repo.js"
import { deriveParticipantLifeIntervals } from "./matches/participant-life-intervals.js"

type TimelineFrames = Parameters<typeof mapTimeline>[0]

interface LcuTimelineDto {
  metadata?: { matchId?: string }
  frames?: TimelineFrames
  info?: { frames?: TimelineFrames }
}

type LcuTimelineResponse = LcuTimelineDto | TimelineFrames

type TimelineStatus = "pending" | "loading" | "unavailable" | "error"

export const LCU_TIMELINE_MAX_ATTEMPTS = 3
export const LCU_TIMELINE_RETRY_DELAY_MS = 200
export const LCU_TIMELINE_404_GRACE_MS = 15 * 60 * 1000
export const LCU_TIMELINE_REQUEST_TIMEOUT_MS = 15_000
export const LCU_TIMELINE_LOADING_STALE_MS = 60_000

class IncompleteLcuTimelineError extends Error {
  constructor() {
    super("League Client timeline data is incomplete")
    this.name = "IncompleteLcuTimelineError"
  }
}

class LcuTimelineTimeoutError extends Error {
  constructor() {
    super("League Client timeline request timed out")
    this.name = "LcuTimelineTimeoutError"
  }
}

function retryableTimelineError(error: unknown): boolean {
  if (!(error instanceof LcuRequestError)) return true
  // The local match-history endpoint commonly returns 404 for a short window
  // while the client is still committing a just-finished game. Treat that as
  // transient here; the bounded attempt loop prevents an individual request
  // from spinning forever.
  return error.status === 404 || error.status === 408 || error.status === 409 || error.status === 425 ||
    error.status === 429 || error.status >= 500
}

/**
 * Reads recent timelines from the authenticated local League Client.
 *
 * The developer API is deliberately not a fallback here. It is reserved for
 * the explicit Settings history import, while normal review and post-game
 * enrichment remain local and keyless.
 */
export class LcuTimelineService {
  private readonly requests = new Map<string, Promise<TimelineState>>()
  private readonly drainingAccounts = new Set<string>()
  private readonly drainingTasks = new Map<string, Promise<void>>()
  private readonly reviewedAccounts = new Set<string>()
  private readonly reviewedGames = new Map<string, Set<number>>()

  constructor(
    private readonly db: Database,
    private readonly client: () => Pick<LcuClient, "request"> | undefined,
    private readonly onUpdated: (gameId: number) => void,
    private readonly onReady?: (
      gameId: number,
      puuid: string,
      summary: CompactTimeline,
    ) => void | Promise<void>,
    private readonly liveCaptures?: LiveGameCaptureRepository,
    private readonly now: () => number = Date.now,
    private readonly requestTimeoutMs = LCU_TIMELINE_REQUEST_TIMEOUT_MS,
  ) {}

  get(gameId: number, puuid: string): TimelineState {
    const timelines = new TimelineRepository(this.db)
    const candidates = timelines.remappingCandidates(gameId, puuid)
    if (candidates.length) {
      const sources = new MatchSourceRepository(this.db)
      const remapped = this.remapRetained(gameId, puuid, sources, candidates)
      if (remapped) {
        sources.persistTimelineSource({
          gameId,
          puuid,
          source: remapped.sourcePayload.source,
          sourceMatchId: remapped.sourcePayload.sourceMatchId,
          mapperVersion: TIMELINE_MAPPER_VERSION,
          timeline: remapped.summary,
          sourcePayload: remapped.sourcePayload,
          capturedAt: remapped.fetchedAt,
        })
        void Promise.resolve(this.onReady?.(gameId, puuid, remapped.summary)).catch((error) => {
          console.warn(`Timeline labels could not be reevaluated: ${(error as Error).message}`)
        })
      }
    }
    const state = timelines.state(gameId, puuid)
    if (state.status === "ready" && !this.reviewedAccounts.has(puuid)) {
      const repaired = this.repairStoredTimeline(timelines, gameId, puuid)
      if (repaired) state.summary = repaired
    }
    if (state.status === "loading" && !this.requests.has(`${gameId}:${puuid}`)) {
      state.status = "error"
      state.error = "Timeline loading was interrupted. Try loading it again."
    }
    return this.withParticipantLifeIntervals(gameId, puuid, state)
  }

  private repairStoredTimeline(
    timelines: TimelineRepository,
    gameId: number,
    puuid: string,
    legacyCapture?: ReturnType<TimelineRepository["legacyCaptureSources"]>[number],
  ) {
    const checked = this.reviewedGames.get(puuid) ?? new Set<number>()
    if (checked.has(gameId)) return
    let repaired: CompactTimeline | undefined
    if (this.liveCaptures) {
      const capture = legacyCapture ?? timelines.legacyCaptureSources(puuid, gameId)[0]
      if (capture && (capture.unresolved || this.liveCaptures.hasClockConflict(gameId, puuid))) {
        const remapped = this.remapRetained(gameId, puuid, new MatchSourceRepository(this.db), [capture])
        if (remapped) {
          repaired = remapped.summary
          timelines.persistReady({
            gameId, puuid, source: capture.source, sourceMatchId: capture.sourceMatchId,
            mapperVersion: TIMELINE_MAPPER_VERSION, timeline: repaired,
            sourcePayloadSha256: capture.sha256, capturedAt: capture.capturedAt, fetchedAt: capture.fetchedAt,
          })
        }
      }
    }
    repaired ??= timelines.repairRoster(gameId, puuid)
    checked.add(gameId)
    this.reviewedGames.set(puuid, checked)
    if (repaired) {
      void Promise.resolve(this.onReady?.(gameId, puuid, repaired)).catch((error) => {
        console.warn(`Timeline labels could not be reevaluated: ${(error as Error).message}`)
      })
    }
    return repaired
  }

  /** Adds durable live life-state to whichever authoritative timeline wins. */
  private withParticipantLifeIntervals(
    gameId: number,
    puuid: string,
    state: TimelineState,
  ): TimelineState {
    if (!this.liveCaptures) return state
    const { snapshots, excluded } = this.liveCaptures.captureSnapshots(gameId, puuid)
    if (!snapshots.length && !excluded) return state
    const participants = this.db.prepare(
      `SELECT participant_id AS participantId, team_id AS teamId,
              is_player AS isPlayer, summoner_name AS summonerName
       FROM match_participants WHERE game_id = ? AND puuid = ?`,
    ).all(gameId, puuid) as LiveCaptureParticipant[]
    const participantLifeIntervals = deriveParticipantLifeIntervals(
      snapshots,
      participants,
      state.summary?.events,
    )
    if (!state.summary) return participantLifeIntervals.length
      ? { ...state, recordedLifeIntervals: participantLifeIntervals }
      : state
    // A dead interval inferred from an ambiguous name or a different match
    // must not survive just because the corrected recording has no deaths.
    if (!participantLifeIntervals.length && !state.summary.participantLifeIntervals?.length &&
        (!excluded || state.summary.evidenceCoverage?.liveCaptureChecked)) return state
    return {
      ...state,
      summary: {
        ...state.summary,
        participantLifeIntervals: participantLifeIntervals.length ? participantLifeIntervals : undefined,
        // Without a retained source, never display old supplemental items or
        // levels after finding evidence that the live clock crossed games.
        events: excluded && !state.summary.evidenceCoverage?.liveCaptureChecked
          ? state.summary.events.filter((event) => !event.eventId.startsWith("live-"))
          : state.summary.events,
      },
    }
  }

  request(gameId: number, puuid: string, manualRetry = false) {
    const key = `${gameId}:${puuid}`
    const active = this.requests.get(key)
    if (active) return active
    const task = Promise.resolve()
      .then(() => this.requestOnce(gameId, puuid, manualRetry))
      .finally(() => this.requests.delete(key))
    this.requests.set(key, task)
    return task
  }

  private async requestOnce(gameId: number, puuid: string, manualRetry: boolean) {
    const current = this.get(gameId, puuid)
    if (current.status === "ready") return current
    if (current.status === "unavailable" && !manualRetry) return current

    const match = this.db.prepare(
      `SELECT riot_match_id AS riotMatchId, played_at AS playedAt,
              duration_secs AS durationSecs, queue_id AS queueId, game_mode AS gameMode FROM matches
       WHERE game_id = ? AND puuid = ?`,
    ).get(gameId, puuid) as {
      riotMatchId?: string
      playedAt: number
      durationSecs: number
      queueId: number
      gameMode: string
    } | undefined
    if (!match) throw new Error("Match not found")

    const client = this.client()
    if (!client) {
      this.write(gameId, puuid, "pending")
      this.onUpdated(gameId)
      return this.get(gameId, puuid)
    }

    this.write(gameId, puuid, "loading")
    this.onUpdated(gameId)

    let rawPayload: RawPayloadIdentity | undefined
    let sourceRepository: MatchSourceRepository | undefined
    try {
      const dto = await this.fetchTimelineWithRetry(client, gameId)
      const fetchedAt = Date.now()
      sourceRepository = new MatchSourceRepository(this.db)
      rawPayload = sourceRepository.persistRawPayload({
        ownerPuuid: puuid,
        source: "league_client",
        sourceMatchId: String(gameId),
        gameId,
        kind: "timeline",
        body: dto,
        mapperVersion: TIMELINE_MAPPER_VERSION,
        fetchedAt,
      })
      const frames = Array.isArray(dto) ? dto : dto.frames ?? dto.info?.frames
      const participants = this.db.prepare(
        `SELECT participant_id AS participantId, team_id AS teamId,
                is_player AS isPlayer, summoner_name AS summonerName
         FROM match_participants WHERE game_id = ? AND puuid = ?`,
      ).all(gameId, puuid) as {
        participantId: number
        teamId: number
        isPlayer: number
        summonerName?: string
      }[]
      const owner = participants.find((participant) => participant.isPlayer === 1)
      if (!owner || !frames?.length) {
        throw new IncompleteLcuTimelineError()
      }

      let summary = mapTimeline(
        frames,
        owner.participantId,
        new Map(participants.map((participant) => [
          participant.participantId,
          participant.teamId,
        ])),
        match,
      )
      summary = this.liveCaptures?.enrichTimeline(
        gameId,
        puuid,
        summary,
        participants,
      ) ?? summary
      sourceRepository.persistTimelineSource({
        gameId,
        puuid,
        source: "league_client",
        sourceMatchId: String(gameId),
        mapperVersion: TIMELINE_MAPPER_VERSION,
        timeline: summary,
        sourcePayload: rawPayload,
        capturedAt: fetchedAt,
      })
      try {
        await this.onReady?.(gameId, puuid, summary)
      } catch (error) {
        console.warn(`Timeline labels could not be evaluated: ${(error as Error).message}`)
      }
    } catch (error) {
      const errorMessage = error instanceof Error
        ? error.message.slice(0, 500) : "timeline_unmappable"
      const missingRecentlyFinishedTimeline = error instanceof LcuRequestError &&
        error.status === 404 &&
        this.now() - (match.playedAt + match.durationSecs * 1000) <=
          LCU_TIMELINE_404_GRACE_MS
      const status = error instanceof IncompleteLcuTimelineError ? "unavailable" :
        missingRecentlyFinishedTimeline ? "error" :
        error instanceof LcuRequestError && error.status === 404 ? "unavailable" : "error"
      // Leave archived input pending on contention. The get() below can
      // immediately remap it without consuming another client request.
      const busy = /^(SQLITE_BUSY|SQLITE_LOCKED)/.test(String((error as { code?: string })?.code))
      this.db.transaction(() => {
        if (rawPayload && sourceRepository && !busy) {
          sourceRepository.setMappingResult(rawPayload, "unmappable", Date.now(), {
            gameId,
            error: errorMessage,
          })
        }
        this.write(gameId, puuid, status, errorMessage)
      }).immediate()
    }

    this.onUpdated(gameId)
    return this.get(gameId, puuid)
  }

  /** Captures the complete local timeline window before games age out. */
  queueRecentMatches(puuid: string, limit = 20): Promise<void> | undefined {
    const active = this.drainingTasks.get(puuid)
    if (active) return active
    if (!this.client() || this.drainingAccounts.has(puuid)) return
    this.drainingAccounts.add(puuid)

    const task = Promise.resolve().then(async () => {
      try {
        // Mapper upgrades are local work when Recall retained the raw payload;
        // rebuild every such artifact before spending the client's short
        // history window on network requests for the newest uncached games.
        const timelines = new TimelineRepository(this.db)
        if (!this.reviewedAccounts.has(puuid)) {
          if (this.liveCaptures) {
            for (const capture of timelines.legacyCaptureSources(puuid)) {
              if (!this.client()) return
              this.repairStoredTimeline(timelines, capture.gameId, puuid, capture)
              await new Promise<void>((resolve) => setImmediate(resolve))
            }
          }
          const candidates = timelines.legacyRosterCandidates(puuid)
          for (const [index, gameId] of candidates.entries()) {
            if (index && index % 20 === 0) await new Promise<void>((resolve) => setImmediate(resolve))
            this.repairStoredTimeline(timelines, gameId, puuid)
          }
          this.reviewedAccounts.add(puuid)
          this.reviewedGames.delete(puuid)
        }
        for (const gameId of timelines.staleLocalReadyGames(puuid)) this.get(gameId, puuid)
        const gameIds = timelines.captureCandidates(
          puuid,
          this.now() - LCU_TIMELINE_LOADING_STALE_MS,
          limit,
        )
        for (const gameId of gameIds) {
          if (!this.client()) break
          await this.request(gameId, puuid)
        }
      } finally {
        this.drainingAccounts.delete(puuid)
        this.drainingTasks.delete(puuid)
      }
    })
    this.drainingTasks.set(puuid, task)
    return task
  }

  /** Rebuild from retained payloads even after a match leaves the client's history. */
  private remapRetained(
    gameId: number,
    puuid: string,
    sources: MatchSourceRepository,
    candidates: ReturnType<TimelineRepository["remappingCandidates"]>,
  ) {
    const participants = this.db.prepare(
      `SELECT participant_id AS participantId, team_id AS teamId,
              is_player AS isPlayer, summoner_name AS summonerName
       FROM match_participants WHERE game_id = ? AND puuid = ?`,
    ).all(gameId, puuid) as LiveCaptureParticipant[]
    const owner = participants.find((participant) => participant.isPlayer === 1)
    if (!owner) return undefined
    const teams = new Map(participants.map((entry) => [entry.participantId, entry.teamId]))
    for (const candidate of candidates) {
      const { source, sourceMatchId, sha256, fetchedAt, durationSecs } = candidate
      const sourcePayload: RawPayloadIdentity = {
        ownerPuuid: puuid, source, sourceMatchId, kind: "timeline", sha256,
      }
      try {
        const dto = sources.read(sourcePayload) as LcuTimelineResponse
        if (source === "match_v5" && !Array.isArray(dto) &&
            dto.metadata?.matchId && dto.metadata.matchId !== sourceMatchId) continue
        const frames = Array.isArray(dto) ? dto : dto.frames ?? dto.info?.frames
        if (!frames?.length) continue
        let summary = mapTimeline(frames, owner.participantId, teams, candidate)
        if (source === "match_v5") {
          if (!completeMappedTimeline(summary, [...teams.keys()], durationSecs, candidate)) continue
        } else {
          summary = this.liveCaptures?.enrichTimeline(
            gameId, puuid, summary, participants,
          ) ?? summary
        }
        return { summary, sourcePayload, fetchedAt }
      } catch {
        // A corrupt or unsupported payload must not mask another usable copy.
        continue
      }
    }
    return undefined
  }

  private async fetchTimelineWithRetry(
    client: Pick<LcuClient, "request">,
    gameId: number,
  ): Promise<LcuTimelineResponse> {
    const path = `/lol-match-history/v1/game-timelines/${gameId}`
    let lastError: unknown
    for (let attempt = 1; attempt <= LCU_TIMELINE_MAX_ATTEMPTS; attempt += 1) {
      try {
        return await this.requestWithTimeout(client, path)
      } catch (error) {
        lastError = error
        if (attempt === LCU_TIMELINE_MAX_ATTEMPTS || !retryableTimelineError(error)) throw error
        await new Promise<void>((resolve) => setTimeout(
          resolve,
          LCU_TIMELINE_RETRY_DELAY_MS * attempt,
        ))
      }
    }
    throw lastError
  }

  private requestWithTimeout(
    client: Pick<LcuClient, "request">,
    path: string,
  ): Promise<LcuTimelineResponse> {
    return new Promise((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        reject(new LcuTimelineTimeoutError())
      }, this.requestTimeoutMs)
      void client.request<LcuTimelineResponse>(path).then((value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      }, (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      })
    })
  }

  private write(
    gameId: number,
    puuid: string,
    status: TimelineStatus,
    error?: string,
  ) {
    new TimelineRepository(this.db).persistStatus({
      gameId,
      puuid,
      source: "league_client",
      sourceMatchId: String(gameId),
      mapperVersion: TIMELINE_MAPPER_VERSION,
      status,
      capturedAt: Date.now(),
      error,
    })
  }
}
