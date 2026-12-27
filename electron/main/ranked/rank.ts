/**
 * The ranked ladder, expressed as a single number.
 *
 * A tier, a division and a league point total are three separate things, which
 * makes progress impossible to draw. Folding them into one running total means
 * a climb reads as a line going up, and a demotion as one going down.
 */

import {
  APEX_TIERS,
  DIVISIONS,
  POINTS_PER_DIVISION,
  tierFloor,
} from "../../../src/shared/ranked-ladder.js"

export interface RankedSnapshot {
  puuid: string
  queue: string
  recordedAt: number
  tier: string
  division: string
  leaguePoints: number
  wins: number
  losses: number
}

export function rankToPoints(
  tier: string,
  division: string,
  leaguePoints: number,
): number {
  const name = tier?.toUpperCase()
  const floor = tierFloor(name)
  if (!floor && name !== "IRON") return 0
  const divisionIndex = APEX_TIERS.has(name)
    ? 0 : Math.max(0, DIVISIONS.indexOf(division?.toUpperCase()))
  return floor + divisionIndex * POINTS_PER_DIVISION + leaguePoints
}

export function formatRank(tier: string, division: string): string {
  if (!tier || tier.toUpperCase() === "NONE") return "Unranked"

  const name = tier.charAt(0).toUpperCase() + tier.slice(1).toLowerCase()

  return APEX_TIERS.has(tier.toUpperCase()) || !division ? name : `${name} ${division.toUpperCase()}`
}
