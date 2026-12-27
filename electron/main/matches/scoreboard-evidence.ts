import { isCompleteGradeLobby } from "./eligibility.js"
import { isArenaMatch } from "../../../src/shared/league-queues.js"
import type { MatchRow, ParticipantRow } from "./types.js"

type Player = Pick<ParticipantRow, "participantId" | "teamId" | "isPlayer" | "kills" | "assists">

/** Arena can put several opposing squads under one transport team ID. */
export function hasCompleteScoreboard(match: MatchRow, player: Player, rows: Player[]): boolean {
  if (isArenaMatch(match)) return false
  return rows.some((row) => row.isPlayer === 1 &&
    row.participantId === player.participantId && row.teamId === player.teamId) &&
    rows.every((row) => Number.isSafeInteger(row.participantId) && row.participantId > 0 &&
      (row.teamId === 100 || row.teamId === 200)) &&
    isCompleteGradeLobby(rows.map((row) => ({
      participantId: row.participantId, teamId: row.teamId, owner: row.isPlayer === 1,
    })))
}

/** Only call with the verified owner's side. Never turn missing kills into 100% KP. */
export function teamParticipation(player: Player, allies: Player[]) {
  if (allies.length !== 5 || allies.some((row) => !Number.isSafeInteger(row.kills) || row.kills < 0) ||
      !Number.isSafeInteger(player.assists) || player.assists < 0) return undefined
  const kills = allies.reduce((total, row) => total + row.kills, 0)
  const takedowns = player.kills + player.assists
  return kills > 0 && takedowns <= kills ? { kills, ratio: takedowns / kills } : undefined
}
