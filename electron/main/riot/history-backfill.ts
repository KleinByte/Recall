import type { MatchesRepository } from "../database/matches-repo.js"
import type { ParticipantsRepository } from "../database/participants-repo.js"
import type { ChampSelectRepository } from "../database/champ-select-repo.js"
import {
  MatchSourceRepository,
  type RawPayloadIdentity,
} from "../database/match-source-repo.js"
import {
  RiotBackfillRepository,
  type RiotBackfillState,
} from "../database/riot-backfill-repo.js"
import type { MatchGradingService } from "../matches/match-grading-service.js"
import type { QueueIndex } from "../matches/queues.js"
import { RiotApiClient, RiotApiError } from "./api-client.js"
import {
  mapRiotMatch,
  MATCH_V5_MAPPER_VERSION,
  type RiotMatchDto,
} from "./match-mapper.js"
import {
  completeMappedTimeline,
  mapTimeline,
  TIMELINE_MAPPER_VERSION,
  type CompactTimeline,
} from "./timeline-mapper.js"

const PAGE_SIZE = 100

/** A recipe upgrade needs full history. Preserve an interrupted full scan's
 * frozen end time and cursor, even if the client or process restarted. */
export function restartHistoryForCutover(previous?: RiotBackfillState): boolean {
  return !previous || previous.startTimeSeconds != null ||
    !["paused", "running", "error"].includes(previous.status)
}

interface MatchApi {
  get<T>(path: string, scope: string, signal?: AbortSignal): Promise<T>
}

type TimelineFrames = Parameters<typeof mapTimeline>[0]

interface RiotMatchTimelineDto {
  metadata?: { matchId?: string }
  frames?: TimelineFrames
  info?: { frames?: TimelineFrames }
}

interface BackfillOptions {
  api?: MatchApi
  matchPuuid?: string
  riotId?: {
    gameName: string
    tagLine: string
  }
  onAccountResolved?: (matchPuuid: string) => void
  onDataChanged?: () => void
  onProgress?: (state: RiotBackfillState) => void
  champSelect?: ChampSelectRepository
  recall?: MatchGradingService
  sourceRepository?: MatchSourceRepository
}

