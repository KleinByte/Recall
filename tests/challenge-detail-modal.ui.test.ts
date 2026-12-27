// @vitest-environment happy-dom

import { flushPromises, mount } from "@vue/test-utils"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import ChallengeDetailModal from "../src/components/ChallengeDetailModal.vue"
import { displayTimezone, setDisplayTimezone } from "../src/helpers/display-time"
import type { ChallengeRow } from "../src/types/stats"

const api = vi.hoisted(() => ({
  getChallengeHistory: vi.fn(),
  getChallenge: vi.fn(),
  on: vi.fn((_channel: string, _listener: () => void) => () => undefined),
}))
vi.mock("../src/helpers/api", () => ({ api }))

const challenge: ChallengeRow = {
  challengeId: 42, puuid: "owner", name: "Win streak", description: "Win games.",
  category: "TEAMWORK", idListType: "NONE", gameModes: "[]", currentLevel: "GOLD",
  nextLevel: "PLATINUM", currentValue: 4, currentThreshold: 2, nextThreshold: 5,
  thresholds: "{}", percentile: null, pointsAwarded: 20, isCapstone: 0, isApex: 0,
  isRetired: 0, parentId: null, iconPath: null, completedIds: "[]", updatedAt: 1,
}

const snapshot = (minute: number, currentValue: number, currentLevel = "GOLD") => ({
  challengeId: 42, puuid: "owner", currentValue, currentLevel,
  recordedAt: Date.UTC(2026, 11, 27, 1, minute),
})
const open = (overrides: Partial<ChallengeRow> = {}) => mount(ChallengeDetailModal, {
  props: { challenge: { ...challenge, ...overrides } },
  global: { stubs: { teleport: true } },
})

describe("challenge progress history", () => {
  const originalZone = displayTimezone.value
  afterEach(() => setDisplayTimezone(originalZone))
  beforeEach(() => {
    vi.clearAllMocks()
    api.getChallengeHistory.mockResolvedValue([])
  })

  it("shows the latest three changes with the configured date, including zero and tier-only changes", async () => {
    setDisplayTimezone("America/Los_Angeles")
    api.getChallengeHistory.mockResolvedValue([
      snapshot(1, 2, "SILVER"), snapshot(2, 3, "SILVER"), snapshot(3, 0, "SILVER"),
      snapshot(4, 0), snapshot(5, 4), snapshot(6, 4),
      { ...snapshot(7, 8), puuid: "another player" },
    ])
    const wrapper = open()
    await flushPromises()
    const rows = wrapper.findAll(".history li")
    expect(rows).toHaveLength(3)
    expect(rows[0].text()).toContain("0 → 4")
    expect(rows[1].text()).toContain("SILVER → GOLD")
    expect(rows[1].text()).not.toContain("0 → 0")
    expect(rows[2].text()).toContain("3 → 0")
    expect(rows[0].get("time").attributes("datetime")).toBe("2026-12-27T01:05:00.000Z")
    expect(rows[0].get("time").text()).toBe(new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium", timeStyle: "short", timeZone: "America/Los_Angeles",
    }).format(snapshot(5, 4).recordedAt))
    setDisplayTimezone("UTC")
    await flushPromises()
    expect(displayTimezone.value).toBe("UTC")
    expect(wrapper.get(".history time").text()).toBe(new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium", timeStyle: "short", timeZone: "UTC",
    }).format(snapshot(5, 4).recordedAt))
    expect(api.getChallengeHistory).toHaveBeenCalledWith(42)
    wrapper.unmount()
  })

  it("shows lower ranks in acquisition order and treats zero as unplaced", async () => {
    api.getChallengeHistory.mockResolvedValue([snapshot(1, 0), snapshot(2, 5), snapshot(3, 4)])
    const wrapper = open({ isReverseDirection: 1, currentThreshold: 5, nextThreshold: 3 })
    await flushPromises()
    expect(wrapper.get(".history").text()).toContain("Rank 5 → Rank 4")
    expect(wrapper.get(".history").text()).toContain("Unranked → Rank 5")
    expect(wrapper.get(".history").text()).not.toContain("Rank 0")
    wrapper.unmount()
  })

  it("refreshes the selected challenge without manufacturing progress for a catalog change", async () => {
    api.getChallengeHistory.mockResolvedValue([snapshot(1, 4)])
    const wrapper = open()
    await flushPromises()
    expect(wrapper.find(".history").exists()).toBe(false)
    api.getChallenge.mockResolvedValue({ ...challenge, name: "Updated objective" })
    const [channel, listener] = api.on.mock.calls[0]
    expect(channel).toBe("challenges:updated")
    listener()
    await flushPromises()
    expect(wrapper.get("h2").text()).toBe("Updated objective")
    expect(wrapper.find(".history").exists()).toBe(false)
    wrapper.unmount()
  })

  it("ignores a late answer after switching objectives and keeps details usable offline", async () => {
    let resolve!: (rows: unknown[]) => void
    api.getChallengeHistory.mockImplementationOnce(() => new Promise((done) => { resolve = done }))
      .mockRejectedValueOnce(new Error("unavailable"))
    const wrapper = open()
    await wrapper.setProps({ challenge: { ...challenge, challengeId: 70, name: "Other milestone" } })
    resolve([snapshot(1, 2), snapshot(2, 3)])
    await flushPromises()
    expect(wrapper.get("h2").text()).toBe("Other milestone")
    expect(wrapper.find(".history").exists()).toBe(false)
    wrapper.unmount()
  })
})
