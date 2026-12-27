<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef, watch } from "vue"
import MiniBar from "./ui/MiniBar.vue"
import Button from "./ui/Button.vue"
import Dialog from "./ui/Dialog.vue"
import {
  challengeChampionCountLabel,
  challengeGameModeLabel,
  challengeGameModes,
  challengeRemaining,
  challengeTierProgress,
  isChallengeCompleted,
} from "../helpers/challenges"
import { formatDecimal } from "../helpers/format"
import { formatDisplayTime } from "../helpers/display-time"
import { api } from "../helpers/api"
import { useApiEvents } from "../helpers/use-api-events"
import type { ChallengeHistoryRow, ChallengeRow } from "../types/stats"

const props = defineProps<{
  challenge: ChallengeRow
}>()

const emit = defineEmits<{
  (event: "close"): void
}>()

const challenge = shallowRef(props.challenge)
const completed = computed(() => isChallengeCompleted(challenge.value))
const remaining = computed(() => challengeRemaining(challenge.value))

const completedCount = computed(() => challengeChampionCountLabel(challenge.value))

const gameModes = computed(() => challengeGameModes(challenge.value)
  .map(challengeGameModeLabel))

const history = shallowRef<ChallengeHistoryRow[]>([])
const events = useApiEvents()
let revision = 0
async function refreshHistory(refreshDetails = false) {
  const request = ++revision
  const { challengeId, puuid } = props.challenge
  const [rows, latest] = await Promise.all([
    api.getChallengeHistory(challengeId).catch(() => undefined),
    refreshDetails ? api.getChallenge(challengeId).catch(() => undefined) : undefined,
  ])
  if (request !== revision) return
  if (latest?.challengeId === challengeId && latest.puuid === puuid) challenge.value = latest
  history.value = Array.isArray(rows) ? rows.filter((entry) =>
    entry?.challengeId === challengeId && (!("puuid" in entry) || entry.puuid === puuid) &&
    Number.isFinite(entry.currentValue) && Number.isFinite(entry.recordedAt) &&
    Number.isFinite(new Date(entry.recordedAt).getTime())) : []
}
watch(() => props.challenge, (next) => {
  challenge.value = next
  history.value = []
  void refreshHistory()
}, { immediate: true })
events.on("challenges:updated", () => void refreshHistory(true))
onBeforeUnmount(() => { revision++ })

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 10 })
function historyValue(value: number) {
  if (!challenge.value.isReverseDirection) return numberFormat.format(value)
  return value <= 0 && (challenge.value.nextThreshold ?? 1) > 0
    ? "Unranked"
    : `Rank ${numberFormat.format(value)}`
}

// History starts with a baseline and comes from SQLite oldest first. Catalog
// changes without a score or tier change are not progress events.
const changes = computed(() => {
  const recent = []
  for (let i = history.value.length - 1; i > 0 && recent.length < 3; i--) {
    const current = history.value[i]
    const previous = history.value[i - 1]
    const value = current.currentValue !== previous.currentValue
      ? `${historyValue(previous.currentValue)} → ${historyValue(current.currentValue)}`
      : undefined
    const tier = current.currentLevel !== previous.currentLevel
      ? `${previous.currentLevel} → ${current.currentLevel}`
      : undefined
    if (value || tier) recent.push({ recordedAt: current.recordedAt, value, tier })
  }
  return recent
})

</script>

<template>
  <Dialog
    :labelled-by="'challenge-dialog-' + challenge.challengeId"
    size="medium"
    align="top"
    @close="emit('close')"
  >
        <header class="dialog-head">
          <div class="tier" :data-tier="challenge.currentLevel">
            {{
              challenge.currentLevel === "NONE"
                ? "–"
                : challenge.currentLevel.slice(0, 1)
            }}
          </div>
          <div class="heading">
            <h2 :id="`challenge-dialog-${challenge.challengeId}`">
              {{ challenge.name }}
            </h2>
            <p class="muted context">
              {{ completed ? "Challenge complete" : challenge.nextLevel ? `Working toward ${challenge.nextLevel}` : "Challenge progress" }}
            </p>
          </div>
          <Button
            class="close"
            variant="ghost"
            size="compact"
            icon-only
            title="Close challenge details"
            aria-label="Close challenge details"
            @click="emit('close')"
          >
            ×
          </Button>
        </header>

        <section class="objective-block" aria-label="Challenge objective">
          <span>Objective</span>
          <p>{{ challenge.description || "League did not provide an objective description for this challenge." }}</p>
        </section>

        <div class="progress-block">
          <div class="progress-head">
            <span class="milestone-label">
              {{ completed ? "Completed milestone" : "Next milestone" }}
            </span>
            <strong>
              {{ challenge.currentLevel }}
              <template v-if="challenge.nextLevel">
                → {{ challenge.nextLevel }}
              </template>
            </strong>
            <span class="numeric">
              {{ formatDecimal(challenge.currentValue, 0) }}
              <template v-if="challenge.nextThreshold !== null">
                {{ challenge.isReverseDirection ? "→" : "/" }} {{ formatDecimal(challenge.nextThreshold, 0) }}
              </template>
            </span>
          </div>
          <MiniBar :value="challengeTierProgress(challenge)" />
          <p v-if="completed" class="remaining complete">
            Target reached
          </p>
          <p v-else-if="challenge.isReverseDirection" class="muted remaining">
            {{ remaining === null ? "Rank not yet reported" : `Climb ${remaining} more ${remaining === 1 ? 'rank' : 'ranks'}` }}
          </p>
          <p v-else-if="remaining !== null" class="muted remaining">
            {{ formatDecimal(remaining, 0) }} remaining to the next tier
          </p>
          <p v-else class="muted remaining">Highest available tier reached</p>
        </div>

        <dl class="facts">
          <div>
            <dt>Category</dt>
            <dd>{{ challenge.category }}</dd>
          </div>
          <div>
            <dt>Points earned</dt>
            <dd class="numeric">{{ challenge.pointsAwarded }}</dd>
          </div>
          <div v-if="challenge.percentile !== null">
            <dt>Standing</dt>
            <dd class="numeric">
              Top {{ formatDecimal(challenge.percentile) }}%
            </dd>
          </div>
          <div v-if="gameModes.length">
            <dt>Game modes</dt>
            <dd>{{ gameModes.join(", ") }}</dd>
          </div>
          <div v-if="challenge.idListType === 'CHAMPION'">
            <dt>Champions completed</dt>
            <dd class="numeric">{{ completedCount }}</dd>
          </div>
        </dl>

        <div v-if="challenge.isCapstone || challenge.isApex" class="tags">
          <span v-if="challenge.isCapstone" class="tag">Capstone</span>
          <span v-if="challenge.isApex" class="tag apex">Apex</span>
        </div>

        <section v-if="changes.length" class="history" aria-label="Recent challenge changes">
          <h3 class="milestone-label">Recent changes</h3>
          <ol>
            <li v-for="change in changes" :key="change.recordedAt">
              <time :datetime="new Date(change.recordedAt).toISOString()">
                {{ formatDisplayTime(change.recordedAt, { dateStyle: "medium", timeStyle: "short" }) }}
              </time>
              <span v-if="change.tier" class="history-tier">{{ change.tier }}</span>
              <strong v-if="change.value" class="numeric">{{ change.value }}</strong>
            </li>
          </ol>
        </section>
  </Dialog>
