import type { Database } from "better-sqlite3"
import { createHash } from "node:crypto"
import { canonicalJson } from "./json-body-codec.js"
import { ARENA_QUEUE_IDS, URF_QUEUE_IDS, isArenaMatch } from "../../../src/shared/league-queues.js"
import {
  repairTimelineRoster,
  TIMELINE_MAPPER_VERSION,
  type CompactTimeline,
} from "../riot/timeline-mapper.js"

export type TimelineSource = "league_client" | "match_v5"
export type TimelineSourceStatus =
  | "pending"
  | "loading"
  | "ready"
  | "unavailable"
  | "error"

export interface TimelineSourceCandidate {
  gameId?: number
  puuid?: string
  source: TimelineSource
  sourceMatchId?: string | null
  mapperVersion: number
  status: TimelineSourceStatus
  dataJson?: string | null
  dataSha256?: string | null
  sourcePayloadSha256?: string | null
  capturedAt: number
  fetchedAt?: number | null
  error?: string | null
  updatedAt?: number
}

export interface SelectedTimeline extends TimelineSourceCandidate {
  gameId: number
  puuid: string
  status: "ready"
  dataJson: string
  dataSha256: string
  summary: CompactTimeline
}

export interface TimelineState {
  status: "not_requested" | TimelineSourceStatus
  summary?: CompactTimeline
  /** A live recording can provide deaths before the League timeline is available. */
  recordedLifeIntervals?: CompactTimeline["participantLifeIntervals"]
  error?: string
  fetchedAt?: number
}

const AUTHORITY: Record<TimelineSource, number> = {
  // Match-V5 is Riot's canonical post-game artifact. The local endpoint is a
  // valuable keyless fallback but has repeatedly omitted/duplicated fields.
  match_v5: 0,
  league_client: 1,
}

function assertSourceIdentity(input: {
  gameId: number
  source: TimelineSource
  sourceMatchId: string
}): void {
  if (!input.sourceMatchId.trim()) throw new Error("timeline_source_match_id_required")
  if (input.source === "league_client" &&
      input.sourceMatchId !== String(input.gameId)) {
    throw new Error("timeline_lcu_source_identity_mismatch")
  }
}

export function selectTimelineSource(
  candidates: readonly TimelineSourceCandidate[],
  mapperVersion = TIMELINE_MAPPER_VERSION,
): TimelineSourceCandidate | undefined {
  return candidates.filter((candidate) => candidate.mapperVersion === mapperVersion &&
    candidate.status === "ready" && candidate.dataJson)
    .sort((left, right) => AUTHORITY[left.source] - AUTHORITY[right.source] ||
      right.capturedAt - left.capturedAt)[0]
}

export function timelineEvidenceCounts(timeline: CompactTimeline) {
  return {
    version: 1,
    ...(timeline.evidenceCoverage?.liveCaptureChecked ? { liveCaptureChecked: true } : {}),
    participants: {
      expected: null,
      observed: timeline.frames[0]?.participants.length ?? 0,
      missingTeams: timeline.frames.some((frame) => frame.participants.some((row) => !row.teamId)),
    },
    frames: {
      total: timeline.frames.length,
      economy: timeline.frames.length,
      progression: timeline.frames.length,
      farm: timeline.frames.length,
      position: timeline.frames.filter((frame) =>
        frame.participants.some((participant) => participant.position)).length,
    },
    events: {
      championKill: timeline.events.filter((event) => event.type === "CHAMPION_KILL").length,
      item: timeline.events.filter((event) => event.category === "item").length,
      neutralObjective: timeline.events.filter((event) =>
        event.type === "ELITE_MONSTER_KILL").length,
      structure: timeline.events.filter((event) =>
        event.type === "BUILDING_KILL" || event.type === "TURRET_PLATE_DESTROYED").length,
      ward: timeline.events.filter((event) => event.category === "vision").length,
      levelExact: timeline.events.filter((event) =>
        event.category === "level" && !event.approximate).length,
      gameEnd: timeline.events.filter((event) => event.category === "game").length,
      augmentSelection: 0,
      unknownVariant: 0,
    },
  }
}

