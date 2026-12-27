// @vitest-environment happy-dom

import { mount } from "@vue/test-utils"
import { describe, expect, it } from "vitest"
import MatchList from "../src/components/MatchList.vue"
import MatchStatsTable from "../src/components/MatchStatsTable.vue"
import ReviewScoreboard from "../src/components/ReviewScoreboard.vue"
import { participationRatio, rosterGroups } from "../src/helpers/match-roster"
import type { MatchRow, ParticipantRow } from "../src/types/stats"
import type { GameAssetCatalog } from "../src/helpers/game-assets"

const players = (size: number) => Array.from({ length: size }, (_, i) => ({
  participantId: i + 1, isPlayer: Number(i === 0), teamId: i < size / 2 ? 100 : 200,
  kills: 2, deaths: 1, assists: 1, goldEarned: 500, damageToChampions: 1200,
  summonerName: `Player ${i + 1}`, championId: i + 1, recallScore: 90 - i,
  totalMinionsKilled: 20, neutralMinions: 0, items: [1001],
  extendedMetrics: size > 10 ? { playerSubteamId: i % 8 + 1, subteamPlacement: 8 - i % 8 } : {},
} as ParticipantRow))

const game = (participants: ParticipantRow[], arena = false) => ({
  gameId: 9, gameVersion: "16.1", playedAt: Date.now(), durationSecs: 1_200,
  gameMode: arena ? "CHERRY" : "CLASSIC", queueId: arena ? 1740 : 420,
  modeFamily: arena ? "other" : "sr", mode: arena ? "other" : "sr_ranked_solo",
  participants, lobbyPlace: 1, championId: 1, kills: 2, deaths: 1, assists: 1,
  damageToChampions: 1200, totalMinionsKilled: 20, neutralMinions: 0,
} as MatchRow)

function render(match: MatchRow) {
  const props = { match, participants: match.participants!, champions: [] }
  const board = mount(ReviewScoreboard, {
    props: { ...props, teams: [], assets: { items: { 1001: { name: "Boots" } } } as unknown as GameAssetCatalog },
    global: { stubs: { RunePage: true, GradeBadge: true } },
  })
  const list = mount(MatchList, {
    props: { matches: [match], champions: [] },
    global: { stubs: { GradeBadge: true } },
  })
  return { board, list }
}

describe("Recorded match rosters", () => {
  it("uses real Arena pairs across the two artificial sides and preserves item labels", () => {
    const participants = players(16)
    const match = game(participants, true)
    const { board, list } = render(match)
    expect(board.findAll(".team-board")).toHaveLength(8)
    expect(board.findAll(".player-row")).toHaveLength(16)
    expect(board.findAll(".team-board")[0].findAll(".player-name strong").map((row) => row.text()))
      .toEqual(["Player 8", "Player 16"])
    expect(board.get(".build-cell img").attributes("alt")).toBe("Boots")
    expect(board.text()).not.toContain("Blue team")
    expect(list.text()).toContain("Arena")
    expect(list.text()).toContain("Team place #8")
    for (const wrapper of [board, list]) {
      expect(wrapper.text()).not.toContain("% KP")
      expect(wrapper.text()).not.toContain("MVP")
      wrapper.unmount()
    }
    const stats = mount(MatchStatsTable, { props: { match, participants, champions: [] } })
    expect(stats.findAll("thead th span").slice(0, 2).map((cell) => cell.text())).toEqual(["Player 8", "Player 16"])
    expect(stats.findAll("thead .team-split")).toHaveLength(7)
    stats.unmount()
  })

  it("keeps all Arena players together without observed subteams", () => {
    const rows = players(16).map((row) => ({ ...row, extendedMetrics: {} }))
    const match = game(rows, true)
    match.gameMode = ""
    match.queueId = 1750
    expect(rosterGroups(match, rows)).toEqual([{ label: "Arena players", rows }])
  })

  it("does not invent team totals, enemy sides, placement or KP for a partial match", () => {
    const rows = players(10).slice(0, 3)
    const { board, list } = render(game(rows))
    expect(board.findAll(".team-board")).toHaveLength(1)
    expect(board.find(".team-total").exists()).toBe(false)
    expect(board.find(".team-objectives").exists()).toBe(false)
    for (const wrapper of [board, list]) {
      expect(wrapper.text()).not.toContain("% KP")
      expect(wrapper.text()).not.toContain("MVP")
      wrapper.unmount()
    }
  })

  it("uses recorded deaths and valid KP denominators in a complete match", () => {
    const rows = players(10)
    const match = game(rows)
    const { board, list } = render(match)
    expect(board.get(".blue .team-result").text()).toContain("10 / 5 / 5")
    expect(board.get(".blue").text()).toContain("30% KP")
    expect(list.text()).toContain("30.0% KP")
    expect(board.get(".owner").text()).toContain("MVP")
    board.unmount()
    list.unmount()
    rows[0].assists = 15
    expect(participationRatio(match, rows, rows[0])).toBeUndefined()
    rows.forEach((row) => { row.kills = 0 })
    expect(participationRatio(match, rows, rows[0])).toBeUndefined()
  })
})
