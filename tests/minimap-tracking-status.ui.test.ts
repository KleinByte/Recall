// @vitest-environment happy-dom

import { flushPromises, mount } from "@vue/test-utils"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import MinimapTrackingStatus from "../src/components/MinimapTrackingStatus.vue"
import type { MinimapTrackingHealth } from "../src/types/app"

const read = vi.hoisted(() => vi.fn<() => Promise<MinimapTrackingHealth>>())
vi.mock("../src/helpers/api", () => ({ api: { getMinimapTrackingHealth: read } }))

const capturing: MinimapTrackingHealth = {
  state: "capturing", processedFrames: 10, confirmedObservations: 34,
}

describe("minimap recording indicator", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    read.mockReset()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("distinguishes eligible capture, confirmed tracking, and a failed worker", async () => {
    read.mockResolvedValueOnce({ ...capturing, confirmedObservations: 0 })
      .mockResolvedValueOnce(capturing)
      .mockResolvedValueOnce({ ...capturing, visionWorkerState: "failed", nextRetryAt: 500 })
    const wrapper = mount(MinimapTrackingStatus)
    await flushPromises()
    expect(wrapper.text()).toContain("Waiting for confirmed champion positions")
    expect(wrapper.classes()).not.toContain("active")
    await vi.advanceTimersByTimeAsync(3_000)
    expect(wrapper.get('[role="status"]').text()).toContain("Tracking minimap movement")
    expect(wrapper.get(".counts").text()).toContain("34 confirmed positions")
    expect(wrapper.classes()).toContain("active")
    await vi.advanceTimersByTimeAsync(3_000)
    expect(wrapper.classes()).not.toContain("active")
    expect(wrapper.text()).toContain("Tracking interrupted · retrying automatically")
    expect(wrapper.find(".counts").exists()).toBe(false)
    wrapper.unmount()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it("recovers from IPC failure and explains why an unsupported map is idle", async () => {
    read.mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce({ ...capturing, state: "idle", eligibilityReason: "map_not_summoners_rift" })
      .mockResolvedValueOnce({ ...capturing, state: "degraded", calibrationFailureReason: "changed" })
    const wrapper = mount(MinimapTrackingStatus)
    await flushPromises()
    expect(wrapper.text()).toContain("status unavailable")
    await vi.advanceTimersByTimeAsync(3_000)
    expect(wrapper.text()).toContain("available on Summoner’s Rift")
    await vi.advanceTimersByTimeAsync(3_000)
    expect(wrapper.text()).toContain("Minimap calibration interrupted")
    wrapper.unmount()
  })

  it("does no work hidden and never restarts a poll after a late reply", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true)
    let finish!: (health: MinimapTrackingHealth) => void
    read.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const wrapper = mount(MinimapTrackingStatus)
    await vi.advanceTimersByTimeAsync(6_000)
    expect(read).not.toHaveBeenCalled()
    hidden.mockReturnValue(false)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(read).toHaveBeenCalledTimes(1)
    wrapper.unmount()
    finish(capturing)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(read).toHaveBeenCalledTimes(1)
  })
})
