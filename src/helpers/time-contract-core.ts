export const MAX_ANALYTIC_MATCH_DURATION_SECS = 12 * 60 * 60
export const DEFAULT_ANALYTIC_SESSION_GAP_MS = 90 * 60 * 1000
export const MOMENTUM_GAP_MS = 30 * 60 * 1000

export const DURATION_BUCKETS_SECONDS = {
  sr: [[0, 1320], [1320, 1680], [1680, 2040], [2040, Infinity]],
  classic: [[0, 1320], [1320, 1680], [1680, 2040], [2040, Infinity]],
  aram: [[0, 720], [720, 960], [960, 1200], [1200, Infinity]],
} as const

export type DurationBucketFamily = keyof typeof DURATION_BUCKETS_SECONDS
export type DurationBucketMode = DurationBucketFamily | "mayhem" | "other"

export interface DurationBucket {
  index: number
  lowerSeconds: number
  upperSeconds: number
}

export function durationBucketFor(
  mode: DurationBucketMode,
  durationSeconds: number,
): DurationBucket | undefined {
  if (!Number.isFinite(durationSeconds) || durationSeconds < 0 || mode === "other") {
    return undefined
  }
  const family: DurationBucketFamily = mode === "mayhem" ? "aram" : mode
  const buckets = DURATION_BUCKETS_SECONDS[family]
  const index = buckets.findIndex(([lower, upper]) =>
    durationSeconds >= lower && durationSeconds < upper)
  if (index < 0) return undefined
  const [lowerSeconds, upperSeconds] = buckets[index]
  return { index, lowerSeconds, upperSeconds }
}

export interface TimedGame {
  gameId: number
  playedAt?: number | null
  durationSecs?: number | null
}

export type SessionBoundaryAction = "split" | "join"

export interface TimeSession<T extends TimedGame> {
  kind: "analytical" | "unanalysable"
  matches: T[]
  startAt?: number
  endAt?: number
  playTimeMs: number
}

export function canonicalPlayEndMs(game: TimedGame): number | undefined {
  if (!Number.isSafeInteger(game.playedAt) || (game.playedAt ?? 0) < 0 ||
      !Number.isSafeInteger(game.durationSecs) || (game.durationSecs ?? 0) <= 0 ||
      (game.durationSecs ?? 0) > MAX_ANALYTIC_MATCH_DURATION_SECS) return undefined
  const end = game.playedAt! + game.durationSecs! * 1000
  return Number.isSafeInteger(end) ? end : undefined
}

/**
 * Groups games by canonical play time. Invalid rows remain hard-boundary
 * singletons so callers cannot silently join valid games across unknown time.
 */
export function groupTimedGames<T extends TimedGame>(
  source: readonly T[],
  gapMs = DEFAULT_ANALYTIC_SESSION_GAP_MS,
  overrides: ReadonlyMap<number, SessionBoundaryAction> = new Map(),
): TimeSession<T>[] {
  const indexed = source.map((match, index) => ({ match, index }))
  indexed.sort((left, right) => {
    const leftAt = Number.isSafeInteger(left.match.playedAt)
      ? left.match.playedAt as number
      : Number.POSITIVE_INFINITY
    const rightAt = Number.isSafeInteger(right.match.playedAt)
      ? right.match.playedAt as number
      : Number.POSITIVE_INFINITY
    return leftAt - rightAt || left.match.gameId - right.match.gameId || left.index - right.index
  })

  const sessions: TimeSession<T>[] = []
  let current: TimeSession<T> | undefined
  let previousEnd: number | undefined

  for (const { match } of indexed) {
    const end = canonicalPlayEndMs(match)
    if (end === undefined) {
      current = undefined
      previousEnd = undefined
      sessions.push({ kind: "unanalysable", matches: [match], playTimeMs: 0 })
      continue
    }

    const action = overrides.get(match.gameId)
    const rawGap = previousEnd === undefined ? undefined : match.playedAt! - previousEnd
    const gap = rawGap === undefined ? undefined : Math.max(0, rawGap)
    const canJoin = current?.kind === "analytical" && previousEnd !== undefined
    const startsNew = !canJoin || action === "split" ||
      (action !== "join" && gap! >= gapMs)

    if (startsNew) {
      current = {
        kind: "analytical",
        matches: [],
        startAt: match.playedAt!,
        endAt: end,
        playTimeMs: 0,
      }
      sessions.push(current)
    }
    const active = current!
    active.matches.push(match)
    active.startAt = Math.min(active.startAt!, match.playedAt!)
    active.endAt = Math.max(active.endAt!, end)
    active.playTimeMs += match.durationSecs! * 1000
    previousEnd = end
  }

  return sessions
}