export function timelineSourceMetadata(timeline: CompactTimeline) {
  const dataJson = canonicalJson(timeline)
  return {
    dataJson,
    dataSha256: createHash("sha256").update(dataJson).digest("hex"),
    eventCategoriesJson: canonicalJson(
      [...new Set(timeline.events.map((event) => event.category))].sort(),
    ),
    evidenceCountsJson: canonicalJson(timelineEvidenceCounts(timeline)),
  }
}

function selectedRow(row: Omit<SelectedTimeline, "summary"> | undefined): SelectedTimeline | undefined {
  if (!row) return undefined
  return { ...row, summary: JSON.parse(row.dataJson) as CompactTimeline }
}

/**
 * Owns the single timeline-source contract used by review, records, analytics,
 * and Grade/RVI. `selected_match_timelines` is a schema-owned current-source
 * view, while raw remapping evidence remains in `match_source_payloads`.
 */
export class TimelineRepository {
  constructor(private readonly db: Database) {}

  selected(gameId: number, puuid: string): SelectedTimeline | undefined {
    const row = this.db.prepare(`
      SELECT game_id AS gameId, puuid, source,
             source_match_id AS sourceMatchId,
             mapper_version AS mapperVersion, status,
             data_json AS dataJson, data_sha256 AS dataSha256,
             source_payload_sha256 AS sourcePayloadSha256,
             captured_at AS capturedAt, fetched_at AS fetchedAt,
             last_error AS error, updated_at AS updatedAt
      FROM selected_match_timelines
      WHERE game_id = ? AND puuid = ?
    `).get(gameId, puuid) as Omit<SelectedTimeline, "summary"> | undefined
    return selectedRow(row)
  }

  source(
    gameId: number,
    puuid: string,
    source: TimelineSource,
  ): TimelineSourceCandidate | undefined {
    return this.db.prepare(`
      SELECT game_id AS gameId, puuid, source,
             source_match_id AS sourceMatchId,
             mapper_version AS mapperVersion, status,
             data_json AS dataJson, data_sha256 AS dataSha256,
             source_payload_sha256 AS sourcePayloadSha256,
             captured_at AS capturedAt, fetched_at AS fetchedAt,
             last_error AS error, updated_at AS updatedAt
      FROM match_timeline_sources
      WHERE game_id = ? AND puuid = ? AND source = ?
    `).get(gameId, puuid, source) as TimelineSourceCandidate | undefined
  }

  state(gameId: number, puuid: string): TimelineState {
    const selected = this.selected(gameId, puuid)
    if (selected) {
      return {
        status: "ready",
        summary: selected.summary,
        fetchedAt: selected.fetchedAt ?? selected.capturedAt,
      }
    }
    const local = this.source(gameId, puuid, "league_client")
    if (!local || local.mapperVersion !== TIMELINE_MAPPER_VERSION) {
      return { status: "not_requested" }
    }
    return {
      status: local.status,
      error: local.error ?? undefined,
      fetchedAt: local.fetchedAt ?? undefined,
    }
  }

  listSelected(puuid: string): SelectedTimeline[] {
    const rows = this.db.prepare(`
      SELECT game_id AS gameId, puuid, source,
             source_match_id AS sourceMatchId,
             mapper_version AS mapperVersion, status,
             data_json AS dataJson, data_sha256 AS dataSha256,
             source_payload_sha256 AS sourcePayloadSha256,
             captured_at AS capturedAt, fetched_at AS fetchedAt,
             last_error AS error, updated_at AS updatedAt
      FROM selected_match_timelines
      WHERE puuid = ?
      ORDER BY game_id
    `).all(puuid) as Array<Omit<SelectedTimeline, "summary">>
    return rows.map((row) => selectedRow(row)!)
  }

  countSelected(puuid: string): number {
    return Number((this.db.prepare(`
      SELECT COUNT(*) AS count FROM selected_match_timelines WHERE puuid = ?
    `).get(puuid) as { count: number }).count)
  }

