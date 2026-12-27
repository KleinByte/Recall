import type { MatchesRepository } from "./database/matches-repo.js"
import type { ChampSelectRepository } from "./database/champ-select-repo.js"
import type { ParticipantsRepository } from "./database/participants-repo.js"
import type { LiveGameCaptureRepository } from "./database/live-game-capture-repo.js"
import { LcuRequestError, type LcuClient } from "./lcu-client.js"
import type { MatchGradingService } from "./matches/match-grading-service.js"
import { mapMatchRow } from "./matches/map-match.js"
import {
  mapParticipants,
  mapTeams,
  type GameDetail,
} from "./matches/map-participants.js"
import { fetchQueues, type QueueIndex } from "./matches/queues.js"
import type { LcuGame, MatchRow } from "./matches/types.js"
import {
  MatchSourceRepository,
  type RawPayloadIdentity,
} from "./database/match-source-repo.js"
import { LCU_MATCH_MAPPER_VERSION } from "./matches/map-match.js"
import { PARTICIPANT_DETAIL_VERSION } from "./database/participants-repo.js"
import { canonicalPlayEndMs } from "../../src/helpers/time-contract-core.js"

export interface SyncResult {
  fetched: number
  inserted: number
  graded: number
  lobbies: number
  repairedDurations?: number
  historyUnavailable?: boolean
  postGameId?: number
}

interface MatchHistoryResponse {
  games?: { games?: LcuGame[] }
}

/**
 * The League Client only ever exposes the most recent 20 games. Paging
 * parameters beyond that are accepted but ignored, so this is the entire
 * window available to the app.
 */
const WINDOW_SIZE = 20
// Allow for end-of-game processing and a short reconnect, while keeping
// historical imports out of the post-game banner and notification center.
const POST_GAME_WINDOW_MS = 15 * 60_000

/**
 * So does fetching a lobby for a game recorded before lobbies were kept.
 *
 * Matched to the grading cap: on the first sync after an upgrade this is the
 * same load a fresh install already places on the client, and it fills the
 * whole window in one pass rather than trickling in over twenty minutes.
 */
const MAX_LOBBY_BACKFILL_PER_SYNC = 20

/**
 * Keeps the local database in step with the client's rolling history window.
 *
 * Because the client cannot serve older games, history is accumulated by
 * re-reading the window often and storing anything not seen before. Running
 * this repeatedly is intentional and cheap: the repository ignores matches it
 * already holds.
 */
export class MatchSync {
  private queues: QueueIndex = new Map()
  private pending?: Promise<SyncResult>

  constructor(
    private readonly client: LcuClient,
    private readonly repository: MatchesRepository,
    private readonly puuid: string,
    private readonly participants?: ParticipantsRepository,
    private readonly champSelect?: ChampSelectRepository,
    private readonly liveCaptures?: LiveGameCaptureRepository,
    private readonly sourceRepository?: MatchSourceRepository,
    private readonly recall?: MatchGradingService,
    private readonly isCurrent: () => boolean = () => true,
  ) {}

  syncNow(): Promise<SyncResult> {
    // Manual, post-game and periodic requests can overlap at the end of a game.
    this.pending ??= this.syncWindow().finally(() => { this.pending = undefined })
    return this.pending
  }

  private async recentHistory() {
    const root = "/lol-match-history/v1/products/lol"
    const window = `matches?begIndex=0&endIndex=${WINDOW_SIZE - 1}`
    try {
      const page = await this.client.request<MatchHistoryResponse>(
        `${root}/${encodeURIComponent(this.puuid)}/${window}`,
      )
      if (Array.isArray(page?.games?.games)) return page
    } catch (error) {
      if (!(error instanceof LcuRequestError) || ![400, 404, 405, 501].includes(error.status)) {
        throw error
      }
    }

    // Available on 16.24. Unlike the PUUID path this follows sign-in changes,
    // so verify ownership before even archiving the response for this account.
    const page = await this.client.request<MatchHistoryResponse>(
      `${root}/current-summoner/${window}`,
    )
    if (!Array.isArray(page?.games?.games) || !page.games.games.every((game) =>
      game?.participantIdentities?.some((entry) => entry.player?.puuid === this.puuid))) {
      throw new Error("league_history_owner_unverified")
    }
    return page
  }

