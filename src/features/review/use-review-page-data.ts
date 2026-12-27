import { computed, onBeforeUnmount, ref, shallowReactive } from "vue"
import { api } from "../../helpers/api"
import { focusReviewGameId } from "../../helpers/navigation"
import { useCoalescedTask } from "../../helpers/use-coalesced-task"
import { isArenaMatch } from "../../shared/league-queues"
import type { MatchRow, PerformanceDimensionScore, PerformanceProfile } from "../../types/stats"
import type {
  AnnotationTag,
  MatchReview,
  OwnerAugmentSummary,
  ReviewSession,
} from "../../types/review"

interface ReviewPageDataOptions {
  resetMatchView: () => void
  showPerformanceBreakdown: () => void
}

interface HistoryPage<T> {
  rows: T[]
  page: number
  pageSize: number
  total: number
  nextSessionPlayable?: boolean
}

/** Each history tab keeps its own position through match opens and background refreshes. */
function useHistoryPage<T>(
  name: string,
  request: (page: number, pageSize: number) => Promise<HistoryPage<T>>,
) {
  const state = shallowReactive({
    rows: [] as T[], page: 1, pageSize: 25, total: 0, loading: false, error: "",
    nextSessionPlayable: undefined as boolean | undefined,
  })
  let sequence = 0
  let requested = { page: state.page, pageSize: state.pageSize }
  let disposed = false
  async function load(page = requested.page, pageSize = requested.pageSize) {
    if (disposed) return
    const revision = ++sequence
    requested = { page, pageSize }
    state.loading = true
    state.error = ""
    try {
      const result = await request(page, pageSize)
      if (revision !== sequence) return
      // Joining sessions or removing the last bookmark can shrink the page count.
      // The repository returns the nearest page that still exists.
      requested = { page: result.page, pageSize: result.pageSize }
      Object.assign(state, result, { nextSessionPlayable: result.nextSessionPlayable })
    } catch {
      if (revision !== sequence) return
      state.error = `Couldn’t load ${name}. Try again.`
    } finally {
      if (revision === sequence) state.loading = false
    }
  }
  onBeforeUnmount(() => {
    disposed = true
    sequence++
  })
  return { state, load }
}

/**
 * Owns the current-review data lifecycle and mutations. Presentation-only
 * state remains in ReviewPage so changing tabs never changes what is loaded.
 */