  /** A mapper upgrade can discard derived rows while retaining raw history.
   * Only consider payloads that could improve the current source selection. */
  remappingCandidates(gameId: number, puuid: string) {
    return this.db.prepare(`
      SELECT raw.source, raw.source_match_id AS sourceMatchId, raw.sha256,
             raw.fetched_at AS fetchedAt, m.duration_secs AS durationSecs,
             m.queue_id AS queueId, m.game_mode AS gameMode
      FROM matches m
      JOIN match_source_payloads raw
        ON raw.owner_puuid = m.puuid AND raw.game_id = m.game_id
      WHERE m.game_id = ? AND m.puuid = ? AND raw.kind = 'timeline'
        AND ((raw.source = 'match_v5' AND raw.source_match_id = m.riot_match_id)
          OR (raw.source = 'league_client' AND raw.source_match_id = CAST(m.game_id AS TEXT)))
        AND (raw.mapping_status IN ('mapped', 'pending') OR raw.mapper_version < ?
          -- Older releases marked valid input as unmappable on write contention.
          OR (raw.mapping_status = 'unmappable' AND raw.mapping_error = 'database is locked'))
        AND NOT EXISTS (
          SELECT 1 FROM selected_match_timelines selected
          WHERE selected.game_id = m.game_id AND selected.puuid = m.puuid
            AND (selected.source = 'match_v5' OR selected.source = raw.source)
        )
      ORDER BY CASE raw.source WHEN 'match_v5' THEN 0 ELSE 1 END,
               raw.fetched_at DESC, raw.rowid DESC
    `).all(gameId, puuid, TIMELINE_MAPPER_VERSION) as Array<{
      source: TimelineSource
      sourceMatchId: string
      sha256: string
      fetchedAt: number
      durationSecs: number
      queueId: number
      gameMode: string
    }>
  }

  /** Pre-fix compact timelines did not record whether the roster was mapped.
   * Enumerate IDs only. The caller checks these incrementally once per account. */
  legacyRosterCandidates(puuid: string): number[] {
    return (this.db.prepare(`
      SELECT game_id AS gameId FROM selected_match_timelines
      WHERE puuid = ? AND json_extract(evidence_counts_json, '$.participants.missingTeams') IS NOT 0
      ORDER BY game_id DESC
    `).all(puuid) as { gameId: number }[]).map((row) => row.gameId)
  }

  /** A previously joined capture can be repaired only from its own retained
   * payload. Never replace a selected Match-V5 timeline with the local feed. */
  legacyCaptureSources(puuid: string, gameId?: number) {
    return this.db.prepare(`
      SELECT t.game_id AS gameId, t.source, t.source_match_id AS sourceMatchId,
             t.source_payload_sha256 AS sha256, t.captured_at AS capturedAt,
             COALESCE(t.fetched_at, t.captured_at) AS fetchedAt,
             m.duration_secs AS durationSecs, m.queue_id AS queueId, m.game_mode AS gameMode,
             json_extract(t.data_json, '$.evidenceCoverage.incompleteSupplementalKillEvents') AS unresolved
      FROM selected_match_timelines t JOIN matches m USING(game_id, puuid)
      WHERE t.puuid = ? ${gameId === undefined ? "" : "AND t.game_id = ?"}
        AND t.source = 'league_client' AND t.source_match_id = CAST(t.game_id AS TEXT)
        AND t.source_payload_sha256 IS NOT NULL
        AND json_extract(t.evidence_counts_json, '$.liveCaptureChecked') IS NOT 1
        AND EXISTS (SELECT 1 FROM live_game_snapshots s
                    WHERE s.puuid = t.puuid AND s.game_id = t.game_id)
      ORDER BY m.played_at DESC
    `).all(...(gameId === undefined ? [puuid] : [puuid, gameId])) as Array<{
      gameId: number
      source: "league_client"
      sourceMatchId: string
      sha256: string
      capturedAt: number
      fetchedAt: number
      durationSecs: number
      queueId: number
      gameMode: string
      unresolved?: number
    }>
  }

