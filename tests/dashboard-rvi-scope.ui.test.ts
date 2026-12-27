// @vitest-environment happy-dom

import { flushPromises, mount } from "@vue/test-utils"
import { beforeEach, describe, expect, it, vi } from "vitest"
import DashboardPage from "../src/pages/DashboardPage.vue"
import { displayTimezone, setDisplayTimezone } from "../src/helpers/display-time"
import type { PerformanceProfile, StatsSummary } from "../src/types/stats"

const apiMocks = vi.hoisted(() => ({
  getSummary: vi.fn(),
  getMatches: vi.fn(),
  getRankedChampions: vi.fn(),
  getProfile: vi.fn(),
  getProfileTrend: vi.fn(),
  listChallenges: vi.fn(),
  getRankedHistory: vi.fn(),
  getRviProfile: vi.fn(),
  on: vi.fn(() => () => undefined),
}))

vi.mock("../src/helpers/api", () => ({ api: apiMocks }))

const summary: StatsSummary = {
  games: 12,
  wins: 7,
  losses: 5,
  winRate: 7 / 12,
  avgKills: 6,
  avgDeaths: 4,
  avgAssists: 8,
  kda: 3.5,
  avgDamageToChampions: 22_000,
  avgDamageTaken: 18_000,
  avgGold: 12_500,
  avgDurationSecs: 1_800,
  pentaKills: 0,
  currentStreak: 1,
  longestWinStreak: 3,
  averageRecallScore: 61,
  gradedGames: 10,
}

const profile = (score: number): PerformanceProfile => ({
  score,
  dimensions: [],
} as PerformanceProfile)

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((next) => { resolve = next })
  return { promise, resolve }
}

function mountDashboard() {
  return mount(DashboardPage, {
    props: { champions: [], connected: true },
    global: {
      stubs: {
        RankedHistoryPanel: true,
        PerformanceRadar: { template: '<div class="radar-stub" />' },
      },
    },
  })
}

