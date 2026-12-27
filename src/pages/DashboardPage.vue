<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from "vue"
import ChallengeDetailModal from "../components/ChallengeDetailModal.vue"
import FormStrip from "../components/FormStrip.vue"
import GradeBadge from "../components/GradeBadge.vue"
import MomentumGauge from "../components/MomentumGauge.vue"
import Button from "../components/ui/Button.vue"
import EmptyState from "../components/ui/EmptyState.vue"
import MiniBar from "../components/ui/MiniBar.vue"
import Panel from "../components/ui/Panel.vue"
import TelemetryBoard from "../components/ui/TelemetryBoard.vue"
import DashboardChampionForm from "../features/dashboard/DashboardChampionForm.vue"
import DashboardRecentGames from "../features/dashboard/DashboardRecentGames.vue"
import { api } from "../helpers/api"
import { useApiEvents } from "../helpers/use-api-events"
import { useCoalescedTask } from "../helpers/use-coalesced-task"
import { displayTimezone, formatDisplayTime } from "../helpers/display-time"
import { calendarDayBounds } from "../helpers/time-contract-core"
import {
  challengeRemaining,
  challengeTierProgress,
  selectIncompleteChallenges,
} from "../helpers/challenges"
import { openChampion, openMatch } from "../helpers/navigation"
import { performanceMomentum } from "../helpers/momentum"
import { isRecognizedRankedQueue } from "../helpers/ranked-queues"
import {
  formatDecimal,
  formatDuration,
  formatPercent,
  formatStreak,
} from "../helpers/format"
import { recallGradeFromRecallScore } from "../shared/recall-grade"
import type { Champion } from "../types/lol"
import type {
  CategoryProgress,
  ChallengeRow,
  ChampionRanking,
  MatchRow,
  PerformanceProfile,
  ProfileSummary,
  RankedHistory,
  StatsFilter,
  StatsSummary,
} from "../types/stats"

// The dashboard shell and text telemetry render before the chart engine is
// needed. These components are already guarded by data-dependent v-if blocks,
// so their shared ECharts runtime can load only when there is a chart to show.
const RankedHistoryPanel = defineAsyncComponent(
  () => import("../components/RankedHistoryPanel.vue"),
)
const PerformanceRadar = defineAsyncComponent(
  () => import("../components/skill/PerformanceRadar.vue"),
)

defineProps<{
  champions: Champion[] | null
  connected: boolean
}>()
const events = useApiEvents()

const profile = ref<ProfileSummary | null>(null)
const scoreChange = ref<{ since: number; points: number }>()
const summary = ref<StatsSummary | null>(null)
const session = ref<StatsSummary | null>(null)
const form = ref<MatchRow[]>([])
const challenges = ref<ChallengeRow[]>([])
const recent = ref<MatchRow[]>([])
const momentumMatches = ref<MatchRow[]>([])
const ranked = ref<RankedHistory[]>([])
const ranking = ref<ChampionRanking | null>(null)
const rviProfile = ref<PerformanceProfile | undefined>(undefined)
type DashboardRviScope = "rankedSolo" | "allRift"
const DASHBOARD_RVI_SCOPES: ReadonlyArray<{
  id: DashboardRviScope
  label: string
  filter: Partial<StatsFilter>
}> = [
  { id: "rankedSolo", label: "Ranked Solo/Duo", filter: { mode: "sr_ranked_solo" } },
  { id: "allRift", label: "All Summoner's Rift", filter: { modeFamily: "sr" } },
]
const rviScope = ref<DashboardRviScope>("rankedSolo")
const rviLoading = ref(false)
const rviFailed = ref(false)
let rviRequestGeneration = 0
const selectedChallenge = ref<ChallengeRow | null>(null)
const momentumClock = ref(Date.now())
const dayStart = ref(0)
const statsLoading = ref(true)
const statsFailed = ref(false)
let disposed = false
let momentumExpiryTimer: ReturnType<typeof setTimeout> | undefined
let midnightTimer: ReturnType<typeof setTimeout> | undefined

function scheduleMidnightRefresh() {
  if (midnightTimer !== undefined) clearTimeout(midnightTimer)
  const { startMs, endMs } = calendarDayBounds(Date.now(), displayTimezone.value)
  if (dayStart.value !== startMs) {
    const initialized = dayStart.value !== 0
    dayStart.value = startMs
    session.value = null
    if (initialized) queueRefresh("stats")
  }
  midnightTimer = setTimeout(scheduleMidnightRefresh, endMs - Date.now() + 50)
}

