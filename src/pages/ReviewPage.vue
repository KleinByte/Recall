<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from "vue"
import { api } from "../helpers/api"
import { useApiEvents } from "../helpers/use-api-events"
import { formatDisplayDateTime } from "../helpers/display-time"
import { useReviewPageData } from "../features/review/use-review-page-data"
import { useReviewTimeline } from "../features/review/use-review-timeline"
import {
  championIconUrl,
  championNameById,
  formatDuration,
} from "../helpers/format"
import {
  loadGameAssets,
  normalizeAugmentId,
  timelineKillIconUrl,
  type GameAssetCatalog,
} from "../helpers/game-assets"
import { focusReviewGameId, reviewMatch } from "../helpers/navigation"
import { publicAssetUrl } from "../helpers/assets"
import { timelineChartX } from "../helpers/timeline-chart"
import {
  campClearName,
  minimapPlaybackDuration,
  reliableMinimapSegments,
} from "../helpers/unified-playback"
import { lobbyStandings } from "../helpers/match-detail"
import { hasCompleteSides, isArenaMatch, matchQueueLabel } from "../helpers/match-roster"
import { positionForPlayer } from "../helpers/roles"
import GradeBadge from "../components/GradeBadge.vue"
import Pagination from "../components/Pagination.vue"
import AugmentInsightCard from "../components/AugmentInsightCard.vue"
import MatchReviewHero from "../components/MatchReviewHero.vue"
import MatchStatsTable from "../components/MatchStatsTable.vue"
import ReviewScoreboard from "../components/ReviewScoreboard.vue"
import MatchDeathMap from "../components/MatchDeathMap.vue"
import MatchPlaybackMap from "../components/MatchPlaybackMap.vue"
import WinProbabilityChart from "../components/WinProbabilityChart.vue"
import RviPerformanceProfile from "../components/skill/PerformanceProfile.vue"
import MatchRviSummary from "../components/review/MatchRviSummary.vue"
import PracticePlaybackPanel from "../components/review/PracticePlaybackPanel.vue"
import JungleClearTimelineSummary from "../features/minimap-telemetry/JungleClearTimelineSummary.vue"
import PageHeader from "../components/ui/PageHeader.vue"
import Tabs from "../components/ui/Tabs.vue"
import Button from "../components/ui/Button.vue"
import EmptyState from "../components/ui/EmptyState.vue"
import { FontAwesomeIcon } from "@fortawesome/vue-fontawesome"
import {
  faArrowTrendDown,
  faArrowTrendUp,
  faBullseye,
  faMedal,
} from "@fortawesome/free-solid-svg-icons"
import type { Champion } from "../types/lol"
import type {
  BaselineMetric,
  ReviewHighlight,
  TimelineEvent,
  TimelineFrame,
} from "../types/review"
import type { CampClearEvent } from "../shared/minimap/contracts"
import type { MinimapPathingReview, PracticeRecording } from "../shared/minimap/review"
import { reviewChange } from "../shared/performance-vocabulary"

defineProps<{ champions: Champion[] | null }>()
const events = useApiEvents()
type Tab = "review" | "sessions" | "bookmarks" | "practice"
type MatchTab = "overview" | "stats" | "timeline" | "probability"
type InsightTab = "rvi" | "performance"
const tab = ref<Tab>("review")
const matchTab = ref<MatchTab>("overview")
const insightTab = ref<InsightTab>("rvi")
const showcaseReviewScene = import.meta.env.DEV
  ? new URLSearchParams(window.location.search).get("showcase")
  : null
let showcaseSceneApplied = false
const assets = ref<GameAssetCatalog>({ version: "latest", items: {}, augments: {}, abilities: {} })
const minimapReview = ref<MinimapPathingReview>()
const minimapReviewLoading = ref(false)
const minimapReviewError = ref<string>()
let minimapReviewSequence = 0
let resetTimelinePresentation = () => {}
const {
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
} = useReviewPageData({
  resetMatchView() {
    resetTimelinePresentation()
    matchTab.value = "overview"
    insightTab.value = "rvi"
  },
  showPerformanceBreakdown() {
    insightTab.value = "performance"
  },
})

const owner = computed(() =>
  review.value?.scoreboard.find((participant) => participant.isPlayer === 1),
)
const arena = computed(() => !!review.value && isArenaMatch(review.value.match))
const completeSides = computed(() =>
  !!review.value && hasCompleteSides(review.value.match, review.value.scoreboard),
)
const supportsTimelineMap = computed(() => {
  const current = review.value
  if (!current || arena.value || current.scoreboard.length > 10) return false
  const { mapId, modeFamily, mode } = current.match
  return mapId ? [11, 12, 453].includes(mapId) : modeFamily !== "other" || mode === "urf"
})
const ownerWasJungling = computed(() => {
  const player = owner.value
  const match = review.value?.match
  if (!player || !match || !supportsTimelineMap.value) return false
  return player.spell1Id === 11 || player.spell2Id === 11 ||
    positionForPlayer(player) === "JUNGLE" || positionForPlayer(match) === "JUNGLE"
})
const sharedTimelineMaximumTimestamp = computed(() => Math.max(
  (review.value?.match.durationSecs ?? 0) * 1_000,
  minimapPlaybackDuration(minimapReview.value),
))
const timelineSummary = computed(() => review.value?.timeline.status === "ready"
  ? review.value.timeline.summary
  : undefined)
// Keep route and death indexes alive while a minimap-only clock updates.
const emptyFrames: TimelineFrame[] = []
const emptyEvents: TimelineEvent[] = []
const hasMinimapPlaybackEvidence = computed(() => supportsTimelineMap.value && Boolean(
  reliableMinimapSegments(minimapReview.value).length || minimapReview.value?.campClears.length,
))
const {
  timelineMapView,
  timelineFilter,
  timelineFilters,
  timelineCursorTimestamp,
  timelineScrubbing,
  timelineMapViewOptions,
  timelineDomain,
  timelineDifferencePoints,
  finalTimelineFrame,
  finalGoldDifference,
  timelineGoldTicks,
  compactGold,
  signedCompactGold,
  filteredTimelineEvents,
  timelineEventTracks,
  missingTimelineCategories,
  hasApproximateLevels,
  timelineFilterAvailable,
  timelineFilterTitle,
  participant,
  killActor,
  killTarget,
  killActorName,
  killTargetName,
  eventTime,
  itemName,
  itemIcon,
  timelineMarkerIcon,
  timelineMarkerGlyph,
  timelineMarkerClasses,
  timelineMarkerTitle,
  timelineEventDescription,
  timelineCursor,
  beginTimelineScrub,
  updateTimelineScrub,
  endTimelineScrub,
  selectTimelineTimestamp,
  moveTimelineCursor,
  resetTimelineView,
} = useReviewTimeline({
  review,
  owner,
  assets,
  playbackMaximumTimestamp: sharedTimelineMaximumTimestamp,
})
resetTimelinePresentation = resetTimelineView
const showGoldChart = computed(() => Boolean(
  timelineSummary.value && completeSides.value && timelineDifferencePoints.value,
))

const visibleEventCount = ref(160)
watch([timelineFilter, () => review.value?.match.gameId], () => { visibleEventCount.value = 160 })
watch([matchTab, hasMinimapPlaybackEvidence, timelineSummary], ([area, hasPaths, summary]) => {
  if (area === "timeline" && hasPaths && !summary) timelineMapView.value = "playback"
})

async function loadMinimapReview(gameId: number) {
  const sequence = ++minimapReviewSequence
  minimapReviewLoading.value = true
  minimapReviewError.value = undefined
  try {
    const result = await api.getJunglePathingReview(gameId)
    if (sequence !== minimapReviewSequence || review.value?.match.gameId !== gameId) return
    minimapReview.value = result
  } catch (cause) {
    if (sequence !== minimapReviewSequence || review.value?.match.gameId !== gameId) return
    minimapReview.value = undefined
    minimapReviewError.value = cause instanceof Error
      ? cause.message
      : "Could not load minimap telemetry for this match."
  } finally {
    if (sequence === minimapReviewSequence) minimapReviewLoading.value = false
  }
}

watch(() => review.value?.match.gameId, (gameId) => {
  minimapReviewSequence += 1
  minimapReview.value = undefined
  minimapReviewError.value = undefined
  minimapReviewLoading.value = false
  if (gameId !== undefined) void loadMinimapReview(gameId)
}, { immediate: true })

watch([review, minimapReview], ([currentReview, currentMinimap]) => {
  if (showcaseSceneApplied || !currentReview) return
  if (showcaseReviewScene === "review-overview" || showcaseReviewScene === "review-rvi") {
    matchTab.value = "overview"
    insightTab.value = "rvi"
    showcaseSceneApplied = true
  } else if (showcaseReviewScene === "review-breakdown") {
    matchTab.value = "overview"
    insightTab.value = "performance"
    showcaseSceneApplied = true
  } else if ((showcaseReviewScene === "playback" || showcaseReviewScene === "jungle") && currentMinimap) {
    matchTab.value = "timeline"
    timelineMapView.value = "playback"
    timelineCursorTimestamp.value = 960_000
    showcaseSceneApplied = true
  }
})

