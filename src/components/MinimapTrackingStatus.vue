<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue"
import { api } from "../helpers/api"
import type { MinimapTrackingHealth } from "../types/app"

const health = ref<MinimapTrackingHealth | null>()
const active = computed(() => health.value?.state === "capturing" &&
  health.value.visionWorkerState !== "failed" && health.value.processedFrames > 0 &&
  health.value.confirmedObservations > 0)
let timer: ReturnType<typeof setTimeout> | undefined
let disposed = false

// Only mounted while Gameplay settings are visible and tracking is enabled.
async function refresh() {
  try {
    if (!document.hidden) health.value = await api.getMinimapTrackingHealth()
  } catch {
    health.value = null
  } finally {
    if (!disposed) timer = setTimeout(refresh, 3_000)
  }
}
onMounted(refresh)
onBeforeUnmount(() => {
  disposed = true
  clearTimeout(timer)
})

const status = computed(() => {
  const value = health.value
  if (!value) return value === null ? "Tracking status unavailable" : "Checking tracking status…"
  if (value.eligibilityReason === "map_not_summoners_rift") return "Tracking is available on Summoner’s Rift"
  if (value.eligibilityReason === "game_id_unavailable" || value.eligibilityReason === "classification_pending") {
    return "Waiting for League to identify the match"
  }
  if (value.state === "idle") return "Waiting for a Summoner’s Rift game"
  if (value.state === "starting") return "Locating the minimap…"
  if (value.state === "degraded" || value.state === "failed" || value.visionWorkerState === "failed") {
    const reason = value.calibrationFailureReason ? "Minimap calibration interrupted" : "Tracking interrupted"
    return value.nextRetryAt ? reason + " · retrying automatically" : reason
  }
  if (!value.processedFrames) return "Waiting for a clear minimap"
  if (!value.confirmedObservations) return "Waiting for confirmed champion positions"
  return "Tracking minimap movement"
})
</script>

<template>
  <span class="tracking-status" :class="{ active }">
    <span role="status">{{ status }}</span>
    <span v-if="active && health" class="counts">
      · {{ health.processedFrames.toLocaleString() }} {{ health.processedFrames === 1 ? 'frame' : 'frames' }}
      · {{ health.confirmedObservations.toLocaleString() }} confirmed {{ health.confirmedObservations === 1 ? 'position' : 'positions' }}
    </span>
  </span>
</template>

<style scoped>
.tracking-status { display: block; margin-top: var(--ui-space-1); color: var(--ui-text-subtle); font-size: 12px; }
.tracking-status.active { color: var(--ui-positive); }
.counts { color: var(--ui-text-subtle); }
</style>
