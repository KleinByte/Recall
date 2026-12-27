import type { ChallengeRow, LcuChallenge } from "./types.js"

function championIds(ids: unknown): string | null {
  if (!Array.isArray(ids) || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) return null
  return JSON.stringify([...new Set<number>(ids)].sort((a, b) => a - b))
}

/**
 * Converts a challenge from the League client into a database row.
 *
 * Fields are copied explicitly rather than spread. The client payload includes
 * `friendsAtLevels`, which lists the PUUIDs of friends at each tier — other
 * people's data that Recall has no reason to keep. Building the row field by
 * field makes it impossible for that to be stored by accident.
 */
export function mapChallengeRow(
  raw: LcuChallenge,
  puuid: string,
  now = Date.now(),
): ChallengeRow {
  const reverse = raw.isReverseDirection === true
  // Ladder Climber sends the next rank in currentThreshold and vice versa.
  // Its level-keyed values identify the intended milestones unambiguously.
  const threshold = (level: string | undefined, fallback?: number) => {
    const value = level && reverse ? raw.thresholds?.[level]?.value : undefined
    return value !== undefined && Number.isFinite(value) ? value : fallback ?? null
  }
  const byChampion = raw.idListType === "CHAMPION"
  return {
    challengeId: raw.id,
    puuid,
    name: raw.name ?? "",
    description: raw.descriptionShort || raw.description || "",
    category: raw.category ?? "UNKNOWN",
    idListType: raw.idListType ?? "NONE",
    gameModes: JSON.stringify(raw.gameModes ?? []),
    currentLevel: raw.currentLevel ?? "NONE",
    nextLevel: raw.nextLevel ?? null,
    currentValue: raw.currentValue ?? 0,
    currentThreshold: threshold(raw.currentLevel, raw.currentThreshold),
    nextThreshold: threshold(raw.nextLevel, raw.nextThreshold),
    thresholds: JSON.stringify(raw.thresholds ?? {}),
    percentile: raw.percentile ?? null,
    pointsAwarded: raw.pointsAwarded ?? 0,
    isCapstone: raw.isCapstone ? 1 : 0,
    isApex: raw.isApex ? 1 : 0,
    isRetired: (raw.retireTimestamp ?? 0) > 0 ? 1 : 0,
    parentId: raw.parentId ?? null,
    iconPath: raw.iconPath ?? null,
    completedIds: byChampion ? championIds(raw.completedIds) ?? "null" : JSON.stringify(raw.completedIds ?? []),
    availableIds: byChampion ? championIds(raw.availableIds) : null,
    isReverseDirection: reverse ? 1 : 0,
    updatedAt: now,
  }
}
