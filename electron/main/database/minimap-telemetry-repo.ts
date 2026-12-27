import { randomUUID } from "node:crypto"
import portraitManifest from "../../../resources/champion-portraits/manifest.json" with { type: "json" }
import {
  canonicalPlayEndMs,
  MAX_ANALYTIC_MATCH_DURATION_SECS,
} from "../../../src/helpers/time-contract-core.js"
import { isCompleteGradeLobby, terminatedMatch } from "../matches/eligibility.js"
import { canonicalChampionId } from "../matches/match-grade-taxonomy.js"
import { PRACTICE_TOOL_QUEUE_ID } from "../../../src/shared/league-queues.js"
import { continuousObservationPair } from "../pathing/path-reconstructor.js"
import { DEFAULT_MINIMAP_PLAYBACK_CONFIDENCE } from "../../../src/shared/minimap/path-processing.js"
import { verifiedPracticeClear, type PracticeRecording } from "../../../src/shared/minimap/review.js"
import type {
  CampClearEvent,
  CampKey,
  CampStateObservation,
  ChampionPositionObservation,
  MinimapCalibration,
  PathSegment,
} from "../../../src/shared/minimap/contracts.js"
import {
  deriveInitialJungleClear,
  type ChampionJungleClearStats,
  type JungleClearSample,
} from "../../../src/shared/minimap/jungle-clear.js"
import { decodeTrackChunk, encodeTrackChunk, type EncodedTrackChunk } from "./minimap-track-codec.js"

export interface StatementLike {
  run(...parameters: unknown[]): unknown
  all(...parameters: unknown[]): unknown[]
  get(...parameters: unknown[]): unknown
}

export interface DatabaseLike {
  prepare(sql: string): StatementLike
}

interface TrackBuffer {
  puuid: string
  observations: ChampionPositionObservation[]
  startedAtMs: number
}

interface TrackRange {
  participantKey: string
  championName: string
  team: "ally" | "enemy"
  isLocal: number
  chunkStartMs: number
  chunkEndMs: number
}

interface TrackChunkRow extends TrackRange {
  gameId: number
  puuid: string
  pointCount: number
  encoding: EncodedTrackChunk["encoding"]
  uncompressedBytes: number
  compressedBytes: number
  payloadSha256: string
  payload: Uint8Array
  detectorVersion: number
}

interface CampClearRow {
  gameId: number
  puuid: string
  campKey: CampClearEvent["campKey"]
  clearedAtMs: number
  respawnAtMs: number | null
  source: CampClearEvent["source"]
  sourceConfidence: number
  attribution: CampClearEvent["attribution"]
  attributionConfidence: number
  evidenceJson: string
  routeIndex: number | null
  algorithmVersion: number
}

interface CaptureMatch {
  mapId: number | null
  modeFamily: string
  durationSecs: number
  durationQuality: string | null
}

interface CaptureRosterRow extends CaptureMatch {
  isPractice: number
  ownerChampionId: number
  participantId: number | null
  isPlayer: number | null
  teamId: number | null
  championId: number | null
}

interface ChampionJungleClearRow extends CaptureMatch {
  gameId: number
  championId: number
  playedAt: number
  win: number
  campKey: CampKey | null
  clearedAtMs: number | null
  respawnAtMs: number | null
  source: CampClearEvent["source"] | null
  sourceConfidence: number | null
  attribution: CampClearEvent["attribution"] | null
  attributionConfidence: number | null
  evidenceJson: string | null
  routeIndex: number | null
  algorithmVersion: number | null
}

interface PathRunRow {
  analysisId: string
  gameId: number
  puuid: string
  inputHash: string
  graphVersion: number
  modelVersion: number
  status: "running" | "complete" | "failed"
  coverageJson: string
  createdAt: number
  completedAt: number | null
  errorCode: string | null
}

interface PathSegmentRow {
  participantKey: string
  startTimeMs: number
  endTimeMs: number
  kind: PathSegment["kind"]
  pointsJson: string
  pointTimesJson: string | null
  confidence: number
  uncertaintyJson: string | null
  inferenceMode: PathSegment["inferenceMode"] | null
  modelVersion: number
}

export interface CaptureSessionInput {
  gameId: number
  puuid: string
  captureBackend: "electron_desktop_capture" | "windows_graphics_capture"
  calibrationId?: string
  detectorVersion: number
  debugRetention?: boolean
}

export interface PathingReviewData {
  analysis?: {
    analysisId: string
    gameId: number
    puuid: string
    inputHash: string
    graphVersion: number
    modelVersion: number
    status: "running" | "complete" | "failed"
    coverage: Record<string, unknown>
    createdAt: number
    completedAt?: number
    errorCode?: string
  }
  participants: Array<{
    participantKey: string
    championName: string
    team: "ally" | "enemy"
    isLocal: boolean
  }>
  segments: PathSegment[]
  campClears: CampClearEvent[]
}

function parseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

const championIds = new Map<string, number>()
for (const { id, name, assetKey } of portraitManifest.champions) {
  championIds.set(name.toLowerCase(), id)
  championIds.set(assetKey.toLowerCase(), id)
}
const knownChampionIds = new Set(championIds.values())