  /** Update derived data only. Source identity, raw links and capture dates
   * remain those of the original observation, including after offline repair. */
  repairRoster(gameId: number, puuid: string): CompactTimeline | undefined {
    const source = this.db.prepare(`
      SELECT t.source, t.data_json AS dataJson, t.data_sha256 AS dataSha256,
             m.queue_id AS queueId, m.game_mode AS gameMode
      FROM selected_match_timelines t
      JOIN matches m ON m.game_id = t.game_id AND m.puuid = t.puuid
      WHERE t.game_id = ? AND t.puuid = ?
        AND json_extract(t.evidence_counts_json, '$.participants.missingTeams') IS NOT 0
    `).get(gameId, puuid) as {
      source: TimelineSource; dataJson: string; dataSha256: string; queueId: number; gameMode: string
    } | undefined
    if (!source) return
    const timeline = JSON.parse(source.dataJson) as CompactTimeline
    // A normal legacy row needs no additional participant query or rewrite.
    if (!Array.isArray(timeline.frames) || !Array.isArray(timeline.events) ||
        !Array.isArray(timeline.turningPoints) ||
        timeline.frames.some((frame) => !Array.isArray(frame?.participants))) return
    if (!isArenaMatch(source) && !timeline.frames.some((frame) =>
      frame.participants.some((row) => !row.teamId) ||
      (frame.teamGoldComplete === true && frame.participants.length !== 10))) return
    if (createHash("sha256").update(source.dataJson).digest("hex") !== source.dataSha256) return
    const participants = this.db.prepare(`
      SELECT participant_id AS id, team_id AS team FROM match_participants
      WHERE game_id = ? AND puuid = ?
    `).all(gameId, puuid) as { id: number; team: number }[]
    const teams = new Map(participants.map(({ id, team }) => [id, team]))
    const repaired = repairTimelineRoster(timeline, teams, source)
    if (!repaired) return
    const metadata = timelineSourceMetadata(repaired)
    this.db.prepare(`
      UPDATE match_timeline_sources
      SET data_json = ?, data_sha256 = ?, evidence_counts_json = ?, updated_at = ?
      WHERE game_id = ? AND puuid = ? AND source = ?
    `).run(metadata.dataJson, metadata.dataSha256, metadata.evidenceCountsJson,
      Date.now(), gameId, puuid, source.source)
    return repaired
  }

  persistReady(input: {
    gameId: number
    puuid: string
    source: TimelineSource
    sourceMatchId: string
    mapperVersion: number
    timeline: CompactTimeline
    sourcePayloadSha256?: string
    capturedAt: number
    fetchedAt?: number
    updatedAt?: number
  }): void {
    assertSourceIdentity(input)
    if (input.sourcePayloadSha256) {
      const payload = this.db.prepare(`
        SELECT 1 AS present FROM match_source_payloads
        WHERE owner_puuid = ? AND source = ? AND source_match_id = ?
          AND kind = 'timeline' AND encoding = 'gzip_json_v1' AND sha256 = ?
      `).get(
        input.puuid,
        input.source,
        input.sourceMatchId,
        input.sourcePayloadSha256,
      ) as { present: 1 } | undefined
      if (!payload) throw new Error("timeline_source_payload_link_invalid")
    }
    const metadata = timelineSourceMetadata(input.timeline)
    this.db.prepare(`
      INSERT INTO match_timeline_sources
        (game_id, puuid, source, source_match_id, mapper_version, status,
         data_json, data_sha256, event_categories_json, evidence_counts_json,
         source_payload_sha256, captured_at, fetched_at, last_error, updated_at)
      VALUES (?, ?, ?, ?, ?, 'ready', ?, ?, ?, ?, ?, ?, ?, NULL, ?)
      ON CONFLICT(game_id, puuid, source) DO UPDATE SET
        source_match_id = excluded.source_match_id,
        mapper_version = excluded.mapper_version,
        status = 'ready', data_json = excluded.data_json,
        data_sha256 = excluded.data_sha256,
        event_categories_json = excluded.event_categories_json,
        evidence_counts_json = excluded.evidence_counts_json,
        source_payload_sha256 = excluded.source_payload_sha256,
        captured_at = excluded.captured_at,
        fetched_at = excluded.fetched_at,
        last_error = NULL, updated_at = excluded.updated_at
    `).run(
      input.gameId, input.puuid, input.source, input.sourceMatchId,
      input.mapperVersion, metadata.dataJson, metadata.dataSha256,
      metadata.eventCategoriesJson, metadata.evidenceCountsJson,
      input.sourcePayloadSha256 ?? null, input.capturedAt,
      input.fetchedAt ?? input.capturedAt, input.updatedAt ?? Date.now(),
    )
  }

