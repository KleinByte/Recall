// @vitest-environment happy-dom

import { flushPromises, mount } from "@vue/test-utils"
import { beforeEach, describe, expect, it, vi } from "vitest"
import TempoOverlayApp from "../src/TempoOverlayApp.vue"
import MinimapVisionDebugOverlay from "../src/MinimapVisionDebugOverlay.vue"

const api = vi.hoisted(() => ({
  getLiveSession: vi.fn(),
  getTempoOverlayStatus: vi.fn(),
  lockTempoOverlay: vi.fn(),
  getMinimapVisionDebugStatus: vi.fn(),
  on: vi.fn(),
}))
vi.mock("../src/helpers/api", () => ({ api }))

const listeners = new Map<string, (value: unknown) => void>()
const locked = { visible: true, locked: true, shortcutRegistered: true }
const unlocked = { ...locked, locked: false }

describe("live overlay IPC lifecycle", () => {
  beforeEach(() => {
    listeners.clear()
    api.on.mockImplementation((channel, handler) => {
      listeners.set(channel, handler)
      return () => listeners.delete(channel)
    })
    api.getLiveSession.mockResolvedValue({ phase: "Idle" })
    api.getTempoOverlayStatus.mockResolvedValue(unlocked)
    api.getMinimapVisionDebugStatus.mockResolvedValue(unlocked)
  })

  it("keeps newer Tempo and lock events while opening and disposes both subscriptions", async () => {
    const wrapper = mount(TempoOverlayApp, { global: { stubs: { TempoGauge: true } } })
    listeners.get("live:updated")?.({
      phase: "InProgress",
      game: { analysis: { tempo: { score: 70, label: "Building", direction: "up" } } },
    })
    listeners.get("tempo-overlay:status")?.(locked)
    await flushPromises()
    expect(wrapper.text()).toContain("Rising")
    expect(wrapper.classes()).toContain("locked")
    wrapper.unmount()
    expect(listeners.size).toBe(0)
  })

  it("distinguishes unavailable modes from loading and ignores stale scores on metadata refresh", async () => {
    const wrapper = mount(TempoOverlayApp, { global: { stubs: { TempoGauge: true } } })
    const publish = async (state: object) => {
      listeners.get("live:updated")?.({ phase: "InProgress", ...state })
      await flushPromises()
    }
    await publish({})
    expect(wrapper.text()).toContain("live scores for both teams")
    expect(wrapper.text()).not.toContain("Start a game")
    const game = { analysis: { tempo: { score: 70, label: "Building", direction: "up" } } }
    await publish({ game, queueId: 1740 })
    expect(wrapper.text()).toContain("Tempo unavailable in Arena")
    expect(wrapper.text()).not.toContain("Rising")
    await publish({ game, queueId: 1900 })
    expect(wrapper.text()).toContain("Tempo unavailable")
    expect(wrapper.text()).not.toContain("Arena")
    await publish({ game, queueId: 450 })
    expect(wrapper.text()).toContain("Rising")
    wrapper.unmount()
  })

  it("keeps an overlay reopened while the previous lock request finishes", async () => {
    let finishLock!: () => void
    api.lockTempoOverlay.mockImplementationOnce(() =>
      new Promise((resolve) => { finishLock = () => resolve(locked) }))
    const wrapper = mount(TempoOverlayApp)
    await flushPromises()
    await wrapper.get("button").trigger("click")
    listeners.get("tempo-overlay:status")?.(unlocked)
    finishLock()
    await flushPromises()
    expect(wrapper.classes()).not.toContain("locked")
    wrapper.unmount()
  })

  it("continues receiving live events if the initial IPC snapshot fails", async () => {
    api.getLiveSession.mockRejectedValueOnce(new Error("game loading"))
    api.getTempoOverlayStatus.mockRejectedValueOnce(new Error("window still opening"))
    const wrapper = mount(TempoOverlayApp, { global: { stubs: { TempoGauge: true } } })
    await flushPromises()
    listeners.get("live:updated")?.({
      phase: "InProgress",
      game: { analysis: { tempo: { score: 20, label: "Collapsing", direction: "down" } } },
    })
    listeners.get("tempo-overlay:status")?.(locked)
    await flushPromises()
    expect(wrapper.text()).toContain("Falling")
    expect(wrapper.classes()).toContain("locked")
    wrapper.unmount()
  })

  it("receives the initial minimap diagnostics before the status request resolves", async () => {
    const wrapper = mount(MinimapVisionDebugOverlay)
    listeners.get("minimap-vision-debug:status")?.(locked)
    listeners.get("minimap-vision-debug:update")?.({
      enabled: true, state: "capturing", proposals: [], detections: [], confirmed: [], camps: [],
      health: { achievedFps: 0, captureAttempts: 0, processedFrames: 0, rejectedFrames: 0, calibrationFailures: 0 },
    })
    await flushPromises()
    expect(wrapper.get(".state").text()).toBe("capturing")
    expect(wrapper.classes()).toContain("locked")
    wrapper.unmount()
    expect(listeners.size).toBe(0)
  })
})
