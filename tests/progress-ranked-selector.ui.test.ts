// @vitest-environment happy-dom

import { flushPromises, mount } from "@vue/test-utils"
import { beforeEach, describe, expect, it, vi } from "vitest"
import ProgressPage from "../src/pages/ProgressPage.vue"
import RankGraph from "../src/components/RankGraph.vue"
import { rankToPoints } from "../electron/main/ranked/rank"

const apiMocks = vi.hoisted(() => ({
  getRankedHistory: vi.fn(),
  listGoals: vi.fn(),
  listChallenges: vi.fn(),
  getLifetimeTotals: vi.fn(),
  getRecords: vi.fn(),
  addGoal: vi.fn(),
  removeGoal: vi.fn(),
  on: vi.fn((_channel: string, _listener: () => void) => () => undefined),
}))

vi.mock("../src/helpers/api", () => ({ api: apiMocks }))
vi.mock("../src/helpers/navigation", () => ({ reviewMatch: vi.fn() }))

const point = (recordedAt: number, points: number, label: string) => ({
  recordedAt,
  points,
  label,
  leaguePoints: points % 100,
  wins: 10,
  losses: 8,
})

async function renderProgress() {
  const wrapper = mount(ProgressPage, {
    props: { champions: [], connected: true },
    global: { stubs: { RankGraph: { template: '<div class="rank-graph-stub" />' } } },
  })
  await flushPromises()
  return wrapper
}

