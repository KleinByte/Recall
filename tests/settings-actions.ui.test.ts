// @vitest-environment happy-dom

import { flushPromises, mount } from "@vue/test-utils"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import SettingsPage from "../src/pages/SettingsPage.vue"

const api = vi.hoisted(() => ({
  on: vi.fn(), onUpdateStatus: vi.fn(),
  getLaunchAtLogin: vi.fn(), saveLaunchAtLogin: vi.fn(),
  getMinimapTelemetryEnabled: vi.fn(), saveMinimapTelemetryEnabled: vi.fn(),
  getMinimapVisionDebugEnabled: vi.fn(), getMinimapVisionDebugOverlayEnabled: vi.fn(),
  getMinimapTrackingHealth: vi.fn(), getStatsMeta: vi.fn(), getUpdateStatus: vi.fn(),
  getRiotApiKeyStatus: vi.fn(), getDataTrust: vi.fn(), checkDataTrust: vi.fn(),
  getDisplayTimezone: vi.fn(), useSystemTimezone: vi.fn(), getTempoOverlayStatus: vi.fn(),
  getPerformanceReferenceStatus: vi.fn(), rebuildPerformanceReference: vi.fn(),
  clearRiotApiKey: vi.fn(), exportHistory: vi.fn(), createBackup: vi.fn(), refreshChallenges: vi.fn(),
}))
vi.mock("../src/helpers/api", () => ({ api }))
const handlers = new Map<string, (value: unknown) => void>()
const props = {
  isColoredWhenDone: true, showChampionNames: false, connected: true,
  refreshAramStats: vi.fn().mockResolvedValue(undefined),
}
const render = () => mount(SettingsPage, { props })
type Settings = ReturnType<typeof render>
const button = (wrapper: Settings, text: string) => {
  const found = wrapper.findAll("button").find((el) => el.text() === text)
  if (!found) throw new Error("Missing button " + text)
  return found
}
const click = async (wrapper: Settings, text: string) => {
  await button(wrapper, text).trigger("click")
  await flushPromises()
}
const report = {
  state: "healthy", clientHealth: { status: "healthy" }, optionalHistory: { status: "not_configured" },
  database: { completeScoreboardPercent: 100, gradedPercent: 100, captureManifestPercent: 100,
    matchCount: 1, schemaDriftMatchCount: 0 },
  leagueClient: {}, riotHistory: { coverage: { idsScanned: 0, downloaded: 0, imported: 0, skipped: 0 }, rateLimits: [] },
  backups: [{ fileName: "stats-1.db", reason: "manual", integrity: "ok" }],
}