export function isValidIanaTimezone(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false
  try {
    return Boolean(new Intl.DateTimeFormat("en-US", { timeZone: value })
      .resolvedOptions().timeZone)
  } catch {
    return false
  }
}

export function resolveDisplayTimezone(
  stored?: unknown,
  systemTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone,
): string {
  if (isValidIanaTimezone(stored)) return stored
  return isValidIanaTimezone(systemTimezone) ? systemTimezone : "UTC"
}

interface LocalParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  millisecond: number
}

// Calendar charts and the offset search read many consecutive values in one zone.
let calendarFormatter: { zone: string; formatter: Intl.DateTimeFormat } | undefined
function localParts(epochMs: number, timeZone: string): LocalParts {
  if (!calendarFormatter || calendarFormatter.zone !== timeZone) {
    if (!isValidIanaTimezone(timeZone)) throw new Error("invalid_iana_timezone")
    calendarFormatter = {
      zone: timeZone,
      formatter: new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
        hourCycle: "h23",
      }),
    }
  }
  const parts = calendarFormatter.formatter.formatToParts(epochMs)
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value)
  return {
    year: get("year"), month: get("month"), day: get("day"),
    hour: get("hour"), minute: get("minute"), second: get("second"),
    millisecond: ((epochMs % 1000) + 1000) % 1000,
  }
}

function naiveEpoch(parts: LocalParts) {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour,
    parts.minute, parts.second, parts.millisecond)
}

function sameLocal(left: LocalParts, right: LocalParts) {
  return naiveEpoch(left) === naiveEpoch(right)
}

/** Intl-only implementation of Temporal's compatible local-time resolution. */
function localToEpochCompatible(target: LocalParts, timeZone: string): number {
  const naive = naiveEpoch(target)
  const offsets = new Set<number>()
  for (let delta = -36 * 60; delta <= 36 * 60; delta += 30) {
    const sample = naive + delta * 60_000
    const shown = localParts(sample, timeZone)
    offsets.add(naiveEpoch(shown) - sample)
  }
  const candidates = [...offsets].map((offset) => naive - offset)
  const exact = candidates.filter((candidate) => sameLocal(localParts(candidate, timeZone), target))
  if (exact.length) return Math.min(...exact)

  const compatible = candidates.map((candidate) => ({
    candidate,
    wallDelta: naiveEpoch(localParts(candidate, timeZone)) - naive,
  })).filter(({ wallDelta }) => wallDelta >= 0)
    .sort((left, right) => left.wallDelta - right.wallDelta || left.candidate - right.candidate)[0]
  if (!compatible) throw new Error("timezone_round_trip_failed")
  return compatible.candidate
}

export function calendarDayKey(epochMs: number, timeZone: string): string {
  const value = localParts(epochMs, timeZone)
  return `${value.year.toString().padStart(4, "0")}-${value.month.toString().padStart(2, "0")}-${value.day.toString().padStart(2, "0")}`
}

/** Sunday is zero, matching Date.getDay() without depending on the host zone. */
export function calendarWeekday(epochMs: number, timeZone: string) {
  const { year, month, day } = localParts(epochMs, timeZone)
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay()
}

/** Half-open local day, including short or long days at clock changes. */
export function calendarDayBounds(epochMs: number, timeZone: string) {
  const { year, month, day } = localParts(epochMs, timeZone)
  const midnight = { year, month, day, hour: 0, minute: 0, second: 0, millisecond: 0 }
  return {
    startMs: localToEpochCompatible(midnight, timeZone),
    endMs: localToEpochCompatible({ ...midnight, day: day + 1 }, timeZone),
  }
}

export function subtractCalendarDays(epochMs: number, days: number, timeZone: string): number {
  if (!Number.isSafeInteger(epochMs) || !Number.isSafeInteger(days) || days < 0) {
    throw new Error("invalid_calendar_boundary")
  }
  const source = localParts(epochMs, timeZone)
  const shifted = new Date(Date.UTC(
    source.year, source.month - 1, source.day - days,
    source.hour, source.minute, source.second, source.millisecond,
  ))
  return localToEpochCompatible({
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    millisecond: shifted.getUTCMilliseconds(),
  }, timeZone)
}

export function calendarWindowBoundary(
  asOfMs: number,
  days: 90 | 365,
  timeZone: string,
) {
  return { fromMs: subtractCalendarDays(asOfMs, days, timeZone), throughMs: asOfMs, timeZone }
}