const gameIdFromMatchId = (matchId: string) => {
  const value = Number(matchId.match(/^[a-z0-9]+_(\d+)$/i)?.[1])
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function ownerHasTotalTimeSpentDead(
  participants: ReturnType<ParticipantsRepository["getMatchDetail"]>["participants"],
): boolean {
  const value = participants.find((participant) => participant.isPlayer === 1)
    ?.extendedMetrics?.totalTimeSpentDead
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

/**
 * Imports every Match-V5 page Riot makes available for one account.
 *
 * The cursor advances only after each match is durable. Replaying the current
 * match after a crash is safe because match and lobby writes are idempotent.
 */
export class RiotHistoryBackfill {
  private readonly api: MatchApi
  private readonly progress: RiotBackfillRepository
  private readonly cachedMatchPuuid: string
  private readonly riotId: BackfillOptions["riotId"]
  private readonly onAccountResolved: (matchPuuid: string) => void
  private readonly onDataChanged: () => void
  private readonly onProgress: (state: RiotBackfillState) => void
  private readonly champSelect?: ChampSelectRepository
  private readonly recall?: MatchGradingService
  private readonly sourceRepository?: MatchSourceRepository

  constructor(
    private readonly apiKey: string,
    private readonly regionalRoute: string,
    private readonly puuid: string,
    private readonly matches: MatchesRepository,
    private readonly participants: ParticipantsRepository,
    private readonly queues: QueueIndex,
    progress: RiotBackfillRepository,
    options: BackfillOptions = {},
  ) {
    this.api =
      options.api ?? new RiotApiClient(this.apiKey, this.regionalRoute)
    this.progress = progress
    this.cachedMatchPuuid = options.matchPuuid ?? puuid
    this.riotId = options.riotId
    this.onAccountResolved = options.onAccountResolved ?? (() => undefined)
    this.onDataChanged = options.onDataChanged ?? (() => undefined)
    this.onProgress = options.onProgress ?? (() => undefined)
    this.champSelect = options.champSelect
    this.recall = options.recall
    this.sourceRepository = options.sourceRepository
  }

  async run(restart: boolean, signal?: AbortSignal) {
    const existing = this.progress.get(this.puuid, this.regionalRoute)
    if (!restart && existing?.status === "complete" &&
        (existing.completedAt ?? 0) >= Date.now() - 6 * 60 * 60 * 1000) {
      this.onProgress(existing)
      return existing
    }
    // Only a completed scan opens a new rolling window. Paused/error jobs
    // resume the same frozen bounds and offset, including incremental scans.
    const incrementalFrom = !restart && existing?.status === "complete"
      ? Math.max(0, (existing.coverageThroughSeconds ?? existing.endTimeSeconds) - 86_400)
      : undefined
    let state = this.progress.start(
      this.puuid,
      this.regionalRoute,
      restart || incrementalFrom !== undefined,
      Date.now(),
      incrementalFrom,
    )
    try {
      this.onProgress(state)
      signal?.throwIfAborted()
      const matchPuuid = await this.resolveMatchPuuid(signal)
      const scanned = new Set<string>()

      while (!signal?.aborted) {
        const ids = await this.api.get<string[]>(
          `/lol/match/v5/matches/by-puuid/${encodeURIComponent(
            matchPuuid,
          )}/ids?start=${state.nextOffset}&count=${PAGE_SIZE}` +
            `&endTime=${state.endTimeSeconds}` +
            (typeof state.startTimeSeconds !== "number"
              ? ""
              : `&startTime=${state.startTimeSeconds}`),
          "match-ids",
          signal,
        )

        signal?.throwIfAborted()
        if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !gameIdFromMatchId(id))) {
          throw new Error("Riot returned an invalid match list. Retry the history import.")
        }
        if (ids.length >= PAGE_SIZE && ids.every((id) => scanned.has(id))) {
          throw new Error("Riot repeated a full history page. Resume the import later.")
        }
        if (ids.length === 0) {
          state = this.progress.complete(this.puuid, this.regionalRoute)
          this.onProgress(state)
          return state
        }

        for (const matchId of ids) {
          if (signal?.aborted) break

          let downloaded = 0
          let imported = 0
          let skipped = 0
          const knownGameId = gameIdFromMatchId(matchId)!
          const existingMatch = this.matches.getMatch(knownGameId, this.puuid)
          // A transferred account can have two regional IDs with the same
          // numeric suffix. Never attach another platform's lobby or timeline.
          if (scanned.has(matchId) ||
              (existingMatch?.riotMatchId && existingMatch.riotMatchId !== matchId)) {
            state = this.advanceOne(state, { downloaded, imported, skipped: 1 })
            continue
          }
          scanned.add(matchId)
          const storedParticipants = existingMatch
            ? this.participants.getMatchDetail(knownGameId, this.puuid).participants
            : []
          const hasCompleteLocalMatch = existingMatch?.riotMatchId === matchId &&
            (existingMatch.modeFamily === "other" || storedParticipants.length === 10) &&
            this.participants.hasCurrentLobby(knownGameId, this.puuid)
          const hasCurrentDetailArtifact = this.sourceRepository?.hasMappedPayload({
            ownerPuuid: this.puuid,
            source: "match_v5",
            sourceMatchId: matchId,
            kind: "match_detail",
            mapperVersion: MATCH_V5_MAPPER_VERSION,
          }) ?? false
          // A Riot match id alone is not proof that Match-V5 extended facts
          // were captured. Enrich an otherwise complete LCU lobby once when
          // its owner lacks time-dead evidence and no authoritative detail
          // artifact establishes that the field was genuinely absent.
          const needsExtendedDetail = hasCompleteLocalMatch &&
            !ownerHasTotalTimeSpentDead(storedParticipants) &&
            this.sourceRepository !== undefined && !hasCurrentDetailArtifact
          const storedOwner = storedParticipants.find((row) => row.isPlayer === 1)
          if (hasCompleteLocalMatch && storedOwner && !needsExtendedDetail) {
            if (this.matches.needsLabelEvaluation(knownGameId, this.puuid)) {
              this.matches.refreshPerformanceLabels(existingMatch, storedParticipants)
              this.onDataChanged()
            }
            const captured = await this.captureTimeline(matchId, knownGameId, storedParticipants, signal)
            // A cached detail/timeline can outlive a failed grade transaction.
            // A newly captured timeline already graded the merged evidence.
            if (!captured && this.recall && this.matches.hasPendingGrade(knownGameId, this.puuid)) {
              this.recall.gradeStoredMatch(knownGameId, this.puuid)
              this.onDataChanged()
            }
            state = this.advanceOne(state, {
              downloaded,
              imported,
              skipped,
            })
            continue
          }

          let dto: RiotMatchDto
          let raw: RawPayloadIdentity | undefined
          try {
            dto = await this.api.get<RiotMatchDto>(
              `/lol/match/v5/matches/${encodeURIComponent(matchId)}`,
              "match-detail",
              signal,
            )
            signal?.throwIfAborted()
            downloaded += 1
            raw = this.sourceRepository?.persistRawPayload({
              ownerPuuid: this.puuid,
              source: "match_v5",
              sourceMatchId: matchId,
              gameId: knownGameId,
              kind: "match_detail",
              body: dto,
              mapperVersion: MATCH_V5_MAPPER_VERSION,
              fetchedAt: Date.now(),
            })
          } catch (error) {
            signal?.throwIfAborted()
            // A deleted/remade record can remain in the ID list. It has no
            // useful detail to retry, so record it and continue.
            if (error instanceof RiotApiError && error.status === 404) {
              skipped += 1
              state = this.advanceOne(state, {
                downloaded,
                imported,
                skipped,
              })
              continue
            }
            throw error
          }

          const mapped = dto?.info?.gameId === knownGameId &&
            (!dto.metadata?.matchId || dto.metadata.matchId === matchId)
            ? mapRiotMatch(dto, this.puuid, this.queues.get(dto.info.queueId ?? 0), matchPuuid)
            : undefined
          // A truncated or conflicting scoreboard cannot replace local facts.
          // In particular, never move the owner to a different participant slot.
          if (!mapped || storedParticipants.some((row) => {
            const incoming = mapped.participants.find((other) => other.participantId === row.participantId)
            return !incoming || incoming.isPlayer !== row.isPlayer ||
              (row.championId > 0 && incoming.championId > 0 && incoming.championId !== row.championId)
          })) {
            if (raw) this.sourceRepository?.setMappingResult(raw, "unmappable", Date.now(), {
              error: "match_v5_detail_unmappable",
            })
            skipped += 1
            state = this.advanceOne(state, {
              downloaded,
              imported,
              skipped,
            })
            continue
          }

          if (mapped.match.isMatched !== 1) {
            if (raw) this.sourceRepository?.setMappingResult(raw, "mapped", Date.now(), {
              gameId: mapped.match.gameId,
            })
            skipped += 1
            state = this.advanceOne(state, {
              downloaded,
              imported,
              skipped,
            })
            continue
          }

          if (existingMatch) {
            if (!mapped.match.mapId) mapped.match.mapId = existingMatch.mapId
            if (!mapped.match.durationSecs && existingMatch.durationSecs > 0) {
              mapped.match.durationSecs = existingMatch.durationSecs
              mapped.match.durationQuality = existingMatch.durationQuality
            }
          }
          mapped.match.riotMatchId = matchId
          imported += this.matches.insertMany([mapped.match])
          this.onDataChanged()
          this.champSelect?.stamp(mapped.match.gameId, this.puuid, mapped.participants)
          this.participants.insertMany(mapped.participants)
          this.participants.insertTeams(mapped.teams)
          this.participants.recordCapture(
            mapped.match.gameId,
            this.puuid,
            "match_v5",
            mapped.participants,
            mapped.teams.length,
            mapped.unknownParticipantFields,
          )

          // The repository merges richer existing values for partial retries.
          // Evaluate labels from that same merged scoreboard used for grading.
          const lobby = existingMatch
            ? this.participants.getMatchDetail(knownGameId, this.puuid).participants
            : mapped.participants
          this.matches.refreshPerformanceLabels(
            existingMatch ? this.matches.getMatch(knownGameId, this.puuid)! : mapped.match,
            lobby,
          )

          if (raw) this.sourceRepository?.setMappingResult(raw, "mapped", Date.now(), {
            gameId: mapped.match.gameId,
          })
          this.recall?.gradeStoredMatch(mapped.match.gameId, this.puuid)
          await this.captureTimeline(
            matchId,
            mapped.match.gameId,
            lobby,
            signal,
          )

          state = this.advanceOne(state, {
            downloaded,
            imported,
            skipped,
          })
        }

        if (signal?.aborted) break

        if (ids.length < PAGE_SIZE) {
          state = this.progress.complete(this.puuid, this.regionalRoute)
          this.onProgress(state)
          return state
        }
      }

      state = this.progress.stop(
        this.puuid,
        this.regionalRoute,
        "paused",
      )
      this.onProgress(state)
      return state
    } catch (error) {
      if (signal?.aborted) {
        state = this.progress.stop(
          this.puuid,
          this.regionalRoute,
          "paused",
        )
        this.onProgress(state)
        return state
      }

      state = this.progress.stop(
        this.puuid,
        this.regionalRoute,
        "error",
        (error as Error).message,
      )
      this.onProgress(state)
      throw error
    }
  }

  /**
   * The League client exposes a local account UUID, while Match-V5 requires
   * Riot's public PUUID. Refresh it from the signed-in Riot ID so an old cache
   * cannot permanently break history imports after Riot rotates identifiers.
   */
  private async resolveMatchPuuid(signal?: AbortSignal): Promise<string> {
    if (!this.riotId) return this.cachedMatchPuuid

    const account = await this.api.get<{ puuid?: unknown }>(
      `/riot/account/v1/accounts/by-riot-id/` +
        `${encodeURIComponent(this.riotId.gameName)}/` +
        `${encodeURIComponent(this.riotId.tagLine)}`,
      "account",
      signal,
    )
    signal?.throwIfAborted()
    if (typeof account.puuid !== "string" || account.puuid.length === 0) {
      throw new Error("Riot's account response did not include a PUUID")
    }
    this.onAccountResolved(account.puuid)
    return account.puuid
  }

  private async captureTimeline(
    matchId: string,
    gameId: number,
    participants: ReturnType<ParticipantsRepository["getMatchDetail"]>["participants"],
    signal?: AbortSignal,
  ): Promise<CompactTimeline | undefined> {
    const sources = this.sourceRepository
    if (!sources || sources.hasCurrentTimelineResult({
      gameId,
      puuid: this.puuid,
      source: "match_v5",
      mapperVersion: TIMELINE_MAPPER_VERSION,
    })) return undefined

    const owner = participants.find((participant) => participant.isPlayer === 1)
    const match = this.matches.getMatch(gameId, this.puuid)
    const durationSecs = match?.durationSecs ?? 0
    const participantIds = participants.map((participant) => participant.participantId)
    const teams = new Map(participants.map((participant) => [
      participant.participantId, participant.teamId,
    ]))
    const map = (dto: RiotMatchTimelineDto) => {
      const frames = dto?.frames ?? dto?.info?.frames
      if (!owner || !Array.isArray(frames) || !frames.length ||
          (dto.metadata?.matchId && dto.metadata.matchId !== matchId)) return
      try {
        const timeline = mapTimeline(frames, owner.participantId, teams, match)
        return completeMappedTimeline(timeline, participantIds, durationSecs, match) ? timeline : undefined
      } catch {
        // Unsupported variants stay in the raw archive for a future mapper.
        return undefined
      }
    }
    const store = (timeline: CompactTimeline, raw: RawPayloadIdentity, fetchedAt: number) => {
      sources.persistTimelineSource({
        gameId,
        puuid: this.puuid,
        source: "match_v5",
        sourceMatchId: matchId,
        mapperVersion: TIMELINE_MAPPER_VERSION,
        timeline,
        sourcePayload: raw,
        capturedAt: fetchedAt,
      })
      const match = this.matches.getMatch(gameId, this.puuid)
      if (match) {
        const lobby = this.participants.getMatchDetail(gameId, this.puuid)
        this.matches.refreshPerformanceLabels(match, lobby.participants)
      }
      this.onDataChanged()
      this.recall?.gradeStoredMatch(gameId, this.puuid)
      return timeline
    }
    const unavailable = (reason: string) => {
      sources.markTimelineUnavailable({
        gameId,
        puuid: this.puuid,
        source: "match_v5",
        sourceMatchId: matchId,
        mapperVersion: TIMELINE_MAPPER_VERSION,
        capturedAt: Date.now(),
        reason,
      })
      this.onDataChanged()
    }

    // A mapper upgrade or an interruption after raw capture does not require
    // spending another request on the same match. Corrupt copies are retryable.
    let retained
    let remapped
    try {
      retained = sources.readLatestPayloadRecord({
        ownerPuuid: this.puuid, source: "match_v5", sourceMatchId: matchId, kind: "timeline",
      })
      if (retained) remapped = map(retained.body as RiotMatchTimelineDto)
    } catch {
      // Fall through to a fresh capture.
    }
    if (retained && remapped) return store(remapped, retained.identity, retained.fetchedAt)

    let dto: RiotMatchTimelineDto
    try {
      dto = await this.api.get<RiotMatchTimelineDto>(
        `/lol/match/v5/matches/${encodeURIComponent(matchId)}/timeline`,
        "timeline",
        signal,
      )
      signal?.throwIfAborted()
    } catch (error) {
      signal?.throwIfAborted()
      if (!(error instanceof RiotApiError) || error.status !== 404) throw error
      unavailable("match_v5_timeline_not_found")
      return undefined
    }

    if (dto?.metadata?.matchId && dto.metadata.matchId !== matchId) {
      unavailable("match_v5_timeline_identity_mismatch")
      return undefined
    }
    const fetchedAt = Date.now()
    const raw = sources.persistRawPayload({
      ownerPuuid: this.puuid,
      source: "match_v5",
      sourceMatchId: matchId,
      gameId,
      kind: "timeline",
      body: dto,
      mapperVersion: TIMELINE_MAPPER_VERSION,
      fetchedAt,
    })
    const timeline = map(dto)
    if (!timeline) {
      const error = "match_v5_timeline_failed_completeness_contract"
      sources.setMappingResult(raw, "unmappable", fetchedAt, { gameId, error })
      unavailable(error)
      return undefined
    }
    return store(timeline, raw, fetchedAt)
  }

  private advanceOne(
    state: RiotBackfillState,
    counts: { downloaded: number; imported: number; skipped: number },
  ) {
    const next = this.progress.advance(
      this.puuid,
      this.regionalRoute,
      state.nextOffset + 1,
      {
        idsScanned: 1,
        matchesDownloaded: counts.downloaded,
        matchesImported: counts.imported,
        matchesSkipped: counts.skipped,
      },
    )
    this.onProgress(next)
    return next
  }
}
