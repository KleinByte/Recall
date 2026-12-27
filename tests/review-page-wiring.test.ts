// @vitest-environment happy-dom

import { flushPromises, mount } from "@vue/test-utils"
import { defineComponent, h } from "vue"
import { beforeEach, describe, expect, it, vi } from "vitest"
import ReviewPage from "../src/pages/ReviewPage.vue"
import { focusReviewGameId } from "../src/helpers/navigation"
import type { Champion } from "../src/types/lol"
import type { MatchReview, TimelineFrame } from "../src/types/review"
import type { ParticipantRow, TeamRow } from "../src/types/stats"

const apiMocks = vi.hoisted(() => ({
  getReviewOverview: vi.fn(),
  getMatchReview: vi.fn(),
  getJunglePathingReview: vi.fn(),
  getPracticeRecordings: vi.fn(),
  getPracticePlayback: vi.fn(),
  getOwnerAugmentSummaries: vi.fn(),
  getRviProfile: vi.fn(),
  getReviewSessions: vi.fn(),
  setSessionBoundary: vi.fn(),
  listTags: vi.fn(),
  listMatches: vi.fn(),
  saveAnnotation: vi.fn(),
  getTimeline: vi.fn(),
  cacheAugmentCatalog: vi.fn(),
}))
const eventMocks = vi.hoisted(() => ({ on: vi.fn() }))
const loadGameAssetsMock = vi.hoisted(() => vi.fn())

vi.mock("../src/helpers/api", () => ({ api: apiMocks }))
vi.mock("../src/helpers/use-api-events", () => ({
  useApiEvents: () => eventMocks,
}))
vi.mock("../src/helpers/game-assets", async () => {
  const actual = await vi.importActual<typeof import("../src/helpers/game-assets")>(
    "../src/helpers/game-assets",
  )
  return { ...actual, loadGameAssets: loadGameAssetsMock }
})

const champions: Champion[] = [{
  id: 22,
  alias: "Ashe",
  name: "Ashe",
  roles: ["marksman"],
  primaryArchetype: "marksman",
  isVisibleInClient: true,
}]

function frame(timestamp: number, teamGoldComplete = true): TimelineFrame {
  return {
    timestamp, teamGoldComplete, blueGold: 2_500, redGold: 2_500,
    ownerGold: 500, ownerLevel: 1, ownerXp: 0, ownerCs: 0,
    participants: [{
      participantId: 1, teamId: 100, position: { x: 1_500, y: 1_500 },
      currentGold: 500, totalGold: 500, level: 1, xp: 0, minionsKilled: 0, jungleMinionsKilled: 0,
    }],
  }
}

function reviewFixture(jungling = false): MatchReview {
  const owner = {
    participantId: 1,
    teamId: 100,
    isPlayer: 1,
    championId: 22,
    summonerName: "Owner#NA1",
    recallScore: 74,
    augments: [],
    spell1Id: jungling ? 11 : 4,
    spell2Id: 14,
    resolvedPosition: jungling ? "JUNGLE" : "BOTTOM",
    positionResolverVersion: 3,
  } as ParticipantRow
  const team = {
    gameId: 42,
    puuid: "owner",
    teamId: 100,
    bans: "[]",
  } as TeamRow

  return {
    match: {
      gameId: 42,
      playedAt: 1_725_000_000_000,
      modeFamily: jungling ? "sr" : "other",
      mapId: jungling ? 11 : undefined,
      lobbyPlace: 1,
      lobbySize: 1,
      grade: "A",
      gradeReferenceSampleCount: 12,
      resolvedPosition: jungling ? "JUNGLE" : "BOTTOM",
      positionResolverVersion: 3,
    },
    records: [],
    scoreboard: jungling ? Array.from({ length: 10 }, (_, i) => ({
      ...owner, isPlayer: Number(i === 0), participantId: i + 1, teamId: i < 5 ? 100 : 200,
    })) : [owner],
    teams: [team],
    labels: [],
    highlights: [],
    annotation: {
      gameId: 42,
      note: "",
      bookmarked: false,
      tags: [],
    },
    timeline: { status: "pending" },
  } as MatchReview
}