function scheduleMomentumExpiry(matches: MatchRow[]) {
  if (momentumExpiryTimer !== undefined) clearTimeout(momentumExpiryTimer)
  momentumExpiryTimer = undefined
  momentumClock.value = Date.now()
  const expiresAt = performanceMomentum(matches, momentumClock.value).sessionExpiresAt
  if (expiresAt === undefined || expiresAt <= momentumClock.value) return
  momentumExpiryTimer = setTimeout(() => {
    momentumExpiryTimer = undefined
    momentumClock.value = Date.now()
  }, expiresAt - momentumClock.value + 50)
}

onBeforeUnmount(() => {
  disposed = true
  rviRequestGeneration += 1
  if (momentumExpiryTimer !== undefined) clearTimeout(momentumExpiryTimer)
  if (midnightTimer !== undefined) clearTimeout(midnightTimer)
})

async function loadStats() {
  statsLoading.value = true
  const since = dayStart.value
  const results = await Promise.allSettled([
    api.getSummary({}),
    api.getSummary({ sinceMs: since }),
    api.getMatches({}, 20),
    api.getMatches({}, 6),
    api.getMatches({}, 10),
    api.getRankedChampions({}),
  ])
  if (disposed) return
  statsLoading.value = false
  statsFailed.value = results.some((result) => result.status === "rejected")
  const [nextSummary, nextSession, nextForm, nextRecent, nextMomentumMatches, nextRanking] = results
  if (nextSummary.status === "fulfilled") summary.value = nextSummary.value
  if (nextSession.status === "fulfilled" && since === dayStart.value) session.value = nextSession.value
  if (nextForm.status === "fulfilled") form.value = nextForm.value
  if (nextRecent.status === "fulfilled") recent.value = nextRecent.value
  if (nextMomentumMatches.status === "fulfilled") {
    momentumMatches.value = nextMomentumMatches.value
    scheduleMomentumExpiry(nextMomentumMatches.value)
  }
  if (nextRanking.status === "fulfilled") ranking.value = nextRanking.value
  await loadRvi()
}

async function loadProfile() {
  profile.value = await api.getProfile()
  scoreChange.value = undefined
  if (!profile.value.challenges) return
  // Snapshots are written on change. Label the actual first observation,
  // since a new installation may only have a few days of history.
  const history = await api.getProfileTrend(Date.now() - 30 * 86_400_000).catch(() => [])
  const first = history[0]
  const last = history.at(-1)
  if (first && last && first.recordedAt < last.recordedAt &&
      last.totalScore === profile.value.challenges.totalScore) {
    const points = last.totalScore - first.totalScore
    if (points && Number.isFinite(points)) scoreChange.value = { since: first.recordedAt, points }
  }
}

async function loadChallenges() {
  challenges.value = await api.listChallenges({})
}

async function loadRanked() {
  const history = await api.getRankedHistory()
  ranked.value = history.filter((entry) => isRecognizedRankedQueue(entry.queue) && entry.points.length)
}

async function loadRvi() {
  const request = ++rviRequestGeneration
  const selected = DASHBOARD_RVI_SCOPES.find((scope) => scope.id === rviScope.value)!
  rviLoading.value = true
  rviFailed.value = false
  rviProfile.value = undefined
  try {
    const nextProfile = await api.getRviProfile(selected.filter, "sr")
    if (request !== rviRequestGeneration) return
    rviProfile.value = nextProfile
  } catch {
    if (request !== rviRequestGeneration) return
    rviFailed.value = true
  } finally {
    if (request === rviRequestGeneration) rviLoading.value = false
  }
}

function changeRviScope() {
  void loadRvi()
}

type RefreshScope = "all" | "stats" | "profile" | "challenges" | "ranked"
const pendingRefreshes = new Set<RefreshScope>()
const refresh = useCoalescedTask(async () => {
  const scopes = new Set(pendingRefreshes)
  pendingRefreshes.clear()
  const all = scopes.has("all")
  const tasks: Promise<void>[] = []
  if (all || scopes.has("stats")) tasks.push(loadStats())
  if (all || scopes.has("profile")) tasks.push(loadProfile())
  if (all || scopes.has("challenges")) tasks.push(loadChallenges())
  if (all || scopes.has("ranked")) tasks.push(loadRanked())
  // A missing profile should not allow a trailing stats refresh to overtake this one.
  await Promise.allSettled(tasks)
})