  private async syncWindow(): Promise<SyncResult> {
    let games: LcuGame[]

    // Cache queue definitions for this client session and retry failed reads.
    if (this.queues.size === 0) {
      this.queues = await fetchQueues(this.client)
    }

    try {
      const response = await this.recentHistory()
      if (!this.isCurrent()) return { fetched: 0, inserted: 0, graded: 0, lobbies: 0, historyUnavailable: true }
      games = response.games?.games ?? []
      if (this.sourceRepository) {
        const capturedAt = Date.now()
        const page = this.sourceRepository.persistRawPayload({
          ownerPuuid: this.puuid, source: "league_client",
          // The content hash is already part of the payload primary key. Keep
          // the endpoint window stable so unchanged polling updates fetched_at
          // instead of storing another identical blob every five minutes.
          sourceMatchId: `recent:0:${WINDOW_SIZE - 1}`,
          kind: "history_page", body: response,
          mapperVersion: LCU_MATCH_MAPPER_VERSION, fetchedAt: capturedAt,
        })
        this.sourceRepository.setMappingResult(page, "mapped", capturedAt)
      }
    } catch (error) {
      // A closed or busy client is normal; the next sync will pick these up.
      console.warn(`Match history sync skipped: ${(error as Error).message}`)
      return { fetched: 0, inserted: 0, graded: 0, lobbies: 0, historyUnavailable: true }
    }

    const rows: MatchRow[] = []
    const rawRows: RawPayloadIdentity[] = []
    for (const game of games) {
      if (!Number.isSafeInteger(game?.gameId) || game.gameId <= 0) continue
      const capturedAt = Date.now()
      const raw = this.sourceRepository?.persistRawPayload({
        ownerPuuid: this.puuid, source: "league_client",
        sourceMatchId: String(game.gameId), gameId: game.gameId,
        kind: "history_summary", body: game,
        dataVersion: game.gameVersion, mapperVersion: LCU_MATCH_MAPPER_VERSION,
        fetchedAt: capturedAt,
      })
      try {
        const row = mapMatchRow(game, this.puuid, this.queues.get(game.queueId))
        if (!row) throw new Error("owner_participant_missing")
        rows.push(row)
        if (raw) rawRows.push(raw)
      } catch (error) {
        if (raw) this.sourceRepository?.setMappingResult(raw, "unmappable", capturedAt, {
          gameId: game.gameId,
          error: error instanceof Error ? error.message.slice(0, 500) : "history_summary_unmappable",
        })
      }
    }

    this.liveCaptures?.repairStoredPositions(this.puuid)
    this.liveCaptures?.repairStoredRunes(this.puuid)
    const latest = rows.filter((row) => row.isMatched === 1)
      .sort((a, b) => b.playedAt - a.playedAt || b.gameId - a.gameId)[0]
    const ended = latest && canonicalPlayEndMs(latest)
    const now = Date.now()
    const postGameId = latest && ended && ended >= now - POST_GAME_WINDOW_MS && ended <= now + 60_000 &&
      !this.repository.getMatch(latest.gameId, this.puuid) ? latest.gameId : undefined
    const { inserted, repairedDurations } = this.repository.storeSummaries(rows)
    for (const raw of rawRows) {
      this.sourceRepository?.setMappingResult(raw, "mapped", Date.now(), {
        gameId: Number(raw.sourceMatchId),
      })
    }
    const { lobbies, graded } = await this.backfillLobbies(rows)

    return { fetched: games.length, inserted, graded, lobbies, postGameId,
      ...(repairedDurations ? { repairedDurations } : {}) }
  }