const practiceMatch = `(UPPER(TRIM(m.game_mode)) = 'PRACTICETOOL' OR m.queue_id = ${PRACTICE_TOOL_QUEUE_ID})
  AND m.map_id = 11 AND m.mode_family = 'sr'`
const trackChunkColumns = `
  game_id AS gameId, puuid, participant_key AS participantKey,
  champion_name AS championName, team, is_local AS isLocal,
  chunk_start_ms AS chunkStartMs, chunk_end_ms AS chunkEndMs,
  point_count AS pointCount, encoding, uncompressed_bytes AS uncompressedBytes,
  compressed_bytes AS compressedBytes, payload_sha256 AS payloadSha256,
  payload, detector_version AS detectorVersion`

function trackPoints(row: TrackChunkRow, endMs: number, practice: boolean) {
  try {
    const points = decodeTrackChunk({
      encoding: row.encoding,
      startTimeMs: row.chunkStartMs,
      endTimeMs: row.chunkEndMs,
      pointCount: row.pointCount,
      uncompressedBytes: row.uncompressedBytes,
      compressedBytes: row.compressedBytes,
      sha256: row.payloadSha256,
      payload: row.payload,
    })
    // The payload hash protects the bytes, not their association with a row.
    const first = points[0]
    if (!first || first.gameId !== row.gameId || first.participantKey !== row.participantKey ||
        first.championName !== row.championName || first.team !== row.team ||
        first.isLocal !== Boolean(row.isLocal)) return []
    return points.filter((point) => point.gameTimeMs <= endMs && (!practice || (
      point.gameTimeMs >= 0 && point.identityConfidence > 0 && point.positionConfidence > 0 &&
      point.position.x >= 0 && point.position.x <= 1 && point.position.y >= 0 && point.position.y <= 1
    )))
  } catch (error) {
    // An interrupted practice capture can still have other intact chunks.
    if (practice) return []
    throw error
  }
}

function maximumGameTimeMs(match?: CaptureMatch) {
  if (match?.mapId !== 11 || (match.modeFamily !== "sr" && match.modeFamily !== "classic") ||
      match.durationQuality === "invalid" ||
      match.durationQuality === "inconsistent" || !Number.isSafeInteger(match.durationSecs) ||
      match.durationSecs <= 0 || match.durationSecs > MAX_ANALYTIC_MATCH_DURATION_SECS) return Infinity
  // Allow for whole-second history durations and the last clock estimate
  // after Live Client disappears. Wall time also includes loading and pauses.
  return match.durationSecs * 1_000 + 10_000
}

export class MinimapTelemetryRepository {
  // IPC readers are short lived. Share only failed repair cooldowns for the
  // same open database, so a corrupt chunk cannot stall every review refresh.
  private static readonly retryAfter = new WeakMap<DatabaseLike, Map<string, number>>()
  private readonly trackBuffers = new Map<string, TrackBuffer>()

  constructor(
    private readonly db: DatabaseLike,
    private readonly chunkDurationMs = 20_000,
    private readonly maximumChunkPoints = 160,
  ) {}

  reconcileOrphanedCaptureSessions(endedAt = Date.now()) {
    this.db.prepare(`
      UPDATE minimap_capture_sessions
      SET ended_at = COALESCE(ended_at, ?),
          status = 'aborted',
          terminal_error_code = COALESCE(
            terminal_error_code,
            'capture_process_restarted'
          )
      WHERE status = 'running'
    `).run(endedAt)
  }

  startCaptureSession(input: CaptureSessionInput) {
    const sessionId = randomUUID()
    this.db.prepare(`
      INSERT INTO minimap_capture_sessions
        (session_id, game_id, puuid, capture_backend, calibration_id,
         started_at, detector_version, status, debug_retention)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?)
    `).run(
      sessionId,
      input.gameId,
      input.puuid,
      input.captureBackend,
      input.calibrationId ?? null,
      Date.now(),
      input.detectorVersion,
      input.debugRetention ? 1 : 0,
    )
    return sessionId
  }

  attachCalibration(sessionId: string, calibrationId: string) {
    this.db.prepare(`
      UPDATE minimap_capture_sessions
      SET calibration_id = ?
      WHERE session_id = ? AND status = 'running'
    `).run(calibrationId, sessionId)
  }

  finishCaptureSession(input: {
    sessionId: string
    status: "complete" | "capture_unavailable" | "calibration_required" | "failed" | "aborted"
    processedFrames: number
    droppedFrames: number
    averageProcessingMs: number
    captureAttempts?: number
    rejectedFrames?: number
    achievedFps?: number
    p95FrameGapMs?: number
    maximumFrameGapMs?: number
    confirmedObservations?: number
    terminalErrorCode?: string
  }) {
    this.flushAll()
    this.db.prepare(`
      UPDATE minimap_capture_sessions
      SET ended_at = ?, processed_frames = ?, dropped_frames = ?,
          average_processing_ms = ?, capture_attempts = ?, rejected_frames = ?,
          achieved_fps = ?, p95_frame_gap_ms = ?, maximum_frame_gap_ms = ?,
          confirmed_observations = ?, status = ?, terminal_error_code = ?
      WHERE session_id = ? AND status = 'running'
    `).run(
      Date.now(),
      input.processedFrames,
      input.droppedFrames,
      input.averageProcessingMs,
      input.captureAttempts ?? input.processedFrames,
      input.rejectedFrames ?? 0,
      input.achievedFps ?? 0,
      input.p95FrameGapMs ?? 0,
      input.maximumFrameGapMs ?? 0,
      input.confirmedObservations ?? 0,
      input.status,
      input.terminalErrorCode ?? null,
      input.sessionId,
    )
  }