function queueRefresh(scope: RefreshScope) {
  pendingRefreshes.add(scope)
  void refresh()
}

onMounted(() => {
  scheduleMidnightRefresh()
  watch(displayTimezone, scheduleMidnightRefresh)
  queueRefresh("all")
  events.on("stats:updated", () => queueRefresh("stats"))
  events.on("challenges:updated", () => queueRefresh("challenges"))
  events.on("profile:updated", () => queueRefresh("profile"))
  events.on("ranked:updated", () => queueRefresh("ranked"))
})

const hasGames = computed(() => (summary.value?.games ?? 0) > 0)
const selectedRviScope = computed(() =>
  DASHBOARD_RVI_SCOPES.find((scope) => scope.id === rviScope.value)!)
const averageGrade = computed(() => recallGradeFromRecallScore(summary.value?.averageRecallScore))
const momentum = computed(() => performanceMomentum(
  momentumMatches.value,
  momentumClock.value,
))
const recentFormWins = computed(() => form.value.filter((game) => game.win === 1).length)
const recentFormRate = computed(() => form.value.length
  ? recentFormWins.value / form.value.length
  : 0)

const playedToday = computed(() => session.value?.games ?? 0)

/** League points won or lost since midnight, across the ranked queues. */
const lpToday = computed(() => {
  const since = dayStart.value
  let change = 0
  let measured = false

  for (const queue of ranked.value) {
    // Unchanged standings are not stored. Include the last known reading before midnight.
    const firstToday = queue.points.findIndex((point) => point.recordedAt >= since)
    if (firstToday < 0) continue
    const baseline = queue.points[Math.max(0, firstToday - 1)]
    const latest = queue.points.at(-1)!
    if (baseline === latest) continue
    measured = true
    change += latest.points - baseline.points
  }

  return measured ? change : null
})

type TelemetryReading = {
  label: string
  value: string
  hint?: string
  tone?: "win" | "loss"
}

const sessionTelemetry = computed<TelemetryReading[]>(() => [
  {
    label: "Today",
    value: playedToday.value ? `${session.value!.wins}W ${session.value!.losses}L` : "–",
    hint: playedToday.value ? `${playedToday.value} games · ${sessionTime.value}` : "No games yet",
    tone: playedToday.value
      ? session.value!.winRate >= 0.5 ? "win" : "loss"
      : undefined,
  },
  {
    label: "LP today",
    value: lpToday.value === null ? "–" : `${lpToday.value > 0 ? "+" : ""}${lpToday.value}`,
    tone: !lpToday.value ? undefined : lpToday.value > 0 ? "win" : "loss",
  },
  {
    label: "Streak",
    value: formatStreak(summary.value!.currentStreak),
    hint: `Best ${summary.value!.longestWinStreak}`,
    tone: summary.value!.currentStreak >= 0 ? "win" : "loss",
  },
])

const archiveTelemetry = computed<TelemetryReading[]>(() => [
  {
    label: "Games",
    value: summary.value!.games.toString(),
    hint: `${summary.value!.wins}W · ${summary.value!.losses}L`,
  },
  {
    label: "Win rate",
    value: formatPercent(summary.value!.winRate),
    tone: summary.value!.winRate >= 0.5 ? "win" : "loss",
  },
  { label: "KDA", value: formatDecimal(summary.value!.kda, 2) },
  {
    label: "Average Recall Score",
    value: summary.value!.averageRecallScore?.toFixed(1) ?? "–",
    hint: `${averageGrade.value ?? "No grade"} · ${summary.value!.gradedGames} graded`,
  },
])

const sessionTime = computed(() => {
  const seconds = (session.value?.avgDurationSecs ?? 0) * playedToday.value
  return seconds > 0 ? formatDuration(seconds) : "–"
})

const categories = computed<CategoryProgress[]>(() => {
  const raw = profile.value?.challenges?.categoryJson
  if (!raw) return []
  try {
    const rows = JSON.parse(raw)
    return Array.isArray(rows)
      ? rows.filter((entry) => typeof entry?.category === "string" &&
          Number.isFinite(entry.current) && Number.isFinite(entry.max))
      : []
  } catch {
    return []
  }
})

