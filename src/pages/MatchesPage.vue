<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue"
import MatchList from "../components/MatchList.vue"
import Pagination from "../components/Pagination.vue"
import {
  Button,
  EmptyState,
  Field,
  PageHeader,
  StatTile,
  Surface,
} from "../components/ui"
import { api } from "../helpers/api"
import { useApiEvents } from "../helpers/use-api-events"
import { useCoalescedTask } from "../helpers/use-coalesced-task"
import {
  championVariantName,
  championNameById,
  formatDecimal,
  formatPercent,
} from "../helpers/format"
import {
  RECALL_SCORE_THRESHOLDS,
  recallGradeFromRecallScore,
  type RecallGrade,
} from "../shared/recall-grade"
import type { Champion } from "../types/lol"
import type {
  MatchQuery,
  MatchRow,
  StatsSummary,
  TrackedMode,
} from "../types/stats"
import type { AnnotationTag } from "../types/review"

const props = defineProps<{
  champions: Champion[] | null
  connected: boolean
}>()
const events = useApiEvents()

const MODES: { value: TrackedMode; label: string }[] = [
  { value: "sr_ranked_solo", label: "Ranked Solo" },
  { value: "sr_ranked_flex", label: "Ranked Flex" },
  { value: "sr_normal", label: "Normal" },
  { value: "sr_quickplay", label: "Quickplay" },
  { value: "sr_swiftplay", label: "Swiftplay" },
  { value: "urf", label: "URF" },
  { value: "aram", label: "ARAM" },
  { value: "mayhem", label: "Mayhem" },
  { value: "league_classic", label: "League Classic" },
  { value: "other", label: "Other" },
]

const RANGES = [
  { label: "All time", days: null },
  { label: "30 days", days: 30 },
  { label: "7 days", days: 7 },
]

const recallScoreMinimum = (grade: RecallGrade) =>
  RECALL_SCORE_THRESHOLDS.find(([candidate]) => candidate === grade)?.[1]

const GRADES = [
  { label: "Any grade", score: undefined },
  { label: "A- or better", score: recallScoreMinimum("A-") },
  { label: "S- or better", score: recallScoreMinimum("S-") },
]

const SORTS: { value: MatchQuery["sortBy"]; label: string }[] = [
  { value: "played_at", label: "Date" },
  { value: "kda", label: "KDA" },
  { value: "damage", label: "Damage" },
  { value: "grade", label: "Grade" },
  { value: "duration", label: "Duration" },
]

const selectedModes = ref<TrackedMode[]>([])
const rangeDays = ref<number | null>(null)
const result = ref<"win" | "loss" | undefined>(undefined)
const championId = ref<number | undefined>(undefined)
const minRecallScore = ref<number | undefined>(undefined)
const hideShortGames = ref(true)
const sortBy = ref<MatchQuery["sortBy"]>("played_at")
const sortDir = ref<"asc" | "desc">("desc")
const bookmarked = ref(false)
const hasNotes = ref(false)
const tagId = ref<number>()
const tags = ref<AnnotationTag[]>([])

const page = ref(1)
const pageSize = ref(25)

const rows = ref<MatchRow[]>([])
const total = ref(0)
const summary = ref<StatsSummary | null>(null)
const playedChampionIds = ref<number[]>([])
const loading = ref(true)
const loadFailed = ref(false)

const query = computed<MatchQuery>(() => ({
  modes: selectedModes.value.length ? selectedModes.value : undefined,
  sinceMs:
    rangeDays.value === null
      ? undefined
      : Date.now() - rangeDays.value * 86_400_000,
  result: result.value,
  championIds: championId.value ? [championId.value] : undefined,
  minRecallScore: minRecallScore.value,
  minDurationSecs: hideShortGames.value ? 300 : undefined,
  sortBy: sortBy.value,
  sortDir: sortDir.value,
  bookmarked: bookmarked.value || undefined,
  hasNotes: hasNotes.value || undefined,
  tagIds: tagId.value ? [tagId.value] : undefined,
}))

async function load() {
  const requestedQuery = query.value
  const requestedPage = page.value
  const requestedSize = pageSize.value
  const stillCurrent = () => requestedQuery === query.value &&
    requestedPage === page.value && requestedSize === pageSize.value
  loading.value = true
  loadFailed.value = false
  try {
    const [pageResult, summaryResult] = await Promise.all([
      api.listMatches(requestedQuery, requestedPage, requestedSize),
      api.getSummary(requestedQuery).catch(() => null),
    ])
    // A late, server-clamped page must not reset a newer filter or page choice.
    if (!stillCurrent()) return
    rows.value = pageResult.rows
    total.value = pageResult.total
    page.value = pageResult.page
    summary.value = summaryResult
  } catch (error) {
    if (!stillCurrent()) return
    console.warn("Could not load match history", error)
    loadFailed.value = true
    rows.value = []
    total.value = 0
    summary.value = null
  } finally {
    loading.value = false
  }
}

