import {
  MAX_ANALYTIC_MATCH_DURATION_SECS,
  durationBucketFor,
  type DurationBucketMode,
} from "../../../src/helpers/time-contract-core.js"

export { MAX_ANALYTIC_MATCH_DURATION_SECS, durationBucketFor }

export type DurationQuality =
  | "verified"
  | "source_reported"
  | "legacy"
  | "inconsistent"
  | "invalid"

export interface NormalizedTime {
  playedAt: number | null
  serverEndAt: number | null
  durationSeconds: number | null
  durationQuality: DurationQuality
  reason?: string
}

export type TimeNormalizationInput =
  | {
      source: "league_client"
      artifactKind: "history_summary" | "scoreboard_detail"
      mapperVersion: 2
      gameCreation?: unknown
      selectedStartMs?: unknown
      gameDuration: unknown
      asOfMs: number
    }
  | {
      source: "match_v5"
      artifactKind: "match_detail"
      mapperVersion: 2
      info: Record<string, unknown>
      participantTimePlayed?: readonly unknown[]
      asOfMs: number
    }
  | {
      source: "legacy"
      artifactKind: "normalized_row"
      schemaVersion: number
      playedAt: unknown
      durationSecs: unknown
      asOfMs: number
    }
  | {
      source: string
      artifactKind: string
      mapperVersion?: number
      asOfMs: number
      [key: string]: unknown
    }

const EARLIEST_EPOCH_MS = Date.UTC(2010, 0, 1)
const FUTURE_TOLERANCE_MS = 24 * 60 * 60 * 1000

export function isPlausibleEpochMs(value: unknown, asOfMs: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= EARLIEST_EPOCH_MS &&
    (value as number) <= asOfMs + FUTURE_TOLERANCE_MS
}

function sourceSeconds(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null
  const normalized = Math.trunc(value)
  return normalized > 0 && normalized <= MAX_ANALYTIC_MATCH_DURATION_SECS
    ? normalized
    : null
}

function sourceMilliseconds(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null
  const normalized = Math.trunc(value / 1000)
  return normalized > 0 && normalized <= MAX_ANALYTIC_MATCH_DURATION_SECS
    ? normalized
    : null
}

function derivedEndIsPlausible(start: number, duration: number, asOfMs: number) {
  const end = start + duration * 1000
  return Number.isSafeInteger(end) && end <= asOfMs + FUTURE_TOLERANCE_MS
}

export function normalizeSourceTime(input: TimeNormalizationInput): NormalizedTime {
  if (input.source === "league_client" && input.mapperVersion === 2 &&
      (input.artifactKind === "history_summary" || input.artifactKind === "scoreboard_detail")) {
    const rawStart = input.artifactKind === "history_summary"
      ? input.gameCreation
      : input.selectedStartMs
    const playedAt = isPlausibleEpochMs(rawStart, input.asOfMs) ? rawStart : null
    const duration = sourceSeconds(input.gameDuration)
    if (duration === null || playedAt === null ||
        !derivedEndIsPlausible(playedAt, duration, input.asOfMs)) {
      return { playedAt, serverEndAt: null, durationSeconds: null, durationQuality: "invalid" }
    }
    return {
      playedAt,
      serverEndAt: null,
      durationSeconds: duration,
      durationQuality: "source_reported",
    }
  }

  if (input.source === "match_v5" && input.mapperVersion === 2 &&
      input.artifactKind === "match_detail") {
    const info = input.info as Record<string, unknown>
    const playedAt = isPlausibleEpochMs(info.gameStartTimestamp, input.asOfMs)
      ? info.gameStartTimestamp
      : null
    const modern = Object.prototype.hasOwnProperty.call(info, "gameEndTimestamp")
    const serverEndAt = modern && isPlausibleEpochMs(info.gameEndTimestamp, input.asOfMs)
      ? info.gameEndTimestamp
      : null
    const duration = modern
      ? sourceSeconds(info.gameDuration)
      : sourceMilliseconds(info.gameDuration)
    if (playedAt === null || duration === null || (modern && (
      serverEndAt === null || serverEndAt <= playedAt
    )) || !derivedEndIsPlausible(playedAt ?? 0, duration ?? 0, input.asOfMs)) {
      return { playedAt, serverEndAt, durationSeconds: null, durationQuality: "invalid" }
    }

    const participantTimes = input.participantTimePlayed
    const completeTimes = Array.isArray(participantTimes) && participantTimes.length > 0 &&
      participantTimes.every((value: unknown) =>
        typeof value === "number" && Number.isFinite(value) && value > 0)
    if (completeTimes) {
      const maximum = Math.max(...participantTimes.map((value: unknown) => Math.trunc(value as number)))
      if (Math.abs(duration - maximum) > 2) {
        return {
          playedAt,
          serverEndAt,
          durationSeconds: null,
          durationQuality: "inconsistent",
          reason: "participant_time_played_mismatch",
        }
      }
      return { playedAt, serverEndAt, durationSeconds: duration, durationQuality: "verified" }
    }
    return { playedAt, serverEndAt, durationSeconds: duration, durationQuality: "source_reported" }
  }

  if (input.source === "legacy" && input.artifactKind === "normalized_row" &&
      typeof input.schemaVersion === "number" && input.schemaVersion <= 19) {
    const playedAt = isPlausibleEpochMs(input.playedAt, input.asOfMs) ? input.playedAt : null
    const duration = Number.isSafeInteger(input.durationSecs) && (input.durationSecs as number) > 0 &&
      (input.durationSecs as number) <= MAX_ANALYTIC_MATCH_DURATION_SECS
      ? input.durationSecs as number
      : null
    if (playedAt === null || duration === null ||
        !derivedEndIsPlausible(playedAt, duration, input.asOfMs)) {
      return { playedAt, serverEndAt: null, durationSeconds: null, durationQuality: "invalid" }
    }
    return { playedAt, serverEndAt: null, durationSeconds: duration, durationQuality: "legacy" }
  }

  return {
    playedAt: null,
    serverEndAt: null,
    durationSeconds: null,
    durationQuality: "invalid",
    reason: "unregistered_time_contract",
  }
}

export function reconcileLcuDurations(
  summary: NormalizedTime,
  detail: NormalizedTime,
): NormalizedTime {
  const start = summary.playedAt ?? detail.playedAt
  const left = summary.durationSeconds
  const right = detail.durationSeconds
  if (left !== null && right !== null) {
    if (Math.abs(left - right) > 2) {
      return {
        playedAt: start,
        serverEndAt: null,
        durationSeconds: null,
        durationQuality: "inconsistent",
        reason: "lcu_duration_conflict",
      }
    }
    return { playedAt: start, serverEndAt: null, durationSeconds: left, durationQuality: "verified" }
  }
  const duration = left ?? right
  return duration === null
    ? { playedAt: start, serverEndAt: null, durationSeconds: null, durationQuality: "invalid" }
    : { playedAt: start, serverEndAt: null, durationSeconds: duration, durationQuality: "source_reported" }
}

export {
  calendarDayKey,
  calendarWindowBoundary,
  isValidIanaTimezone,
  resolveDisplayTimezone,
  subtractCalendarDays,
} from "../../../src/helpers/time-contract-core.js"

export function durationBucket(mode: DurationBucketMode, seconds: number) {
  return durationBucketFor(mode, seconds)
}