describe("Settings actions", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    handlers.clear()
    api.on.mockImplementation((name, fn) => {
      handlers.set(name, fn)
      return () => handlers.delete(name)
    })
    api.onUpdateStatus.mockReturnValue(() => {})
    api.getLaunchAtLogin.mockResolvedValue(false)
    api.getMinimapTelemetryEnabled.mockResolvedValue(true)
    api.getMinimapTrackingHealth.mockResolvedValue({ state: "idle" })
    api.getStatsMeta.mockResolvedValue({ totalMatches: 1 })
    api.getUpdateStatus.mockResolvedValue({ kind: "up-to-date" })
    api.getRiotApiKeyStatus.mockResolvedValue({ configured: true, protected: true })
    api.getDisplayTimezone.mockResolvedValue({ timeZone: "UTC" })
    api.getTempoOverlayStatus.mockResolvedValue({ locked: false, visible: false, shortcutRegistered: true })
    api.getPerformanceReferenceStatus.mockResolvedValue({ supportedScopes: ["sr"], modeReferences: [] })
    api.getDataTrust.mockResolvedValue(report)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("describes the saved colors accurately and keeps the last successful switch on failure", async () => {
    api.saveMinimapTelemetryEnabled.mockRejectedValueOnce(new Error("read-only"))
    const wrapper = render()
    await flushPromises()
    const colors = wrapper.findAll("label").find((el) => el.text().includes("Show completed champions in color"))!
    expect((colors.get("input").element as HTMLInputElement).checked).toBe(true)
    await colors.get("input").setValue(false)
    expect(wrapper.emitted("update:isColoredWhenDone")).toEqual([[false]])
    await click(wrapper, "Gameplay")
    const tracking = wrapper.findAll("label").find((el) => el.text().includes("Track minimap"))!.get("input")
    await tracking.setValue(false)
    await flushPromises()
    expect(api.saveMinimapTelemetryEnabled).toHaveBeenCalledWith(false)
    expect((tracking.element as HTMLInputElement).checked).toBe(true)
    expect(wrapper.get('[role="alert"]').text()).toContain("previous choice")
    expect(wrapper.find(".tracking-status").exists()).toBe(true)
    wrapper.unmount()
    expect(handlers.size).toBe(0)
  })

  it("keeps late status snapshots from undoing events and reports action failures", async () => {
    api.useSystemTimezone.mockRejectedValueOnce(new Error("read-only"))
    api.clearRiotApiKey.mockRejectedValueOnce(new Error("read-only"))
    api.refreshChallenges.mockResolvedValue({ total: 399, changed: 1 })
    const wrapper = render()
    handlers.get("tempo-overlay:status")?.({ visible: true, locked: true, shortcutRegistered: true })
    handlers.get("recall:timezone-changed")?.({ timeZone: "Asia/Kathmandu" })
    await flushPromises()
    expect(wrapper.text()).toContain("Asia/Kathmandu")
    await click(wrapper, "Use system timezone")
    expect(wrapper.text()).toContain("Couldn’t restore")
    await click(wrapper, "Gameplay")
    expect(button(wrapper, "Hide overlay").isVisible()).toBe(true)
    expect(wrapper.text()).toContain("Press Alt+T twice")
    handlers.get("tempo-overlay:status")?.({ visible: true, locked: true, shortcutRegistered: false })
    await flushPromises()
    expect(wrapper.text()).toContain("Alt+T is unavailable")
    expect(wrapper.text()).toContain("Hide the overlay, then show it again")
    expect(wrapper.text()).not.toContain("Press Alt+T")
    await click(wrapper, "Refresh challenges")
    expect(wrapper.text()).toContain("Checked 399 challenges. 1 updated.")
    await click(wrapper, "Riot & history")
    await click(wrapper, "Remove key")
    expect(wrapper.text()).toContain("Couldn’t remove")
    expect(button(wrapper, "Remove key").attributes("disabled")).toBeUndefined()
    wrapper.unmount()
  })

  it("allows verification retry and blocks conflicting writes until a failed backup resolves", async () => {
    api.getDataTrust.mockRejectedValueOnce(new Error("busy"))
    api.checkDataTrust.mockResolvedValue(report)
    let fail!: () => void
    api.createBackup.mockReturnValueOnce(new Promise((_, reject) => {
      fail = () => reject(new Error("disk full"))
    }))
    const wrapper = render()
    await click(wrapper, "Data")
    expect(wrapper.text()).toContain("Couldn’t verify local data")
    await click(wrapper, "Check now")
    expect(wrapper.text()).not.toContain("Couldn’t verify local data")
    await click(wrapper, "Create backup")
    for (const label of ["Restore", "Delete", "Full Recall backup", "Recalibrate all modes"]) {
      expect(button(wrapper, label).attributes("disabled")).toBeDefined()
    }
    fail()
    await flushPromises()
    expect(wrapper.text()).toContain("Couldn’t create a backup")
    expect(button(wrapper, "Restore").attributes("disabled")).toBeUndefined()
    api.exportHistory.mockRejectedValueOnce(new Error("unavailable"))
    await click(wrapper, "Match summary CSV")
    expect(wrapper.text()).toContain("Couldn’t export")
    wrapper.unmount()
  })
})
