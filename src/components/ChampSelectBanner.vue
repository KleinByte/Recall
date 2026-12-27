<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue"
import { Surface } from "./ui"
import { api } from "../helpers/api"
import { useApiEvents } from "../helpers/use-api-events"
import { championIconUrl, championNameById } from "../helpers/format"
import type { Champion } from "../types/lol"
import type { ChampionStatus } from "../types/stats"
import type { LiveSession } from "../types/live"
import { isCustomOrPractice } from "../shared/league-queues"

const props = defineProps<{ champions: Champion[] | null }>()
const events = useApiEvents()

const championId = ref<number | null>(null)
const statuses = ref<ChampionStatus[]>([])
let revision = 0

async function refresh(id: number | null) {
  const request = ++revision
  statuses.value = []
  if (id === null) return
  try {
    const result = await api.getChampionStatus(id)
    if (request === revision) statuses.value = result
  } catch {
    if (request === revision) statuses.value = []
  }
}

onMounted(() => {
  let receivedUpdate = false
  let draftMode: string | undefined
  function showDraft(live: LiveSession) {
    const local = live.allies.find((player) => player.cellId === live.localPlayerCellId)
    const selected = live.phase === "ChampSelect"
      ? local?.championId || local?.championPickIntent || null : null
    const nextMode = isCustomOrPractice(live) ? "custom" : live.gameMode ?? live.mode
    if (selected === championId.value && draftMode !== nextMode) void refresh(selected)
    draftMode = nextMode
    championId.value = selected
  }
  events.on("live:updated", (live: LiveSession) => {
    receivedUpdate = true
    showDraft(live)
  })
  void api.getLiveSession().then((live) => {
    if (!receivedUpdate) showDraft(live)
  })
  events.on("challenges:updated", () => void refresh(championId.value))
  events.on("challenges:pins-updated", () => void refresh(championId.value))
  events.on("pick", (id: number | null) => {
    receivedUpdate = true
    championId.value = id
  })

  // The banner belongs to champion select; once the game starts it has said
  // everything it can.
  events.on("game-start", () => {
    receivedUpdate = true
    championId.value = null
  })

  events.on("lcu:status", (payload: { connected: boolean }) => {
    if (!payload.connected) {
      receivedUpdate = true
      championId.value = null
    }
  })
})

watch(championId, refresh)

const name = computed(() =>
  championId.value === null
    ? ""
    : championNameById(props.champions, championId.value),
)

const needed = computed(() => statuses.value.filter((row) => !row.completed))
const done = computed(() => statuses.value.filter((row) => row.completed))
</script>

<template>
  <Surface
    v-if="championId !== null && statuses.length"
    as="aside"
    variant="quiet"
    padding="compact"
    class="banner"
    :class="needed.length ? 'needed' : 'done'"
    aria-label="Selected champion challenge progress"
  >
    <img :src="championIconUrl(championId)" :alt="name" class="portrait" />

    <div class="body">
      <div class="headline">
        <strong>{{ name }}</strong>
        <span v-if="needed.length" class="tag needed-tag">
          Counts towards {{ needed.length }} pinned
          {{ needed.length === 1 ? "challenge" : "challenges" }}
        </span>
        <span v-else class="tag done-tag">Already done for every pin</span>
      </div>

      <ul class="challenges">
        <li v-for="status in needed" :key="status.challengeId">
          <span class="mark needed-mark">needed</span>
          <span class="challenge-name">{{ status.name }}</span>
          <span class="muted count">{{ status.completedCount }} done</span>
        </li>
        <li v-for="status in done" :key="status.challengeId" class="faded">
          <span class="mark done-mark">done</span>
          <span class="challenge-name">{{ status.name }}</span>
          <span class="muted count">{{ status.completedCount }} done</span>
        </li>
      </ul>
    </div>
  </Surface>
</template>

<style scoped>
.banner {
  display: flex;
  align-items: flex-start;
  gap: var(--ui-space-3);
  margin-bottom: var(--ui-space-4);
  border-left-width: 3px;
  container: champ-banner / inline-size;
}

.banner.needed {
  border-left-color: var(--ui-accent);
}

.banner.done {
  border-left-color: var(--ui-text-muted);
}

.portrait {
  width: 44px;
  height: 44px;
  flex: 0 0 auto;
  border-radius: var(--ui-radius-sm);
  border: 1px solid var(--ui-border);
}

.body {
  flex: 1;
  min-width: 0;
}

.headline {
  display: flex;
  align-items: baseline;
  gap: var(--ui-space-3);
  flex-wrap: wrap;
}

.headline strong {
  font-family: var(--ui-font-heading);
  font-weight: 500;
  letter-spacing: 0.6px;
  color: var(--ui-text-heading);
  font-size: 15px;
}

.tag {
  font-size: 11px;
  letter-spacing: 0.4px;
}

.needed-tag {
  color: var(--ui-accent);
}

.done-tag {
  color: var(--ui-text-subtle);
}

.challenges {
  list-style: none;
  margin: var(--ui-space-2) 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--ui-space-1);
}

.challenges li {
  display: flex;
  align-items: baseline;
  gap: var(--ui-space-2);
  font-size: 12px;
}

.faded {
  opacity: 0.55;
}

.mark {
  font-family: var(--ui-font-heading);
  font-size: 11px;
  letter-spacing: 1px;
  text-transform: uppercase;
  padding: 1px 5px;
  border-radius: var(--ui-radius-sm);
  min-width: 48px;
  text-align: center;
}

.needed-mark {
  background: color-mix(in srgb, var(--ui-accent) 18%, transparent);
  color: var(--ui-accent);
}

.done-mark {
  background: var(--ui-surface-hover);
  color: var(--ui-text-muted);
}

.challenge-name {
  color: var(--ui-text);
}

.count {
  font-size: 11px;
  margin-left: auto;
}

@container champ-banner (max-width: 520px) {
  .headline { align-items: flex-start; flex-direction: column; gap: var(--ui-space-1); }
  .challenges li { display: grid; grid-template-columns: 48px minmax(0, 1fr); }
  .count { grid-column: 2; margin-left: 0; }
}

@container champ-banner (max-width: 360px) {
  .portrait { width: 38px; height: 38px; }
}
</style>