describe("Dashboard RVI scope", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.getSummary.mockResolvedValue(summary)
    apiMocks.getMatches.mockResolvedValue([])
    apiMocks.getRankedChampions.mockResolvedValue({
      ranked: [], earlySignals: [], best: [], worst: [],
    })
    apiMocks.getProfile.mockResolvedValue({ challenges: null, ranked: null, mastery: [] })
    apiMocks.getProfileTrend.mockResolvedValue([])
    apiMocks.listChallenges.mockResolvedValue([])
    apiMocks.getRankedHistory.mockResolvedValue([])
  })

  it("includes the first ranked change after midnight and rolls the day over while open", async () => {
    const midnight = new Date(2026, 11, 12).getTime()
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    vi.setSystemTime(midnight - 1_000)
    apiMocks.getRankedHistory.mockResolvedValue([
      { queue: "JADE_RANKED", points: [
        { recordedAt: midnight - 90_000_000, points: 1040 },
        { recordedAt: midnight - 2_000, points: 1063 },
      ] },
      { queue: "RANKED_TFT", points: [
        { recordedAt: midnight - 3_000, points: 1200 },
        { recordedAt: midnight - 2_000, points: 1400 },
      ] },
    ])
    const wrapper = mountDashboard()
    try {
      await flushPromises()
      const lp = () => wrapper.findAll(".reading").find((entry) => entry.text().includes("LP today"))!.get("dd").text()
      expect(lp()).toBe("+23")
      await vi.advanceTimersByTimeAsync(1_200)
      await flushPromises()
      expect(lp()).toBe("–")
      expect(apiMocks.getSummary).toHaveBeenLastCalledWith({ sinceMs: midnight })
    } finally {
      wrapper.unmount()
      vi.useRealTimers()
    }
  })

  it.each([
    [Date.UTC(2026, 2, 8, 6), 23],
    [Date.UTC(2026, 10, 1, 5), 25],
  ])("reschedules the dashboard's current session in the selected timezone at %i", async (start, hours) => {
    const prior = displayTimezone.value
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    vi.setSystemTime(start)
    setDisplayTimezone("UTC")
    const wrapper = mountDashboard()
    try {
      await flushPromises()
      setDisplayTimezone("America/Chicago")
      await flushPromises()
      expect(apiMocks.getSummary).toHaveBeenLastCalledWith({ sinceMs: start })
      await vi.advanceTimersByTimeAsync(hours * 3_600_000 - 1)
      await flushPromises()
      expect(apiMocks.getSummary).toHaveBeenLastCalledWith({ sinceMs: start })
      await vi.advanceTimersByTimeAsync(100)
      await flushPromises()
      expect(apiMocks.getSummary).toHaveBeenLastCalledWith({ sinceMs: start + hours * 3_600_000 })
    } finally {
      wrapper.unmount()
      setDisplayTimezone(prior)
      vi.useRealTimers()
    }
  })

  it("skips incomplete profile categories while preserving valid totals", async () => {
    apiMocks.getProfileTrend.mockResolvedValue([
      { recordedAt: Date.now() - 7 * 86_400_000, totalScore: 340 },
      { recordedAt: Date.now(), totalScore: 355 },
    ])
    apiMocks.getProfile.mockResolvedValue({ challenges: {
      overallLevel: "GOLD", totalScore: 355, percentile: 12,
      categoryJson: JSON.stringify([null, {}, { category: "VETERANCY", current: 73, max: 150 }]),
    } })
    const wrapper = mountDashboard()
    await flushPromises()
    expect(wrapper.get(".overall").text()).toContain("355 points")
    expect(wrapper.get(".overall").text()).toContain("+15 points since")
    expect(wrapper.findAll(".category")).toHaveLength(1)
    expect(wrapper.get(".category").text()).toContain("VETERANCY")
    expect(wrapper.get(".category").text()).not.toContain("NaN")
    wrapper.unmount()
  })

  it("keeps the archive available if the champion panel fails and retries without losing the scope", async () => {
    apiMocks.getRankedChampions.mockRejectedValueOnce(new Error("Unavailable"))
    apiMocks.getRviProfile.mockResolvedValue(profile(64))
    const wrapper = mountDashboard()
    await flushPromises()
    expect(wrapper.find(".status-deck").exists()).toBe(true)
    await wrapper.get('select[aria-label="RVI scope"]').setValue("allRift")
    await wrapper.get('[role="alert"] button').trigger("click")
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(wrapper.text()).toContain("64 · All Summoner's Rift")
    wrapper.unmount()
  })

  it("lets a failed profile retry without switching the scope", async () => {
    apiMocks.getRviProfile.mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValueOnce(profile(58))
    const wrapper = mountDashboard()
    await flushPromises()
    expect(wrapper.text()).toContain("RVI profile unavailable")
    await wrapper.get(".rvi-panel .ui-empty-actions button").trigger("click")
    await flushPromises()
    expect(wrapper.text()).toContain("58 · Ranked Solo/Duo")
    wrapper.unmount()
  })

  it("defaults to Solo/Duo and keeps its selector visible while loading and building", async () => {
    const pending = deferred<PerformanceProfile | undefined>()
    apiMocks.getRviProfile.mockReturnValueOnce(pending.promise)
    const wrapper = mountDashboard()
    await flushPromises()

    const selector = wrapper.get<HTMLSelectElement>('select[aria-label="RVI scope"]')
    expect(selector.element.value).toBe("rankedSolo")
    expect(wrapper.text()).toContain("Loading RVI profile")
    expect(apiMocks.getRviProfile).toHaveBeenCalledWith(
      { mode: "sr_ranked_solo" },
      "sr",
    )

    pending.resolve(undefined)
    await flushPromises()

    expect(wrapper.get('select[aria-label="RVI scope"]').exists()).toBe(true)
    expect(wrapper.text()).toContain("RVI is still building")
    expect(wrapper.text()).toContain("Ranked Solo/Duo does not yet have enough measured")
  })

  it("loads All Summoner's Rift and ignores an older Solo/Duo response", async () => {
    const pendingSolo = deferred<PerformanceProfile | undefined>()
    apiMocks.getRviProfile
      .mockReturnValueOnce(pendingSolo.promise)
      .mockResolvedValueOnce(profile(73))
    const wrapper = mountDashboard()
    await flushPromises()

    await wrapper.get('select[aria-label="RVI scope"]').setValue("allRift")
    await flushPromises()

    expect(apiMocks.getRviProfile).toHaveBeenLastCalledWith(
      { modeFamily: "sr" },
      "sr",
    )
    expect(wrapper.text()).toContain("73 · All Summoner's Rift")

    pendingSolo.resolve(profile(41))
    await flushPromises()
    expect(wrapper.text()).toContain("73 · All Summoner's Rift")
    expect(wrapper.text()).not.toContain("41 ·")
  })
})