/**
 * Challenges closest to their next tier.
 *
 * Retired challenges are excluded because no amount of play advances them.
 */
const nearlyThere = computed(() =>
  selectIncompleteChallenges(challenges.value)
    .filter(
      (challenge) =>
        challenge.category !== "LEGACY" &&
        challenge.isRetired === 0,
    )
    .flatMap((challenge) => {
      const remaining = challengeRemaining(challenge)
      return remaining === null ? [] : [{
        ...challenge,
        remaining,
        progress: challengeTierProgress(challenge),
      }]
    })
    .sort((a, b) => b.progress - a.progress)
    .slice(0, 6),
)

</script>

<template>
  <div class="page">
    <header class="page-head dashboard-hero">
      <div class="hero-copy">
        <span class="hero-kicker">Recall performance archive</span>
        <h1>Performance dashboard</h1>
        <p class="muted subtitle">
          Your current form, long-term profile, and next objectives in one command deck.
        </p>
      </div>

      <div v-if="profile?.challenges" class="overall">
        <span class="overall-kicker">Challenge standing</span>
        <div class="overall-readout">
          <div class="overall-level">{{ profile.challenges.overallLevel }}</div>
          <div class="muted overall-meta">
            {{ profile.challenges.totalScore.toLocaleString() }} points
            <span v-if="profile.challenges.percentile !== null">
              · top {{ formatDecimal(profile.challenges.percentile) }}%
            </span>
          </div>
        </div>
        <span v-if="scoreChange" class="muted overall-change">
          {{ scoreChange.points > 0 ? "+" : "" }}{{ scoreChange.points.toLocaleString() }} points since
          {{ formatDisplayTime(scoreChange.since, { month: "short", day: "numeric" }) }}
        </span>
      </div>
    </header>

    <EmptyState v-if="statsLoading && !summary" compact role="status" title="Loading performance…" />
    <EmptyState
      v-else-if="!connected && !hasGames"
      class="notice"
      title="League client not detected"
      description="Start the client to record games and challenge progress. Anything already recorded stays saved."
    />
    <EmptyState v-else-if="statsFailed" compact tone="warning" role="alert"
      title="Some performance data could not be refreshed">
      <template #actions>
        <Button size="compact" :disabled="statsLoading" @click="queueRefresh('stats')">Retry</Button>
      </template>
    </EmptyState>
    <EmptyState v-else-if="!hasGames" compact
      title="No games recorded yet"
      description="Play a match or import your match history in Settings to see your performance." />

    <template v-if="hasGames">
      <section class="status-deck" aria-labelledby="status-deck-title">
        <header class="deck-heading">
          <div>
            <span class="deck-kicker">Current readings</span>
            <h2 id="status-deck-title">Performance telemetry</h2>
          </div>
          <span class="muted">Live session and all recorded games</span>
        </header>
        <TelemetryBoard
          label="Current and recorded performance readings"
          :banks="[
            { label: 'Session', readings: sessionTelemetry },
            { label: 'Archive', readings: archiveTelemetry },
          ]"
        />
      </section>

      <section v-if="form.length" class="form-momentum-grid">
        <Panel aria-label="Momentum" class="momentum-panel">
          <MomentumGauge
            :score="momentum.score"
            :label="momentum.label"
            :streak="momentum.streak"
            :overdrive-tier="momentum.overdriveTier"
          />
        </Panel>

        <Panel title="Recent form" :meta="`${form.length} games`" class="dashboard-panel form-panel">
          <div class="form-summary">
            <div>
              <strong>{{ recentFormWins }}W · {{ form.length - recentFormWins }}L</strong>
              <span class="muted">Oldest to newest · hover for detail</span>
            </div>
            <strong class="form-rate">{{ formatPercent(recentFormRate) }}</strong>
          </div>
          <FormStrip :matches="form" :champions="champions" />
        </Panel>
      </section>

      <section class="dashboard-grid" aria-label="Performance analysis">
        <RankedHistoryPanel
          v-if="ranked.length"
          :histories="ranked"
          class="dashboard-panel rank-panel"
        />

        <Panel
          title="Recall Vector Index"
          :meta="rviProfile ? `${rviProfile.score} · ${selectedRviScope.label}` : selectedRviScope.label"
          class="dashboard-panel rvi-panel"
        >
          <template #actions>
            <label class="rvi-scope-control">
              <select
                v-model="rviScope"
                class="league-select"
                aria-label="RVI scope"
                @change="changeRviScope"
              >
                <option v-for="scope in DASHBOARD_RVI_SCOPES" :key="scope.id" :value="scope.id">
                  {{ scope.label }}
                </option>
              </select>
            </label>
          </template>
          <EmptyState
            v-if="rviLoading"
            compact
            title="Loading RVI profile"
            :description="`Reading ${selectedRviScope.label} evidence.`"
          />
          <PerformanceRadar
            v-else-if="rviProfile"
            :dimensions="rviProfile.dimensions"
            height="270px"
          />
          <EmptyState
            v-else
            compact
            :tone="rviFailed ? 'warning' : 'neutral'"
            :title="rviFailed ? 'RVI profile unavailable' : 'RVI is still building'"
            :description="rviFailed
              ? `Recall could not read ${selectedRviScope.label} evidence right now.`
              : `${selectedRviScope.label} does not yet have enough measured Grade and RVI evidence for a profile.`"
          >
            <template v-if="rviFailed" #actions>
              <Button size="compact" @click="loadRvi">Retry</Button>
            </template>
          </EmptyState>
        </Panel>

        <Panel v-if="recent.length" title="Recent games" class="dashboard-panel recent-panel">
          <DashboardRecentGames
            :games="recent"
            :champions="champions"
            @open-match="openMatch"
          />
        </Panel>

        <Panel
            v-if="ranking?.best.length"
            title="Champions in form"
            meta="Performance adjusted for sample size"
            class="dashboard-panel champions-panel"
          >
          <DashboardChampionForm
            :rows="ranking.best"
            :champions="champions"
            @open-champion="openChampion"
          />
        </Panel>

      </section>
    </template>

    <section v-if="categories.length || nearlyThere.length" class="challenge-deck" aria-labelledby="challenge-deck-title">
      <header class="deck-heading">
        <div>
          <span class="deck-kicker">Progression archive</span>
          <h2 id="challenge-deck-title">Challenge objectives</h2>
        </div>
        <span class="muted">Open an objective to see exactly what it requires.</span>
      </header>
      <div class="challenge-grid">
        <Panel v-if="categories.length" title="Challenge categories" class="dashboard-panel categories-panel">
          <div class="categories">
            <div v-for="entry in categories" :key="entry.category" class="category">
              <div class="category-head">
                <span class="category-name">{{ entry.category }}</span>
                <span class="muted numeric small">
                  {{ entry.current.toLocaleString() }} /
                  {{ entry.max.toLocaleString() }}
                </span>
              </div>
              <MiniBar :value="entry.current / Math.max(1, entry.max)" />
              <div class="muted category-foot">
                {{ entry.level }}
                <span v-if="Number.isFinite(entry.positionPercentile)"> · top {{ formatDecimal(entry.positionPercentile) }}%</span>
              </div>
            </div>
          </div>
        </Panel>

        <Panel v-if="nearlyThere.length" title="Next challenge milestones" class="dashboard-panel near-panel">
          <div class="near-list">
            <button
              v-for="entry in nearlyThere"
              :key="entry.challengeId"
              class="near"
              :title="`View objective for ${entry.name}`"
              :aria-label="`${entry.name}: ${entry.description}. ${formatDecimal(entry.remaining, 0)} remaining${entry.nextLevel ? ` for ${entry.nextLevel}` : ''}.`"
              @click="selectedChallenge = entry"
            >
              <GradeBadge :grade="entry.currentLevel.slice(0, 1)" />
              <div class="near-body">
                <div class="near-name">{{ entry.name }}</div>
                <p class="near-objective">{{ entry.description }}</p>
                <MiniBar :value="entry.progress" />
              </div>
              <div class="near-target">
                <span v-if="entry.nextLevel">Next · {{ entry.nextLevel }}</span>
                <strong class="numeric">{{ formatDecimal(entry.remaining, 0) }}</strong>
                <small>remaining</small>
              </div>
            </button>
          </div>
        </Panel>
      </div>
    </section>

    <ChallengeDetailModal
      v-if="selectedChallenge"
      :challenge="selectedChallenge"
      @close="selectedChallenge = null"
    />
  </div>