  persistStatus(input: {
    gameId: number
    puuid: string
    source: TimelineSource
    sourceMatchId: string
    mapperVersion: number
    status: Exclude<TimelineSourceStatus, "ready">
    capturedAt: number
    fetchedAt?: number
    error?: string
    updatedAt?: number
  }): void {
    assertSourceIdentity(input)
    const evidenceJson = canonicalJson({
      version: 1,
      ...(input.error ? { reason: input.error } : {}),
    })
    this.db.prepare(`
      INSERT INTO match_timeline_sources
        (game_id, puuid, source, source_match_id, mapper_version, status,
         data_json, data_sha256, event_categories_json, evidence_counts_json,
         source_payload_sha256, captured_at, fetched_at, last_error, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, '[]', ?, NULL, ?, ?, ?, ?)
      ON CONFLICT(game_id, puuid, source) DO UPDATE SET
        source_match_id = excluded.source_match_id,
        mapper_version = excluded.mapper_version,
        status = excluded.status,
        data_json = NULL, data_sha256 = NULL, source_payload_sha256 = NULL,
        event_categories_json = '[]', evidence_counts_json = excluded.evidence_counts_json,
        captured_at = MAX(match_timeline_sources.captured_at, excluded.captured_at),
        fetched_at = COALESCE(excluded.fetched_at, match_timeline_sources.fetched_at),
        last_error = excluded.last_error,
        updated_at = excluded.updated_at
      -- An attempted upgrade is not a replacement for a usable source.
      -- The selection view independently enforces current mapper versions.
      WHERE match_timeline_sources.status <> 'ready'
    `).run(
      input.gameId, input.puuid, input.source, input.sourceMatchId,
      input.mapperVersion, input.status, evidenceJson, input.capturedAt,
      input.fetchedAt ?? null, input.error ?? null, input.updatedAt ?? Date.now(),
    )
  }

  staleLocalReadyGames(puuid: string): number[] {
    return (this.db.prepare(`
      SELECT game_id AS gameId
      FROM match_timeline_sources
      WHERE puuid = ? AND source = 'league_client' AND status = 'ready'
        AND mapper_version <> ?
      ORDER BY game_id
    `).all(puuid, TIMELINE_MAPPER_VERSION) as { gameId: number }[])
      .map((row) => row.gameId)
  }

  captureCandidates(puuid: string, staleLoadingBefore: number, limit: number): number[] {
    return (this.db.prepare(`
      SELECT m.game_id AS gameId
      FROM matches m
      LEFT JOIN match_timeline_sources local
        ON local.game_id = m.game_id AND local.puuid = m.puuid
       AND local.source = 'league_client'
      LEFT JOIN selected_match_timelines selected
        ON selected.game_id = m.game_id AND selected.puuid = m.puuid
      WHERE m.puuid = ? AND (
        m.mode_family IN ('sr', 'aram', 'classic') OR m.mode = 'urf' OR
        m.queue_id IN (${[...URF_QUEUE_IDS, ...ARENA_QUEUE_IDS].join(", ")}) OR m.game_mode IN ('CHERRY', 'URF', 'ARURF')
      )
        AND m.is_matched = 1 AND selected.game_id IS NULL
        AND EXISTS (
          SELECT 1 FROM match_participants p
          WHERE p.game_id = m.game_id AND p.puuid = m.puuid AND p.is_player = 1
        )
        AND (
          local.game_id IS NULL OR local.mapper_version <> ? OR
          local.status IN ('pending', 'error') OR
          (local.status = 'loading' AND local.updated_at <= ?)
        )
      ORDER BY m.played_at DESC
      LIMIT ?
    `).all(puuid, TIMELINE_MAPPER_VERSION, staleLoadingBefore, limit) as { gameId: number }[])
      .map((row) => row.gameId)
  }
}
