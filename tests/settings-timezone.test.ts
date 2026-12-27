import { describe, expect, it } from "vitest"
import { SettingsStore } from "../electron/main/settings-store.js"
import { resolveDisplayTimezone } from "../electron/main/matches/time-contract.js"
import { calendarDayBounds } from "../src/helpers/time-contract-core.js"
import { displayTimezone, formatDisplayTime, formatDisplayDateTime, setDisplayTimezone } from "../src/helpers/display-time.js"
import { calendarDays, weekdayRecallScoreGroups } from "../src/charts/evidence-adapters.js"

class MemoryStore {
  values = new Map<string, unknown>()
  get(key: string) { return this.values.get(key) }
  set(key: string, value: unknown) { this.values.set(key, value) }
  delete(key: string) { this.values.delete(key) }
}

describe("display timezone settings", () => {
  it("keeps local date labels, calendar groups and weekdays in sync across a live zone change", () => {
    const prior = displayTimezone.value
    const playedAt = Date.UTC(2026, 7, 3, 1, 30)
    const rows = [{ gameId: 1, playedAt, championId: 1, win: true, durationSecs: 1100, recallScore: 80 }]
    try {
      setDisplayTimezone("UTC")
      const utcDate = formatDisplayTime(playedAt)
      expect(calendarDays(rows)[0].date).toBe("2026-08-03")
      expect(weekdayRecallScoreGroups(rows)[0].label).toBe("Mon")
      setDisplayTimezone("America/Los_Angeles")
      expect(calendarDays(rows)[0].date).toBe("2026-08-02")
      expect(weekdayRecallScoreGroups(rows)[0].label).toBe("Sun")
      expect(formatDisplayTime(playedAt)).not.toBe(utcDate)
      expect(formatDisplayDateTime(playedAt)).toBe(new Date(playedAt).toLocaleString(undefined, {
        timeZone: "America/Los_Angeles",
      }))
      expect(formatDisplayTime(NaN)).toBe("—")
    } finally {
      setDisplayTimezone(prior)
    }
  })

  it("resolves a fractional-hour zone across a year boundary", () => {
    expect(calendarDayBounds(Date.UTC(2026, 11, 31, 15), "Asia/Kathmandu")).toEqual({
      startMs: Date.UTC(2026, 11, 30, 18, 15),
      endMs: Date.UTC(2026, 11, 31, 18, 15),
    })
  })

  it("uses a valid override, then OS timezone, then UTC", () => {
    expect(resolveDisplayTimezone("America/Chicago", "Europe/London")).toBe("America/Chicago")
    expect(resolveDisplayTimezone("bad zone", "Europe/London")).toBe("Europe/London")
    expect(resolveDisplayTimezone("bad zone", "also bad")).toBe("UTC")
  })

  it("validates saves and deletes the override for system mode", () => {
    const raw = new MemoryStore()
    const settings = new SettingsStore(raw)
    expect(settings.setRenderer("display-timezone", "America/Chicago")).toBe("America/Chicago")
    expect(() => settings.setRenderer("display-timezone", "bad zone")).toThrow()
    settings.deleteRenderer("display-timezone")
    expect(settings.getRenderer("display-timezone")).toBeUndefined()
  })
})