const MatchReviewHeroStub = defineComponent({
  name: "MatchReviewHero",
  props: {
    review: { type: Object, required: true },
    champions: { type: Array, required: true },
  },
  emits: ["bookmark"],
  setup(_props, { emit }) {
    return () => h("section", { class: "match-review-hero-stub" }, [
      h("button", {
        type: "button",
        class: "bookmark-from-hero",
        onClick: () => emit("bookmark"),
      }, "Bookmark"),
    ])
  },
})

const ReviewScoreboardStub = defineComponent({
  name: "ReviewScoreboard",
  props: {
    match: { type: Object, required: true },
    participants: { type: Array, required: true },
    teams: { type: Array, required: true },
    champions: { type: Array, required: true },
    assets: { type: Object, required: true },
  },
  setup() {
    return () => h("section", { class: "review-scoreboard-stub" })
  },
})

const MatchPlaybackMapStub = defineComponent({
  name: "MatchPlaybackMap",
  props: [
    "match",
    "participants",
    "frames",
    "events",
    "lifeIntervals",
    "minimapReview",
    "minimapLoading",
    "minimapError",
    "timestamp",
  ],
  emits: ["update:timestamp"],
  setup(props) {
    return () => h("section", {
      class: "match-playback-map-stub",
      "data-timestamp": String(props.timestamp),
    })
  },
})