  saveCalibration(calibrationId: string, sourceFingerprint: string, calibration: MinimapCalibration) {
    const now = Date.now()
    this.db.prepare(`
      INSERT INTO minimap_calibrations
        (calibration_id, source_fingerprint, source_width, source_height,
         minimap_rect_json, inner_map_rect_json, placement, display_scale_factor,
         confidence, calibration_version, created_at, verified_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(calibration_id) DO UPDATE SET
        source_fingerprint = excluded.source_fingerprint,
        source_width = excluded.source_width,
        source_height = excluded.source_height,
        minimap_rect_json = excluded.minimap_rect_json,
        inner_map_rect_json = excluded.inner_map_rect_json,
        placement = excluded.placement,
        display_scale_factor = excluded.display_scale_factor,
        confidence = excluded.confidence,
        calibration_version = excluded.calibration_version,
        verified_at = excluded.verified_at
    `).run(
      calibrationId,
      sourceFingerprint,
      calibration.sourceWidth,
      calibration.sourceHeight,
      JSON.stringify(calibration.minimapRect),
      JSON.stringify(calibration.innerMapRect),
      calibration.placement,
      calibration.displayScaleFactor,
      calibration.confidence,
      calibration.calibrationVersion,
      now,
      now,
    )
  }

  findCalibration(sourceFingerprint: string, sourceWidth: number, sourceHeight: number) {
    const row = this.db.prepare(`
      SELECT source_width AS sourceWidth, source_height AS sourceHeight,
             minimap_rect_json AS minimapRectJson,
             inner_map_rect_json AS innerMapRectJson, placement,
             display_scale_factor AS displayScaleFactor, confidence,
             calibration_version AS calibrationVersion
      FROM minimap_calibrations
      WHERE source_fingerprint = ? AND source_width = ? AND source_height = ?
      ORDER BY verified_at DESC LIMIT 1
    `).get(sourceFingerprint, sourceWidth, sourceHeight) as {
      sourceWidth: number
      sourceHeight: number
      minimapRectJson: string
      innerMapRectJson: string
      placement: MinimapCalibration["placement"]
      displayScaleFactor: number
      confidence: number
      calibrationVersion: number
    } | undefined
    if (!row) return undefined
    return {
      sourceWidth: row.sourceWidth,
      sourceHeight: row.sourceHeight,
      minimapRect: parseJson(row.minimapRectJson, { x: 0, y: 0, width: 0, height: 0 }),
      innerMapRect: parseJson(row.innerMapRectJson, { x: 0, y: 0, width: 0, height: 0 }),
      placement: row.placement,
      displayScaleFactor: row.displayScaleFactor,
      confidence: row.confidence,
      calibrationVersion: row.calibrationVersion,
    } satisfies MinimapCalibration
  }

  appendChampionObservation(puuid: string, observation: ChampionPositionObservation) {
    const key = `${observation.gameId}:${puuid}:${observation.participantKey}`
    let buffer = this.trackBuffers.get(key)
    if (!buffer) {
      buffer = { puuid, observations: [], startedAtMs: observation.gameTimeMs }
      this.trackBuffers.set(key, buffer)
    }
    buffer.observations.push(observation)
    if (observation.gameTimeMs - buffer.startedAtMs >= this.chunkDurationMs ||
        buffer.observations.length >= this.maximumChunkPoints) this.flushTrack(key, buffer)
  }