</template>

<style scoped>
.dialog-head {
  display: grid;
  grid-template-columns: 42px minmax(0, 1fr) auto;
  align-items: start;
  gap: var(--ui-space-3);
}

.tier {
  display: grid;
  place-items: center;
  width: 42px;
  height: 42px;
  border: 1px solid var(--ui-border-emphasis);
  border-radius: var(--ui-radius-md);
  color: var(--ui-text-heading);
  font-family: var(--ui-font-display);
  font-size: 18px;
}

.heading h2 {
  margin: 0;
  color: var(--ui-text-heading);
  font-family: var(--ui-font-display);
  font-size: 21px;
  letter-spacing: 0.5px;
}

.context {
  margin: var(--ui-space-1) 0 0;
  font-size: 13px;
}

.close {
  font-size: 25px;
  line-height: 1;
}

.objective-block {
  padding: var(--ui-space-3);
  border-left: 3px solid var(--ui-accent);
  border-radius: 0 var(--ui-radius-sm) var(--ui-radius-sm) 0;
  background: color-mix(in srgb, var(--ui-accent) 7%, var(--ui-surface-inset));
}

.objective-block span,
.milestone-label {
  color: var(--ui-accent);
  font-size: var(--ui-text-micro);
  font-weight: 700;
  letter-spacing: .1em;
  text-transform: uppercase;
}

.objective-block p {
  margin: 5px 0 0;
  color: var(--ui-text);
  font-size: 14px;
  line-height: 1.5;
}

.progress-block {
  padding: var(--ui-space-3);
  border: 1px solid var(--ui-border);
  border-radius: var(--ui-radius-md);
  background: var(--ui-surface-inset);
}

.progress-head {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: baseline;
  gap: var(--ui-space-3);
  margin-bottom: var(--ui-space-2);
  font-size: 13px;
}

.progress-head .milestone-label {
  grid-column: 1 / -1;
}

.progress-head strong {
  color: var(--ui-text-heading);
}

.remaining {
  margin: var(--ui-space-2) 0 0;
  font-size: 11px;
}

.remaining.complete {
  color: var(--win);
  font-weight: 700;
}

.facts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
  gap: var(--ui-space-2) var(--ui-space-4);
  margin: 0;
}

.facts div {
  display: flex;
  justify-content: space-between;
  gap: var(--ui-space-3);
  padding-bottom: var(--ui-space-2);
  border-bottom: 1px solid var(--ui-divider);
  font-size: 12px;
}

.facts dt {
  color: var(--ui-text-subtle);
}

.facts dd {
  margin: 0;
  text-align: right;
}

.objective-block,
.progress-block,
.facts,
.tags,
.history {
  margin-top: var(--ui-space-3);
}

.history h3,
.history ol {
  margin: 0;
  padding: 0;
}

.history li {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--ui-space-1) var(--ui-space-3);
  padding-top: var(--ui-space-2);
  font-size: 12px;
}

.history time {
  margin-right: auto;
  color: var(--ui-text-subtle);
}

.history-tier {
  color: var(--ui-text-heading);
  font-size: var(--ui-text-micro);
  letter-spacing: .04em;
}

.tags {
  display: flex;
  gap: var(--ui-space-2);
}

.tag {
  padding: 2px 6px;
  border: 1px solid var(--ui-border);
  border-radius: var(--ui-radius-sm);
  color: var(--ui-accent);
  font-size: 12px;
  letter-spacing: 0.8px;
  text-transform: uppercase;
}

.tag.apex {
  border-color: #b06ec9;
  color: #e8a0ff;
}

</style>
