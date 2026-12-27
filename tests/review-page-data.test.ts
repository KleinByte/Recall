// @vitest-environment happy-dom

import { flushPromises, mount } from "@vue/test-utils"
import { defineComponent, h } from "vue"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useReviewPageData } from "../src/features/review/use-review-page-data"
import type { MatchReview } from "../src/types/review"

const apiMocks = vi.hoisted(() => ({
  getReviewOverview: vi.fn(),
  getMatchReview: vi.fn(),
  getOwnerAugmentSummaries: vi.fn(),
  getRviProfile: vi.fn(),
  getReviewSessions: vi.fn(),
  listTags: vi.fn(),
  listMatches: vi.fn(),
  saveAnnotation: vi.fn(),
  getTimeline: vi.fn(),
  createTag: vi.fn(),
  deleteTag: vi.fn(),
  requestTimeline: vi.fn(),
  setSessionBoundary: vi.fn(),
}))
const focusReviewGameId = vi.hoisted(() => ({ value: null as number | null }))

vi.mock("../src/helpers/api", () => ({ api: apiMocks }))
vi.mock("../src/helpers/navigation", () => ({ focusReviewGameId }))

function reviewFixture(gameId = 42): MatchReview {
  return {
    match: {
      gameId,
      playedAt: 1_725_000_000_000,
      modeFamily: "aram",
    },
    records: [],
    scoreboard: [],
    teams: [],
    labels: [],
    highlights: [],
    annotation: {
      gameId,
      note: "",
      bookmarked: false,
      tags: [],
    },
    timeline: { status: "pending" },
  } as MatchReview
}

function mountReviewData() {
  const resetMatchView = vi.fn()
  const showPerformanceBreakdown = vi.fn()
  let data!: ReturnType<typeof useReviewPageData>
  const wrapper = mount(defineComponent({
    setup() {
      data = useReviewPageData({ resetMatchView, showPerformanceBreakdown })
      return () => h("div")
    },
  }))
  return { data, resetMatchView, showPerformanceBreakdown, wrapper }
}

