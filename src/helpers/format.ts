import type { Champion } from "../types/lol"
import type { PersonalRecord } from "../types/stats"
import championCatalog from "../data/champions.json"
import { isClassicChampionId } from "../shared/challenge-eligibility"
import { publicAssetUrl } from "./assets"
import { formatDisplayTime } from "./display-time"
import { RECALL_GRADES, recallGradeFromScore } from "../shared/recall-grade"

const offlineChampionNames = championCatalog as Record<string, string>

/** League Classic stores the original roster as 60000 + the canonical champion id. */
export function canonicalChampionId(championId: number) {
  return isClassicChampionId(championId)
    ? championId - 60_000
    : championId
}

export const championIconUrl = (championId: number) => {
  const id = canonicalChampionId(championId)
  if (!Number.isSafeInteger(id) || id <= 0) return publicAssetUrl("recall-icon.png")
  if (import.meta.env.PROD && offlineChampionNames[id]) {
    return publicAssetUrl(`game-data/champion-icons/${id}.png`)
  }
  return `https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/v1/champion-icons/${id}.png`
}

export function championNameById(
  champions: Champion[] | null,
  championId: number,
): string {
  const canonicalId = canonicalChampionId(championId)
  return (
    champions?.find((champion) => champion.id === championId)?.name ??
    (canonicalId !== championId ? champions?.find((champion) => champion.id === canonicalId)?.name : undefined) ??
    offlineChampionNames[String(canonicalId)] ??
    `Champion ${championId}`
  )
}

/** Distinguish variants in collections where both may appear together. */
export function championVariantName(name: string, championId: number) {
  return isClassicChampionId(championId) ? `${name} (Classic)` : name
}

export const formatPercent = (value: number) => `${Math.round(value * 100)}%`

export const formatDecimal = (value: number, digits = 1) =>
  value.toFixed(digits)

export function formatCompact(value: number): string {
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
  return Math.round(value).toString()
}

export function formatDuration(seconds: number): string {
  const rounded = Math.max(0, Math.round(seconds))
  const minutes = Math.floor(rounded / 60)
  const rest = rounded % 60
  return `${minutes}:${rest.toString().padStart(2, "0")}`
}

export function formatRecordValue(record: Pick<PersonalRecord, "format" | "value">) {
  if (record.format === "duration") return formatDuration(record.value)
  if (record.format === "percent") return `${record.value.toFixed(1)}%`
  if (record.format === "decimal") return formatDecimal(record.value, 2)
  if (record.format === "per-minute") return `${formatDecimal(record.value, 1)}/min`
  return formatCompact(record.value)
}

export function formatRelativeDate(timestampMs: number): string {
  const diffMs = Date.now() - timestampMs
  const minutes = Math.round(diffMs / 60_000)

  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes}m ago`

  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`

  const days = Math.round(hours / 24)
  if (days < 30) return `${days}d ago`

  return formatDisplayTime(timestampMs)
}

export const formatStreak = (streak: number) => {
  if (streak === 0) return "—"
  return streak > 0 ? `${streak}W` : `${Math.abs(streak)}L`
}

export const modeLabel = (mode: string) => {
  switch (mode) {
    case "mayhem":
      return "Mayhem"
    case "aram":
      return "ARAM"
    case "sr_ranked_solo":
      return "Ranked Solo"
    case "sr_ranked_flex":
      return "Ranked Flex"
    case "sr_quickplay":
      return "Quickplay"
    case "sr_swiftplay":
      return "Swiftplay"
    case "sr_normal":
      return "Normal"
    case "urf":
      return "URF"
    case "league_classic":
      return "League Classic"
    case "other":
      return "Other"
    default:
      return mode
  }
}

export function gradeFromScore(score?: number): string | undefined {
  return recallGradeFromScore(score)
}

export const GRADE_ORDER = [...RECALL_GRADES]
