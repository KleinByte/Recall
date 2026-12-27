import type { ChallengeRow } from "./types.js"
import { isChampionChallenge } from "./pinned.js"
import { challengeChampionLists } from "../../../src/shared/challenge-eligibility.js"

export interface ChampionNeed {
  challengeId: number
  name: string
  currentLevel: string
  currentValue: number
  nextThreshold: number | null
}

/**
 * Works out which challenges each champion still counts toward.
 *
 * This is the question the client cannot answer: it will show a challenge's
 * progress, but not which champions are still missing from it. Inverting the
 * relationship turns 66 champion challenges into a straight answer to "who
 * should I play next".
 *
 * Retired challenges are excluded because no amount of play advances them.
 */
export function championsNeededFor(
  challenges: ChallengeRow[],
  allChampionIds: number[],
): Map<number, ChampionNeed[]> {
  const needs = new Map<number, ChampionNeed[]>()

  const relevant = challenges.filter(isChampionChallenge)
  const requested = new Set(allChampionIds)

  for (const challenge of relevant) {
    const { needed } = challengeChampionLists(challenge)
    for (const championId of requested) {
      if (!needed(championId)) continue

      const entry: ChampionNeed = {
        challengeId: challenge.challengeId,
        name: challenge.name,
        currentLevel: challenge.currentLevel,
        currentValue: challenge.currentValue,
        nextThreshold: challenge.nextThreshold,
      }

      const existing = needs.get(championId)
      if (existing) {
        existing.push(entry)
      } else {
        needs.set(championId, [entry])
      }
    }
  }

  return needs
}