export function useReviewPageData(options: ReviewPageDataOptions) {
  const review = ref<MatchReview>()
  const gameRvi = ref<PerformanceProfile>()
  const careerRvi = ref<PerformanceProfile>()
  const { state: sessionPage, load: loadSessions } = useHistoryPage<ReviewSession>(
    "sessions", (page, size) => api.getReviewSessions(page, size),
  )
  const { state: bookmarkPage, load: loadBookmarks } = useHistoryPage<MatchRow>(
    "bookmarks", (page, size) => api.listMatches({ bookmarked: true }, page, size),
  )
  const boundaryBusy = ref(false)
  const boundaryError = ref("")
  const tags = ref<AnnotationTag[]>([])
  const busy = ref(false)
  const error = ref("")
  const newTag = ref("")
  const editingTags = ref(false)
  const tagBusy = ref(false)
  const tagMessage = ref("")
  let tagRevision = 0
  const augmentSummary = ref<Record<number, OwnerAugmentSummary>>({})
  const augmentSummaryLoading = ref(false)
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  let annotationSavesInFlight = 0
  let loadSequence = 0
  let timelineSequence = 0
  let annotationSequence = 0
  let timelineUpdatesDuringLoad: Set<number> | undefined

  const rviDimensions = computed<PerformanceDimensionScore[]>(() =>
    (gameRvi.value?.dimensions ?? []).map((dimension) => ({
      ...dimension,
      recentScore: careerRvi.value?.dimensions.find((entry) => entry.key === dimension.key)?.score ?? undefined,
    })),
  )
  const gameRviPresentation = computed<PerformanceProfile | undefined>(() => gameRvi.value
    ? { ...gameRvi.value, dimensions: rviDimensions.value }
    : undefined)
  const hasGameRviEvidence = computed(() =>
    gameRviPresentation.value?.dimensions.some((dimension) =>
      dimension.score !== null || dimension.metrics.length > 0) ?? false)

  async function loadAugmentSummaries(sequence: number, match: MatchRow) {
    augmentSummaryLoading.value = true
    try {
      const mode = isArenaMatch(match) ? "arena" : match.mode === "mayhem" ? "mayhem" : undefined
      const summaries = await api.getOwnerAugmentSummaries(undefined, undefined, mode)
      if (sequence !== loadSequence) return
      augmentSummary.value = Object.fromEntries(
        summaries.map((summary) => [summary.augmentId, summary]),
      )
    } catch {
      if (sequence === loadSequence) augmentSummary.value = {}
    } finally {
      if (sequence === loadSequence) augmentSummaryLoading.value = false
    }
  }

  async function load(gameId?: number, refresh = false) {
    const sequence = ++loadSequence
    const requested = gameId ?? focusReviewGameId.value
    const previous = review.value
    const previousAnnotation = annotationSequence
    busy.value = true
    error.value = ""
    if (!refresh) {
      if (saveTimer) void saveAnnotation()
      editingTags.value = false
      tagMessage.value = ""
      options.resetMatchView()
      review.value = undefined
      augmentSummary.value = {}
      gameRvi.value = undefined
      careerRvi.value = undefined
    }
    augmentSummaryLoading.value = false
    try {
      // The overview already includes the latest match. Its ID is unknown
      // until it resolves, so remember timeline broadcasts during either read.
      const updates = new Set<number>()
      timelineUpdatesDuringLoad = updates
      const loaded = requested == null
        ? (await api.getReviewOverview()).latest
        : await api.getMatchReview(requested)
      if (sequence !== loadSequence) return
      timelineUpdatesDuringLoad = undefined
      const target = loaded?.match.gameId
      if (refresh && loaded && previous && previous.match.gameId === target) {
        if (previousAnnotation !== annotationSequence) loaded.annotation = previous.annotation
        if (previous.timeline.status === "ready" && loaded.timeline.status !== "ready") {
          loaded.timeline = previous.timeline
        }
      }
      review.value = loaded
      if (focusReviewGameId.value === target) focusReviewGameId.value = null
      const current = review.value
      if (current && updates.has(current.match.gameId)) void refreshTimeline(current.match.gameId)
      if (current?.scoreboard.some((participant) => participant.isPlayer === 1 && participant.augments?.length)) {
        void loadAugmentSummaries(sequence, current.match)
      }
      if (current && current.match.modeFamily !== "other") {
        const family = current.match.modeFamily
        const [singleResult, careerResult] = await Promise.allSettled([
          api.getRviProfile({
            modeFamily: family,
            gameId: current.match.gameId,
          }, family, "match"),
          api.getRviProfile({ modeFamily: family }, family),
        ])
        if (sequence !== loadSequence) return
        gameRvi.value = singleResult.status === "fulfilled" ? singleResult.value : undefined
        careerRvi.value = careerResult.status === "fulfilled" ? careerResult.value : undefined
        if (!gameRvi.value?.dimensions.some((dimension) =>
          dimension.score !== null || dimension.metrics.length > 0)) options.showPerformanceBreakdown()
      }
      const pendingTags = tagRevision
      const [storedTags] = await Promise.all([api.listTags(), loadSessions(), loadBookmarks()])
      if (sequence !== loadSequence) return
      if (pendingTags === tagRevision) tags.value = storedTags
    } catch (caught) {
      if (sequence === loadSequence) error.value = (caught as Error).message
    } finally {
      if (sequence === loadSequence) {
        timelineUpdatesDuringLoad = undefined
        busy.value = false
      }
    }
  }

  const refreshCurrent = useCoalescedTask(async () => {
    if (!busy.value && !saveTimer && annotationSavesInFlight === 0) {
      await load(review.value?.match.gameId, true)
    }
  })

  function queueNoteSave() {
    annotationSequence += 1
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => void saveAnnotation(), 750)
  }

  async function saveAnnotation() {
    const current = review.value
    if (!current) return
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = undefined
    const gameId = current.match.gameId
    const sequence = ++annotationSequence
    annotationSavesInFlight += 1
    try {
      const annotation = await api.saveAnnotation(gameId, {
        note: current.annotation.note,
        bookmarked: current.annotation.bookmarked,
        tagIds: current.annotation.tags.map((tag) => tag.id),
      })
      if (sequence === annotationSequence && review.value?.match.gameId === gameId) {
        review.value.annotation = annotation
        return annotation
      }
    } catch (caught) {
      if (sequence === annotationSequence && review.value?.match.gameId === gameId) {
        error.value = (caught as Error).message
      }
    } finally {
      annotationSavesInFlight -= 1
    }
  }

  async function toggleBookmark() {
    const current = review.value
    if (!current) return
    current.annotation.bookmarked = !current.annotation.bookmarked
    const saved = await saveAnnotation()
    // The save broadcast can arrive while full refreshes are suppressed.
    // Re-read the page so the next row moves up and a new star stays in date order.
    await Promise.all([
      loadBookmarks(),
      review.value === current && saved?.bookmarked ? refreshTimeline(current.match.gameId) : undefined,
    ])
  }

  async function toggleTag(tag: AnnotationTag) {
    if (!review.value || tagBusy.value) return
    tagMessage.value = ""
    const selected = review.value.annotation.tags.some((entry) => entry.id === tag.id)
    if (!selected && review.value.annotation.tags.length >= 20) {
      tagMessage.value = "A match can have up to 20 tags."
      return
    }
    review.value.annotation.tags = selected
      ? review.value.annotation.tags.filter((entry) => entry.id !== tag.id)
      : [...review.value.annotation.tags, tag].slice(0, 20)
    await saveAnnotation()
  }

  async function createTag() {
    const name = newTag.value.trim()
    if (!name || tagBusy.value) return
    tagBusy.value = true
    tagMessage.value = ""
    try {
      const created = await api.createTag(name)
      tagRevision++
      if (tags.value.some((entry) => entry.id === created.id)) tagMessage.value = "That tag already exists."
      else tags.value = [...tags.value, created].sort((a, b) => a.name.localeCompare(b.name))
      if (newTag.value.trim() === name) newTag.value = ""
    } catch {
      tagMessage.value = "Couldn’t add the tag. Try again."
    } finally {
      tagBusy.value = false
    }
  }

  async function deleteTag(tag: AnnotationTag) {
    if (tagBusy.value || !editingTags.value) return
    if (!window.confirm(`Delete “${tag.name}” from all your matches? Notes and bookmarks will stay saved.`)) return
    tagBusy.value = true
    tagMessage.value = ""
    try {
      await api.deleteTag(tag.id)
      tagRevision++
      annotationSequence++
      tags.value = tags.value.filter((entry) => entry.id !== tag.id)
      const annotation = review.value?.annotation
      if (annotation) annotation.tags = annotation.tags.filter((entry) => entry.id !== tag.id)
      if (!tags.value.length) editingTags.value = false
    } catch {
      tagMessage.value = "Couldn’t delete the tag. Try again."
    } finally {
      tagBusy.value = false
    }
  }

  async function loadTimeline(retry = false) {
    const current = review.value
    if (!current || current.timeline.status === "loading") return
    const sequence = ++timelineSequence
    const recordedLifeIntervals = current.timeline.recordedLifeIntervals
    current.timeline = { status: "loading", recordedLifeIntervals }
    try {
      const timeline = await api.requestTimeline(current.match.gameId, retry)
      if (review.value === current && (sequence === timelineSequence ||
          current.timeline.status === "loading")) current.timeline = timeline
    } catch (caught) {
      if (review.value === current && current.timeline.status === "loading") {
        current.timeline = { status: "error", recordedLifeIntervals, error: (caught as Error).message }
      }
    }
  }

  async function refreshTimeline(gameId: number) {
    timelineUpdatesDuringLoad?.add(gameId)
    const current = review.value
    if (current?.match.gameId !== gameId) return
    const sequence = ++timelineSequence
    try {
      const timeline = await api.getTimeline(gameId)
      if (review.value !== current || sequence !== timelineSequence) return
      if (current.timeline.status !== "ready" || timeline.status === "ready") current.timeline = timeline
    } catch (caught) {
      if (review.value === current && sequence === timelineSequence && current.timeline.status !== "ready") {
        current.timeline = { ...current.timeline, status: "error", error: (caught as Error).message }
      }
    }
  }

  async function setBoundary(gameId: number, action: "split" | "join" | null) {
    if (boundaryBusy.value) return
    boundaryBusy.value = true
    boundaryError.value = ""
    try {
      await api.setSessionBoundary(gameId, action)
      await loadSessions()
    } catch {
      boundaryError.value = "Couldn’t update the session boundary. Try again."
    } finally {
      boundaryBusy.value = false
    }
  }

  function refreshCurrentWhenIdle() {
    if (!boundaryBusy.value && !saveTimer && annotationSavesInFlight === 0) void refreshCurrent()
  }

  onBeforeUnmount(() => {
    loadSequence += 1
    timelineSequence += 1
    if (saveTimer) void saveAnnotation()
  })

  return {
    review,
    careerRvi,
    sessionPage,
    loadSessions,
    boundaryBusy,
    boundaryError,
    tags,
    bookmarkPage,
    loadBookmarks,
    busy,
    error,
    newTag,
    editingTags,
    tagBusy,
    tagMessage,
    deleteTag,
    augmentSummary,
    augmentSummaryLoading,
    gameRviPresentation,
    hasGameRviEvidence,
    load,
    queueNoteSave,
    toggleBookmark,
    toggleTag,
    createTag,
    loadTimeline,
    refreshTimeline,
    setBoundary,
    refreshCurrentWhenIdle,
  }
}
