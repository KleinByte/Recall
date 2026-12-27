import { afterEach, describe, expect, it, vi } from "vitest"
import { LEAGUE_READS, leagueClientVersion, leagueReadPath } from "../src/shared/league-client"
import { api } from "../src/helpers/api"
import { loadGameAssets } from "../src/helpers/game-assets"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("local League patch compatibility", () => {
  it("shows the actual build family without branch or patch suffixes", async () => {
    const invoke = vi.fn().mockResolvedValue("16.24.8469498+branch.releases-16-24.code.public")
    vi.stubGlobal("window", { ipcRenderer: { invoke } })
    expect(await api.getClientGameVersion()).toBe("16.24")
    expect(invoke).toHaveBeenCalledWith("lcu:request", "/lol-patch/v1/game-version")
    expect(leagueClientVersion("17.1")).toBe("17.1")
    expect(leagueClientVersion("patch unavailable")).toBeUndefined()
    expect(leagueClientVersion({})).toBeUndefined()
  })

  it("restricts renderer requests to the supported local read endpoints", () => {
    for (const path of Object.values(LEAGUE_READS)) expect(leagueReadPath(path)).toBe(path)
    for (const path of ["/other", undefined, "/lol-patch/v1/game-version?unexpected", {}]) {
      expect(() => leagueReadPath(path)).toThrow("Unsupported League client request")
    }
  })

  it("uses local catalog names, rarities and bundled art when disconnected from the CDN", async () => {
    const invoke = vi.fn(async (_channel: string, path: string) => {
      if (path === LEAGUE_READS.augments) return [{
        id: 1205, nameTRA: "ADAPt", rarity: "kSilver", summaryDescription: "Example",
        augmentSmallIconPath: "/lol-game-data/assets/ASSETS/UX/Cherry/Augments/Icons/ADAPt_small.png",
      }]
      if (path === LEAGUE_READS.items) return [{ id: 1001, name: "Boots" }]
      return undefined
    })
    vi.stubGlobal("window", { ipcRenderer: { invoke } })
    const fetch = vi.fn().mockRejectedValue(new Error("offline"))
    vi.stubGlobal("fetch", fetch)
    const catalog = await loadGameAssets()
    expect(catalog.augmentSource).toBe("league_client")
    expect(catalog.augments[1205]).toMatchObject({
      name: "ADAPt", rarity: "Silver", description: "Example",
      icon: expect.stringMatching(/default\/assets\/ux\/cherry\/augments\/icons\/adapt_small\.png$/),
    })
    expect(catalog.items[1001]).toMatchObject({ name: "Boots", icon: "/items/1001.png" })
    expect(fetch.mock.calls.some(([url]) => url.includes("communitydragon"))).toBe(false)
  })

  it("falls back independently for missing endpoints and retries a partial catalog", async () => {
    const invoke = vi.fn(async (_channel: string, path: string) => {
      if (path === LEAGUE_READS.items) return [{ id: 1001, name: "Boots" }]
      if (path === LEAGUE_READS.augments) throw new Error("client endpoint unavailable")
    })
    vi.stubGlobal("window", { ipcRenderer: { invoke } })
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      url.endsWith("cherry-augments.json")
        ? Response.json([{ id: 800, nameTRA: "Example", rarity: "kGold" }])
        : new Response(null, { status: 503 })))
    const catalog = await loadGameAssets()
    expect(catalog.augmentSource).toBe("communitydragon")
    expect(catalog.augments[800]).toMatchObject({ name: "Example", rarity: "Gold" })
    expect(catalog.items[1001].name).toBe("Boots")
  })

  it("ignores malformed client entries and keeps later spell slots in position", async () => {
    const invoke = vi.fn(async (_channel: string, path: string) => {
      if (path === LEAGUE_READS.items) return [null, { id: 0 }, { id: "false" }]
      if (path === LEAGUE_READS.augments) return [
        { id: 5, nameTRA: {}, name: "Example", augmentSmallIconPath: 12, rarity: "kGold" },
        { id: 7, nameTRA: "   ", description: [] },
      ]
    })
    vi.stubGlobal("window", { ipcRenderer: { invoke } })
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("items.json")) return Response.json([{ id: 1001, name: "Fallback boots" }])
      if (url.endsWith("championFull.json")) return Response.json({
        data: { Ahri: { key: "103", spells: [null, { name: "Fox-Fire" }] } },
      })
      return new Response(null, { status: 503 })
    }))
    const catalog = await loadGameAssets()
    expect(catalog.items[1001].name).toBe("Fallback boots")
    expect(catalog.augments[5]).toMatchObject({ name: "Example", icon: "", rarity: "Gold" })
    expect(catalog.augments[7]).toMatchObject({ name: "Augment 7", description: undefined })
    expect(catalog.abilities[103].map((spell) => spell.name)).toEqual(["Ability 1", "Fox-Fire"])
  })
})
