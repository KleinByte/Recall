import type { Database } from "better-sqlite3"
import type {
  LiveGameEvent,
  LiveGamePlayer,
  LiveGameSnapshot,
} from "../game-client.js"
import type {
  CompactTimeline,
  CompactTimelineEvent,
} from "../riot/timeline-mapper.js"
import type { ParticipantRow } from "../matches/types.js"
import { resolvePosition } from "../matches/position.js"
import { deriveParticipantLifeIntervals } from "../matches/participant-life-intervals.js"
import { liveParticipantLookup } from "../matches/live-participant.js"
import {
  decodeStoredJsonBody,
  gzipCanonicalJsonV1,
  type StoredJsonBodyRow,
} from "./json-body-codec.js"

const PERIODIC_SNAPSHOT_MS = 15_000
const CLOCK_SKEW_MS = 60_000

interface CaptureTiming {
  playedAt: number
  durationMs: number
  durationQuality: string | null
  endedAt: number | null
  nextGameAt: number | null
}

// Legacy captures could survive a missed game-end event. Compare the inferred
// start to the match window, since played_at may include the loading screen.
// Relative clocks cannot establish a conflict with a wall-clock timestamp.
function outsideMatch(timing: CaptureTiming | undefined, capturedAt: number, elapsedMs: number) {
  if (!timing || timing.playedAt < 1e12 || capturedAt < 1e12) return false
  const { playedAt, durationMs, endedAt, nextGameAt } = timing
  if (capturedAt < playedAt - CLOCK_SKEW_MS ||
      (nextGameAt && capturedAt > nextGameAt + CLOCK_SKEW_MS)) return true
  if (durationMs <= 0 || timing.durationQuality === "inconsistent" || timing.durationQuality === "invalid") return false
  const latest = Math.max(playedAt + durationMs, endedAt ?? 0)
  return capturedAt - elapsedMs > latest + CLOCK_SKEW_MS ||
    elapsedMs > durationMs + CLOCK_SKEW_MS
}

export interface LiveCaptureParticipant {
  participantId: number
  teamId: number
  isPlayer: number
  summonerName?: string
}

export interface StoredLiveGameSnapshot extends Omit<LiveGameSnapshot, "events"> {
  reason: "first" | "periodic" | "state_change"
}

interface CaptureState {
  gameTimeMs: number
  stateFingerprint: string
}

function identity(value?: string) {
  return value?.trim().toLocaleLowerCase()
}

function playerIdentity(player: LiveGamePlayer) {
  return identity(player.riotId) ??
    `${player.team}:${player.championName.toLocaleLowerCase()}:${player.isLocal ? "local" : "remote"}`
}

function itemCounts(player: LiveGamePlayer) {
  const counts = new Map<number, number>()
  for (const item of player.items) {
    counts.set(item.itemId, (counts.get(item.itemId) ?? 0) + item.count)
  }
  return counts
}