describe("ReviewPage wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    focusReviewGameId.value = null
    const review = reviewFixture()
    apiMocks.getReviewOverview.mockResolvedValue({ latest: review })
    apiMocks.getMatchReview.mockResolvedValue(review)
    apiMocks.getPracticeRecordings.mockResolvedValue([])
    apiMocks.getJunglePathingReview.mockResolvedValue({
      participants: [],
      segments: [],
      campClears: [],
    })
    apiMocks.getOwnerAugmentSummaries.mockResolvedValue([])
    apiMocks.getRviProfile.mockResolvedValue(undefined)
    apiMocks.getReviewSessions.mockResolvedValue({ rows: [], total: 0, page: 1, pageSize: 25 })
    apiMocks.setSessionBoundary.mockResolvedValue(true)
    apiMocks.listTags.mockResolvedValue([])
    apiMocks.listMatches.mockResolvedValue({ rows: [], total: 0, page: 1, pageSize: 25 })
    apiMocks.saveAnnotation.mockImplementation(async (gameId, annotation) => ({
      gameId,
      note: annotation.note,
      bookmarked: annotation.bookmarked,
      tags: [],
    }))
    apiMocks.getTimeline.mockResolvedValue({ status: "pending" })
    apiMocks.cacheAugmentCatalog.mockResolvedValue(undefined)
    loadGameAssetsMock.mockResolvedValue({
      version: "test",
      items: {},
      augments: {},
      abilities: {},
    })
  })

  it("offers practice playback on demand and ignores stale recordings after a switch", async () => {
    apiMocks.getReviewOverview.mockResolvedValue({ latest: undefined })
    const recording = (gameId: number) => ({
      gameId, playedAt: 1_725_000_000_000 + gameId * 600_000, championId: 22, durationSecs: 320,
    })
    const response = (gameId: number) => ({
      recording: recording(gameId), lifeIntervals: [], campClears: [],
      participants: [{ participantKey: "ally:slot:0:ashe", team: "ally", championName: "Ashe", isLocal: true }],
      segments: [{
        participantKey: "ally:slot:0:ashe", gameId, kind: "observed", confidence: .94, modelVersion: 4,
        startTimeMs: gameId * 1_000, endTimeMs: gameId * 1_000 + 500,
        points: [{ x: .3, y: .6 }, { x: .31, y: .6 }],
      }],
    })
    const wrapper = mount(ReviewPage, { props: { champions }, global: {
      stubs: { MatchPlaybackMap: MatchPlaybackMapStub },
    } })
    await flushPromises()
    const tabs = () => wrapper.findAll(".review-area-tabs button")
    expect(tabs().map((button) => button.text())).not.toContain("Practice")
    const refresh = eventMocks.on.mock.calls.find(([name]) => name === "minimap:pathing-updated")![1]
    apiMocks.getPracticeRecordings.mockResolvedValue([recording(82), recording(81)])
    refresh(82)
    await flushPromises()
    expect(apiMocks.getPracticePlayback).not.toHaveBeenCalled()
    let resolvePrevious!: (value: unknown) => void
    apiMocks.getPracticePlayback
      .mockReturnValueOnce(new Promise((resolve) => { resolvePrevious = resolve }))
      .mockRejectedValueOnce(new Error("Finish the current game before opening a practice recording."))
      .mockResolvedValueOnce(response(81))
    await tabs().find((button) => button.text() === "Practice")!.trigger("click")
    await flushPromises()
    expect(apiMocks.getPracticePlayback).toHaveBeenCalledWith(82)
    const picker = wrapper.get('[aria-label="Practice recording"]')
    await picker.setValue("81")
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain("Finish the current game")
    await wrapper.get('[role="alert"] button').trigger("click")
    await flushPromises()
    resolvePrevious(response(82))
    await flushPromises()
    expect(wrapper.getComponent(MatchPlaybackMapStub).props("match").gameId).toBe(81)
    wrapper.getComponent(MatchPlaybackMapStub).vm.$emit("update:timestamp", 81_275)
    expect(wrapper.getComponent(MatchPlaybackMapStub).props("participants")).toEqual([])
    refresh(82)
    await flushPromises()
    expect(apiMocks.getPracticePlayback).toHaveBeenCalledTimes(3)
    apiMocks.getPracticePlayback.mockResolvedValueOnce(response(81))
    refresh(81)
    await flushPromises()
    expect(apiMocks.getPracticePlayback).toHaveBeenCalledTimes(4)
    expect(wrapper.getComponent(MatchPlaybackMapStub).props("timestamp")).toBe(81_275)
    apiMocks.getPracticeRecordings.mockResolvedValue([])
    refresh(82)
    await flushPromises()
    expect(wrapper.find(".practice-panel").exists()).toBe(false)
    expect(wrapper.text()).toContain("No match selected")
    wrapper.unmount()
  })

  it("uses the server's robust effects, actual signed changes and prior medians in Breakdown", async () => {
    const review = reviewFixture(true)
    review.baseline = {
      scope: "role_mode", games: 12, confidence: "solid", metrics: [
        { key: "deaths", label: "Deaths", current: 2, baseline: 4, difference: -2,
          preferredDirection: "lower", evidenceGames: 12, robustScale: 1, effect: 2 },
        { key: "vision", label: "Vision / min", current: .04, baseline: 0, difference: .04,
          preferredDirection: "higher", evidenceGames: 12, robustScale: .10, effect: .4 },
        { key: "grade", label: "Recall Score", current: 50, baseline: 56, difference: -6,
          preferredDirection: "higher", evidenceGames: 9, robustScale: 12, effect: -.5 },
      ],
    }
    review.highlights = [{ kind: "improvement", title: "Personal improvement", detail: "", metricKey: "deaths" }]
    apiMocks.getReviewOverview.mockResolvedValue({ latest: review })
    const wrapper = mount(ReviewPage, { props: { champions }, global: {
      stubs: { MatchReviewHero: MatchReviewHeroStub, ReviewScoreboard: ReviewScoreboardStub },
    } })
    await flushPromises()
    await wrapper.findAll(".insight-tabs button").find((button) => button.text() === "Breakdown")!.trigger("click")
    const rows = wrapper.findAll(".baseline-row")
    expect(rows[0].get("header .positive").text()).toContain("−2.0")
    expect(rows[1].get("header .muted").text()).toContain("+0.04")
    expect(rows[2].get("header .negative").text()).toContain("−6.0")
    expect(rows[2].text()).toContain("Prior median (9)")
    expect(wrapper.get(".highlight-value").text()).toBe("−2.0")
    expect(wrapper.get(".highlight-copy").text()).toContain("prior median")
    expect(wrapper.get(".baseline-summary").text()).toMatch(/1 improved.*1 close.*1 declined/)
    wrapper.unmount()
  })

  it("passes the loaded review to live children and handles the hero bookmark event", async () => {
    const wrapper = mount(ReviewPage, {
      props: { champions },
      global: {
        stubs: {
          MatchReviewHero: MatchReviewHeroStub,
          ReviewScoreboard: ReviewScoreboardStub,
        },
      },
    })
    await flushPromises()

    expect(wrapper.get(".review-area-tabs").text()).not.toContain("Experiments")
    expect(wrapper.text()).not.toContain("New practice experiment")
    expect(apiMocks.getReviewOverview).toHaveBeenCalledOnce()
    expect(apiMocks.getMatchReview).not.toHaveBeenCalled()
    expect(apiMocks.getJunglePathingReview).toHaveBeenCalledWith(42)
    expect(eventMocks.on).toHaveBeenCalledWith(
      "minimap:pathing-updated",
      expect.any(Function),
    )
    const hero = wrapper.getComponent(MatchReviewHeroStub)
    const scoreboard = wrapper.getComponent(ReviewScoreboardStub)
    expect((hero.props("review") as MatchReview).match.gameId).toBe(42)
    expect(hero.props("champions")).toEqual(champions)
    expect((scoreboard.props("match") as MatchReview["match"]).gameId).toBe(42)
    expect(scoreboard.props("participants")).toHaveLength(1)
    expect(scoreboard.props("teams")).toHaveLength(1)

    apiMocks.listMatches.mockResolvedValueOnce({
      rows: [(hero.props("review") as MatchReview).match], total: 1, page: 1, pageSize: 25,
    })
    await hero.get(".bookmark-from-hero").trigger("click")
    await flushPromises()

    expect(apiMocks.saveAnnotation).toHaveBeenCalledWith(42, {
      note: "",
      bookmarked: true,
      tagIds: [],
    })
    expect(apiMocks.getTimeline).toHaveBeenCalledWith(42)
    await wrapper.findAll(".review-area-tabs button").find((button) => button.text() === "Bookmarks")!
      .trigger("click")
    expect(wrapper.findAll(".bookmark-row")).toHaveLength(1)

    wrapper.unmount()
  })

  it("pages both archives independently and edits only real session boundaries", async () => {
    const game = (gameId: number) => ({
      ...reviewFixture().match, gameId, championId: 22, durationSecs: 1_200,
      playedAt: 1_725_000_000_000 + gameId * 7_200_000,
    })
    const session = (id: number) => ({
      id: String(id), startAt: game(id).playedAt, games: 1, playTimeSecs: 1_200,
      wins: 1, losses: 0, winRate: 1, matches: [game(id)],
    })
    const first = Array.from({ length: 25 }, (_, index) => session(26 - index))
    Object.assign(first[0], { trend: "improved", trendDelta: 11.2, trendUnit: "recall_score" })
    Object.assign(first[1], { trend: "declined", trendDelta: -12.1, trendUnit: "recall_score" })
    Object.assign(first[2], { trend: "improved", trendDelta: .75, trendUnit: "normal_score" })
    const last = { ...session(1), matches: [game(1), game(101)], games: 2 }
    apiMocks.getReviewSessions.mockImplementation(async (page, pageSize) => ({
      rows: page === 1 ? first : [last], page, pageSize, total: 26, nextSessionPlayable: page === 1,
    }))
    apiMocks.listMatches.mockImplementation(async (_query, page, pageSize) => ({
      rows: [game(page)], page, pageSize, total: 101,
    }))
    const wrapper = mount(ReviewPage, { props: { champions }, global: {
      stubs: { MatchReviewHero: MatchReviewHeroStub, ReviewScoreboard: ReviewScoreboardStub },
    } })
    const click = async (section: string, name: string) => {
      await wrapper.findAll(`${section} button`).find((button) => button.text() === name)!.trigger("click")
      await flushPromises()
    }
    await flushPromises()
    await click(".review-area-tabs", "Sessions")
    expect(wrapper.get(".pagination .current").text()).toBe("Page 1 of 2")
    const cards = wrapper.findAll(".session-list article")
    expect(cards[0].text()).toContain("Recall Score improved (+11.2)")
    expect(cards[1].text()).toContain("Recall Score declined (−12.1)")
    expect(cards[2].text()).toContain("Performance improved")
    expect(cards[2].text()).not.toContain("0.75")
    const oldestVisible = cards.at(-1)!.get(".boundary")
    expect(oldestVisible.text()).toContain("Join previous")
    expect(oldestVisible.text()).not.toContain("Split here")
    await oldestVisible.get("button").trigger("click")
    await flushPromises()
    expect(apiMocks.setSessionBoundary).toHaveBeenCalledWith(2, "join")

    await click(".pagination", "Next")
    expect(apiMocks.getReviewSessions).toHaveBeenLastCalledWith(2, 25)
    const oldest = wrapper.findAll(".match-control")
    expect(oldest[0].find(".boundary").exists()).toBe(false)
    expect(oldest[1].get(".boundary").text()).not.toContain("Join previous")
    await click(".boundary", "Split here")
    expect(apiMocks.setSessionBoundary).toHaveBeenCalledWith(101, "split")
    expect(apiMocks.getReviewSessions).toHaveBeenLastCalledWith(2, 25)
    apiMocks.getReviewSessions.mockResolvedValueOnce({
      rows: first, page: 1, pageSize: 25, total: 26, nextSessionPlayable: false,
    })
    await click(".boundary", "Automatic")
    expect(apiMocks.setSessionBoundary).toHaveBeenCalledWith(101, null)
    expect(wrapper.findAll(".session-list article").at(-1)!.find(".boundary").exists()).toBe(false)

    await click(".pagination", "Next")
    await click(".review-area-tabs", "Bookmarks")
    await click(".pagination", "Last")
    expect(apiMocks.listMatches).toHaveBeenLastCalledWith({ bookmarked: true }, 5, 25)
    await wrapper.get(".pagination select").setValue("50")
    await flushPromises()
    expect(apiMocks.listMatches).toHaveBeenLastCalledWith({ bookmarked: true }, 1, 50)
    await click(".pagination", "Last")
    expect(wrapper.get(".pagination .current").text()).toBe("Page 3 of 3")
    await click(".review-area-tabs", "Sessions")
    expect(wrapper.get(".pagination .current").text()).toBe("Page 2 of 2")
    const onStats = eventMocks.on.mock.calls.find(([name]) => name === "stats:updated")![1]
    apiMocks.getReviewSessions.mockClear()
    onStats({ inserted: 0, labelsUpdated: 1 })
    onStats({ inserted: 1, source: "riot-api" })
    onStats({ inserted: 1 })
    await flushPromises()
    expect(apiMocks.getReviewSessions).toHaveBeenCalledExactlyOnceWith(2, 25)
    expect(apiMocks.getMatchReview).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it("keeps Arena event history accessible without Rift maps or a blue-versus-red comparison", async () => {
    const review = reviewFixture()
    Object.assign(review.match, { queueId: 1750, mapId: 30, gameMode: "CHERRY", durationSecs: 1_000 })
    review.timeline = {
      status: "ready",
      summary: {
        frames: [],
        events: Array.from({ length: 161 }, (_, i) => ({
          eventId: `kill-${i}`, type: "CHAMPION_KILL", timestamp: 1_000 * i,
          category: "kill", participantId: 1, targetId: 2,
        })),
        turningPoints: [{ timestamp: 60_000, swing: -2_000, beforeDifference: 2_000, afterDifference: 0 }],
      },
    }
    apiMocks.getReviewOverview.mockResolvedValue({ latest: review })
    const wrapper = mount(ReviewPage, {
      props: { champions },
      global: {
        stubs: {
          MatchReviewHero: MatchReviewHeroStub,
          ReviewScoreboard: ReviewScoreboardStub,
          MatchPlaybackMap: MatchPlaybackMapStub,
        },
      },
    })
    await flushPromises()
    const tabs = wrapper.findAll(".match-tabs button")
    expect(tabs.map((tab) => tab.text())).not.toContain("Win Probability")
    await tabs.find((tab) => tab.text() === "Timeline")!.trigger("click")
    await flushPromises()
    expect(wrapper.find(".timeline-visuals").exists()).toBe(false)
    expect(wrapper.find(".turning-points").exists()).toBe(false)
    expect(wrapper.findAll(".event-row")).toHaveLength(160)
    await wrapper.get(".events button").trigger("click")
    expect(wrapper.findAll(".event-row")).toHaveLength(161)
    wrapper.unmount()
  })

  it("keeps positioned frames seekable when neither team has reliable gold totals", async () => {
    const review = reviewFixture(true)
    review.match.durationSecs = 120
    review.timeline = {
      status: "ready",
      summary: { frames: [frame(0, false), frame(120_000, false)], events: [], turningPoints: [] },
    }
    apiMocks.getReviewOverview.mockResolvedValue({ latest: review })
    const wrapper = mount(ReviewPage, {
      props: { champions },
      global: { stubs: {
        MatchReviewHero: MatchReviewHeroStub, ReviewScoreboard: ReviewScoreboardStub,
        MatchDeathMap: true,
      } },
    })
    await flushPromises()
    const tabs = wrapper.findAll(".match-tabs button")
    await tabs.find((tab) => tab.text() === "Timeline")!.trigger("click")
    await flushPromises()
    expect(wrapper.find(".gold-chart-wrap").exists()).toBe(false)
    await wrapper.findAll(".timeline-map-tabs button").find((tab) => tab.text() === "Playback")!
      .trigger("click")
    const scrubber = wrapper.get(".scrubber")
    expect(scrubber.attributes("disabled")).toBeUndefined()
    await scrubber.setValue("60000")
    expect(wrapper.get(".map-clock").text()).toBe("1:00")
    await tabs.find((tab) => tab.text() === "Win Probability")!.trigger("click")
    expect(wrapper.find(".probability-chart").exists()).toBe(false)
    expect(wrapper.get(".probability-panel").text()).toContain("gold totals for both teams")
    wrapper.unmount()
  })

  it("places jungle clear splits beneath Timeline playback on the shared clock", async () => {
    const jungleReview = reviewFixture(true)
    apiMocks.getReviewOverview.mockResolvedValue({ latest: jungleReview })
    apiMocks.getMatchReview.mockResolvedValue(jungleReview)
    apiMocks.getJunglePathingReview.mockResolvedValue({
      participants: [{
        participantKey: "ally:local",
        championName: "Ashe",
        team: "ally",
        isLocal: true,
      }],
      segments: [],
      campClears: [{
        gameId: 42,
        puuid: "owner",
        campKey: "west_blue",
        clearedAtMs: 125_000,
        source: "minimap_cv",
        sourceConfidence: 0.9,
        attribution: "local",
        attributionConfidence: 0.88,
        evidence: {
          campTransition: true,
          localPositionObserved: true,
          transitionConfidence: 0.9,
        },
        routeIndex: 0,
        algorithmVersion: 4,
      }],
    })

    const wrapper = mount(ReviewPage, {
      props: { champions },
      global: {
        stubs: {
          MatchReviewHero: MatchReviewHeroStub,
          ReviewScoreboard: ReviewScoreboardStub,
          MatchPlaybackMap: MatchPlaybackMapStub,
        },
      },
    })
    await flushPromises()

    const tabLabels = wrapper.findAll(".match-tabs button").map(
      (button) => button.text(),
    )
    expect(tabLabels).not.toContain("Jungle clear")
    const timelineTab = wrapper.findAll(".match-tabs button").find(
      (button) => button.text() === "Timeline",
    )
    expect(timelineTab).toBeDefined()

    await timelineTab!.trigger("click")
    await flushPromises()

    expect(wrapper.get(".match-playback-map-stub").attributes("data-timestamp")).toBe("0")
    expect(wrapper.get('[aria-label="Jungle clear timeline summary"]').text())
      .toContain("West Blue")

    await wrapper.get(".clear-splits button").trigger("click")
    await flushPromises()

    expect(wrapper.get(".match-playback-map-stub").attributes("data-timestamp"))
      .toBe("125000")

    const onUpdate = eventMocks.on.mock.calls.find(([name]) => name === "review:updated")![1]
    onUpdate(43)
    await flushPromises()
    expect(apiMocks.getMatchReview).not.toHaveBeenCalled()
    const loaded = reviewFixture(true)
    loaded.timeline = {
      status: "ready",
      summary: { frames: [frame(0), frame(120_000)], events: [], turningPoints: [] },
    }
    apiMocks.getMatchReview.mockResolvedValueOnce(loaded)
    onUpdate(42)
    await flushPromises()
    expect(apiMocks.getMatchReview).toHaveBeenCalledExactlyOnceWith(42)
    expect(wrapper.get(".match-playback-map-stub").attributes("data-timestamp")).toBe("125000")
    await wrapper.get(".gold-chart-wrap").trigger("keydown", { key: "ArrowLeft" })
    expect(wrapper.get(".match-playback-map-stub").attributes("data-timestamp")).toBe("65000")
    await wrapper.get(".gold-chart-wrap").trigger("keydown", { key: "End" })
    expect(wrapper.get(".match-playback-map-stub").attributes("data-timestamp")).toBe("125000")
    wrapper.unmount()
  })
})
