import { readonly, ref } from "vue"
import { resolveDisplayTimezone } from "./time-contract-core"

const zone = ref(resolveDisplayTimezone())
const formatters = new Map<string, Intl.DateTimeFormat>()
export const displayTimezone = readonly(zone)

export function setDisplayTimezone(timeZone: string) {
  const resolved = resolveDisplayTimezone(timeZone)
  if (zone.value === resolved) return
  formatters.clear()
  zone.value = resolved
}

/** Default to a local calendar date. Timestamps in storage stay in epoch milliseconds. */
export function formatDisplayTime(timestamp: number, options: Intl.DateTimeFormatOptions = {}): string {
  if (!Number.isFinite(timestamp) || Math.abs(timestamp) > 8.64e15) return "—"
  const timeZone = zone.value
  const key = JSON.stringify(options)
  let formatter = formatters.get(key)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(undefined, { ...options, timeZone })
    formatters.set(key, formatter)
  }
  return formatter.format(timestamp)
}

export function formatDisplayDateTime(timestamp: number) {
  return formatDisplayTime(timestamp, {
    year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "2-digit", second: "2-digit",
  })
}
