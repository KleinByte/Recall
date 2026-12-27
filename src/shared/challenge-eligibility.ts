interface ChampionLists {
  availableIds?: string | null
  completedIds: string
}

function readIds(value?: string | null): Set<number> | undefined {
  if (!value) return undefined
  try {
    const ids: unknown = JSON.parse(value)
    if (Array.isArray(ids) && ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
      return new Set<number>(ids)
    }
  } catch {
    // An unreadable restriction cannot be treated as an empty allowlist.
  }
  return undefined
}

export function isClassicChampionId(id: number): boolean {
  return id > 60_000 && id < 61_000
}

/** Classic aliases are distinct challenge slots, even when they share a portrait. */
export function challengeChampionLists(challenge: ChampionLists) {
  const available = readIds(challenge.availableIds)
  const completed = readIds(challenge.completedIds)
  const needed = (id: number) => Boolean(
    Number.isSafeInteger(id) && id > 0 && available && completed && !completed.has(id) &&
    (available.size ? available.has(id) : !isClassicChampionId(id)),
  )
  return { available, completed, needed }
}

interface ChallengeProgress {
  currentValue: number
  currentThreshold: number | null
  isReverseDirection?: number
}

/** A saved goal can refer to an earlier milestone than the current next tier. */
export function challengeGoalProgress(
  challenge: ChallengeProgress | undefined,
  target: number,
): number {
  if (!challenge || !Number.isFinite(target) || !Number.isFinite(challenge.currentValue)) return 0
  const value = challenge.currentValue
  if (challenge.isReverseDirection !== 1) {
    return target <= 0 ? Number(value >= target) : Math.min(1, Math.max(0, value / target))
  }
  // A zero rank before placement does not establish a positive rank target.
  if (value <= 0 && target > 0) return 0
  if (value <= target) return 1
  const start = challenge.currentThreshold
  if (start !== null && start > target) return Math.max(0, (start - value) / (start - target))
  return 0
}
