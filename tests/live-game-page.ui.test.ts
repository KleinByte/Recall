// @vitest-environment happy-dom
import { flushPromises, mount } from "@vue/test-utils"
import { describe, expect, it, vi } from "vitest"
import { readLiveGameSnapshot } from "../electron/main/game-client.js"
import { LiveTempoTracker } from "../electron/main/live-analysis.js"
import LiveGamePage from "../src/pages/LiveGamePage.vue"

const api = vi.hoisted(() => ({
  getRecommendationObjective: vi.fn().mockResolvedValue("best_overall"),
  getLiveSession: vi.fn(),
  on: vi.fn(() => () => {}),
}))
vi.mock("../src/helpers/api", () => ({ api }))
vi.mock("../src/helpers/game-assets", () => ({
  loadGameAssets: async () => ({ items: {}, augments: {}, abilities: {} }),
}))

async function renderLiveGame(gameMode: string, count: number, incomplete = false) {
  const game = await readLiveGameSnapshot({
    request: async <T>() => ({
      gameData: { gameTime: 650, gameMode },
      activePlayer: { riotId: "P0#NA1", currentGold: incomplete ? undefined : 0 },
      allPlayers: Array.from({ length: count }, (_, index) => ({
        championName: "Test", riotId: `P${index}#NA1`, team: index < count / 2 ? "ORDER" : "CHAOS",
        scores: incomplete && index === 0 ? { deaths: 1 } :
          { kills: 1, deaths: 0, assists: 0, creepScore: 0 },
      })),
    }) as T,
  })
  game.analysis = new LiveTempoTracker().update(game)
  api.getLiveSession.mockResolvedValueOnce({
    phase: "InProgress", game, allies: [], enemies: [], benchChampionIds: [],
  })
  const wrapper = mount(LiveGamePage, {
    props: { champions: null, aramStats: null },
    global: { stubs: { TempoGauge: true } },
  })
  await flushPromises()
  return wrapper
}

describe("live scoreboard", () => {
  it("shows every Arena participant without inventing two sides", async () => {
    const page = await renderLiveGame("CHERRY", 18)
    expect(page.get(".metric-card.score").text()).toContain("Players18")
    expect(page.findAll(".live-team")).toHaveLength(1)
    expect(page.findAll(".live-player")).toHaveLength(18)
    expect(page.text()).not.toMatch(/Opponents|Your team|Win confidence/)
    page.unmount()
  })

  it("keeps measured kills in URF while withholding estimates", async () => {
    const page = await renderLiveGame("URF", 10)
    expect(page.get(".metric-card.score").text()).toMatch(/5\s*–\s*5/)
    expect(page.findAll(".live-team")).toHaveLength(2)
    expect(page.find(".live-intelligence").exists()).toBe(false)
    page.unmount()
  })

  it("shows unknown stats separately from observed zeroes", async () => {
    const partial = await renderLiveGame("ARAM", 10, true)
    expect(partial.get(".live-player.me .live-kda").text()).toBe("—/1/—")
    expect(partial.get(".live-player.me .live-cs").text()).toBe("— CS")
    expect(partial.get(".metric-card.score").text()).toMatch(/—\s*–\s*5/)
    expect(partial.text()).toContain("Current gold—")
    expect(partial.find(".live-intelligence").exists()).toBe(false)
    partial.unmount()
    const complete = await renderLiveGame("ARAM", 10)
    expect(complete.text()).toContain("Current gold0")
    expect(complete.get(".live-intelligence").text()).toContain("Win confidence")
    complete.unmount()
  })
})