describe("useReviewPageData", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    focusReviewGameId.value = null
    apiMocks.getReviewOverview.mockResolvedValue({})
    apiMocks.getMatchReview.mockImplementation(async (gameId) => reviewFixture(gameId))
    apiMocks.getRviProfile.mockResolvedValue(undefined)
    apiMocks.getReviewSessions.mockResolvedValue({ rows: [], total: 0, page: 1, pageSize: 25 })
    apiMocks.listTags.mockResolvedValue([])
    apiMocks.listMatches.mockResolvedValue({ rows: [], total: 0, page: 1, pageSize: 25 })
    apiMocks.saveAnnotation.mockImplementation(async (_gameId, annotation) => ({
      gameId: 42,
      tags: [],
      ...annotation,
    }))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("loads one match and its supporting review collections through the controller", async () => {
    const { data, resetMatchView, showPerformanceBreakdown, wrapper } = mountReviewData()

    await data.load(42)

    expect(resetMatchView).toHaveBeenCalledOnce()
    expect(apiMocks.getReviewOverview).not.toHaveBeenCalled()
    expect(apiMocks.getMatchReview).toHaveBeenCalledWith(42)
    expect(apiMocks.getRviProfile).toHaveBeenNthCalledWith(1, {
      modeFamily: "aram",
      gameId: 42,
    }, "aram", "match")
    expect(apiMocks.getRviProfile).toHaveBeenNthCalledWith(2, { modeFamily: "aram" }, "aram")
    expect(showPerformanceBreakdown).toHaveBeenCalledOnce()
    expect(data.review.value?.match.gameId).toBe(42)
    expect(data.busy.value).toBe(false)
    expect(data.error.value).toBe("")
    expect(apiMocks.getReviewSessions).toHaveBeenCalledExactlyOnceWith(1, 25)
    expect(apiMocks.listTags).toHaveBeenCalledOnce()
    expect(apiMocks.listMatches).toHaveBeenCalledWith({ bookmarked: true }, 1, 25)

    wrapper.unmount()
  })

  it("surfaces load failures and always releases the busy state", async () => {
    apiMocks.getReviewOverview.mockRejectedValue(new Error("League client unavailable"))
    const { data, resetMatchView, wrapper } = mountReviewData()

    await data.load()

    expect(resetMatchView).toHaveBeenCalledOnce()
    expect(data.review.value).toBeUndefined()
    expect(data.error.value).toBe("League client unavailable")
    expect(data.busy.value).toBe(false)

    wrapper.unmount()
  })

  it("uses the full latest review once and catches timeline broadcasts before its ID is known", async () => {
    const { data, wrapper } = mountReviewData()
    apiMocks.getReviewOverview.mockResolvedValue({ latest: reviewFixture(51) })
    apiMocks.getTimeline.mockResolvedValueOnce({ status: "unavailable" })
    const pending = data.load()
    await Promise.all([data.refreshTimeline(52), data.refreshTimeline(51)])
    await pending
    expect(apiMocks.getMatchReview).not.toHaveBeenCalled()
    expect(apiMocks.getTimeline).toHaveBeenCalledExactlyOnceWith(51)
    expect(data.review.value?.timeline.status).toBe("unavailable")
    data.refreshCurrentWhenIdle()
    await flushPromises()
    expect(apiMocks.getReviewOverview).toHaveBeenCalledOnce()
    expect(apiMocks.getMatchReview).toHaveBeenCalledExactlyOnceWith(51)
    wrapper.unmount()
  })

  it("ignores late pages and keeps both positions when refreshing the current review", async () => {
    const { data, wrapper } = mountReviewData()
    await data.load(42)
    let release!: () => void
    apiMocks.getReviewSessions.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ rows: [], page: 2, pageSize: 25, total: 101 })
    }))
    apiMocks.getReviewSessions.mockResolvedValue({ rows: [], page: 3, pageSize: 25, total: 101 })
    apiMocks.listMatches.mockResolvedValue({ rows: [reviewFixture(17).match], page: 2, pageSize: 50, total: 51 })
    const stale = data.loadSessions(2)
    await Promise.all([data.loadSessions(3), data.loadBookmarks(2, 50)])
    release()
    await stale
    expect(data.sessionPage.page).toBe(3)
    expect(data.bookmarkPage.page).toBe(2)
    data.refreshCurrentWhenIdle()
    await flushPromises()
    expect(apiMocks.getReviewSessions).toHaveBeenLastCalledWith(3, 25)
    expect(apiMocks.listMatches).toHaveBeenLastCalledWith({ bookmarked: true }, 2, 50)
    expect(data.bookmarkPage.rows[0].gameId).toBe(17)
    wrapper.unmount()
  })

  it("reloads a clamped bookmark page after un-starring its only game", async () => {
    const { data, wrapper } = mountReviewData()
    const current = reviewFixture()
    current.annotation.bookmarked = true
    apiMocks.getMatchReview.mockResolvedValue(current)
    await data.load(42)
    apiMocks.listMatches.mockResolvedValueOnce({ rows: [current.match], page: 5, pageSize: 25, total: 101 })
    await data.loadBookmarks(5)
    const previous = { rows: [reviewFixture(41).match], page: 4, pageSize: 25, total: 100 }
    apiMocks.listMatches.mockResolvedValue(previous)
    await data.toggleBookmark()
    expect(apiMocks.listMatches).toHaveBeenLastCalledWith({ bookmarked: true }, 5, 25)
    expect(data.bookmarkPage).toMatchObject(previous)
    expect(data.review.value!.annotation.bookmarked).toBe(false)
    await data.load(41)
    expect(apiMocks.listMatches).toHaveBeenLastCalledWith({ bookmarked: true }, 4, 25)
    wrapper.unmount()
  })

  it("preserves the current review on page failures and retries the requested session page", async () => {
    const { data, wrapper } = mountReviewData()
    await data.load(42)
    apiMocks.getReviewSessions.mockRejectedValueOnce(new Error("busy"))
    await data.loadSessions(2)
    expect(data.sessionPage.error).toContain("sessions")
    expect(data.sessionPage.page).toBe(1)
    expect(data.error.value).toBe("")
    expect(data.review.value?.match.gameId).toBe(42)
    apiMocks.getReviewSessions.mockResolvedValueOnce({ rows: [], page: 2, pageSize: 25, total: 26 })
    await data.loadSessions()
    expect(apiMocks.getReviewSessions).toHaveBeenLastCalledWith(2, 25)
    expect(data.sessionPage.error).toBe("")
    apiMocks.setSessionBoundary.mockRejectedValueOnce(new Error("busy"))
    await data.setBoundary(42, "split")
    expect(data.boundaryError.value).toContain("session boundary")
    expect(data.boundaryBusy.value).toBe(false)
    expect(data.sessionPage.page).toBe(2)
    apiMocks.getReviewSessions.mockResolvedValueOnce({ rows: [], page: 1, pageSize: 25, total: 25 })
    await data.setBoundary(42, "join")
    expect(apiMocks.getReviewSessions).toHaveBeenLastCalledWith(2, 25)
    expect(data.boundaryError.value).toBe("")
    expect(data.sessionPage.page).toBe(1)
    wrapper.unmount()
  })

  it("does not refresh over a queued annotation save", async () => {
    vi.useFakeTimers()
    const { data, resetMatchView, wrapper } = mountReviewData()
    await data.load(42)
    data.review.value!.annotation.note = "Watch the second fight"

    data.queueNoteSave()
    data.refreshCurrentWhenIdle()
    await flushPromises()
    expect(apiMocks.getMatchReview).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(750)
    expect(apiMocks.saveAnnotation).toHaveBeenCalledWith(42, {
      note: "Watch the second fight",
      bookmarked: false,
      tagIds: [],
    })

    data.refreshCurrentWhenIdle()
    await flushPromises()
    expect(apiMocks.getMatchReview).toHaveBeenCalledTimes(2)
    expect(resetMatchView).toHaveBeenCalledOnce()

    wrapper.unmount()
  })

  it("keeps the newest selection when a previous review arrives late", async () => {
    const { data, wrapper } = mountReviewData()
    let resolveOld!: (review: MatchReview) => void
    apiMocks.getMatchReview.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve }))
    const old = data.load(42)
    await data.load(43)
    resolveOld(reviewFixture(42))
    await old
    expect(data.review.value?.match.gameId).toBe(43)
    expect(data.busy.value).toBe(false)
    expect(apiMocks.getReviewSessions).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it("does not replace another match with a late timeline request or refresh", async () => {
    const { data, wrapper } = mountReviewData()
    await data.load(42)
    let resolveRequest!: (result: MatchReview["timeline"]) => void
    let resolveRefresh!: (result: MatchReview["timeline"]) => void
    apiMocks.requestTimeline.mockReturnValueOnce(new Promise((resolve) => { resolveRequest = resolve }))
    apiMocks.getTimeline.mockReturnValueOnce(new Promise((resolve) => { resolveRefresh = resolve }))
    const request = data.loadTimeline()
    const refresh = data.refreshTimeline(42)
    await data.load(43)
    resolveRefresh({ status: "unavailable" })
    resolveRequest({ status: "error" })
    await Promise.all([request, refresh])
    expect(data.review.value?.timeline.status).toBe("pending")
    wrapper.unmount()
  })

  it("can retry a rejected timeline request and ignores a delayed loading event", async () => {
    const { data, wrapper } = mountReviewData()
    await data.load(42)
    apiMocks.requestTimeline.mockRejectedValueOnce(new Error("Client disconnected"))
    await data.loadTimeline()
    expect(data.review.value?.timeline).toEqual({ status: "error", error: "Client disconnected" })
    const ready = { status: "ready", summary: { frames: [], events: [], turningPoints: [] } }
    apiMocks.requestTimeline.mockResolvedValueOnce(ready)
    apiMocks.getTimeline.mockResolvedValueOnce({ status: "loading" })
    await Promise.all([data.loadTimeline(true), data.refreshTimeline(42)])
    expect(apiMocks.requestTimeline).toHaveBeenLastCalledWith(42, true)
    expect(data.review.value?.timeline).toEqual(ready)
    wrapper.unmount()
  })

  it("rechecks a timeline updated while the saved match was opening", async () => {
    const { data, wrapper } = mountReviewData()
    apiMocks.getTimeline.mockResolvedValueOnce({ status: "unavailable" })
    const load = data.load(42)
    await data.refreshTimeline(42)
    await load
    expect(data.review.value?.timeline.status).toBe("unavailable")
    wrapper.unmount()
  })

  it("confirms tag removal and retains unsaved notes and bookmarks on the review", async () => {
    const tag = { id: 5, name: "Objective", color: "#ffffff" }
    apiMocks.listTags.mockResolvedValue([tag])
    apiMocks.deleteTag.mockRejectedValueOnce(new Error("Busy")).mockResolvedValueOnce(true)
    vi.stubGlobal("confirm", vi.fn().mockReturnValueOnce(false).mockReturnValue(true))
    const { data, wrapper } = mountReviewData()
    try {
      await data.load(42)
      const annotation = data.review.value!.annotation
      annotation.tags = [tag]
      annotation.note = "Hold the river"
      annotation.bookmarked = true
      data.editingTags.value = true
      await data.deleteTag(tag)
      expect(apiMocks.deleteTag).not.toHaveBeenCalled()
      await data.deleteTag(tag)
      expect(data.tagMessage.value).toContain("Couldn’t delete")
      expect(annotation.tags).toEqual([tag])
      await data.deleteTag(tag)
      expect(data.tags.value).toEqual([])
      expect(annotation).toMatchObject({ tags: [], bookmarked: true, note: "Hold the river" })
      expect(data.editingTags.value).toBe(false)
    } finally {
      vi.unstubAllGlobals()
      wrapper.unmount()
    }
  })

  it("saves a queued note against its original match on navigation", async () => {
    vi.useFakeTimers()
    const { data, wrapper } = mountReviewData()
    await data.load(42)
    data.review.value!.annotation.note = "Look at Baron"
    data.queueNoteSave()
    await data.load(43)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(apiMocks.saveAnnotation).toHaveBeenCalledExactlyOnceWith(42, expect.objectContaining({
      note: "Look at Baron",
    }))
    expect(data.review.value?.annotation.note).toBe("")

    wrapper.unmount()
  })
})