const timelineJungleMarkers = computed(() => {
  const laneByBucket = new Map<number, number>()
  return [...(minimapReview.value?.campClears ?? [])]
    .sort((left, right) => left.clearedAtMs - right.clearedAtMs)
    .map((clear, index) => {
      const x = timelineChartX(clear.clearedAtMs, timelineDomain.value)
      const bucket = Math.round(x / 3)
      const lane = laneByBucket.get(bucket) ?? 0
      laneByBucket.set(bucket, lane + 1)
      return {
        key: `${clear.campKey}:${clear.clearedAtMs}:${index}`,
        clear,
        x,
        top: [21, 10, 32][lane % 3],
      }
    })
})

function campClearSourceLabel(source: CampClearEvent["source"]) {
  if (source === "minimap_cv") return "Minimap CV"
  if (source === "live_client_inference") return "Live Client + position"
  return "Manual"
}

function campClearAttributionLabel(attribution: CampClearEvent["attribution"]) {
  if (attribution === "local") return "your clear"
  if (attribution === "other") return "another player's clear"
  return "uncertain attribution"
}

function timelineJungleMarkerTitle(clear: CampClearEvent) {
  const route = clear.routeIndex === undefined ? "" : ` · route #${clear.routeIndex + 1}`
  return `${eventTime(clear.clearedAtMs)} · ${campClearName(clear.campKey)} · ${campClearAttributionLabel(clear.attribution)}${route} · ${campClearSourceLabel(clear.source)} · ${Math.round(clear.sourceConfidence * 100)}% source confidence`
}

const matchLobbyStanding = computed(() => {
  const current = review.value
  if (!current || !completeSides.value) return undefined
  if (current.match.lobbyPlace && current.match.lobbySize) {
    return { place: current.match.lobbyPlace, of: current.match.lobbySize }
  }
  const player = owner.value
  return player ? lobbyStandings(current.scoreboard).get(player.participantId) : undefined
})
const matchTabs = computed<{ id: MatchTab; label: string }[]>(() => [
  { id: "overview", label: "Overview" },
  { id: "stats", label: "Stats" },
  { id: "timeline", label: "Timeline" },
  ...(completeSides.value ? [{ id: "probability" as const, label: "Win Probability" }] : []),
])
watch(completeSides, (complete) => {
  if (!complete && matchTab.value === "probability") matchTab.value = "timeline"
})
const practiceRecordings = shallowRef<PracticeRecording[]>([])
const practiceUpdate = shallowRef<{ gameId: number }>()
let practiceSequence = 0
async function refreshPracticeRecordings() {
  const sequence = ++practiceSequence
  try {
    const rows = await api.getPracticeRecordings()
    if (sequence !== practiceSequence) return
    practiceRecordings.value = rows
    if (!rows.length && tab.value === "practice") tab.value = "review"
  } catch (cause) {
    if (sequence === practiceSequence) console.warn("Could not refresh practice recordings", cause)
  }
}
const pageTabs = computed(() => [
  { value: "review", label: "Current match" },
  { value: "sessions", label: "Sessions" },
  { value: "bookmarks", label: "Bookmarks" },
  ...(practiceRecordings.value.length ? [{ value: "practice", label: "Practice" }] : []),
])
const history = computed(() => {
  if (tab.value === "sessions") return { data: sessionPage, load: loadSessions }
  if (tab.value === "bookmarks") return { data: bookmarkPage, load: loadBookmarks }
  return undefined
})

// Sessions are newest first. Games within a session are oldest first.
function canJoinPrevious(sessionIndex: number) {
  const { rows, page, pageSize, total } = sessionPage
  if (rows[sessionIndex].playTimeSecs <= 0) return false
  const older = rows[sessionIndex + 1]
  return older ? older.playTimeSecs > 0 : page * pageSize < total && sessionPage.nextSessionPlayable !== false
}

const insightTabs = [
  { value: "rvi", label: "RVI" },
  { value: "performance", label: "Breakdown" },
]
const matchTabOptions = computed(() => matchTabs.value.map(
  (item) => ({ value: item.id, label: item.label }),
))
const matchBans = computed(() => (review.value?.teams ?? []).flatMap((team) => {
  try {
    return (JSON.parse(team.bans || "[]") as number[]).filter((id) => id > 0)
  } catch {
    return []
  }
}))

function augmentName(augmentId: number, saved?: string) {
  return assets.value.augments[augmentId]?.name || saved || `Augment ${augmentId}`
}

function augmentIcon(augmentId: number, fallback?: string) {
  return assets.value.augments[augmentId]?.icon || fallback || publicAssetUrl("recall-icon.png")
}

function date(value: number) {
  return formatDisplayDateTime(value)
}

function percent(value: number) {
  return `${Math.round(value * 100)}%`
}

const gradeDisplay = computed(() => {
  const grade = review.value?.grade
  return grade ? formatComparison(grade.recallScore ?? grade.compositePercentile * 100) : undefined
})

const gradeExplanation = computed(() => {
  const match = review.value?.match
  switch (match?.gradeStatus) {
    case "unsupported_mode": return "Recall doesn’t grade this game mode."
    case "short_game": return "Games under five minutes are excluded from grading."
    case "terminated": return "This game ended early and was excluded from grading."
    case "invalid_duration": return "League didn’t report a consistent game duration."
    case "incomplete_lobby": return "Recall needs a complete scoreboard to grade this game."
    case "position_unresolved": return "Recall couldn’t confirm the lane assignments for this game."
    case "ineligible_for_progression": return "League marked this game as ineligible for progression."
    case "missing_core_metric":
    case "missing_source_fact": return "The saved scoreboard is missing information needed for a grade."
    default: return match?.modeFamily === "other" ? "Recall doesn’t grade this game mode."
      : "There isn’t enough saved evidence for a grade breakdown yet."
  }
})

const comparisonScope = {
  champion_mode: "the same champion and mode",
  role_mode: "the same position and mode",
  mode: "the same mode",
}

const baselineBarStyle = (metric: BaselineMetric) => {
  // Two robust deviations fill a half-bar. Exact ties stay centered.
  const width = Math.min(50, Math.abs(metric.effect) * 25)
  return {
    left: metric.effect >= 0 ? "50%" : `${50 - width}%`,
    width: `${width}%`,
  }
}

const changeClass = { improved: "positive", declined: "negative", close: "muted" }

const signedDelta = (delta: number, digits = 1) => {
  const amount = Math.abs(delta).toFixed(digits)
  return Number(amount) === 0 ? "0" : `${delta > 0 ? "+" : "−"}${amount}`
}
const signedDifference = (metric: BaselineMetric) =>
  signedDelta(metric.difference, metric.key === "vision" || Math.abs(metric.difference) < .1 ? 2 : 1)

const baselineSummary = computed(() => {
  const metrics = review.value?.baseline?.metrics ?? []
  return metrics.reduce((summary, metric) => {
    summary[reviewChange(metric.effect)] += 1
    return summary
  }, { improved: 0, declined: 0, close: 0 })
})

const formatComparison = (value: number) => Math.abs(value) >= 1_000
  ? Math.round(value).toLocaleString()
  : value.toFixed(Math.abs(value) >= 100 ? 0 : Math.abs(value) < 1 ? 2 : 1)

const highlightComponent = (highlight: ReviewHighlight) =>
  review.value?.grade?.components.find((component) => component.key === highlight.metricKey)

const highlightBaseline = (highlight: ReviewHighlight) =>
  review.value?.baseline?.metrics.find((metric) => metric.key === highlight.metricKey)

const highlightIcon = (highlight: ReviewHighlight) => {
  if (highlight.kind === "strength") return faMedal
  if (highlight.kind === "opportunity") return faBullseye
  if (highlight.kind === "improvement") return faArrowTrendUp
  return faArrowTrendDown
}

const highlightValue = (highlight: ReviewHighlight) => {
  const component = highlightComponent(highlight)
  if (component) return percent(component.percentile)
  const metric = highlightBaseline(highlight)
  return metric ? signedDifference(metric) : "—"
}

const highlightContext = (highlight: ReviewHighlight) => {
  const component = highlightComponent(highlight)
  if (component) return `${component.label} · component score`
  const metric = highlightBaseline(highlight)
  return metric ? `${metric.label} · versus your prior median` : highlight.title
}

const highlightMessage = (highlight: ReviewHighlight) => {
  if (highlight.kind === "strength") return "Your clearest archetype-and-position strength."
  if (highlight.kind === "opportunity") return "The clearest place to recover value next game."
  if (highlight.kind === "improvement") return "Meaningfully ahead of your recent baseline."
  return "Below your recent baseline and worth reviewing."
}

watch(focusReviewGameId, (gameId) => {
  if (gameId) {
    tab.value = "review"
    void nextTick(() => load(gameId))
  }
})