</template>

<style scoped>
.page {
  display: flex;
  flex-direction: column;
  gap: clamp(var(--space-4), 2vw, var(--space-5));
}

.page-head {
  position: relative;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-5);
  flex-wrap: wrap;
}

.dashboard-hero {
  min-height: 104px;
  padding: 18px 20px !important;
  overflow: hidden;
  border: 1px solid var(--instrument-border-soft) !important;
  border-radius: var(--radius-md);
  background:
    linear-gradient(90deg, rgba(200, 170, 109, .05), transparent 38%),
    var(--instrument-surface);
  box-shadow: 0 12px 28px rgba(0, 0, 0, .2);
}

.dashboard-hero::before {
  content: "";
  position: absolute;
  inset: 0 auto 0 0;
  width: 3px;
  background: linear-gradient(180deg, transparent, var(--dial-metal-500) 28% 72%, transparent);
}

.dashboard-hero::after {
  content: "";
  position: absolute;
  right: -70px;
  bottom: -105px;
  width: 260px;
  height: 180px;
  border: 1px solid rgba(200, 170, 109, .07);
  transform: rotate(-30deg);
  pointer-events: none;
}

.hero-copy { min-width: 0; }
.hero-kicker,
.deck-kicker,
.overall-kicker {
  color: var(--dial-readout-muted);
  font: var(--ui-text-label) var(--font-heading);
  letter-spacing: 1.7px;
  text-transform: uppercase;
}

