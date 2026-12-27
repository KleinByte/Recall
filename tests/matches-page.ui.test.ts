// @vitest-environment happy-dom

import { flushPromises, mount } from "@vue/test-utils"
import { beforeEach, describe, expect, it, vi } from "vitest"
import MatchesPage from "../src/pages/MatchesPage.vue"
import type { MatchPage } from "../src/types/stats"

const api = vi.hoisted(() => ({
  listMatches: vi.fn(),
  getSummary: vi.fn(),
  getPlayedChampionIds: vi.fn(),
  listTags: vi.fn(),
  on: vi.fn(() => () => undefined),
}))
vi.mock("../src/helpers/api", () => ({ api }))

function pageResult(page: number) {
  return { page, pageSize: 25, total: 121, rows: [{ gameId: page }] } as MatchPage
}

const mountPage = () => mount(MatchesPage, {
  props: { champions: null, connected: true },
  global: { stubs: { MatchList: true } },
})

describe("match browsing", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.listMatches.mockImplementation(async (_query, page) => pageResult(page))
    api.getSummary.mockResolvedValue({ games: 0 })
    api.getPlayedChampionIds.mockResolvedValue([22, 60_022])
    api.listTags.mockResolvedValue([])
  })

  it("does not let a late page response overwrite a newer filter", async () => {
    const wrapper = mountPage()
    await flushPromises()
    let resolveSecond!: (value: MatchPage) => void
    api.listMatches.mockReturnValueOnce(new Promise((resolve) => { resolveSecond = resolve }))
    await wrapper.findAll(".pagination button").find((button) => button.text() === "Next")!.trigger("click")
    await flushPromises()
    const aram = wrapper.findAll(".mode-row button").find((button) => button.text() === "ARAM")!
    expect(aram.attributes("aria-pressed")).toBe("false")
    await aram.trigger("click")
    resolveSecond(pageResult(2))
    await flushPromises()
    expect(aram.attributes("aria-pressed")).toBe("true")
    expect(api.listMatches).toHaveBeenLastCalledWith(expect.objectContaining({ modes: ["aram"] }), 1, 25)
    expect(wrapper.get(".current").text()).toBe("Page 1 of 5")
    wrapper.unmount()
  })

  it("resets both page controls on resize and offers played champions offline", async () => {
    const wrapper = mountPage()
    await flushPromises()
    expect(wrapper.get(".control-row").text()).toContain("Ashe (Classic)")
    expect(wrapper.get(".mode-row").text()).toContain("URF")
    await wrapper.get(".clear").trigger("click")
    await flushPromises()
    expect(api.listMatches).toHaveBeenLastCalledWith(
      expect.objectContaining({ minDurationSecs: undefined }), 1, 25,
    )
    await wrapper.findAll(".pagination button").find((button) => button.text() === "Last")!.trigger("click")
    await flushPromises()
    expect(wrapper.get(".current").text()).toBe("Page 5 of 5")
    await wrapper.get(".page-size-select").setValue("50")
    await flushPromises()
    expect(api.listMatches).toHaveBeenLastCalledWith(expect.anything(), 1, 50)
    expect(wrapper.findAll(".current").map((entry) => entry.text())).toEqual(["Page 1 of 3", "Page 1 of 3"])
    wrapper.unmount()
  })

  it("distinguishes a failed page from an empty one, with independent summary and tag reads", async () => {
    api.listMatches.mockRejectedValueOnce(new Error("Unavailable"))
    api.getSummary.mockRejectedValueOnce(new Error("Unavailable")).mockRejectedValueOnce(new Error("Unavailable"))
    api.listTags.mockRejectedValueOnce(new Error("Unavailable"))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const wrapper = mountPage()
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain("Match history unavailable")
    await wrapper.get('[role="alert"] button').trigger("click")
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.find("match-list-stub").exists()).toBe(true)
    wrapper.unmount()
    warn.mockRestore()
  })
})
