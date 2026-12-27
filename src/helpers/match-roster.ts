import type { MatchRow, ParticipantRow } from "../types/stats"
import { modeLabel } from "./format"
import { POSITIONS, positionForPlayer } from "./roles"
import { isArenaMatch } from "../shared/league-queues"

export { isArenaMatch }

export function matchQueueLabel(match: MatchRow): string {
  return isArenaMatch(match) ? "Arena" : match.queueName?.trim() || modeLabel(match.mode)
}

function positiveId(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

export function arenaPlacement(row?: ParticipantRow): number | undefined {
  return positiveId(row?.extendedMetrics?.subteamPlacement) ?? positiveId(row?.extendedMetrics?.placement)
}

export function hasCompleteSides(match: MatchRow, rows: ParticipantRow[]): boolean {
  return !isArenaMatch(match) && rows.length === 10 &&
    new Set(rows.map((row) => positiveId(row.participantId)).filter(Boolean)).size === 10 &&
    rows.filter((row) => row.teamId === 100).length === 5 &&
    rows.filter((row) => row.teamId === 200).length === 5
}

export function participationRatio(match: MatchRow, rows: ParticipantRow[], player?: ParticipantRow) {
  if (!player || !hasCompleteSides(match, rows)) return undefined
  const team = rows.filter((row) => row.teamId === player.teamId)
  if (team.some((row) => !Number.isFinite(row.kills) || row.kills < 0)) return undefined
  const kills = team.reduce((sum, row) => sum + row.kills, 0)
  const takedowns = player.kills + player.assists
  return kills > 0 && takedowns >= 0 && takedowns <= kills ? takedowns / kills : undefined
}

interface RosterGroup {
  label: string
  side?: number
  rows: ParticipantRow[]
}

const positionIndex = (row: ParticipantRow) => {
  const role = positionForPlayer(row)
  return role ? POSITIONS.indexOf(role) : 99
}

/** Arena's two transport teams can contain multiple opposing squads. */
export function rosterGroups(match: MatchRow, rows: ParticipantRow[]): RosterGroup[] {
  if (!rows.length) return []
  if (isArenaMatch(match)) {
    const groups = new Map<number, ParticipantRow[]>()
    for (const row of rows) {
      const key = positiveId(row.extendedMetrics?.playerSubteamId) ?? 0
      const group = groups.get(key) ?? []
      group.push(row)
      groups.set(key, group)
    }
    return [...groups].map(([id, players]) => ({
      label: id ? `Arena team ${id}` : groups.size > 1 ? "Unassigned players" : "Arena players",
      rows: players,
    })).sort((a, b) => (arenaPlacement(a.rows[0]) ?? Infinity) - (arenaPlacement(b.rows[0]) ?? Infinity))
  }
  if (rows.length > 10 || rows.some((row) => row.teamId !== 100 && row.teamId !== 200) ||
      (match.modeFamily === "other" && match.mode !== "urf" && !hasCompleteSides(match, rows))) {
    return [{ label: "Recorded players", rows }]
  }
  return [100, 200].map((side) => ({
    label: side === 100 ? "Blue team" : "Red team",
    side,
    rows: rows.filter((row) => row.teamId === side).sort((a, b) =>
      positionIndex(a) - positionIndex(b) || a.participantId - b.participantId),
  })).filter((group) => group.rows.length > 0)
}