onMounted(() => {
  void load()
  void refreshPracticeRecordings()
  void loadGameAssets().then((catalog) => {
    assets.value = catalog
    const entries = Object.entries(catalog.augments).flatMap(([id, augment]) => {
      const augmentId = normalizeAugmentId(id)
      return augmentId !== undefined && augment.name !== `Augment ${augmentId}`
        ? [{ augmentId, name: augment.name, iconPath: augment.icon, rarity: augment.rarity }]
        : []
    })
    if (entries.length) {
      void api.cacheAugmentCatalog({
        dataVersion: catalog.version,
        source: catalog.augmentSource,
        entries,
      }).catch((error) => console.warn("Could not cache augment catalog", error))
    }
  })
  events.on("stats:updated", (change?: { inserted?: number; repairedDurations?: number; source?: string }) => {
    // New League matches can change session boundaries while an older review is open.
    // Riot imports already send an unscoped review refresh.
    if ((change?.inserted ?? 0) > 0 || change?.repairedDurations) void refreshPracticeRecordings()
    if ((change?.inserted ?? 0) > 0 && change?.source !== "riot-api" && review.value) void loadSessions()
  })
  events.on("review:updated", (updatedGameId?: number) => {
    const currentGameId = review.value?.match.gameId
    if (updatedGameId !== undefined && currentGameId !== undefined && updatedGameId !== currentGameId) return
    refreshCurrentWhenIdle()
    if (currentGameId !== undefined) void loadMinimapReview(currentGameId)
  })
  events.on("timeline:updated", (gameId: number) => {
    void refreshTimeline(gameId)
    if (review.value?.match.gameId === gameId) void loadMinimapReview(gameId)
  })
  events.on("minimap:pathing-updated", (gameId: number) => {
    practiceUpdate.value = { gameId }
    void refreshPracticeRecordings()
    if (review.value?.match.gameId === gameId) void loadMinimapReview(gameId)
  })
})
</script>