h1 {
  font-family: var(--font-display);
  font-size: clamp(24px, 2.4vw, 32px);
  line-height: 1.05;
  letter-spacing: .8px;
  margin: 3px 0 0;
  color: var(--gold-bright);
}

.subtitle {
  max-width: 66ch;
  margin: 6px 0 0;
  font-size: 13px;
}

.overall {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 5px;
  min-width: 190px;
  padding: 10px 13px;
  border: 1px solid var(--instrument-border-soft);
  border-right-color: var(--instrument-border-strong);
  border-radius: var(--radius-sm);
  background: rgba(6, 13, 22, .5);
  text-align: right;
}

.overall-readout { display: flex; align-items: baseline; justify-content: flex-end; gap: 10px; }
.overall-change { font-size: 12px; font-variant-numeric: tabular-nums; }
.overall-level {
  font-family: var(--font-display);
  font-size: 24px;
  line-height: 1;
  color: var(--instrument-title);
  letter-spacing: .7px;
}

.overall-meta {
  max-width: 130px;
  font-size: 11px;
  line-height: 1.3;
}

.status-deck,
.challenge-deck {
  display: grid;
  gap: var(--space-3);
  min-width: 0;
}

.deck-heading {
  display: flex;
  align-items: end;
  justify-content: space-between;
  gap: var(--space-4);
  padding: 0 3px 8px;
  border-bottom: 1px solid var(--ui-divider);
}

.deck-heading h2 {
  margin: 2px 0 0;
  color: var(--ui-text-heading);
  font: 15px var(--font-heading);
  letter-spacing: 1.2px;
  text-transform: uppercase;
}

.deck-heading > span { font-size: 11px; text-align: right; }

.dashboard-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-4);
  align-items: stretch;
}

.form-momentum-grid {
  display: grid;
  grid-template-columns: minmax(300px, 360px) minmax(0, 1fr);
  gap: var(--space-4);
  align-items: stretch;
}

.form-panel,
.momentum-panel {
  height: 220px;
  box-sizing: border-box;
  overflow: hidden;
}

.dashboard-panel {
  position: relative;
  min-width: 0;
  overflow: hidden;
  border-color: var(--ui-border);
  border-radius: var(--ui-radius-md);
  background: var(--ui-surface-panel-quiet);
  box-shadow: var(--ui-shadow-panel);
}

.dashboard-panel::before {
  content: "";
  position: absolute;
  z-index: 1;
  inset: 0 22% auto;
  height: 1px;
  background: linear-gradient(90deg, transparent, var(--ui-border-emphasis), transparent);
  pointer-events: none;
}

.dashboard-panel :deep(.head) {
  align-items: center;
  min-height: 29px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--ui-divider);
}

.dashboard-panel :deep(.section-title) {
  color: var(--ui-text-heading);
  letter-spacing: 1.65px;
}

.dashboard-panel :deep(.meta) { color: var(--ui-text-muted); }

.momentum-panel {
  position: relative;
  display: grid;
  place-items: center;
  padding: 12px 16px;
  border-color: var(--ui-border);
  border-radius: var(--ui-radius-md);
  background: var(--ui-surface-panel-quiet);
  box-shadow: var(--ui-shadow-panel);
}