  /**
   * Stores the lobby for games that were recorded before lobbies were kept.
   *
   * Only games still inside the client's window can be recovered; anything
   * older is gone for good, which is why this runs on every sync rather than
   * once.
   */
  private async backfillLobbies(windowRows: MatchRow[]) {
    const counts = { lobbies: 0, graded: 0 }
    if (!this.participants) return counts

    const ids = windowRows.filter((row) => row.isMatched === 1).map((row) => row.gameId)
    const missing = this.participants.getGamesMissingLobby(this.puuid, ids, ids.length)

    // A committed scoreboard does not guarantee its separate grade transaction
    // finished. Retry from storage without requesting the same lobby again.
    if (this.recall && this.isCurrent()) {
      const complete = ids.filter((id) => !missing.includes(id))
      for (const gameId of this.repository.missingLobbyGrades(this.puuid, complete)) {
        this.gradeLobby(gameId, counts)
      }
    }

    for (const gameId of missing.slice(0, MAX_LOBBY_BACKFILL_PER_SYNC)) {
      try {
        const detail = await this.client.request<GameDetail>(
          `/lol-match-history/v1/games/${gameId}`,
        )
        if (!this.isCurrent()) break
        if (detail?.gameId !== gameId) continue
        const raw = this.captureLobbyDetail(detail)
        if (this.storeLobby(detail, counts, raw)) counts.lobbies += 1
      } catch (error) {
        console.warn(
          `Could not read the lobby for game ${gameId}: ${(error as Error).message}`,
        )
        // One expired or missing scoreboard must not starve all older games.
        if (!(error instanceof LcuRequestError) || ![404, 410].includes(error.status)) break
      }
    }

    return counts
  }

  private storeLobby(
    detail: GameDetail,
    counts: { graded: number },
    raw?: RawPayloadIdentity,
  ): boolean {
    if (!this.participants) return false

    const rows = mapParticipants(detail, this.puuid)
    if (rows.length === 0) {
      if (raw) this.sourceRepository?.setMappingResult(raw, "unmappable", Date.now(), {
        gameId: detail.gameId, error: "scoreboard_owner_or_roster_missing",
      })
      return false
    }

    this.liveCaptures?.stampPositions(detail.gameId, this.puuid, rows)
    this.liveCaptures?.stampRunes(detail.gameId, this.puuid, rows)
    this.champSelect?.stamp(detail.gameId, this.puuid, rows)

    const stored = this.participants.insertMany(rows) > 0
    const teams = mapTeams(detail, this.puuid)
    this.participants.insertTeams(teams)
    if (detail.gameId) {
      this.participants.recordCapture(
        detail.gameId,
        this.puuid,
        "league_client",
        rows,
        teams.length,
      )
    }
    if (detail.gameId) {
      this.repository.reconcileLcuDetailDuration(
        detail.gameId,
        this.puuid,
        detail.gameDuration,
      )
    }
    if (detail.gameId) this.gradeLobby(detail.gameId, counts)
    if (detail.gameId) {
      const match = this.repository.getMatch(detail.gameId, this.puuid)
      if (match) {
        const lobby = this.participants.getMatchDetail(detail.gameId, this.puuid)
        this.repository.refreshPerformanceLabels(match, lobby.participants)
      }
    }

    if (raw) this.sourceRepository?.setMappingResult(raw, "mapped", Date.now(), {
      gameId: detail.gameId,
    })
    return stored
  }

  private gradeLobby(gameId: number, counts: { graded: number }) {
    try {
      if (this.recall?.gradeStoredMatch(gameId, this.puuid) === "ready") counts.graded += 1
    } catch (error) {
      // A derived grade failure must not stop raw capture for the rest of the window.
      console.warn(`Could not grade stored game ${gameId}: ${(error as Error).message}`)
    }
  }

  private captureLobbyDetail(detail: GameDetail): RawPayloadIdentity | undefined {
    if (!this.sourceRepository) return undefined
    return this.sourceRepository.persistRawPayload({
      ownerPuuid: this.puuid, source: "league_client",
      sourceMatchId: String(detail.gameId), gameId: detail.gameId,
      kind: "scoreboard_detail", body: detail,
      mapperVersion: PARTICIPANT_DETAIL_VERSION, fetchedAt: Date.now(),
    })
  }

}