  recordCampState(puuid: string, observation: CampStateObservation) {
    this.db.prepare(`
      INSERT OR IGNORE INTO camp_state_events
        (game_id, puuid, camp_key, game_time_ms, state, source,
         confidence, provider_version, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      observation.gameId,
      puuid,
      observation.campKey,
      Math.round(observation.gameTimeMs),
      observation.state,
      observation.source,
      observation.sourceConfidence,
      observation.providerVersion,
      Date.now(),
    )
  }

  recordCampClear(event: CampClearEvent) {
    this.db.prepare(`
      INSERT INTO camp_clear_events
        (game_id, puuid, camp_key, cleared_at_ms, respawn_at_ms, source,
         source_confidence, attribution, attribution_confidence, evidence_json,
         route_index, algorithm_version, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(game_id, puuid, camp_key, cleared_at_ms) DO UPDATE SET
        source_confidence = MAX(camp_clear_events.source_confidence, excluded.source_confidence),
        attribution = CASE
          WHEN excluded.attribution_confidence > camp_clear_events.attribution_confidence
          THEN excluded.attribution ELSE camp_clear_events.attribution END,
        attribution_confidence = MAX(
          camp_clear_events.attribution_confidence,
          excluded.attribution_confidence
        ),
        evidence_json = CASE
          WHEN excluded.attribution_confidence > camp_clear_events.attribution_confidence
          THEN excluded.evidence_json ELSE camp_clear_events.evidence_json END
    `).run(
      event.gameId,
      event.puuid,
      event.campKey,
      Math.round(event.clearedAtMs),
      event.respawnAtMs !== undefined ? Math.round(event.respawnAtMs) : null,
      event.source,
      event.sourceConfidence,
      event.attribution,
      event.attributionConfidence,
      JSON.stringify(event.evidence),
      event.routeIndex ?? null,
      event.algorithmVersion,
      Date.now(),
    )
  }

  /** Practice has no guaranteed scoreboard. Verify the local track against
   * the owner's history row without admitting custom games into statistics. */
  listPracticeRecordings(puuid: string, gameId?: number): PracticeRecording[] {
    if (!puuid || (gameId !== undefined && (!Number.isSafeInteger(gameId) || gameId <= 0))) return []
    const now = Date.now()
    const candidates = this.db.prepare(`
      SELECT m.game_id AS gameId, m.played_at AS playedAt, m.duration_secs AS durationSecs,
             m.champion_id AS championId, m.map_id AS mapId, m.mode_family AS modeFamily,
             m.duration_quality AS durationQuality, m.end_of_game_result AS endOfGameResult,
             m.ended_in_early_surrender AS endedInEarlySurrender,
             MIN(c.participant_key) AS participantKey,
             json_group_array(DISTINCT c.champion_name) AS championNames
      FROM matches m
      -- Keep SQLite on the short list of practice games before probing
      -- chunks. Otherwise it can scan every track in the owner's history.
      CROSS JOIN champion_track_chunks c
        ON c.game_id = m.game_id AND c.puuid = m.puuid AND c.is_local = 1
      WHERE m.puuid = ? AND ${practiceMatch} AND m.game_id > 0
        AND (m.game_end_timestamp IS NULL OR m.game_end_timestamp <= ?)
        ${gameId === undefined ? "" : "AND m.game_id = ?"}
        AND NOT EXISTS (
          SELECT 1 FROM active_game_sessions a
          WHERE a.owner_puuid = m.puuid AND a.game_id = m.game_id AND a.lifecycle_state <> 'idle'
        )
        AND NOT EXISTS (
          SELECT 1 FROM minimap_capture_sessions s
          WHERE s.puuid = m.puuid AND s.game_id = m.game_id AND s.status = 'running'
        )
      GROUP BY m.game_id
      HAVING COUNT(DISTINCT c.participant_key) = 1 AND TRIM(MIN(c.participant_key)) <> ''
        AND SUM(c.team <> 'ally') = 0 AND MIN(c.chunk_start_ms) < MAX(c.chunk_end_ms)
      ORDER BY m.played_at DESC, m.game_id DESC
    `).all(puuid, now, ...(gameId === undefined ? [] : [gameId])) as Array<PracticeRecording & CaptureMatch & {
      endOfGameResult: string | null
      endedInEarlySurrender: number
      participantKey: string
      championNames: string
    }>
    // Seek by the chunk primary key. A normal recording needs only its first
    // chunk, even if hundreds were captured. Continue past incomplete ones.
    const nextChunk = this.db.prepare(`
      SELECT ${trackChunkColumns} FROM champion_track_chunks
      WHERE game_id = ? AND puuid = ? AND participant_key = ? AND is_local = 1
        AND chunk_start_ms > ? AND chunk_start_ms <= ?
      ORDER BY chunk_start_ms LIMIT 1
    `)
    const recordings: PracticeRecording[] = []
    for (const match of candidates) {
      const end = canonicalPlayEndMs(match)
      const endMs = maximumGameTimeMs(match)
      if (!Number.isSafeInteger(match.gameId) || terminatedMatch(match) ||
          end === undefined || end > now || !Number.isFinite(endMs)) continue
      const names = parseJson<string[]>(match.championNames, [])
      const slot = match.participantKey.match(/^ally:slot:\d+:(.+)$/i)
      if (/^enemy:/i.test(match.participantKey) || (slot &&
          championIds.get(slot[1].trim().toLowerCase()) !== canonicalChampionId(match.championId))) continue
      if (!names.length || !names.every((name) =>
        championIds.get(name.trim().toLowerCase()) === canonicalChampionId(match.championId))) continue
      let cursor = -1
      let previous: ChampionPositionObservation | undefined
      let playable = false
      while (cursor < endMs) {
        const chunk = nextChunk.get(
          match.gameId, puuid, match.participantKey, cursor, endMs,
        ) as TrackChunkRow | undefined
        if (!chunk) break
        cursor = chunk.chunkStartMs
        const points = trackPoints(chunk, endMs, true)
        if (!points.length) previous = undefined
        playable = points.some((point) => {
          const continuous = previous && continuousObservationPair(previous, point, DEFAULT_MINIMAP_PLAYBACK_CONFIDENCE)
          previous = point
          return continuous
        })
        if (playable) break
      }
      // A separately verified local camp can still be replayed even when
      // every pair of positions is too weak or too far apart to draw a path.
      if (playable || this.listCampClears(match.gameId, puuid, endMs).some(verifiedPracticeClear)) {
        const { gameId, playedAt, durationSecs, championId } = match
        recordings.push({ gameId, playedAt, durationSecs, championId })
      }
    }
    return recordings
  }

  private captureLimits(gameId: number, puuid: string) {
    // Legacy chunks have no session ID. A late capture start alone cannot
    // distinguish its tracks from a valid recording of the same game.
    const roster = this.db.prepare(`
      SELECT (${practiceMatch}) AS isPractice, m.map_id AS mapId, m.mode_family AS modeFamily,
             m.duration_secs AS durationSecs,
             m.duration_quality AS durationQuality, m.champion_id AS ownerChampionId,
             p.participant_id AS participantId, p.is_player AS isPlayer,
             p.team_id AS teamId, p.champion_id AS championId
      FROM matches m
      LEFT JOIN match_participants p ON p.game_id = m.game_id AND p.puuid = m.puuid
      WHERE m.game_id = ? AND m.puuid = ? AND (
        (m.is_matched = 1 AND m.map_id = 11 AND m.mode_family IN ('sr', 'classic'))
        OR (${practiceMatch})
      )
    `).all(gameId, puuid) as CaptureRosterRow[]
    const owners = roster.filter((row) => row.isPlayer === 1)
    const owner = owners[0]
    const ownerId = canonicalChampionId(owner?.championId ?? 0)
    const anchored = owners.length === 1 && knownChampionIds.has(ownerId) &&
      canonicalChampionId(owner.ownerChampionId) === ownerId
    const complete = isCompleteGradeLobby(roster.map((row) => ({
      participantId: row.participantId, teamId: row.teamId, owner: row.isPlayer === 1,
    }))) && roster.every((row) =>
      (row.teamId === 100 || row.teamId === 200) && knownChampionIds.has(canonicalChampionId(row.championId ?? 0)))
    const practice = roster[0]?.isPractice === 1
    return {
      practice,
      endMs: maximumGameTimeMs(roster[0]),
      accepts(track: TrackRange) {
        const id = championIds.get(track.championName.trim().toLowerCase())
        if (practice && track.isLocal) {
          return track.team === "ally" && id === canonicalChampionId(roster[0].ownerChampionId)
        }
        if (!anchored || !id) return true
        if (track.isLocal) return track.team === "ally" && id === ownerId
        // Absence only rules out a champion on a complete, known scoreboard.
        return !complete || roster.some((row) =>
          (row.teamId === owner.teamId) === (track.team === "ally") &&
          canonicalChampionId(row.championId!) === id)
      },
    }
  }

  loadChampionObservations(gameId: number, puuid: string) {
    this.flushAll()
    const limits = this.captureLimits(gameId, puuid)
    const rows = this.db.prepare(`
      SELECT ${trackChunkColumns}
      FROM champion_track_chunks
      WHERE game_id = ? AND puuid = ?
      ORDER BY participant_key, chunk_start_ms
    `).all(gameId, puuid) as TrackChunkRow[]
    return rows.flatMap((row) => {
      if (row.chunkStartMs > limits.endMs || !limits.accepts(row)) return []
      return trackPoints(row, limits.endMs, limits.practice)
    })
  }

  listCampClears(
    gameId: number,
    puuid: string,
    endMs = this.captureLimits(gameId, puuid).endMs,
  ): CampClearEvent[] {
    const rows = this.db.prepare(`
      SELECT game_id AS gameId, puuid, camp_key AS campKey,
             cleared_at_ms AS clearedAtMs, respawn_at_ms AS respawnAtMs,
             source, source_confidence AS sourceConfidence, attribution,
             attribution_confidence AS attributionConfidence,
             evidence_json AS evidenceJson, route_index AS routeIndex,
             algorithm_version AS algorithmVersion
      FROM camp_clear_events
      WHERE game_id = ? AND puuid = ?
      ORDER BY cleared_at_ms
    `).all(gameId, puuid) as CampClearRow[]
    return rows.filter((row) => row.clearedAtMs <= endMs).map((row) => ({
      gameId: row.gameId,
      puuid: row.puuid,
      campKey: row.campKey,
      clearedAtMs: row.clearedAtMs,
      respawnAtMs: row.respawnAtMs ?? undefined,
      source: row.source,
      sourceConfidence: row.sourceConfidence,
      attribution: row.attribution,
      attributionConfidence: row.attributionConfidence,
      evidence: parseJson(row.evidenceJson, {
        campTransition: false,
        localPositionObserved: false,
        transitionConfidence: 0,
      }),
      routeIndex: row.routeIndex ?? undefined,
      algorithmVersion: row.algorithmVersion,
    }))
  }

  getChampionJungleClearStats(
    puuid: string,
    championId: number,
  ): ChampionJungleClearStats {
    const rows = this.db.prepare(`
      SELECT m.game_id AS gameId, m.champion_id AS championId,
             m.played_at AS playedAt, m.win, m.map_id AS mapId, m.mode_family AS modeFamily,
             m.duration_secs AS durationSecs, m.duration_quality AS durationQuality,
             c.camp_key AS campKey, c.cleared_at_ms AS clearedAtMs,
             c.respawn_at_ms AS respawnAtMs, c.source,
             c.source_confidence AS sourceConfidence, c.attribution,
             c.attribution_confidence AS attributionConfidence,
             c.evidence_json AS evidenceJson, c.route_index AS routeIndex,
             c.algorithm_version AS algorithmVersion
      FROM matches m
      LEFT JOIN camp_clear_events c
        ON c.game_id = m.game_id AND c.puuid = m.puuid
       AND c.attribution = 'local'
      WHERE m.puuid = ? AND m.champion_id = ? AND m.is_matched = 1
        AND (
          UPPER(COALESCE(m.resolved_position, '')) = 'JUNGLE'
          OR UPPER(COALESCE(m.role, '')) IN ('JUNGLE', 'JUNGLER')
          OR EXISTS (
            SELECT 1 FROM match_participants owner
            WHERE owner.game_id = m.game_id AND owner.puuid = m.puuid
              AND owner.is_player = 1
              AND (
                UPPER(COALESCE(owner.resolved_position, '')) = 'JUNGLE'
                OR UPPER(COALESCE(owner.match_v5_team_position, '')) = 'JUNGLE'
                OR UPPER(COALESCE(owner.match_v5_individual_position, '')) = 'JUNGLE'
                OR UPPER(COALESCE(owner.assigned_position, '')) IN ('JUNGLE', 'JUNGLER')
                OR owner.spell1_id = 11 OR owner.spell2_id = 11
              )
          )
        )
      ORDER BY m.played_at DESC, m.game_id DESC, c.cleared_at_ms
    `).all(puuid, championId) as ChampionJungleClearRow[]

    const games = new Map<number, {
      championId: number
      playedAt: number
      win: number
      events: CampClearEvent[]
    }>()
    for (const row of rows) {
      let game = games.get(row.gameId)
      if (!game) {
        game = {
          championId: row.championId,
          playedAt: row.playedAt,
          win: row.win,
          events: [],
        }
        games.set(row.gameId, game)
      }
      if (row.campKey === null || row.clearedAtMs === null ||
          row.source === null || row.sourceConfidence === null ||
          row.attribution === null || row.attributionConfidence === null ||
          row.algorithmVersion === null || row.clearedAtMs > maximumGameTimeMs(row)) continue
      game.events.push({
        gameId: row.gameId,
        puuid,
        campKey: row.campKey,
        clearedAtMs: row.clearedAtMs,
        respawnAtMs: row.respawnAtMs ?? undefined,
        source: row.source,
        sourceConfidence: row.sourceConfidence,
        attribution: row.attribution,
        attributionConfidence: row.attributionConfidence,
        evidence: parseJson(row.evidenceJson ?? "", {
          campTransition: false,
          localPositionObserved: false,
          transitionConfidence: 0,
        }),
        routeIndex: row.routeIndex ?? undefined,
        algorithmVersion: row.algorithmVersion,
      })
    }

    let telemetryGames = 0
    const samples: JungleClearSample[] = []
    for (const [gameId, game] of games) {
      const clear = deriveInitialJungleClear(game.events)
      if (clear.camps.length > 0) telemetryGames += 1
      if (!clear.complete || clear.clearTimeMs === undefined || clear.confidence === undefined) {
        continue
      }
      samples.push({
        gameId,
        championId: game.championId,
        playedAt: game.playedAt,
        win: game.win,
        clearTimeMs: clear.clearTimeMs,
        route: clear.camps.map((event) => event.campKey),
        confidence: clear.confidence,
      })
    }
    samples.sort((left, right) => right.playedAt - left.playedAt || right.gameId - left.gameId)
    const fastest = samples.reduce<JungleClearSample | undefined>(
      (best, sample) => !best || sample.clearTimeMs < best.clearTimeMs ? sample : best,
      undefined,
    )
    const longest = samples.reduce<JungleClearSample | undefined>(
      (best, sample) => !best || sample.clearTimeMs > best.clearTimeMs ? sample : best,
      undefined,
    )

    return {
      championId,
      jungleGames: games.size,
      telemetryGames,
      samples,
      averageClearTimeMs: samples.length
        ? Math.round(samples.reduce((total, sample) => total + sample.clearTimeMs, 0) /
          samples.length)
        : undefined,
      fastest,
      longest,
    }
  }

  findPathingAnalysis(input: {
    gameId: number
    puuid: string
    inputHash: string
    graphVersion: number
    modelVersion: number
  }) {
    return this.db.prepare(`
      SELECT analysis_id AS analysisId, game_id AS gameId, puuid, input_hash AS inputHash,
             graph_version AS graphVersion, model_version AS modelVersion, status,
             coverage_json AS coverageJson, created_at AS createdAt,
             completed_at AS completedAt, error_code AS errorCode
      FROM pathing_analysis_runs
      WHERE game_id = ? AND puuid = ? AND input_hash = ?
        AND graph_version = ? AND model_version = ?
      LIMIT 1
    `).get(
      input.gameId,
      input.puuid,
      input.inputHash,
      input.graphVersion,
      input.modelVersion,
    ) as PathRunRow | undefined
  }

  startPathingAnalysis(input: {
    gameId: number
    puuid: string
    inputHash: string
    graphVersion: number
    modelVersion: number
    coverage: unknown
  }) {
    const existing = this.findPathingAnalysis(input)
    if (existing) return existing.analysisId
    const analysisId = randomUUID()
    this.db.prepare(`
      INSERT INTO pathing_analysis_runs
        (analysis_id, game_id, puuid, input_hash, graph_version, model_version,
         mode, status, coverage_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'postgame_smoothed', 'running', ?, ?)
    `).run(
      analysisId,
      input.gameId,
      input.puuid,
      input.inputHash,
      input.graphVersion,
      input.modelVersion,
      JSON.stringify(input.coverage),
      Date.now(),
    )
    return analysisId
  }

  replacePathSegments(analysisId: string, segments: PathSegment[]) {
    this.db.prepare("DELETE FROM path_segments WHERE analysis_id = ?").run(analysisId)
    const insert = this.db.prepare(`
      INSERT INTO path_segments
        (analysis_id, participant_key, start_time_ms, end_time_ms, kind,
         points_json, point_times_json, confidence, uncertainty_json, inference_mode, model_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const segment of segments) {
      insert.run(
        analysisId,
        segment.participantKey,
        Math.round(segment.startTimeMs),
        Math.round(segment.endTimeMs),
        segment.kind,
        JSON.stringify(segment.points),
        segment.pointTimesMs ? JSON.stringify(segment.pointTimesMs) : null,
        segment.confidence,
        segment.uncertaintyRadius ? JSON.stringify(segment.uncertaintyRadius) : null,
        segment.inferenceMode ?? null,
        segment.modelVersion,
      )
    }
    this.db.prepare(`
      UPDATE pathing_analysis_runs
      SET status = 'complete', completed_at = ?, error_code = NULL
      WHERE analysis_id = ?
    `).run(Date.now(), analysisId)
  }

  failPathingAnalysis(analysisId: string, errorCode: string) {
    this.db.prepare(`
      UPDATE pathing_analysis_runs
      SET status = 'failed', completed_at = ?, error_code = ?
      WHERE analysis_id = ?
    `).run(Date.now(), errorCode.slice(0, 256), analysisId)
  }

  canRepairPathing(gameId: number, puuid: string) {
    const now = Date.now()
    const retryAt = MinimapTelemetryRepository.retryAfter.get(this.db)?.get(`${gameId}:${puuid}`)
    if (retryAt !== undefined && retryAt > now) return false
    // A stopped stream, including an aborted one, is not proof that the game
    // ended. Require a separate history row and no live journal or writer.
    const match = this.db.prepare(`
      SELECT (${practiceMatch}) AS isPractice, game_id AS gameId, played_at AS playedAt, duration_secs AS durationSecs,
             end_of_game_result AS endOfGameResult, ended_in_early_surrender AS endedInEarlySurrender
      FROM matches m
      WHERE m.game_id = ? AND m.puuid = ? AND (m.is_matched = 1 OR (${practiceMatch}))
        AND (m.map_id IS NULL OR m.map_id = 11)
        AND (m.game_end_timestamp IS NULL OR m.game_end_timestamp <= ?)
        AND NOT EXISTS (
          SELECT 1 FROM active_game_sessions a
          WHERE a.owner_puuid = m.puuid AND a.lifecycle_state <> 'idle'
        )
        AND NOT EXISTS (
          SELECT 1 FROM minimap_capture_sessions s
          WHERE s.puuid = m.puuid AND s.game_id = m.game_id AND s.status = 'running'
        )
    `).get(gameId, puuid, now) as {
      isPractice: number; gameId: number; playedAt: number; durationSecs: number
      endOfGameResult: string | null; endedInEarlySurrender: number
    } | undefined
    if (!match || terminatedMatch(match)) return false
    if (match.isPractice) return this.listPracticeRecordings(puuid, gameId).length === 1
    const end = canonicalPlayEndMs(match)
    return end !== undefined && end <= now
  }

  deferPathingRepair(gameId: number, puuid: string) {
    const cooldowns = MinimapTelemetryRepository.retryAfter.get(this.db) ?? new Map<string, number>()
    if (cooldowns.size >= 64) cooldowns.delete(cooldowns.keys().next().value!)
    cooldowns.set(`${gameId}:${puuid}`, Date.now() + 5 * 60_000)
    MinimapTelemetryRepository.retryAfter.set(this.db, cooldowns)
  }

  getReview(gameId: number, puuid: string, analysisId?: string): PathingReviewData {
    // An interrupted rebuild may have written only part of its segments.
    // Prefer the latest complete run and never play a partial one.
    const run = this.db.prepare(`
      SELECT analysis_id AS analysisId, game_id AS gameId, puuid, input_hash AS inputHash,
             graph_version AS graphVersion, model_version AS modelVersion, status,
             coverage_json AS coverageJson, created_at AS createdAt,
             completed_at AS completedAt, error_code AS errorCode
      FROM pathing_analysis_runs
      WHERE game_id = ? AND puuid = ? AND (? IS NULL OR analysis_id = ?)
      ORDER BY (status = 'complete') DESC, created_at DESC, rowid DESC LIMIT 1
    `).get(gameId, puuid, analysisId ?? null, analysisId ?? null) as PathRunRow | undefined
    const rows = run?.status === "complete" ? this.db.prepare(`
      SELECT participant_key AS participantKey, start_time_ms AS startTimeMs,
             end_time_ms AS endTimeMs, kind, points_json AS pointsJson,
             point_times_json AS pointTimesJson,
             confidence, uncertainty_json AS uncertaintyJson,
             inference_mode AS inferenceMode, model_version AS modelVersion
      FROM path_segments
      WHERE analysis_id = ?
      ORDER BY participant_key, start_time_ms, end_time_ms
    `).all(run.analysisId) as PathSegmentRow[] : []
    const limits = this.captureLimits(gameId, puuid)
    const tracks = this.db.prepare(`
      SELECT participant_key AS participantKey, champion_name AS championName,
             team, is_local AS isLocal, MIN(chunk_start_ms) AS chunkStartMs,
             MAX(chunk_end_ms) AS chunkEndMs
      FROM champion_track_chunks
      WHERE game_id = ? AND puuid = ?
      GROUP BY participant_key, champion_name, team, is_local
      ORDER BY is_local DESC, team, champion_name
    `).all(gameId, puuid) as TrackRange[]
    const participants: TrackRange[] = []
    const validKeys = new Set<string>()
    const conflicts: TrackRange[] = []
    for (const track of tracks) {
      if (!limits.accepts(track)) {
        conflicts.push(track)
        continue
      }
      if (track.chunkStartMs > limits.endMs) continue
      // A verified Practice owner can appear under both the display name
      // and the asset alias of the same champion after a reconnect.
      if (limits.practice && track.isLocal && validKeys.has(track.participantKey)) continue
      participants.push(track)
      validKeys.add(track.participantKey)
    }
    // A cached segment has a participant key but no champion. A later
    // capture may reuse the owner's key for another champion. Preserve
    // disjoint, valid stretches and standalone legacy paths without chunks.
    const segments = rows.filter((row) => {
      if (row.endTimeMs > limits.endMs) return false
      return !conflicts.some((track) => {
        if (track.participantKey !== row.participantKey) return false
        if (!validKeys.has(row.participantKey)) return true
        // Match the rounding used by replacePathSegments at both endpoints.
        return Math.round(track.chunkStartMs) <= row.endTimeMs &&
          Math.round(track.chunkEndMs) >= row.startTimeMs
      })
    })
    return {
      analysis: run ? {
        analysisId: run.analysisId,
        gameId: run.gameId,
        puuid: run.puuid,
        inputHash: run.inputHash,
        graphVersion: run.graphVersion,
        modelVersion: run.modelVersion,
        status: run.status,
        coverage: parseJson(run.coverageJson, {}),
        createdAt: run.createdAt,
        completedAt: run.completedAt ?? undefined,
        errorCode: run.errorCode ?? undefined,
      } : undefined,
      participants: participants.map((participant) => ({
        participantKey: participant.participantKey,
        championName: participant.championName,
        team: participant.team,
        isLocal: participant.isLocal === 1,
      })),
      segments: segments.map((row) => ({
        gameId,
        participantKey: row.participantKey,
        startTimeMs: row.startTimeMs,
        endTimeMs: row.endTimeMs,
        kind: row.kind,
        points: parseJson(row.pointsJson, []),
        pointTimesMs: row.pointTimesJson
          ? parseJson(row.pointTimesJson, [])
          : undefined,
        confidence: row.confidence,
        uncertaintyRadius: row.uncertaintyJson
          ? parseJson(row.uncertaintyJson, [])
          : undefined,
        inferenceMode: row.inferenceMode ?? undefined,
        modelVersion: row.modelVersion,
      })),
      campClears: this.listCampClears(gameId, puuid, limits.endMs),
    }
  }

  flushAll() {
    for (const [key, buffer] of [...this.trackBuffers]) this.flushTrack(key, buffer)
  }

  private flushTrack(key: string, buffer: TrackBuffer) {
    if (buffer.observations.length === 0) {
      this.trackBuffers.delete(key)
      return
    }
    const first = buffer.observations[0]
    const encoded = encodeTrackChunk(buffer.observations)
    this.db.prepare(`
      INSERT OR REPLACE INTO champion_track_chunks
        (game_id, puuid, participant_key, champion_name, team, is_local,
         chunk_start_ms, chunk_end_ms, point_count, encoding,
         uncompressed_bytes, compressed_bytes, payload_sha256, payload,
         detector_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      first.gameId,
      buffer.puuid,
      first.participantKey,
      first.championName,
      first.team,
      first.isLocal ? 1 : 0,
      encoded.startTimeMs,
      encoded.endTimeMs,
      encoded.pointCount,
      encoded.encoding,
      encoded.uncompressedBytes,
      encoded.compressedBytes,
      encoded.sha256,
      encoded.payload,
      first.detectorVersion,
    )
    this.trackBuffers.delete(key)
  }
}