.form-summary {
  display: flex;
  align-items: end;
  justify-content: space-between;
  gap: var(--space-3);
  margin-bottom: var(--space-3);
  padding: 2px 2px 10px;
  border-bottom: 1px solid rgba(200, 170, 109, .1);
}

.form-summary > div {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.form-summary > div > strong,
.form-rate {
  color: var(--instrument-title);
  font: 19px var(--font-display);
  letter-spacing: .5px;
}

.form-summary span {
  font-size: 12px;
}

.form-rate {
  color: var(--instrument-energy);
  font-size: 23px;
}

.rank-panel,
.rvi-panel {
  height: 360px;
}

.rvi-scope-control {
  display: block;
  min-width: 170px;
}

.rvi-scope-control .league-select {
  width: 100%;
  min-height: 30px;
  padding-block: 4px;
  font-size: 11px;
}

.recent-panel,
.champions-panel {
  min-height: 0;
}

.champions-panel {
  container-type: inline-size;
}

.small {
  font-size: 11px;
}

.challenge-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.1fr) minmax(340px, .9fr);
  gap: var(--space-4);
  align-items: stretch;
}

.categories-panel,
.near-panel { min-height: 0; }

.categories {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr));
  grid-auto-rows: 1fr;
  gap: 9px;
}

.category {
  min-width: 0;
  padding: 10px;
  border: 1px solid rgba(200, 170, 109, .11);
  border-radius: var(--radius-sm);
  background: rgba(6, 13, 22, .34);
}

.category-head {
  display: flex;
  justify-content: space-between;
  gap: var(--space-2);
  font-size: 12px;
  margin-bottom: var(--space-2);
}

.category-name { color: var(--text-primary); font-family: var(--font-heading); }

.category-foot {
  font-size: 11px;
  margin-top: var(--space-1);
}

.near-list {
  display: grid;
  grid-template-columns: 1fr;
  grid-auto-rows: 1fr;
  gap: 7px;
}

.near {
  position: relative;
  display: grid;
  grid-template-columns: 34px 1fr auto;
  align-items: center;
  gap: var(--space-3);
  width: 100%;
  overflow: hidden;
  background: rgba(6, 13, 22, .34);
  border: 1px solid rgba(200, 170, 109, .11);
  border-radius: var(--radius-sm);
  padding: 9px;
  font: inherit;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

.near:hover {
  background: rgba(23, 64, 92, .22);
  border-color: var(--instrument-border);
}

.near:hover .near-name {
  color: var(--gold);
}

.near-name {
  color: var(--text-primary);
  font: 13px var(--font-heading);
}

.near-objective {
  display: -webkit-box;
  margin: 2px 0 var(--space-2);
  overflow: hidden;
  color: var(--text-muted);
  font-size: 11px;
  line-height: 1.35;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.near-target {
  display: grid;
  justify-items: end;
  gap: 1px;
  min-width: 72px;
}

.near-target span,
.near-target small {
  color: var(--text-muted);
  font-size: var(--ui-text-micro);
  text-transform: uppercase;
  letter-spacing: .05em;
}

.near-target strong {
  color: var(--gold-bright);
  font-size: 14px;
}

.notice {
  max-width: 60ch;
}

@media (max-width: 1100px) {
  .challenge-grid { grid-template-columns: 1fr; }
}

@media (max-width: 980px) {
  .dashboard-grid { grid-template-columns: minmax(0, 1fr); }

  .rank-panel,
  .rvi-panel {
    height: auto;
    min-height: 360px;
  }
}

@media (max-width: 760px) {
  .form-momentum-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .form-panel,
  .momentum-panel {
    height: auto;
    min-height: 210px;
  }

  .deck-heading { align-items: flex-start; flex-direction: column; gap: 4px; }
  .deck-heading > span { text-align: left; }
}

@media (max-width: 620px) {
  .dashboard-hero { align-items: flex-start; padding: 16px !important; }
  .overall { width: 100%; align-items: flex-start; text-align: left; }
  .overall-readout { justify-content: flex-start; }
  .overall-meta { max-width: none; }
}

@media (max-width: 500px) {
  .near { grid-template-columns: 34px minmax(0, 1fr); }
  .near-target { grid-column: 2; grid-template-columns: auto auto auto; align-items: baseline; justify-content: start; gap: 5px; }
}

</style>