async function loadFilterOptions() {
  const [played, storedTags] = await Promise.allSettled([
    api.getPlayedChampionIds(),
    api.listTags(),
  ])
  if (played.status === "fulfilled") playedChampionIds.value = played.value
  if (storedTags.status === "fulfilled") {
    tags.value = storedTags.value
    if (!tags.value.some((tag) => tag.id === tagId.value)) tagId.value = undefined
  }
}

const refreshMatches = useCoalescedTask(load)
const refreshFilterOptions = useCoalescedTask(loadFilterOptions)

function refreshHistory() {
  void refreshFilterOptions()
  void refreshMatches()
}

onMounted(() => {
  refreshHistory()
  events.on("stats:updated", refreshHistory)
  events.on("lcu:status", refreshHistory)
  events.on("review:updated", refreshHistory)
})

// Any filter change starts again from the first page.
watch([query, pageSize], () => {
  if (page.value !== 1) page.value = 1
  else void refreshMatches()
})

watch(page, () => void refreshMatches())

const toggleMode = (mode: TrackedMode) => {
  selectedModes.value = selectedModes.value.includes(mode)
    ? selectedModes.value.filter((entry) => entry !== mode)
    : [...selectedModes.value, mode]
}

const championOptions = computed(() => {
  return playedChampionIds.value
    .map((id) => ({
      id,
      name: championVariantName(championNameById(props.champions, id), id),
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
})

const hasFilters = computed(
  () =>
    selectedModes.value.length > 0 ||
    rangeDays.value !== null ||
    result.value !== undefined ||
    championId.value !== undefined ||
    minRecallScore.value !== undefined ||
    hideShortGames.value ||
    bookmarked.value ||
    hasNotes.value ||
    tagId.value !== undefined,
)

const clearFilters = () => {
  selectedModes.value = []
  rangeDays.value = null
  result.value = undefined
  championId.value = undefined
  minRecallScore.value = undefined
  hideShortGames.value = false
  bookmarked.value = false
  hasNotes.value = false
  tagId.value = undefined
}

const averageGrade = computed(() => recallGradeFromRecallScore(summary.value?.averageRecallScore))
</script>

<template>
  <div class="page">
    <PageHeader
      title="Matches"
      eyebrow="Performance archive"
      description="Every game Recall has recorded, across all tracked modes."
    />

    <Surface
      as="section"
      variant="toolbar"
      padding="compact"
      class="filters"
      aria-label="Match filters"
    >
      <div class="mode-row">
        <Button
          v-for="mode in MODES"
          :key="mode.value"
          class="chip"
          size="compact"
          :active="selectedModes.includes(mode.value)"
          :aria-pressed="selectedModes.includes(mode.value)"
          @click="toggleMode(mode.value)"
        >
          {{ mode.label }}
        </Button>
      </div>

      <div class="control-row">
        <Field label="Range" compact>
          <select v-model="rangeDays" class="league-select">
            <option v-for="range in RANGES" :key="range.label" :value="range.days">
              {{ range.label }}
            </option>
          </select>
        </Field>

        <Field label="Result" compact>
          <select v-model="result" class="league-select">
            <option :value="undefined">Any</option>
            <option value="win">Wins</option>
            <option value="loss">Losses</option>
          </select>
        </Field>

        <Field label="Champion" compact>
          <select v-model="championId" class="league-select">
            <option :value="undefined">Any champion</option>
            <option
              v-for="champion in championOptions"
              :key="champion.id"
              :value="champion.id"
            >
              {{ champion.name }}
            </option>
          </select>
        </Field>

        <Field label="Grade" compact>
          <select v-model="minRecallScore" class="league-select">
            <option
              v-for="option in GRADES"
              :key="option.label"
              :value="option.score"
            >
              {{ option.label }}
            </option>
          </select>
        </Field>

        <Field label="Sort" compact>
          <select v-model="sortBy" class="league-select">
            <option v-for="option in SORTS" :key="option.label" :value="option.value">
              {{ option.label }}
            </option>
          </select>
        </Field>

        <Button
          class="dir"
          size="compact"
          icon-only
          :title="sortDir === 'desc' ? 'Sort ascending' : 'Sort descending'"
          :aria-label="sortDir === 'desc' ? 'Sort ascending' : 'Sort descending'"
          @click="sortDir = sortDir === 'desc' ? 'asc' : 'desc'"
        >
          {{ sortDir === "desc" ? "↓" : "↑" }}
        </Button>

        <label class="toggle">
          <input type="checkbox" v-model="hideShortGames" />
          <span>Hide games under 5 min</span>
        </label>

        <label class="toggle">
          <input v-model="bookmarked" type="checkbox" />
          <span>Bookmarked</span>
        </label>

        <label class="toggle">
          <input v-model="hasNotes" type="checkbox" />
          <span>Has notes</span>
        </label>

        <Field v-if="tags.length" label="Tag" compact>
          <select v-model="tagId" class="league-select">
            <option :value="undefined">Any tag</option>
            <option v-for="tag in tags" :key="tag.id" :value="tag.id">{{ tag.name }}</option>
          </select>
        </Field>

        <Button
          v-if="hasFilters"
          class="clear"
          variant="ghost"
          size="compact"
          @click="clearFilters"
        >
          Clear filters
        </Button>
      </div>
    </Surface>

    <Surface
      v-if="summary && summary.games > 0"
      as="section"
      variant="quiet"
      padding="compact"
      class="kpis"
      aria-label="Filtered match summary"
    >
      <StatTile density="compact" label="Games" :value="summary.games.toString()" />
      <StatTile
        density="compact"
        label="Win rate"
        :value="formatPercent(summary.winRate)"
        :tone="summary.winRate >= 0.5 ? 'win' : 'loss'"
      />
      <StatTile density="compact" label="KDA" :value="formatDecimal(summary.kda, 2)" />
      <StatTile
        density="compact"
        label="Average Recall Score"
        :value="summary.averageRecallScore?.toFixed(1) ?? '–'"
        :hint="averageGrade ?? 'No grade'"
      />
    </Surface>

    <EmptyState v-if="loadFailed" compact tone="warning" role="alert"
      title="Match history unavailable"
      :description="connected ? 'Try loading your saved games again.' : 'Connect the League client if you have not loaded an account yet.'">
      <template #actions>
        <Button size="compact" @click="refreshHistory">Retry</Button>
      </template>
    </EmptyState>
    <EmptyState v-else-if="loading && !rows.length" compact role="status" title="Loading matches…" />
    <EmptyState
      v-else-if="total === 0"
      class="notice"
      :title="hasFilters && playedChampionIds.length ? 'No matches for these filters' : 'No matches recorded yet'"
      :description="hasFilters && playedChampionIds.length
        ? 'Nothing recorded matches the current selection.'
        : 'Play a game or import older matches in Settings. The League client provides the most recent 20 games.'"
    >
      <template v-if="hasFilters" #actions>
        <Button size="compact" @click="clearFilters">Clear filters</Button>
      </template>
    </EmptyState>

    <template v-else>
      <Pagination
        v-model:page="page"
        v-model:pageSize="pageSize"
        :total="total"
      />

      <MatchList :matches="rows" :champions="champions" />

      <Pagination
        v-model:page="page"
        v-model:pageSize="pageSize"
        :total="total"
      />
    </template>
  </div>
</template>

<style scoped>
.page {
  display: flex;
  flex-direction: column;
  gap: var(--ui-space-5);
  width: min(100%, 1480px);
  margin-inline: auto;
}

.filters {
  display: flex;
  flex-direction: column;
  gap: var(--ui-space-3);
}

.mode-row {
  display: flex;
  gap: var(--ui-space-1);
  flex-wrap: wrap;
}

.control-row {
  display: flex;
  gap: var(--ui-space-3);
  align-items: flex-end;
  flex-wrap: wrap;
}

.control-row > :deep(.ui-field) { flex: 1 1 130px; }
.dir { flex: 0 0 auto; }

.toggle {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: 12px;
  cursor: pointer;
  padding-bottom: var(--space-2);
}

.toggle input {
  accent-color: var(--gold);
}

.clear {
  margin-left: auto;
}

.kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: var(--space-3);
}

.notice {
  max-width: 62ch;
}

@container recall-content (max-width: 760px) {
  .page { gap: var(--ui-space-4); }
  .control-row { align-items: stretch; }
  .control-row > :deep(.ui-field) { flex-basis: calc(50% - var(--ui-space-2)); }
  .dir { align-self: end; }
  .toggle { flex: 1 1 130px; padding: var(--ui-space-2) 0 0; }
  .clear { margin-left: 0; }
}

@container recall-content (max-width: 430px) {
  .mode-row > :deep(.ui-button) { flex: 1 1 calc(50% - var(--ui-space-1)); }
  .control-row > :deep(.ui-field) { flex-basis: 100%; }
}
</style>