describe("Progress ranked selector", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.getRankedHistory.mockResolvedValue([
      {
        queue: "RANKED_FLEX_SR",
        points: [point(1_700_000_000_000, 1_300, "Gold IV")],
      },
      {
        queue: "RANKED_SOLO_5x5",
        points: [
          point(1_700_000_000_000, 1_500, "Gold II"),
          point(1_710_000_000_000, 1_560, "Gold II"),
        ],
      },
      {
        queue: "UNRECOGNIZED_QUEUE",
        points: [point(1_700_000_000_000, 900, "Silver IV")],
      },
    ])
    apiMocks.listGoals.mockResolvedValue([])
    apiMocks.listChallenges.mockResolvedValue([])
    apiMocks.getLifetimeTotals.mockResolvedValue(null)
    apiMocks.getRecords.mockResolvedValue([])
  })

  it("uses the same LP scale for chart labels, apex readings and within-day timestamps", () => {
    const start = new Date(2026, 6, 31, 10, 30).getTime()
    const wrapper = mount(RankGraph, {
      props: {
        points: [
          point(start, rankToPoints("DIAMOND", "I", 99), "Diamond I"),
          point(start + 3_600_000, rankToPoints("MASTER", "I", 0), "Master"),
        ],
      },
      global: { stubs: { BaseEChart: { name: "BaseEChart", props: ["option"], template: "<div />" } } },
    })
    const option = wrapper.findComponent({ name: "BaseEChart" }).props("option")
    expect(option.yAxis.axisLabel.formatter(2799)).toBe("Diamond I · 99")
    expect(option.yAxis.axisLabel.formatter(2800)).toBe("0 LP")
    expect(option.yAxis.axisLabel.formatter(3315)).toBe("515 LP")
    expect(option.xAxis.axisLabel.formatter(start)).not.toBe(option.xAxis.axisLabel.formatter(start + 3_600_000))
    wrapper.unmount()
  })

  it("renders one all-season graph and selects Solo/Duo first", async () => {
    const wrapper = await renderProgress()

    expect(wrapper.findAll(".rank-graph-stub")).toHaveLength(1)
    expect(wrapper.findAll(".ranked-history-panel")).toHaveLength(1)
    expect(wrapper.get<HTMLSelectElement>("#ranked-queue").element.value)
      .toBe("RANKED_SOLO_5x5")
    expect(wrapper.get<HTMLSelectElement>("#ranked-season").element.value).toBe("all")
    expect(wrapper.findAll("#ranked-queue option").map((option) => option.text()))
      .toEqual(["Solo/Duo", "Flex"])
    wrapper.unmount()
  })

  it("uses the exact recorded Classic queue for a goal and prevents double submissions", async () => {
    apiMocks.getRankedHistory.mockResolvedValue([
      { queue: "JADE_RANKED", points: [point(Date.now(), 1070, "Silver II")] },
      { queue: "RANKED_KIWI_JADE", points: [point(Date.now(), 1000, "Silver II")] },
    ])
    let finish!: () => void
    apiMocks.addGoal.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve }))
    const wrapper = await renderProgress()
    expect(wrapper.get("#ranked-queue").text()).toBe("League Classic")
    await wrapper.get(".goals-panel button").trigger("click")
    const [queue, tier] = wrapper.findAll(".rank-fields select")
    expect(queue.text()).not.toContain("KIWI")
    expect(tier.text()).not.toContain("Iron")
    await queue.setValue("JADE_RANKED")
    await tier.setValue("MASTER")
    const save = wrapper.get(".form-actions .variant-primary")
    await save.trigger("click")
    await save.trigger("click")
    expect(apiMocks.addGoal).toHaveBeenCalledTimes(1)
    expect(apiMocks.addGoal).toHaveBeenCalledWith({
      kind: "rank", targetKey: "JADE_RANKED", targetValue: 2800, label: "Reach Master in League Classic",
    })
    finish()
    await flushPromises()
    expect(wrapper.find(".goal-form").exists()).toBe(false)
    wrapper.unmount()
  })

  it("flags reached and duplicate goals and retains the form after a write failure", async () => {
    apiMocks.listGoals.mockResolvedValue([{
      id: 1, kind: "rank", targetKey: "RANKED_SOLO_5x5",
      targetValue: 1600, current: 1560, progress: .975, label: "Reach Platinum",
    }])
    apiMocks.addGoal.mockRejectedValueOnce(new Error("Write failed"))
    const wrapper = await renderProgress()
    await wrapper.get(".goals-panel button").trigger("click")
    const tier = wrapper.findAll(".rank-fields select")[1]
    const save = wrapper.get<HTMLButtonElement>(".form-actions .variant-primary")
    expect(save.element.disabled).toBe(true)
    expect(wrapper.text()).toContain("already meets this goal")
    await tier.setValue("PLATINUM")
    expect(save.element.disabled).toBe(true)
    expect(wrapper.text()).toContain("already have this goal")
    await tier.setValue("EMERALD")
    await save.trigger("click")
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain("Could not save")
    expect(wrapper.find(".goal-form").exists()).toBe(true)
    expect(save.element.disabled).toBe(false)
    wrapper.unmount()
  })

  it("invalidates a challenge milestone changed by a sync while the form is open", async () => {
    const challenge = {
      challengeId: 12, name: "Win matches", nextLevel: "GOLD", currentValue: 4, nextThreshold: 5,
    }
    apiMocks.listChallenges.mockResolvedValue([challenge])
    const wrapper = await renderProgress()
    await wrapper.get(".goals-panel button").trigger("click")
    await wrapper.findAll(".kind-tabs button")[1].trigger("click")
    await wrapper.get(".goal-field input").setValue("Win")
    await wrapper.get(".suggestion").trigger("click")
    const save = wrapper.get<HTMLButtonElement>(".form-actions .variant-primary")
    expect(save.element.disabled).toBe(false)
    apiMocks.listChallenges.mockResolvedValue([{ ...challenge, currentValue: 5, nextThreshold: 10 }])
    apiMocks.on.mock.calls.find(([channel]) => channel === "challenges:updated")![1]()
    await flushPromises()
    expect(save.element.disabled).toBe(true)
    expect(wrapper.text()).toContain("milestone changed")
    wrapper.unmount()
  })

  it("retains rank history through independent archive and record failures, then retries the selected mode", async () => {
    apiMocks.getLifetimeTotals.mockRejectedValueOnce(new Error("Unavailable"))
    apiMocks.getRecords.mockRejectedValueOnce(new Error("Unavailable"))
    const wrapper = await renderProgress()
    expect(wrapper.find(".rank-graph-stub").exists()).toBe(true)
    expect(wrapper.get(".records-card").text()).toContain("Could not refresh")
    await wrapper.get('.records-card [role="alert"] button').trigger("click")
    await flushPromises()
    expect(apiMocks.getRecords).toHaveBeenCalledTimes(2)
    expect(wrapper.get(".records-card").text()).toContain("No personal records yet")
    await wrapper.get(".record-scope-field select").setValue("leagueClassic")
    await flushPromises()
    expect(apiMocks.getRecords).toHaveBeenLastCalledWith({ mode: "league_classic" })
    wrapper.unmount()
  })
})
