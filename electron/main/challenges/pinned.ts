import type { ChallengeRow } from "./types.js"
import { challengeChampionLists, isClassicChampionId } from "../../../src/shared/challenge-eligibility.js"

/**
 * Challenges the player is actively chasing.
 *
 * A pinned challenge is only useful in champion select if it is tracked per
 * champion — "win with every champion in ARAM" can answer whether the one you
 * are holding counts, whereas "deal ten million damage" cannot.
 */

export interface ChampionStatus {
  challengeId: number
  name: string
  /** Whether this champion is already done for the challenge. */
  completed: boolean
  /** How many champions are done in total, for context. */
  completedCount: number
}

/**
 * Whether a challenge can answer for a single champion.
 *
 * Retired challenges are excluded even when they are tracked per champion.
 * The client keeps seasonal copies such as "All Random All Champs: 2024
 * Split 1" alongside the live one, and no amount of play advances them, so
 * calling a champion "needed" for one would be untrue.
 */
export function isChampionChallenge(challenge: ChallengeRow): boolean {
  return challenge.idListType === "CHAMPION" && challenge.isRetired !== 1 &&
    challenge.category !== "LEGACY"
}

function modeApplies(challenge: ChallengeRow, mode: string, championId: number): boolean {
  let modes: unknown
  try {
    modes = JSON.parse(challenge.gameModes)
  } catch {
    return false
  }
  if (!Array.isArray(modes)) return false
  if (modes.length === 0) return true
  const key = mode.trim().toUpperCase()
  if (key === "MAYHEM") return modes.includes("KIWI") || modes.includes("KIWI_JADE")
  if (key === "LEAGUE_CLASSIC" || key === "JADE" || key === "KJADE") {
    return modes.includes("JADE") || modes.includes("KJADE") ||
      (isClassicChampionId(championId) && modes.includes("CLASSIC"))
  }
  if (key === "SR_SWIFTPLAY") return modes.includes("SWIFTPLAY")
  if (key.startsWith("SR_")) return modes.includes("CLASSIC")
  return modes.includes(key)
}

/**
 * Whether a champion counts towards a pinned challenge.
 *
 * Returns `undefined` for challenges that are not tracked per champion, so
 * callers can leave them out rather than showing a meaningless answer.
 */
export function championStatusFor(
  challenge: ChallengeRow,
  championId: number,
  mode?: string | null,
): ChampionStatus | undefined {
  if (!isChampionChallenge(challenge) || (mode && !modeApplies(challenge, mode, championId))) {
    return undefined
  }
  const { completed, needed } = challengeChampionLists(challenge)
  if (!completed || (!completed.has(championId) && !needed(championId))) return undefined

  return {
    challengeId: challenge.challengeId,
    name: challenge.name,
    completed: completed.has(championId),
    completedCount: completed.size,
  }
}