<template>
  <div class="page review-page">
    <PageHeader
      title="Match Review"
      eyebrow="Performance archive"
      description="Review a saved match, compare sessions, or return to a bookmark."
    >
      <template #actions>
        <Tabs v-model="tab" :options="pageTabs" label="Review areas" variant="compact" class="review-area-tabs" />
      </template>
    </PageHeader>

    <template v-if="history">
      <Pagination v-if="history.data.total > 25"
        :page="history.data.page" :page-size="history.data.pageSize" :total="history.data.total"
        @update:page="history.load" @update:page-size="history.load(1, $event)" />
      <div v-if="history.data.error" class="inline" role="alert">
        <span>{{ history.data.error }}</span>
        <Button size="compact" @click="history.load()">Retry</Button>
      </div>
      <p v-else-if="history.data.loading && !history.data.rows.length" class="muted" role="status">
        Loading {{ tab }}…
      </p>
    </template>

    <EmptyState
      v-if="error && tab !== 'practice'"
      compact
      tone="danger"
      title="Review unavailable"
      :description="error"
    />
    <EmptyState
      v-else-if="busy && !review && tab !== 'practice'"
      compact
      title="Loading your review"
      description="Recall is assembling the match evidence and timeline."
    />
    <EmptyState
      v-else-if="tab === 'review' && !review"
      compact
      title="No match selected"
      description="Your most recent recorded match will appear here once Recall has one to review."
    />

    <template v-if="tab === 'review' && review">
      <MatchReviewHero :review="review" :champions="champions" @bookmark="toggleBookmark" />

      <section class="insight-shell card" aria-label="Match insights">
        <Tabs v-model="insightTab" :options="insightTabs" label="Match insights" class="insight-tabs" />

        <div v-if="insightTab === 'rvi' && gameRviPresentation && hasGameRviEvidence" role="tabpanel">
          <MatchRviSummary
            :profile="gameRviPresentation"
            :grade="review.match.grade"
            :personal-score="careerRvi?.recallScoreAverage"
            :lobby-place="matchLobbyStanding?.place"
            :lobby-size="matchLobbyStanding?.of"
            :reference-matches="review.match.gradeReferenceSampleCount"
          />
        </div>
        <div v-else-if="insightTab === 'rvi'" class="rvi-empty" role="tabpanel">
          <strong>
            {{ review.match.gradeStatus === 'calibrating'
              ? 'Match RVI is still building'
              : 'Match RVI evidence is unavailable' }}
          </strong>
          <span v-if="review.match.gradeStatus === 'calibrating'">
            Recall recorded this game, but its mode still needs a frozen comparison baseline.
          </span>
          <span v-else>{{ review.grade ? 'No RVI details are available for this game.' : gradeExplanation }}</span>
          <Button size="compact" @click="insightTab = 'performance'">Open breakdown</Button>
        </div>
      </section>

      <div v-if="insightTab === 'performance'" class="review-grid insight-performance" role="tabpanel">
        <section class="card grade-card">
          <div class="section-heading compact-heading">
            <div><span class="eyebrow">Performance model</span><h2 class="section-title">Why this grade</h2></div>
            <span v-if="review.grade" class="algorithm-label">Compared with similar games</span>
          </div>
          <p v-if="review.match.gradeStatus === 'calibrating'" class="muted">
            Grade is still building while Recall creates this mode's comparison baseline.
          </p>
          <p v-else-if="review.grade?.unavailableReason" class="muted">{{ review.grade.unavailableReason }}</p>
          <div v-else-if="review.grade" class="grade-story">
            <div class="grade-score">
              <span>Recall Score</span>
              <strong>{{ gradeDisplay }}</strong>
              <small>out of 100</small>
            </div>
            <div class="components">
              <div v-for="component in review.grade.components" :key="component.key" class="component">
                <div class="component-copy">
                  <strong>{{ component.label }}</strong>
                  <span>{{ Math.round(component.weight * 100) }}% influence</span>
                </div>
                <div class="track" :title="`${component.label} · ${percent(component.percentile)} component score`">
                  <span class="fill" :style="{ width: percent(component.percentile) }" />
                  <i class="median" aria-hidden="true" />
                </div>
                <strong class="component-percent">{{ percent(component.percentile) }}</strong>
              </div>
            </div>
          </div>
          <p v-else class="muted">{{ gradeExplanation }}</p>
          <div v-if="review.highlights.length" class="highlights">
            <article v-for="highlight in review.highlights" :key="highlight.kind" class="highlight" :class="highlight.kind">
              <span class="highlight-icon"><FontAwesomeIcon :icon="highlightIcon(highlight)" aria-hidden="true" /></span>
              <span class="highlight-copy">
                <span class="highlight-title">{{ highlight.title }}</span>
                <strong>{{ highlightMessage(highlight) }}</strong>
                <small>{{ highlightContext(highlight) }}</small>
              </span>
              <strong class="highlight-value">{{ highlightValue(highlight) }}</strong>
            </article>
          </div>
        </section>

        <section class="card baseline-card">
          <div class="section-heading compact-heading">
            <div><span class="eyebrow">Personal context</span><h2 class="section-title">Against your prior games</h2></div>
            <span v-if="review.baseline" class="sample-badge">
              {{ review.baseline.games }} games · {{ review.baseline.confidence }} confidence
            </span>
          </div>
          <template v-if="review.baseline">
            <div class="baseline-summary" aria-label="Comparison summary">
              <span class="positive"><strong>{{ baselineSummary.improved }}</strong> improved</span>
              <span><strong>{{ baselineSummary.close }}</strong> close</span>
              <span class="negative"><strong>{{ baselineSummary.declined }}</strong> declined</span>
            </div>
            <div class="baseline">
              <article v-for="metric in review.baseline.metrics" :key="metric.key" class="baseline-row">
                <header>
                  <strong>{{ metric.label }}</strong>
                  <span :class="changeClass[reviewChange(metric.effect)]"
                    :title="reviewChange(metric.effect)">
                    {{ reviewChange(metric.effect) === 'close' ? '•' : metric.difference > 0 ? '▲' : '▼' }}
                    {{ signedDifference(metric) }}
                  </span>
                </header>
                <div class="baseline-axis" aria-hidden="true">
                  <i class="zero" />
                  <span :class="changeClass[reviewChange(metric.effect)]"
                    :style="baselineBarStyle(metric)" />
                </div>
                <footer>
                  <span><small>This match</small><strong>{{ formatComparison(metric.current) }}</strong></span>
                  <span><small>Prior median{{ metric.evidenceGames < review.baseline.games ? ` (${metric.evidenceGames})` : '' }}</small><strong>{{ formatComparison(metric.baseline) }}</strong></span>
                </footer>
              </article>
            </div>
            <p class="baseline-scope muted">Compared with earlier games in {{ comparisonScope[review.baseline.scope] }}. Small changes count as close based on your usual variation.</p>
          </template>
          <p v-else class="muted">Comparisons require this game and at least five earlier games in the same mode, each lasting five minutes or more with a reliable duration.</p>
        </section>

        <RviPerformanceProfile
          v-if="gameRviPresentation && hasGameRviEvidence"
          class="match-rvi-evidence"
          :profile="gameRviPresentation"
          detail-only
        />
      </div>

      <section class="match-content-shell">
        <Tabs v-model="matchTab" :options="matchTabOptions" label="Match review sections" class="match-tabs">
          <template #after>
            <div v-if="matchBans.length" class="match-bans" aria-label="Champion bans">
              <span>Bans</span>
              <img v-for="championId in matchBans" :key="championId" :src="championIconUrl(championId)" alt="" />
            </div>
          </template>
        </Tabs>

        <div class="match-tab-surface">
      <section v-if="matchTab === 'overview'" class="scoreboard-section" role="tabpanel">
        <div class="section-heading scoreboard-heading">
          <h2 class="section-title">Scoreboard</h2>
        </div>
        <div class="scoreboard-scroll">
          <ReviewScoreboard
            :match="review.match"
            :participants="review.scoreboard"
            :teams="review.teams"
            :champions="champions"
            :assets="assets"
          />
        </div>

        <section v-if="owner?.augments?.length" class="owner-augment-context">
          <header>
            <div><span class="eyebrow">{{ matchQueueLabel(review.match) }} loadout</span><h3>Your augments</h3></div>
            <span class="muted">{{ augmentSummaryLoading ? "Loading personal history…" : "Personal performance on each choice" }}</span>
          </header>
          <div class="augment-grid">
            <AugmentInsightCard
              v-for="augment in owner.augments"
              :key="augment.slot"
              :augment-id="augment.augmentId"
              :name="augmentName(augment.augmentId, augment.name)"
              :icon="augmentIcon(augment.augmentId, augment.iconPath)"
              :description="assets.augments[augment.augmentId]?.description"
              :rarity="assets.augments[augment.augmentId]?.rarity || augment.rarity"
              :summary="augmentSummary[augment.augmentId]"
              compact
            />
          </div>
          <p class="policy-note">Recall shows your own post-game sample, grade, KDA, and damage. Augment win rates are excluded under Riot's policy.</p>
        </section>
      </section>

      <section v-if="matchTab === 'stats'" class="match-tab-panel" role="tabpanel">
        <div class="section-heading scoreboard-heading">
          <div><span class="eyebrow">Recorded players</span><h2 class="section-title">Match stats</h2></div>
          <span class="muted">Row leaders are emphasized · your column is gold</span>
        </div>
        <MatchStatsTable v-if="review.scoreboard.length" :match="review.match" :participants="review.scoreboard" :champions="champions" />
        <p v-else class="muted">No scoreboard was recorded for this game.</p>
      </section>

      <div v-if="matchTab === 'overview'" class="review-grid annotation-grid">
        <section class="card">
          <h2 class="section-title">Notes and tags</h2>
          <textarea v-model="review.annotation.note" maxlength="4000" aria-label="Match notes"
            placeholder="What happened? What should you repeat or change?"
            @input="queueNoteSave" />
          <div class="tag-list">
            <button v-for="tag in tags" :key="tag.id" class="tag" type="button"
              :disabled="tagBusy"
              :class="{ deleting: editingTags }"
              :aria-pressed="editingTags ? undefined : review.annotation.tags.some(entry => entry.id === tag.id)"
              :aria-label="editingTags ? `Delete tag ${tag.name}` : tag.name"
              @click="editingTags ? deleteTag(tag) : toggleTag(tag)">
              {{ tag.name }}<span v-if="editingTags" aria-hidden="true"> ×</span>
            </button>
          </div>
          <div class="inline">
            <input v-model="newTag" class="league-input" maxlength="24" placeholder="New tag" aria-label="New tag"
              @keyup.enter="createTag" />
            <button class="league-button" :disabled="tagBusy || !newTag.trim()" @click="createTag">Add tag</button>
            <button v-if="tags.length" class="league-button" :disabled="tagBusy" :aria-pressed="editingTags"
              @click="editingTags = !editingTags; tagMessage = ''">
              {{ editingTags ? "Done" : "Manage tags" }}
            </button>
          </div>
          <p v-if="tagMessage" class="muted small" role="status">{{ tagMessage }}</p>
        </section>

      </div>

      <section v-if="matchTab === 'timeline'" class="card match-tab-panel" role="tabpanel">
        <div v-if="timelineSummary || hasMinimapPlaybackEvidence">
          <div v-if="!timelineSummary" class="timeline-playback-fallback">
            <div>
              <span class="eyebrow">Recorded minimap evidence</span>
              <p>Playback and your jungle clear remain available without Riot timeline snapshots.</p>
            </div>
            <button
              class="league-button"
              :disabled="review.timeline.status === 'loading'"
              @click="loadTimeline(review.timeline.status === 'unavailable' || review.timeline.status === 'error')"
            >
              {{ review.timeline.status === 'loading' ? 'Loading…' : 'Load match timeline' }}
            </button>
          </div>
          <div class="timeline-chronology">
          <p v-if="!supportsTimelineMap" class="timeline-source-note">
            Map playback is unavailable for this mode. Recorded events appear below.
          </p>
          <div v-else class="timeline-visuals" :class="{ 'playback-only': !showGoldChart }">
            <div v-if="showGoldChart" class="gold-chart-column">
              <header class="timeline-card-heading">
                <div><span class="eyebrow">Economy</span><h3>Team gold advantage</h3></div>
                <span class="muted">Blue + / Red −</span>
              </header>
              <div class="gold-chart-wrap" tabindex="0" role="slider" aria-label="Team gold advantage. Use the arrow keys to inspect each minute."
                aria-valuemin="0" :aria-valuemax="timelineDomain.maximumTimestamp"
                :aria-valuenow="Math.round(timelineCursorTimestamp)" :aria-valuetext="eventTime(timelineCursorTimestamp)"
                @pointerdown="beginTimelineScrub"
                @pointermove="updateTimelineScrub"
                @pointerup="endTimelineScrub"
                @pointercancel="timelineScrubbing = false"
                @keydown.home.prevent="selectTimelineTimestamp(0)"
                @keydown.end.prevent="selectTimelineTimestamp(timelineDomain.maximumTimestamp)"
                @keydown.left.down.prevent="moveTimelineCursor(-1)" @keydown.right.up.prevent="moveTimelineCursor(1)">
                <svg class="gold-chart" viewBox="0 0 100 100" preserveAspectRatio="none"
                  aria-label="Blue versus Red team gold advantage across the match">
                  <defs>
                    <clipPath id="blue-advantage-clip"><rect x="0" y="0" width="100" height="50" /></clipPath>
                    <clipPath id="red-advantage-clip"><rect x="0" y="50" width="100" height="50" /></clipPath>
                  </defs>
                  <line v-for="tick in timelineGoldTicks" :key="tick.gold" class="grid-line"
                    x1="0" :y1="tick.y" x2="100" :y2="tick.y" />
                  <polygon class="advantage-fill blue" :points="`2,50 ${timelineDifferencePoints} 98,50`" clip-path="url(#blue-advantage-clip)" />
                  <polygon class="advantage-fill red" :points="`2,50 ${timelineDifferencePoints} 98,50`" clip-path="url(#red-advantage-clip)" />
                  <polyline class="blue-series" :points="timelineDifferencePoints" clip-path="url(#blue-advantage-clip)" />
                  <polyline class="red-series" :points="timelineDifferencePoints" clip-path="url(#red-advantage-clip)" />
                </svg>
                <template v-if="timelineCursor">
                  <span class="chart-crosshair" :style="{ left: `${timelineCursor.x}%` }" />
                  <span class="cursor-dot" :class="timelineCursor.difference >= 0 ? 'blue' : 'red'"
                    :style="{ left: `${timelineCursor.x}%`, top: `${timelineCursor.differenceY}%` }" />
                  <output class="chart-tooltip" :class="{ flip: timelineCursor.x > 68 }" :style="{ left: `${timelineCursor.x}%` }">
                    <strong>{{ eventTime(timelineCursor.timestamp) }}</strong>
                    <span class="blue">Blue {{ timelineCursor.blueGold.toLocaleString() }}g · {{ timelineCursor.blueKills }} kills</span>
                    <span class="red">Red {{ timelineCursor.redGold.toLocaleString() }}g · {{ timelineCursor.redKills }} kills</span>
                    <small>{{ Math.abs(timelineCursor.difference).toLocaleString() }}g {{ timelineCursor.difference >= 0 ? "Blue" : "Red" }} lead</small>
                  </output>
                </template>
                <span v-for="tick in timelineGoldTicks" :key="tick.gold" class="gold-axis-label"
                  :style="{ top: `${tick.y}%` }">{{ signedCompactGold(tick.gold) }}</span>
                <span class="time-axis start">0:00</span>
                <span class="time-axis end">{{ formatDuration(timelineDomain.maximumTimestamp / 1_000) }}</span>
              </div>
              <div v-if="timelineEventTracks.length || timelineJungleMarkers.length" class="timeline-event-tracks" aria-label="Match events and jungle clears aligned to the gold timeline">
                <div v-for="track in timelineEventTracks" :key="track.id" class="timeline-event-track" :class="track.id">
                  <strong>{{ track.label }}</strong>
                  <button
                    v-for="marker in track.markers"
                    :key="marker.event.eventId"
                    type="button"
                    class="event-track-marker"
                    :class="timelineMarkerClasses(marker.event)"
                    :style="{ left: `${marker.x}%`, top: `${marker.top}px` }"
                    :title="timelineMarkerTitle(marker.event)"
                    :aria-label="timelineMarkerTitle(marker.event)"
                    @click="selectTimelineTimestamp(marker.event.timestamp)"
                  >
                    <img v-if="timelineMarkerIcon(marker.event)" :src="timelineMarkerIcon(marker.event)" alt="" />
                    <span v-else>{{ timelineMarkerGlyph(marker.event) }}</span>
                  </button>
                </div>
                <div v-if="timelineJungleMarkers.length" class="timeline-event-track jungle">
                  <strong>Jungle clears</strong>
                  <button
                    v-for="marker in timelineJungleMarkers"
                    :key="marker.key"
                    type="button"
                    class="event-track-marker jungle-clear"
                    :class="{
                      local: marker.clear.attribution === 'local',
                      other: marker.clear.attribution === 'other',
                      uncertain: marker.clear.attribution === 'uncertain',
                    }"
                    :style="{ left: `${marker.x}%`, top: `${marker.top}px` }"
                    :title="timelineJungleMarkerTitle(marker.clear)"
                    :aria-label="timelineJungleMarkerTitle(marker.clear)"
                    @click="selectTimelineTimestamp(marker.clear.clearedAtMs)"
                  >
                    <span>{{ marker.clear.routeIndex === undefined ? 'J' : marker.clear.routeIndex + 1 }}</span>
                  </button>
                </div>
              </div>
              <div v-if="finalTimelineFrame" class="gold-legend" aria-label="Final team gold totals">
                <span class="blue"><i />Blue <strong>{{ compactGold(finalTimelineFrame.blueGold) }}</strong></span>
                <span class="red"><i />Red <strong>{{ compactGold(finalTimelineFrame.redGold) }}</strong></span>
                <span class="difference" :class="finalGoldDifference >= 0 ? 'blue' : 'red'">
                  {{ finalGoldDifference >= 0 ? "Blue" : "Red" }} finished
                  {{ Math.abs(finalGoldDifference).toLocaleString() }}g ahead
                </span>
              </div>
            </div>
            <div class="timeline-map-column">
              <Tabs
                v-if="timelineSummary"
                v-model="timelineMapView"
                :options="timelineMapViewOptions"
                label="Timeline map"
                variant="compact"
                class="timeline-map-tabs"
              />
              <div class="timeline-map-pane" role="tabpanel">
                <MatchDeathMap
                  v-if="timelineSummary && timelineMapView === 'deaths'"
                  :match="review.match"
                  :participants="review.scoreboard"
                  :events="timelineSummary.events"
                />
                <MatchPlaybackMap
                  v-else
                  compact
                  :show-scrubber="!showGoldChart"
                  :match="review.match"
                  :participants="review.scoreboard"
                  :frames="timelineSummary?.frames ?? emptyFrames"
                  :events="timelineSummary?.events ?? emptyEvents"
                  :life-intervals="timelineSummary?.participantLifeIntervals ?? review.timeline.recordedLifeIntervals"
                  :minimap-review="minimapReview"
                  :minimap-loading="minimapReviewLoading"
                  :minimap-error="minimapReviewError"
                  v-model:timestamp="timelineCursorTimestamp"
                />
              </div>
              <JungleClearTimelineSummary
                v-if="ownerWasJungling && (!timelineSummary || timelineMapView === 'playback')"
                :review="minimapReview"
                :timestamp="timelineCursorTimestamp"
                :loading="minimapReviewLoading"
                :error="minimapReviewError"
                @seek="selectTimelineTimestamp"
              />
            </div>
          </div>
          <template v-if="timelineSummary">
          <div class="timeline-filters">
            <button v-for="filter in timelineFilters"
              :key="filter" class="league-button" :class="{ active: timelineFilter === filter }"
              :disabled="!timelineFilterAvailable(filter)"
              :title="timelineFilterTitle(filter)"
              @click="timelineFilter = filter">
              {{ filter[0].toUpperCase() + filter.slice(1) }}
            </button>
          </div>
          <p v-if="missingTimelineCategories.length || hasApproximateLevels" class="timeline-source-note">
            <template v-if="missingTimelineCategories.length">
              The League Client did not include {{ missingTimelineCategories.join(" or ") }} event timing for this match.
              Final builds and vision totals are shown in the scoreboard above.
            </template>
            <template v-if="hasApproximateLevels">
              Level times are reconstructed from periodic snapshots and marked ≈.
            </template>
          </p>
          <div class="events">
            <article v-for="event in filteredTimelineEvents.slice(0, visibleEventCount)"
              :key="event.eventId" class="event-row" :class="event.category">
              <time>{{ event.approximate ? "≈" : "" }}{{ eventTime(event.timestamp) }}</time>
              <template v-if="event.category === 'kill'">
                <div class="kill-event">
                  <div class="kill-matchup" aria-label="Kill matchup">
                    <img
                      :src="championIconUrl(killActor(event)?.championId || 0)"
                      :alt="killActorName(event)"
                      :title="killActorName(event)"
                    />
                    <img class="kill-feed-icon" :src="timelineKillIconUrl()" alt="killed" />
                    <img
                      class="victim"
                      :src="championIconUrl(killTarget(event)?.championId || 0)"
                      :alt="killTargetName(event)"
                      :title="killTargetName(event)"
                    />
                  </div>
                  <div class="kill-copy">
                    <strong>
                      {{ championNameById(champions, killActor(event)?.championId || 0) }}
                      <span>defeated</span>
                      {{ championNameById(champions, killTarget(event)?.championId || 0) }}
                    </strong>
                    <span v-if="event.assistingParticipantIds?.length">
                      Assisted by {{ event.assistingParticipantIds.map(id => participant(id)?.summonerName || `Player ${id}`).join(", ") }}
                    </span>
                  </div>
                </div>
              </template>
              <template v-else-if="event.category === 'item'">
                <img :src="itemIcon(event)" :alt="itemName(event)" />
                <div><strong>{{ participant(event.participantId)?.summonerName || `Player ${event.participantId}` }}</strong>
                  <span>{{ event.type.replace("ITEM_", "").toLowerCase() }} {{ itemName(event) }}</span></div>
              </template>
              <template v-else>
                <img v-if="timelineMarkerIcon(event)" :src="timelineMarkerIcon(event)" alt="" />
                <span v-else class="event-glyph">{{ event.category === 'objective' ? '◆' : event.category === 'level' ? '↑' : '◉' }}</span>
                <div><strong>{{ participant(event.participantId)?.summonerName || (event.teamId && !arena ? `Team ${event.teamId}` : "Match") }}</strong>
                  <span>{{ timelineEventDescription(event) }}</span></div>
              </template>
            </article>
            <Button v-if="filteredTimelineEvents.length > visibleEventCount" size="compact" @click="visibleEventCount += 160">
              Show more events
            </Button>
          </div>
          <div v-if="timelineSummary.events.some(event =>
            event.participantId === owner?.participantId && event.type.startsWith('ITEM_')
          )" class="purchase-path">
            <strong>Your purchase path</strong>
            <figure v-for="event in timelineSummary.events.filter(event =>
              event.participantId === owner?.participantId && event.type.startsWith('ITEM_')
            )" :key="event.eventId" :title="itemName(event)">
              <img :src="itemIcon(event)" :alt="itemName(event)" />
              <figcaption>{{ eventTime(event.timestamp) }}</figcaption>
            </figure>
          </div>
          <div v-if="showGoldChart && timelineSummary.turningPoints.length" class="turning-points">
            <strong>Measured turning points</strong>
            <span v-for="point in timelineSummary.turningPoints" :key="point.timestamp">
              {{ Math.round(point.timestamp / 60000) }} min · {{ Math.abs(point.swing).toLocaleString() }} gold swing
            </span>
          </div>
          </template>
          </div>
        </div>
        <div v-else class="timeline-empty">
          <p class="muted">{{ review.timeline.error || (review.timeline.status === 'pending'
            ? 'Timeline queued until the League client is connected.'
            : 'Recent timelines come directly from the connected League client.') }}</p>
          <button class="league-button" :disabled="review.timeline.status === 'loading'"
            @click="loadTimeline(review.timeline.status === 'unavailable' || review.timeline.status === 'error')">
            {{ review.timeline.status === 'loading' ? 'Loading…' : 'Load timeline' }}
          </button>
          <JungleClearTimelineSummary
            v-if="ownerWasJungling"
            :review="minimapReview"
            :timestamp="timelineCursorTimestamp"
            :loading="minimapReviewLoading"
            :error="minimapReviewError"
            @seek="selectTimelineTimestamp"
          />
        </div>
      </section>

      <WinProbabilityChart
        v-if="matchTab === 'probability' && review.timeline.status === 'ready' && review.timeline.summary"
        :summary="review.timeline.summary"
        role="tabpanel"
      />
      <section v-else-if="matchTab === 'probability'" class="card timeline-empty match-tab-panel" role="tabpanel">
        <p class="muted">{{ review.timeline.error || 'Timeline snapshots are required before Recall can estimate win probability.' }}</p>
        <button class="league-button" :disabled="review.timeline.status === 'loading'" @click="loadTimeline(review.timeline.status === 'unavailable' || review.timeline.status === 'error')">
          {{ review.timeline.status === 'loading' ? 'Loading…' : 'Load timeline' }}
        </button>
      </section>
        </div>
      </section>
    </template>

    <PracticePlaybackPanel
      v-else-if="tab === 'practice'"
      :recordings="practiceRecordings"
      :updated="practiceUpdate"
      :champions="champions"
    />

    <section v-else-if="tab === 'sessions'" class="session-list" :aria-busy="sessionPage.loading || boundaryBusy">
      <p v-if="boundaryError" role="alert">{{ boundaryError }}</p>
      <p v-if="!sessionPage.rows.length && !sessionPage.loading && !sessionPage.error" class="muted">
        No recorded sessions yet.
      </p>
      <article v-for="(session, sessionIndex) in sessionPage.rows" :key="session.id" class="card">
        <div class="session-head"><div><strong>{{ date(session.startAt) }}</strong>
          <span class="muted">{{ session.games }} counted games · {{ formatDuration(session.playTimeSecs) }}</span></div>
          <strong>{{ session.wins }}–{{ session.losses }} · {{ Math.round(session.winRate * 100) }}%</strong></div>
        <p v-if="session.trend" class="muted">
          <template v-if="session.trendUnit === 'normal_score'">Performance {{ session.trend }}</template>
          <template v-else>Recall Score {{ session.trend }}<template v-if="session.trendDelta !== undefined"> ({{ signedDelta(session.trendDelta) }})</template></template>
        </p>
        <div class="session-games">
          <div v-for="(match, index) in session.matches" :key="match.gameId" class="match-control">
            <button class="match-chip" @click="tab = 'review'; reviewMatch(match.gameId)"
              :aria-label="`Review ${championNameById(champions, match.championId)} · ${date(match.playedAt)}`">
              <img :src="championIconUrl(match.championId)" alt="" />
              <GradeBadge :grade="match.grade" :status="match.gradeStatus" />
            </button>
            <details v-if="index > 0 || canJoinPrevious(sessionIndex)" class="boundary">
              <summary :aria-label="`Session boundary options for ${date(match.playedAt)}`">⋯</summary>
              <button v-if="index > 0" :disabled="boundaryBusy || sessionPage.loading"
                @click="setBoundary(match.gameId, 'split')">Split here</button>
              <button v-else :disabled="boundaryBusy || sessionPage.loading"
                @click="setBoundary(match.gameId, 'join')">Join previous</button>
              <button :disabled="boundaryBusy || sessionPage.loading"
                @click="setBoundary(match.gameId, null)">Automatic</button>
            </details>
          </div>
        </div>
      </article>
    </section>

    <section v-else-if="tab === 'bookmarks'" class="card" :aria-busy="bookmarkPage.loading">
      <h2 class="section-title">Bookmarks</h2>
      <p class="muted">Use the star on any review. Bookmarked games automatically queue their timeline.</p>
      <button v-for="match in bookmarkPage.rows" :key="match.gameId" class="bookmark-row"
        @click="tab = 'review'; reviewMatch(match.gameId)">
        <img :src="championIconUrl(match.championId)" alt="" />
        <span>{{ championNameById(champions, match.championId) }} · {{ matchQueueLabel(match) }} · {{ date(match.playedAt) }}</span>
        <GradeBadge :grade="match.grade" :status="match.gradeStatus" />
      </button>
      <p v-if="!bookmarkPage.rows.length && !bookmarkPage.loading && !bookmarkPage.error" class="muted">
        No bookmarked matches yet.
      </p>
    </section>

    <Pagination v-if="history && history.data.total > 25 && history.data.rows.length > 10"
      :page="history.data.page" :page-size="history.data.pageSize" :total="history.data.total"
      @update:page="history.load" @update:page-size="history.load(1, $event)" />
  </div>