/** Only changes that need sub-15-second timing force an immediate snapshot. */
function stateFingerprint(snapshot: Omit<LiveGameSnapshot, "events">) {
  return JSON.stringify({
    players: [...snapshot.allies, ...snapshot.enemies]
      .map((player) => ({
        id: playerIdentity(player),
        position: player.position,
        level: player.level,
        isDead: player.isDead,
        items: [...itemCounts(player)].sort((left, right) => left[0] - right[0]),
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    // Full runes are exposed only for the active player. Including their ids
    // makes the first complete page durable even if the port initially came
    // online with a partial Active Player response.
    runes: snapshot.activePlayer?.runes,
  })
}

type RuneStampParticipant = Pick<
  ParticipantRow,
  "isPlayer" | "perkPrimaryStyle" | "perkSubStyle" | "perks" | "runeSelections"
>

function withoutEvents(snapshot: LiveGameSnapshot): Omit<LiveGameSnapshot, "events"> {
  const { events: _events, ...stored } = snapshot
  return stored
}

const SNAPSHOT_BODY_SELECT = `
  snapshot_encoding AS snapshotEncoding,
  snapshot_uncompressed_bytes AS snapshotUncompressedBytes,
  snapshot_compressed_bytes AS snapshotCompressedBytes,
  snapshot_sha256 AS snapshotSha256,
  snapshot_payload AS snapshotPayload
`

function parseSnapshot(row: StoredJsonBodyRow): Omit<LiveGameSnapshot, "events"> {
  return decodeStoredJsonBody(row).value as Omit<LiveGameSnapshot, "events">
}

function hasActivePlayerStatRunes(snapshot: Omit<LiveGameSnapshot, "events">) {
  return (snapshot.activePlayer?.runes?.statRuneIds.length ?? 0) > 0 ? 1 : 0
}

function eventId(prefix: string, values: Array<string | number>) {
  return `${prefix}:${values.join(":")}`
}

/** Join at most one live event to each post-game kill. A timestamp alone
 * cannot disambiguate simultaneous deaths or overrule an identified player. */
function joinLiveKills(recorded: CompactTimelineEvent[], live: CompactTimelineEvent[]) {
  const available = recorded.filter((entry) => entry.type === "CHAMPION_KILL")
  const joined = new Map<CompactTimelineEvent, CompactTimelineEvent>()
  const priority = (entry: CompactTimelineEvent) =>
    (entry.targetId ? 2 : 0) + (entry.participantId ? 1 : 0)
  for (const event of live.sort((a, b) => priority(b) - priority(a))) {
    const candidates = available.filter((entry) =>
      !joined.has(entry) && Math.abs(entry.timestamp - event.timestamp) <= 2_000 &&
      (!event.targetId || !entry.targetId || event.targetId === entry.targetId) &&
      (!event.participantId || !entry.participantId || event.participantId === entry.participantId),
    )
    const sameVictim = event.targetId
      ? candidates.filter((entry) => entry.targetId === event.targetId)
      : []
    const matches = sameVictim.length ? sameVictim : candidates
    if (matches.length !== 1) continue
    const [entry] = matches
    joined.set(entry, {
      ...entry,
      participantId: entry.participantId ?? event.participantId,
      assistingParticipantIds: entry.assistingParticipantIds ?? event.assistingParticipantIds,
      teamId: entry.teamId ?? event.teamId,
      targetId: entry.targetId ?? event.targetId,
      actorName: entry.actorName ?? event.actorName,
      targetName: entry.targetName ?? event.targetName,
    })
  }
  return joined
}

export class LiveGameCaptureRepository {
  private readonly state = new Map<string, CaptureState>()
  private readonly seenEventIds = new Map<string, Set<number>>()

  constructor(private readonly db: Database) {}

  private timing(gameId: number, puuid: string): CaptureTiming | undefined {
    return this.db.prepare(`
      SELECT m.played_at AS playedAt, m.duration_secs * 1000 AS durationMs, m.duration_quality AS durationQuality,
             m.game_end_timestamp AS endedAt,
             (SELECT MIN(n.played_at) FROM matches n
              WHERE n.puuid = m.puuid AND n.played_at > m.played_at) AS nextGameAt
      FROM matches m WHERE m.game_id = ? AND m.puuid = ?
    `).get(gameId, puuid) as CaptureTiming | undefined
  }

  record(gameId: number, puuid: string, snapshot: LiveGameSnapshot) {
    if (!snapshot.available || !Number.isFinite(snapshot.gameTime)) {
      return { snapshotWritten: false, eventsWritten: 0 }
    }

    const key = `${gameId}:${puuid}`
    const gameTimeMs = Math.max(0, Math.round(snapshot.gameTime * 1_000))
    const stored = withoutEvents(snapshot)
    const fingerprint = stateFingerprint(stored)
    const previous = this.state.get(key) ?? this.readLatestState(gameId, puuid)
    const stateChanged = previous?.stateFingerprint !== fingerprint
    const periodic = previous === undefined ||
      gameTimeMs - previous.gameTimeMs >= PERIODIC_SNAPSHOT_MS
    const reason = previous === undefined
      ? "first"
      : stateChanged
        ? "state_change"
        : "periodic"
    let snapshotWritten = false

    if (stateChanged || periodic) {
      const encoded = gzipCanonicalJsonV1(stored)
      snapshotWritten = this.db.prepare(
        `INSERT OR IGNORE INTO live_game_snapshots
         (game_id, puuid, game_time_ms, captured_at, reason,
          has_active_player_stat_runes, snapshot_encoding, snapshot_uncompressed_bytes,
          snapshot_compressed_bytes, snapshot_sha256, snapshot_payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        gameId,
        puuid,
        gameTimeMs,
        snapshot.updatedAt,
        reason,
        hasActivePlayerStatRunes(stored),
        encoded.encoding,
        encoded.uncompressedBytes,
        encoded.compressedBytes,
        encoded.sha256,
        encoded.payload,
      ).changes > 0
      this.state.set(key, { gameTimeMs, stateFingerprint: fingerprint })
    }

    const insertEvent = this.db.prepare(
      `INSERT OR IGNORE INTO live_game_events
       (game_id, puuid, event_id, event_time_ms, event_name, captured_at, event_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    let seen = this.seenEventIds.get(key)
    if (!seen) {
      seen = new Set((this.db.prepare(
        `SELECT event_id AS eventId FROM live_game_events
         WHERE game_id = ? AND puuid = ?`,
      ).all(gameId, puuid) as { eventId: number }[]).map((row) => row.eventId))
      this.seenEventIds.set(key, seen)
    }
    let eventsWritten = 0
    for (const event of snapshot.events) {
      if (seen.has(event.id)) continue
      eventsWritten += insertEvent.run(
        gameId,
        puuid,
        event.id,
        Math.max(0, Math.round(event.time * 1_000)),
        event.name,
        snapshot.updatedAt,
        JSON.stringify(event),
      ).changes
      seen.add(event.id)
    }

    return { snapshotWritten, eventsWritten }
  }

  listSnapshots(gameId: number, puuid: string): StoredLiveGameSnapshot[] {
    return this.captureSnapshots(gameId, puuid).snapshots
  }

  /** Scoreboard repair usually needs only the final frame. Decode on demand,
   * and keep older frames available if the last response was incomplete. */
  private *recentSnapshots(gameId: number, puuid: string) {
    const timing = this.timing(gameId, puuid)
    const rows = this.db.prepare(`
      SELECT captured_at AS capturedAt, game_time_ms AS gameTimeMs, ${SNAPSHOT_BODY_SELECT}
      FROM live_game_snapshots WHERE game_id = ? AND puuid = ? ORDER BY game_time_ms DESC
    `).iterate(gameId, puuid) as Iterable<StoredJsonBodyRow & { capturedAt: number; gameTimeMs: number }>
    for (const row of rows) {
      if (!outsideMatch(timing, row.capturedAt, row.gameTimeMs)) yield parseSnapshot(row)
    }
  }

  /** Probe old recordings without decoding full snapshots on every startup. */
  hasClockConflict(gameId: number, puuid: string) {
    const timing = this.timing(gameId, puuid)
    if (!timing) return false
    const rows = this.db.prepare(`
      SELECT captured_at AS capturedAt, game_time_ms AS elapsed FROM live_game_snapshots
      WHERE game_id = ? AND puuid = ?
    `).all(gameId, puuid) as { capturedAt: number; elapsed: number }[]
    return rows.some((row) => outsideMatch(timing, row.capturedAt, row.elapsed))
  }

  /** Keep the raw recording intact even if a previous game ID outlived its match. */
  captureSnapshots(gameId: number, puuid: string, timing = this.timing(gameId, puuid)) {
    const rows = this.db.prepare(
      `SELECT reason, captured_at AS capturedAt, game_time_ms AS gameTimeMs, ${SNAPSHOT_BODY_SELECT}
       FROM live_game_snapshots
       WHERE game_id = ? AND puuid = ?
       ORDER BY game_time_ms`,
    ).all(gameId, puuid) as Array<StoredJsonBodyRow & {
      reason: StoredLiveGameSnapshot["reason"]
      capturedAt: number
      gameTimeMs: number
    }>
    const snapshots = rows.filter((row) => !outsideMatch(timing, row.capturedAt, row.gameTimeMs))
      .map((row) => ({ ...parseSnapshot(row), reason: row.reason }))
    return { snapshots, excluded: rows.length - snapshots.length }
  }

  listEvents(gameId: number, puuid: string, timing = this.timing(gameId, puuid)): LiveGameEvent[] {
    return (this.db.prepare(
      `SELECT event_json AS eventJson, captured_at AS capturedAt, event_time_ms AS eventTimeMs
       FROM live_game_events
       WHERE game_id = ? AND puuid = ?
       ORDER BY event_time_ms, event_id`,
    ).all(gameId, puuid) as { eventJson: string; capturedAt: number; eventTimeMs: number }[])
      .filter((row) => !outsideMatch(timing, row.capturedAt, row.eventTimeMs))
      .map((row) => JSON.parse(row.eventJson) as LiveGameEvent)
  }

  /**
   * Applies the documented in-game position to the post-game scoreboard.
   *
   * The LCU match-history payload can omit or misclassify the enemy team's
   * lane, while Live Client Data exposes a canonical position for every
   * player. Prefer the latest captured value and match remote players by Riot
   * ID; the local player has an explicit marker and does not depend on a name.
   */
  stampPositions(gameId: number | undefined, puuid: string, rows: ParticipantRow[]) {
    if (!gameId || rows.length === 0) return 0

    const snapshot = this.recentSnapshots(gameId, puuid).find((entry) =>
      [...entry.allies, ...entry.enemies].some((player) =>
        resolvePosition(undefined, player.position) !== undefined,
      ),
    )
    if (!snapshot) return 0

    const players = [...snapshot.allies, ...snapshot.enemies]
    const localPosition = players.find((player) => player.isLocal)?.position
    const byName = liveParticipantLookup(rows)
    const positions = new Map(players.flatMap((player) => {
      const row = byName(player.riotId)
      const position = resolvePosition(undefined, player.position)
      return !player.isLocal && row && position ? [[row, position] as const] : []
    }))

    let stamped = 0
    for (const row of rows) {
      const position = row.isPlayer === 1
        ? resolvePosition(undefined, localPosition)
        : positions.get(row)
      if (!position) continue
      row.role = position
      stamped += 1
    }
    return stamped
  }

  /**
   * Adds the local player's full in-game rune page to an LCU scoreboard row.
   *
   * LCU match history supplies the six normal runes and their counters, but
   * omits the three bonus shards. Riot's documented Active Player feed keeps
   * the exact general and stat rune ids, so merge only missing slots and never
   * displace richer Match-V5 selections.
   */
  stampRunes(
    gameId: number | undefined,
    puuid: string,
    rows: RuneStampParticipant[],
  ) {
    if (!gameId || rows.length === 0) return 0

    const owner = rows.find((row) => row.isPlayer === 1)
    if (!owner) return 0
    let runePage: NonNullable<LiveGameSnapshot["activePlayer"]>["runes"]
    for (const snapshot of this.recentSnapshots(gameId, puuid)) {
      const page = snapshot.activePlayer?.runes
      if (page?.statRuneIds.length) {
        runePage = page
        break
      }
      if (page?.generalRuneIds.length) runePage ??= page
    }
    if (!runePage) return 0

    let changed = false
    if (owner.perkPrimaryStyle <= 0 && runePage.primaryStyleId) {
      owner.perkPrimaryStyle = runePage.primaryStyleId
      changed = true
    }
    if (owner.perkSubStyle <= 0 && runePage.secondaryStyleId) {
      owner.perkSubStyle = runePage.secondaryStyleId
      changed = true
    }

    const perks = Array.from({ length: 6 }, (_, index) => owner.perks[index] ?? 0)
    for (const [slot, id] of runePage.generalRuneIds.slice(0, 6).entries()) {
      if (perks[slot] > 0 || id <= 0) continue
      perks[slot] = id
      changed = true
    }
    owner.perks = perks

    const selections = [...(owner.runeSelections ?? [])]
    const occupiedSlots = new Set(selections.map((selection) => selection.slot))
    const addSelection = (runeId: number, slot: number) => {
      if (runeId <= 0 || occupiedSlots.has(slot)) return
      selections.push({ runeId, slot, var1: 0, var2: 0, var3: 0, kind: "modern" })
      occupiedSlots.add(slot)
      changed = true
    }
    runePage.generalRuneIds.slice(0, 6).forEach((id, slot) => addSelection(id, slot))
    runePage.statRuneIds.slice(0, 3).forEach((id, slot) => addSelection(id, 6 + slot))
    if (changed) owner.runeSelections = selections.sort((left, right) => left.slot - right.slot)

    return changed ? 1 : 0
  }

  /** Repairs lobbies captured before live positions were promoted post-game. */
  repairStoredPositions(puuid: string) {
    const games = this.db.prepare(
      `SELECT DISTINCT p.game_id AS gameId
       FROM match_participants p LEFT JOIN matches m USING (game_id, puuid)
       WHERE p.puuid = ? AND COALESCE(m.map_id, 0) NOT IN (12, 30)
         AND EXISTS (SELECT 1 FROM live_game_snapshots s
                     WHERE s.puuid = p.puuid AND s.game_id = p.game_id)`,
    ).all(puuid) as { gameId: number }[]
    const read = this.db.prepare(
      `SELECT participant_id AS participantId,
              is_player AS isPlayer,
              summoner_name AS summonerName,
              role
       FROM match_participants
       WHERE game_id = ? AND puuid = ?`,
    )
    const update = this.db.prepare(
      `UPDATE match_participants SET role = ?
       WHERE game_id = ? AND puuid = ? AND participant_id = ?`,
    )

    return this.db.transaction(() => {
      let repaired = 0
      for (const { gameId } of games) {
        const rows = read.all(gameId, puuid) as ParticipantRow[]
        if (rows.length === 0) continue
        const previous = new Map(rows.map((row) => [row.participantId, row.role]))
        this.stampPositions(gameId, puuid, rows)
        for (const row of rows) {
          if (!row.role || row.role === previous.get(row.participantId)) continue
          repaired += update.run(row.role, gameId, puuid, row.participantId).changes
        }
      }
      return repaired
    })()
  }

  /** Repairs a lobby that was stored before its captured in-game rune page. */
  repairStoredRunes(puuid: string) {
    const games = this.db.prepare(
      `SELECT DISTINCT participant.game_id AS gameId
       FROM match_participants participant
       WHERE participant.puuid = ? AND participant.is_player = 1
         AND (
           participant.rune_selections_json NOT LIKE '%"slot":6%'
           OR participant.rune_selections_json NOT LIKE '%"slot":7%'
           OR participant.rune_selections_json NOT LIKE '%"slot":8%'
         )
         AND EXISTS (
           SELECT 1 FROM live_game_snapshots snapshot
           WHERE snapshot.puuid = participant.puuid AND snapshot.game_id = participant.game_id
             AND snapshot.has_active_player_stat_runes = 1
         )`,
    ).all(puuid) as { gameId: number }[]
    const read = this.db.prepare(
      `SELECT participant_id AS participantId,
              is_player AS isPlayer,
              perk_primary_style AS perkPrimaryStyle,
              perk_sub_style AS perkSubStyle,
              perk0, perk1, perk2, perk3, perk4, perk5,
              rune_selections_json AS runeSelectionsJson
       FROM match_participants
       WHERE game_id = ? AND puuid = ?`,
    )
    const update = this.db.prepare(
      `UPDATE match_participants
       SET perk_primary_style = ?, perk_sub_style = ?,
           perk0 = ?, perk1 = ?, perk2 = ?, perk3 = ?, perk4 = ?, perk5 = ?,
           rune_selections_json = ?
       WHERE game_id = ? AND puuid = ? AND participant_id = ?`,
    )

    return this.db.transaction(() => {
      let repaired = 0
      for (const { gameId } of games) {
        const stored = read.all(gameId, puuid) as Array<{
          participantId: number
          isPlayer: number
          perkPrimaryStyle: number
          perkSubStyle: number
          perk0: number
          perk1: number
          perk2: number
          perk3: number
          perk4: number
          perk5: number
          runeSelectionsJson: string
        }>
        const rows = stored.map((row) => {
          let runeSelections: ParticipantRow["runeSelections"] = []
          try {
            runeSelections = JSON.parse(row.runeSelectionsJson) as ParticipantRow["runeSelections"]
          } catch {
            runeSelections = []
          }
          return {
            ...row,
            perks: [row.perk0, row.perk1, row.perk2, row.perk3, row.perk4, row.perk5],
            runeSelections,
          }
        })
        if (this.stampRunes(gameId, puuid, rows) === 0) continue
        const owner = rows.find((row) => row.isPlayer === 1)
        if (!owner) continue
        repaired += update.run(
          owner.perkPrimaryStyle,
          owner.perkSubStyle,
          ...owner.perks,
          JSON.stringify(owner.runeSelections ?? []),
          gameId,
          puuid,
          owner.participantId,
        ).changes
      }
      return repaired
    })()
  }

  enrichTimeline(
    gameId: number,
    puuid: string,
    timeline: CompactTimeline,
    participants: LiveCaptureParticipant[],
  ): CompactTimeline {
    const timing = this.timing(gameId, puuid)
    const { snapshots, excluded } = this.captureSnapshots(gameId, puuid, timing)
    const derived = deriveLiveTimelineEvents(
      snapshots,
      participants,
      this.listEvents(gameId, puuid, timing),
    )
    const participantLifeIntervals = deriveParticipantLifeIntervals(
      snapshots,
      participants,
      timeline.events,
    )
    const lifeIntervalPatch = participantLifeIntervals.length > 0
      ? { participantLifeIntervals }
      : {}
    if (!derived.length && !snapshots.length && !excluded) return timeline

    const liveLevels = new Set(derived.flatMap((event) =>
      event.type === "LEVEL_UP" && event.participantId && event.level
        ? [`${event.participantId}:${event.level}`]
        : [],
    ))
    const liveKills = derived.filter((event) => event.type === "CHAMPION_KILL")
    const joined = joinLiveKills(timeline.events, liveKills)
    const incompleteSupplementalKillEvents = liveKills.length - joined.size
    const retained = timeline.events.filter((event) =>
      !(
        event.approximate &&
        event.type === "LEVEL_UP" &&
        event.participantId &&
        event.level &&
        liveLevels.has(`${event.participantId}:${event.level}`)
      ),
    ).map((event) => joined.get(event) ?? event)
    const added = derived.filter((event) => {
      if (event.category === "level") {
        return !retained.some((existing) =>
          existing.type === "LEVEL_UP" &&
          existing.participantId === event.participantId &&
          existing.level === event.level,
        )
      }
      // Unmatched kills stay in raw capture. They have no map coordinates.
      if (event.category === "kill") return false
      return !retained.some((existing) =>
        existing.category === "item" &&
        existing.participantId === event.participantId &&
        existing.itemId === event.itemId &&
        Math.abs(existing.timestamp - event.timestamp) <= 5_000,
      )
    })

    return {
      ...timeline,
      ...lifeIntervalPatch,
      events: [...retained, ...added].sort((left, right) =>
        left.timestamp - right.timestamp || left.eventId.localeCompare(right.eventId),
      ),
      evidenceCoverage: {
        ...timeline.evidenceCoverage,
        liveCaptureChecked: true,
        incompleteSupplementalKillEvents:
          (timeline.evidenceCoverage?.incompleteSupplementalKillEvents ?? 0) +
          incompleteSupplementalKillEvents,
      },
    }
  }

  private readLatestState(gameId: number, puuid: string): CaptureState | undefined {
    const row = this.db.prepare(
      `SELECT game_time_ms AS gameTimeMs, ${SNAPSHOT_BODY_SELECT}
       FROM live_game_snapshots
       WHERE game_id = ? AND puuid = ?
       ORDER BY game_time_ms DESC LIMIT 1`,
    ).get(gameId, puuid) as (StoredJsonBodyRow & { gameTimeMs: number }) | undefined
    if (!row) return undefined
    return {
      gameTimeMs: row.gameTimeMs,
      stateFingerprint: stateFingerprint(parseSnapshot(row)),
    }
  }
}

export function deriveLiveTimelineEvents(
  snapshots: StoredLiveGameSnapshot[],
  participants: LiveCaptureParticipant[],
  liveEvents: LiveGameEvent[] = [],
): CompactTimelineEvent[] {
  const owner = participants.find((participant) => participant.isPlayer === 1)
  const byName = liveParticipantLookup(participants)
  const previous = new Map<number, LiveGamePlayer>()
  const events: CompactTimelineEvent[] = []

  for (const event of liveEvents) {
    if (event.name !== "ChampionKill" || !event.victimName) continue
    const killer = byName(event.killerName)
    const victim = byName(event.victimName)
    const assists = event.assisters.flatMap((name) => {
      const participant = byName(name)
      return participant ? [participant.participantId] : []
    })
    events.push({
      eventId: eventId("live-kill", [event.id, Math.round(event.time * 1_000)]),
      timestamp: Math.max(0, Math.round(event.time * 1_000)),
      type: "CHAMPION_KILL",
      category: "kill",
      participantId: killer?.participantId,
      assistingParticipantIds: assists,
      teamId: killer?.teamId,
      targetId: victim?.participantId,
      actorName: event.killerName,
      targetName: event.victimName,
    })
  }

  for (const snapshot of snapshots) {
    const timestamp = Math.max(0, Math.round(snapshot.gameTime * 1_000))
    for (const player of [...snapshot.allies, ...snapshot.enemies]) {
      const participant = player.isLocal
        ? owner
        : byName(player.riotId)
      if (!participant) continue
      const prior = previous.get(participant.participantId)
      const currentItems = itemCounts(player)
      const priorItems = prior ? itemCounts(prior) : new Map<number, number>()

      for (const [itemId, count] of currentItems) {
        const added = count - (priorItems.get(itemId) ?? 0)
        for (let index = 0; index < added; index += 1) {
          events.push({
            eventId: eventId(prior ? "live-item-acquired" : "live-item-observed", [
              timestamp,
              participant.participantId,
              itemId,
              index,
            ]),
            timestamp,
            type: prior ? "ITEM_ACQUIRED" : "ITEM_OBSERVED",
            category: "item",
            participantId: participant.participantId,
            teamId: participant.teamId,
            itemId,
            approximate: true,
          })
        }
      }

      if (prior && player.level > prior.level) {
        for (let level = prior.level + 1; level <= player.level; level += 1) {
          events.push({
            eventId: eventId("live-level", [timestamp, participant.participantId, level]),
            timestamp,
            type: "LEVEL_UP",
            category: "level",
            participantId: participant.participantId,
            teamId: participant.teamId,
            level,
            approximate: true,
          })
        }
      }
      previous.set(participant.participantId, player)
    }
  }

  return events
}
