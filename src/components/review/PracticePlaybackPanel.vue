<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue"
import { api } from "../../helpers/api"
import { formatDisplayDateTime } from "../../helpers/display-time"
import { championIconUrl, championNameById, formatDuration } from "../../helpers/format"
import type { PracticePlayback, PracticeRecording } from "../../shared/minimap/review"
import type { Champion } from "../../types/lol"
import JungleClearTimelineSummary from "../../features/minimap-telemetry/JungleClearTimelineSummary.vue"
import MatchPlaybackMap from "../MatchPlaybackMap.vue"
import Button from "../ui/Button.vue"
import EmptyState from "../ui/EmptyState.vue"

const props = defineProps<{
  recordings: PracticeRecording[]
  champions: Champion[] | null
  updated?: { gameId: number }
}>()
const selectedId = ref<number>()
const recording = computed(() => props.recordings.find((row) => row.gameId === selectedId.value))
const playback = shallowRef<PracticePlayback>()
const match = computed(() => playback.value && { ...playback.value.recording, modeFamily: "sr" as const })
const timestamp = ref(0)
const retry = ref(0)
const error = ref("")

watch(() => props.recordings, (rows) => {
  if (!rows.some((row) => row.gameId === selectedId.value)) selectedId.value = rows[0]?.gameId
}, { immediate: true })

watch(() => props.updated, (update) => {
  if (update && update.gameId === selectedId.value) retry.value++
})

watch([selectedId, retry, () => recording.value?.durationSecs, () => recording.value?.championId,
  () => recording.value?.playedAt], async ([gameId], _, onCleanup) => {
  let active = true
  onCleanup(() => { active = false })
  if (playback.value?.recording.gameId !== gameId) {
    playback.value = undefined
    timestamp.value = 0
  }
  error.value = ""
  if (gameId === undefined) return
  try {
    const data = await api.getPracticePlayback(gameId)
    if (!active) return
    if (data.recording.gameId !== gameId || data.recording.championId !== recording.value?.championId) {
      error.value = "The saved recording no longer matches this selection."
      return
    }
    if (!data.segments.length && !data.campClears.length) {
      error.value = "No reliable positions or camp clears were saved for this run."
      return
    }
    playback.value = data
  } catch (cause) {
    if (!active) return
    const message = cause instanceof Error ? cause.message : ""
    error.value = message.includes("Finish the current game")
      ? "Finish the current game, then try again."
      : message.includes("database maintenance")
        ? "Wait for database maintenance to finish, then try again."
        : "Recall couldn’t open the saved minimap data for this run."
  }
}, { immediate: true })
</script>

<template>
  <section v-if="recording" class="card practice-panel" aria-label="Practice Tool playback">
    <header class="practice-header">
      <img :src="championIconUrl(recording.championId)" alt="" width="42" height="42" />
      <div>
        <h2>Practice Tool</h2>
        <p>Practice runs stay out of your grades and match stats.</p>
      </div>
      <select v-model.number="selectedId" aria-label="Practice recording">
        <option v-for="run in recordings" :key="run.gameId" :value="run.gameId">
          {{ championNameById(champions, run.championId) }} · {{ formatDisplayDateTime(run.playedAt) }} · {{ formatDuration(run.durationSecs) }}
        </option>
      </select>
    </header>
    <EmptyState v-if="error" title="Playback unavailable" :description="error" tone="warning" compact role="alert">
      <template #actions><Button size="compact" @click="retry++">Retry</Button></template>
    </EmptyState>
    <template v-else-if="playback && match">
      <MatchPlaybackMap
        :key="match.gameId"
        v-model:timestamp="timestamp"
        practice
        :match="match"
        :participants="[]"
        :frames="[]"
        :events="[]"
        :life-intervals="playback.lifeIntervals"
        :minimap-review="playback"
      >
        <template #practice-clears>
          <JungleClearTimelineSummary
            v-if="playback.campClears.length"
            :review="playback"
            :timestamp="timestamp"
            @seek="timestamp = $event"
          />
        </template>
      </MatchPlaybackMap>
    </template>
    <p v-else class="muted" role="status">Loading the saved route…</p>
  </section>
</template>

<style scoped>
.practice-panel { display: grid; gap: var(--ui-space-4); grid-template-columns: minmax(0, 1fr); }
.practice-header {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) minmax(0, auto);
  gap: var(--ui-space-3);
  align-items: center;
  padding-bottom: var(--ui-space-4);
  border-bottom: 1px solid var(--ui-divider);
}
img { border: 1px solid var(--ui-border-emphasis); border-radius: 50%; }
h2 { margin: 0; font: 20px var(--ui-font-heading); color: var(--ui-text-heading); }
p { margin: 3px 0 0; color: var(--ui-text-subtle); font-size: var(--ui-body-size); }
select {
  min-width: 0;
  max-width: 100%;
  min-height: var(--ui-control-height);
  padding: 6px var(--ui-space-3);
  border: 1px solid var(--ui-control-border);
  border-radius: var(--ui-radius-sm);
  background: var(--ui-control-background);
  color: var(--ui-control-text);
  font: var(--ui-body-size) var(--ui-font-body);
  cursor: pointer;
}
select:hover { border-color: var(--ui-control-border-hover); }
select:focus-visible { outline: 2px solid var(--ui-focus-ring); outline-offset: 2px; }
@container recall-content (max-width: 780px) {
  .practice-header { grid-template-columns: auto minmax(0, 1fr); }
  select { grid-column: 1 / -1; width: 100%; }
}
</style>