</template>

<style scoped>
.review-page { gap: var(--ui-space-4); max-width: 1480px; margin: 0 auto; }
.session-head { display: flex; align-items: center; justify-content: space-between; gap: var(--ui-space-4); }
h2 { margin: 0; }
.bookmark, .timeline-empty button, .inline button { padding: var(--ui-space-2) var(--ui-space-3); }
.match-content-shell { min-width: 0; }
.match-tabs { position: relative; z-index: 1; align-items: center; min-height: 48px; }
.match-bans { display: flex; align-items: center; gap: 4px; min-width: max-content; margin-left: auto; padding: 0 14px; }.match-bans span { margin-right: 4px; color: var(--text-muted); font-size: 11px; letter-spacing: .65px; text-transform: uppercase; }.match-bans img { width: 25px; height: 25px; border: 1px solid var(--border-subtle); border-radius: 3px; object-fit: cover; filter: saturate(.72); }
.match-tab-surface { display: flex; flex-direction: column; gap: var(--ui-space-4); min-width: 0; padding: clamp(12px, 1.5vw, 18px); border: 1px solid var(--ui-border); border-top: 0; border-radius: 0 0 var(--ui-radius-lg) var(--ui-radius-lg); background: var(--ui-surface-panel); }
.match-tab-surface > .scoreboard-section, .match-tab-surface > .match-tab-panel { border: 0; border-radius: 0; background: transparent; box-shadow: none; }
.insight-shell { padding: 0; overflow: hidden; }.insight-tabs { border: 0; border-bottom: 1px solid var(--ui-divider); border-radius: 0; }
.rvi-empty { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; min-height: 100px; padding: 18px; }.rvi-empty strong { color: var(--text-primary); }.rvi-empty span { flex: 1 1 280px; color: var(--text-muted); font-size: 11px; }.rvi-empty button { padding: 7px 10px; }
.insight-performance { grid-template-columns: repeat(auto-fit, minmax(min(100%, 520px), 1fr)); }.match-rvi-evidence { grid-column: 1 / -1; }.scoreboard-section, .match-tab-panel { min-width: 0; }.scoreboard-section { padding: 0; }.scoreboard-heading { padding-inline: 2px; }.scoreboard-scroll { overflow-x: auto; padding-bottom: 4px; }.annotation-grid { grid-template-columns: 1fr; }
.eyebrow { color: var(--text-muted); font-size: 11px; text-transform: uppercase; letter-spacing: .8px; }
.compact-session { display: flex; justify-content: space-between; align-items: center; gap: var(--space-3); }.compact-session > div { display: flex; flex-direction: column; }.compact-session button { padding: var(--space-2) var(--space-3); }
.review-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-4); }
.grade-card, .baseline-card { min-width: 0; min-height: 0; }
.components, .baseline, .highlights, .scoreboard, .events, .turning-points { display: grid; gap: var(--space-2); }
.section-heading { display: flex; justify-content: space-between; align-items: end; gap: var(--space-3); margin-bottom: var(--space-3); }
.compact-heading { align-items: start; flex-wrap: wrap; margin-bottom: var(--space-3); }
.compact-heading > * { min-width: 0; }
.algorithm-label, .sample-badge { max-width: 100%; padding: 4px 8px; border: 1px solid var(--border-subtle); border-radius: 999px; color: var(--text-muted); background: var(--surface-1); font-size: 11px; text-align: right; text-transform: uppercase; letter-spacing: .6px; white-space: normal; }
.grade-story { display: grid; grid-template-columns: minmax(92px, 112px) minmax(0, 1fr); align-items: center; gap: clamp(10px, 1.5vw, var(--space-4)); }
.grade-score { display: grid; justify-items: center; gap: 2px; padding: 13px 10px; border: 1px solid color-mix(in srgb, var(--gold) 36%, var(--border-subtle)); border-radius: var(--radius-md); background: color-mix(in srgb, var(--gold) 5%, var(--surface-1)); }
.grade-score span { color: var(--text-muted); font-size: var(--ui-text-label); letter-spacing: .55px; text-transform: uppercase; }
.grade-score strong { color: var(--gold-bright); font: 34px/1 var(--font-display); }
.grade-score small { color: var(--text-muted); font-size: var(--ui-text-label); }
.component { display: grid; grid-template-columns: minmax(76px, .8fr) 1.3fr 36px; align-items: center; gap: 8px; }
.component-copy { display: flex; flex-direction: column; min-width: 0; }
.component-copy strong { color: var(--text-secondary); font-size: 12px; }
.component-copy span { color: var(--text-muted); font-size: 11px; }
.component .track { position: relative; height: 6px; }
.component .median { position: absolute; left: 50%; top: -2px; width: 1px; height: 10px; background: rgba(255,255,255,.28); }
.component-percent { color: var(--text-primary); font-size: 11px; text-align: right; }
.numeric { text-align: right; font-variant-numeric: tabular-nums; }
.highlights { grid-template-columns: repeat(auto-fit, minmax(min(100%, 170px), 1fr)); margin-top: var(--space-4); }
.highlight { position: relative; display: grid; grid-template-columns: 28px minmax(0,1fr); gap: 7px; min-height: 82px; padding: 9px; overflow: hidden; border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); background: linear-gradient(140deg, var(--surface-2), var(--surface-1)); }
.highlight::after { content: ""; position: absolute; right: -24px; bottom: -28px; width: 72px; height: 72px; border-radius: 50%; background: currentColor; opacity: .06; }
.highlight.strength, .highlight.improvement { color: var(--win); }.highlight.opportunity, .highlight.regression { color: var(--loss); }
.highlight-icon { display: grid; place-items: center; width: 28px; height: 28px; border-radius: 50%; background: color-mix(in srgb, currentColor 14%, transparent); }
.highlight-copy { display: flex; flex-direction: column; min-width: 0; }
.highlight-title { color: currentColor; font-size: 12px; text-transform: uppercase; letter-spacing: .7px; }
.highlight-copy strong { margin-top: 4px; color: var(--text-primary); font-size: 12px; line-height: 1.3; }
.highlight-copy small { margin-top: 4px; color: var(--text-muted); font-size: 11px; line-height: 1.35; }
.highlight-value { position: absolute; right: 8px; top: 7px; color: currentColor; font: 14px var(--font-heading); opacity: .92; }
.baseline-summary { display: grid; grid-template-columns: repeat(3, 1fr); margin-bottom: var(--space-3); overflow: hidden; border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); }
.baseline-summary span { display: flex; justify-content: center; align-items: baseline; gap: 4px; padding: 7px; border-left: 1px solid var(--border-subtle); color: var(--text-muted); font-size: 12px; text-transform: uppercase; letter-spacing: .45px; }
.baseline-summary span:first-child { border-left: 0; }.baseline-summary strong { font-size: 13px; }
.baseline { grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); gap: 7px 12px; }
.baseline-row { display: grid; gap: 5px; padding-bottom: 7px; border-bottom: 1px solid var(--border-subtle); }
.baseline-row header, .baseline-row footer { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.baseline-row header > strong { color: var(--text-secondary); font-size: 12px; }.baseline-row header > span { font-size: 11px; font-weight: 700; }
.baseline-axis { position: relative; height: 5px; border-radius: 4px; background: var(--surface-3); }
.baseline-axis .zero { position: absolute; z-index: 1; left: 50%; top: -2px; width: 1px; height: 9px; background: var(--text-muted); opacity: .7; }
.baseline-axis > span { position: absolute; top: 0; height: 100%; border-radius: 4px; background: currentColor; }
.baseline-row footer { flex-wrap: wrap; }.baseline-row footer span { display: flex; align-items: baseline; gap: 4px; min-width: 0; }.baseline-row footer small { color: var(--text-muted); font-size: 12px; }.baseline-row footer strong { color: var(--text-primary); font-size: 11px; }
.baseline-scope { margin: var(--space-3) 0 0; font-size: 11px; text-align: right; }
.positive { color: var(--win); }.negative, .error { color: var(--loss); }
.owner-augment-context { display: grid; gap: 9px; padding-top: var(--space-3); }.owner-augment-context > header { display: flex; align-items: end; justify-content: space-between; gap: var(--space-3); }.owner-augment-context h3 { margin: 2px 0 0; color: var(--text-primary); font: 14px var(--font-heading); }.owner-augment-context > header > span { font-size: 12px; }.augment-grid { display: grid; grid-template-columns: repeat(4, minmax(210px, 1fr)); gap: 8px; }.policy-note { margin: 0; color: var(--text-muted); font-size: 11px; }
textarea { width: 100%; box-sizing: border-box; min-height: 110px; resize: vertical; background: var(--surface-0); color: var(--text-primary); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); padding: var(--space-3); font: 12px var(--font-body); }
.tag-list, .inline, .session-games { display: flex; gap: var(--space-2); flex-wrap: wrap; margin-top: var(--space-2); }
.tag { border: 1px solid var(--border-subtle); background: var(--surface-2); color: var(--text-secondary); border-radius: 99px; padding: 4px 9px; }
.tag[aria-pressed="true"] { color: var(--gold-bright); border-color: var(--gold); }
.tag.deleting { color: var(--ui-negative); border-color: currentColor; }
.inline input { flex: 1; min-width: 120px; }
.timeline-chronology { min-width: 0; }
.timeline-playback-fallback { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); margin-bottom: var(--space-3); padding: 9px 10px; border: 1px solid color-mix(in srgb, #69d8c5 24%, var(--border-subtle)); border-radius: var(--radius-sm); background: color-mix(in srgb, #69d8c5 5%, var(--surface-1)); }
.timeline-playback-fallback p { margin: 2px 0 0; color: var(--text-muted); font-size: 12px; }
.timeline-visuals { display: grid; grid-template-columns: minmax(0, 1fr) minmax(310px, 380px); align-items: start; gap: clamp(18px, 2.5vw, 34px); }
.timeline-visuals.playback-only { grid-template-columns: minmax(0, 520px); justify-content: end; }
.timeline-map-column { min-width: 0; }.timeline-map-tabs { margin-bottom: 8px; }.timeline-map-pane { min-width: 0; }
.timeline-card-heading { display: flex; align-items: end; justify-content: space-between; gap: 10px; min-height: 34px; margin-bottom: 8px; }.timeline-card-heading h3 { margin: 1px 0 0; color: var(--gold-bright); font: 16px var(--font-heading); }.timeline-card-heading > span { font-size: 11px; }
.gold-chart-wrap { position: relative; height: 318px; overflow: hidden; touch-action: none; user-select: none; cursor: crosshair; border: 1px solid var(--border-subtle); border-radius: var(--radius-md); background: linear-gradient(180deg, color-mix(in srgb, var(--surface-2) 82%, #0b2742) 0%, var(--surface-0) 50%, color-mix(in srgb, var(--surface-2) 84%, #35131c) 100%); }
.gold-chart-wrap:focus-visible { outline: 1px solid var(--gold); outline-offset: 2px; }
.gold-chart { display: block; width: 100%; height: 100%; }.gold-chart line { stroke: var(--border-strong); stroke-width: .35; stroke-dasharray: 2 2; }.gold-chart polyline { fill: none; stroke-width: 2.2; vector-effect: non-scaling-stroke; }.gold-chart .blue-series { stroke: #35b9dd; filter: drop-shadow(0 0 4px rgba(53, 185, 221, .45)); }.gold-chart .red-series { stroke: #e45868; filter: drop-shadow(0 0 4px rgba(228, 88, 104, .38)); }.advantage-fill.blue { fill: rgba(31, 126, 165, .28); }.advantage-fill.red { fill: rgba(172, 34, 59, .34); }
.timeline-event-tracks { border: 1px solid var(--border-subtle); border-top: 0; background: var(--surface-0); }
.timeline-event-track { position: relative; height: 43px; overflow: visible; border-bottom: 1px solid var(--border-subtle); background: linear-gradient(90deg, color-mix(in srgb, var(--surface-2) 90%, transparent), transparent 26%); }
.timeline-event-track:last-child { border-bottom: 0; }.timeline-event-track::after { content: ""; position: absolute; top: 50%; right: 0; left: 0; height: 1px; background: color-mix(in srgb, var(--border-strong) 55%, transparent); }
.timeline-event-track > strong { position: absolute; z-index: 1; top: 4px; left: 7px; color: var(--text-muted); font-size: var(--ui-text-micro); letter-spacing: .6px; text-transform: uppercase; pointer-events: none; }
.event-track-marker { position: absolute; z-index: 2; display: grid; place-items: center; box-sizing: border-box; width: 22px; height: 22px; padding: 0; transform: translate(-50%, -50%); border: 2px solid var(--surface-0); border-radius: 50%; background: var(--surface-3); color: var(--gold-bright); box-shadow: 0 2px 7px rgba(0, 0, 0, .55); cursor: pointer; transition: transform .12s ease, z-index .12s ease, filter .12s ease; }
.event-track-marker:hover, .event-track-marker:focus-visible { z-index: 8; transform: translate(-50%, -50%) scale(1.38); outline: 1px solid var(--gold); filter: brightness(1.12); }
.event-track-marker img { display: block; width: 100%; height: 100%; border-radius: inherit; object-fit: cover; }.event-track-marker > span { font: var(--ui-text-micro) var(--font-heading); line-height: 1; }
.event-track-marker.kill::after { content: "×"; position: absolute; right: -5px; bottom: -5px; display: grid; place-items: center; width: 14px; height: 14px; border: 1px solid var(--surface-0); border-radius: 50%; background: var(--loss); color: white; font: var(--ui-text-micro)/1 var(--font-heading); }
.event-track-marker.blue-team { border-color: #35b9dd; }.event-track-marker.red-team { border-color: #e45868; }.event-track-marker.owner-event { box-shadow: 0 0 0 1px var(--gold), 0 2px 8px rgba(0, 0, 0, .65); }
.event-track-marker.item { border-radius: var(--radius-sm); border-color: var(--win); }.event-track-marker.objective { border-color: var(--gold); }.event-track-marker.level { border-color: #8d7edb; background: #211d3c; }.event-track-marker.game { border-color: var(--loss); }
.timeline-event-track.jungle { background: linear-gradient(90deg, color-mix(in srgb, #69d8c5 9%, var(--surface-2)), transparent 32%); }
.event-track-marker.jungle-clear { border-color: #69d8c5; background: #0b2a2a; color: #bdf8e9; }
.event-track-marker.jungle-clear.local { border-color: var(--gold-bright); box-shadow: 0 0 0 1px #69d8c5, 0 2px 8px rgba(0, 0, 0, .65); }
.event-track-marker.jungle-clear.other { filter: saturate(.72); }
.event-track-marker.jungle-clear.uncertain { border-style: dashed; border-color: var(--ui-warning); color: var(--ui-warning); }
.gold-axis-label { position: absolute; left: 7px; z-index: 1; transform: translateY(-50%); color: var(--text-muted); font-size: var(--ui-text-micro); font-variant-numeric: tabular-nums; pointer-events: none; }.time-axis { position: absolute; bottom: 5px; z-index: 1; color: var(--text-muted); font-size: var(--ui-text-micro); pointer-events: none; }.time-axis.start { left: 7px; }.time-axis.end { right: 7px; }.gold-legend { display: flex; align-items: center; gap: var(--space-3); min-height: 34px; padding: 6px 9px; border: 1px solid var(--border-subtle); border-top: 0; border-radius: 0 0 var(--radius-md) var(--radius-md); background: var(--surface-2); color: var(--text-secondary); font-size: 12px; }.gold-legend > span { display: inline-flex; align-items: center; gap: 5px; }.gold-legend i { width: 14px; height: 3px; border-radius: 2px; }.gold-legend .blue i { background: #35b9dd; }.gold-legend .red i { background: #e45868; }.gold-legend strong { color: var(--text-primary); }.gold-legend .difference { margin-left: auto; }.gold-legend .difference.blue { color: #60cbea; }.gold-legend .difference.red { color: #ef7b88; }
.chart-crosshair { position: absolute; z-index: 3; top: 0; bottom: 0; width: 1px; background: rgba(255,255,255,.48); pointer-events: none; }
.cursor-dot { position: absolute; z-index: 4; width: 9px; height: 9px; transform: translate(-50%,-50%); border: 2px solid var(--surface-0); border-radius: 50%; pointer-events: none; }.cursor-dot.blue { background: #35b9dd; }.cursor-dot.red { background: #e45868; }
.chart-tooltip { position: absolute; z-index: 8; top: 10px; display: flex; flex-direction: column; gap: 2px; min-width: 154px; padding: 8px 9px; transform: translateX(8px); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); background: rgba(5,12,24,.95); box-shadow: 0 8px 24px rgba(0,0,0,.45); color: var(--text-secondary); font-size: 11px; pointer-events: none; }.chart-tooltip.flip { transform: translateX(calc(-100% - 8px)); }.chart-tooltip strong { color: var(--gold-bright); }.chart-tooltip .blue { color: #60cbea; }.chart-tooltip .red { color: #ef7b88; }.chart-tooltip small { color: var(--text-muted); }
.timeline-filters { display: flex; gap: var(--space-2); margin-top: var(--space-2); flex-wrap: wrap; }.timeline-filters button { padding: 4px 8px; font-size: 11px; }
.timeline-filters button:disabled { opacity: .42; cursor: not-allowed; }.timeline-source-note { margin: var(--space-2) 0 0; color: var(--text-muted); font-size: 11px; }
.events { max-height: 430px; overflow: auto; margin-top: var(--space-3); padding-left: 18px; font-size: 12px; color: var(--text-secondary); border-left: 1px solid var(--border-strong); }.event-row { position: relative; display: grid; grid-template-columns: 42px 30px minmax(0, 1fr); align-items: center; gap: 8px; min-height: 46px; padding: 5px 8px; border-bottom: 1px solid var(--border-subtle); background: color-mix(in srgb, var(--surface-1) 92%, transparent); }.event-row::before { content: ""; position: absolute; left: -22px; width: 7px; height: 7px; border: 2px solid var(--gold); border-radius: 50%; background: var(--surface-0); }.event-row time { color: var(--gold); font-variant-numeric: tabular-nums; }.event-row img { width: 28px; height: 28px; border-radius: 50%; object-fit: cover; }.event-row .victim { filter: grayscale(.35); }.event-row > div { min-width: 0; display: flex; flex-direction: column; }.event-row > div span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }.event-glyph { display: grid; place-items: center; width: 26px; height: 26px; border: 1px solid var(--border-strong); border-radius: 50%; color: var(--gold); }.turning-points { margin-top: var(--space-3); font-size: 12px; }
.event-row.kill .kill-event { grid-column: 2 / -1; display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 11px; }
.kill-matchup { display: flex; align-items: center; gap: 5px; }.event-row .kill-matchup > img:not(.kill-feed-icon) { width: 32px; height: 32px; border: 1px solid var(--border-strong); }.event-row .kill-matchup .victim { border-color: color-mix(in srgb, var(--loss) 60%, var(--border-strong)); }
.event-row img.kill-feed-icon { width: 15px; height: 15px; border-radius: 0; object-fit: contain; filter: drop-shadow(0 0 3px rgba(200,170,110,.55)); }
.kill-copy { min-width: 0; }.kill-copy > strong { color: var(--text-primary); font-size: 11px; }.kill-copy > strong span { margin-inline: 4px; color: var(--gold); font-size: 11px; font-weight: 500; text-transform: uppercase; }.kill-copy > span { margin-top: 2px; color: var(--text-muted); font-size: 11px; }
.purchase-path { display: flex; align-items: end; gap: 6px; flex-wrap: wrap; margin-top: var(--space-3); font-size: 12px; }.purchase-path strong { flex-basis: 100%; }.purchase-path figure { margin: 0; text-align: center; }.purchase-path img { display: block; width: 34px; height: 34px; border: 1px solid var(--border-strong); border-radius: 4px; }.purchase-path figcaption { margin-top: 2px; color: var(--text-muted); }
.session-list { display: grid; gap: var(--space-3); }.session-head > div { display: flex; flex-direction: column; }.match-control { display: flex; align-items: center; position: relative; }.match-chip { display: flex; align-items: center; gap: 4px; background: var(--surface-2); border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); padding: 3px; cursor: pointer; }.match-chip img { width: 30px; height: 30px; border-radius: var(--radius-sm); }.boundary summary { cursor: pointer; padding: 0 4px; }.boundary[open] { position: relative; }.boundary[open] > button { display: block; width: 110px; background: var(--surface-3); color: var(--text-primary); border: 1px solid var(--border-subtle); padding: 4px; font-size: 12px; cursor: pointer; }
.bookmark-row { width: 100%; display: grid; grid-template-columns: 34px 1fr 36px; align-items: center; gap: var(--space-2); padding: var(--space-2); background: var(--surface-2); color: var(--text-primary); border: 1px solid var(--border-subtle); text-align: left; }.bookmark-row img { width: 32px; height: 32px; border-radius: 50%; }
@media (max-width: 1120px) { .augment-grid { grid-template-columns: repeat(2, minmax(220px, 1fr)); }.timeline-visuals { grid-template-columns: 1fr; }.gold-chart-wrap { height: 280px; }.match-bans { display: none; } }
@media (max-width: 980px) { .rvi-review { grid-template-columns: 1fr; }.rvi-copy { padding: 16px 4px 0; }.rvi-copy p { max-width: 62ch; } }
@media (max-width: 800px) { .review-grid { grid-template-columns: 1fr; }.page-head { align-items: flex-start; flex-wrap: wrap; }.section-heading, .owner-augment-context > header { align-items: flex-start; flex-direction: column; }.event-row { grid-template-columns: 36px 26px minmax(0, 1fr); }.event-row.kill .kill-event { grid-column: 2 / -1; }.match-tabs > button { padding-inline: 14px; }.rvi-review { padding-inline: 14px; }.augment-grid { grid-template-columns: 1fr; } }
@media (max-width: 560px) { :deep(.review-area-tabs) { width: 100%; }.review-area-tabs :deep(button) { flex: 1 0 auto; min-width: max-content; padding-inline: 8px; font-size: var(--ui-text-label); letter-spacing: .5px; }.insight-tabs button { flex: 1 1 50%; min-width: 0; padding-inline: 10px; font-size: 12px; }.match-tab-surface { padding: 10px; }.grade-story { grid-template-columns: 1fr; }.grade-score { justify-self: start; min-width: 104px; }.baseline-summary span { flex-direction: column; align-items: center; gap: 1px; font-size: var(--ui-text-label); }.match-tabs > button { flex: 1 0 auto; padding-inline: 12px; }.gold-legend { align-items: flex-start; flex-wrap: wrap; }.gold-legend .difference { flex-basis: 100%; margin-left: 0; } }
@container recall-content (max-width: 1120px) { .augment-grid { grid-template-columns: repeat(2, minmax(220px, 1fr)); }.timeline-visuals { grid-template-columns: 1fr; }.gold-chart-wrap { height: 280px; }.match-bans { display: none; } }
@container recall-content (max-width: 980px) { .rvi-review { grid-template-columns: 1fr; }.rvi-copy { padding: 16px 4px 0; }.rvi-copy p { max-width: 62ch; } }
@container recall-content (max-width: 900px) { .review-grid { grid-template-columns: 1fr; }.section-heading, .owner-augment-context > header { align-items: flex-start; flex-direction: column; }.event-row { grid-template-columns: 36px 26px minmax(0, 1fr); }.event-row.kill .kill-event { grid-column: 2 / -1; }.rvi-review { padding-inline: 14px; }.augment-grid { grid-template-columns: 1fr; } }
@container recall-content (max-width: 560px) { .match-tab-surface { padding: 10px; }.grade-story { grid-template-columns: 1fr; }.grade-score { justify-self: start; min-width: 104px; }.baseline-summary span { flex-direction: column; align-items: center; gap: 1px; font-size: var(--ui-text-label); }.gold-legend { align-items: flex-start; flex-wrap: wrap; }.gold-legend .difference { flex-basis: 100%; margin-left: 0; } }
@media (prefers-reduced-motion: reduce) { * { scroll-behavior: auto !important; transition: none !important; } }
</style>
