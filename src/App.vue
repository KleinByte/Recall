<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, ref } from "vue"
import AppSidebar from "./components/AppSidebar.vue"
import ChampSelectBanner from "./components/ChampSelectBanner.vue"
import DatabaseRecovery from "./components/DatabaseRecovery.vue"
import PatchNotesModal from "./components/PatchNotesModal.vue"
import PostGameBanner from "./components/PostGameBanner.vue"
import UpdateRecallAnimation from "./components/UpdateRecallAnimation.vue"
import UpdateReadyBanner from "./components/UpdateReadyBanner.vue"
import WindowTitleBar from "./components/WindowTitleBar.vue"
import EmptyState from "./components/ui/EmptyState.vue"
import PageHeader from "./components/ui/PageHeader.vue"
import {
  currentAppVersion,
  hasUnseenPatchNotes,
} from "./data/patch-notes"
import { api } from "./helpers/api"
import { useApiEvents } from "./helpers/use-api-events"
import { setDisplayTimezone } from "./helpers/display-time"
import { loadDataDragonVersion } from "./helpers/ddragon"
import {
  detailChampionId,
  goTo,
  page,
  resetAccountNavigation,
  reviewMatch,
  type PageId,
} from "./helpers/navigation"
import { ARAM_REFRESH_MS, fetchAramBalance, isAramBalance, type AramBalance } from "./helpers/aram-balance"
import type { Champion, Summoner } from "./types/lol"
import { championNameById } from "./helpers/format"
import type { MatchRow, PersonalRecord } from "./types/stats"
import type { LiveSession } from "./types/live"
import type { RecordNotification } from "./types/notifications"
import type { UpdateStatus } from "./types/update"
import type { StartupState } from "./types/recovery"

const ChampionDetailPage = defineAsyncComponent(() => import("./pages/ChampionDetailPage.vue"))
const ChallengesPage = defineAsyncComponent(() => import("./pages/ChallengesPage.vue"))
const ChampionsPage = defineAsyncComponent(() => import("./pages/ChampionsPage.vue"))
const DashboardPage = defineAsyncComponent(() => import("./pages/DashboardPage.vue"))
const LiveGamePage = defineAsyncComponent(() => import("./pages/LiveGamePage.vue"))
const MatchesPage = defineAsyncComponent(() => import("./pages/MatchesPage.vue"))
const ProgressPage = defineAsyncComponent(() => import("./pages/ProgressPage.vue"))
const ReviewPage = defineAsyncComponent(() => import("./pages/ReviewPage.vue"))
const SettingsPage = defineAsyncComponent(() => import("./pages/SettingsPage.vue"))
const SkillPage = defineAsyncComponent(() => import("./pages/SkillPage.vue"))

const connected = ref(false)
const clientVersion = ref<string>()
const summoner = ref<Summoner | null>(null)
const allChampions = ref<Champion[] | null>(null)
const balance = ref<AramBalance | null>(null)
const lastGame = ref<MatchRow | null>(null)
const lastGameRecords = ref<PersonalRecord[]>([])
const recordNotifications = ref<RecordNotification[]>([])
const refreshing = ref(false)
const refreshMessage = ref<string | null>(null)
const showPatchNotes = ref(false)
const updateStatus = ref<UpdateStatus>({ kind: "up-to-date" })
const dismissedUpdateVersion = ref<string | null>(null)
const startupState = ref<StartupState | null>(null)
const startupUnavailable = ref(false)
const reloadWindow = () => window.location.reload()
const preferenceError = ref("")
let settingsRevision = 0
const installingUpdateVersion = new URLSearchParams(window.location.search)
  .get("updating")
const showcaseMode = import.meta.env.DEV && new URLSearchParams(window.location.search).has("showcase")
const startupAnimation = ref(!showcaseMode && !installingUpdateVersion)
const startupAnimationPhase = ref<"startup" | "arrival">("startup")
const updateAnimation = ref<{
  phase: "channeling" | "arrival"
  version: string
} | null>(null)
let hasFocusedLiveGame = false
let connectionRevision = 0
let refreshRevision = 0
const accountPuuid = ref<string>()
const accountRevision = ref(0)
const events = useApiEvents()

const isColoredWhenDone = ref(false)
const showChampionNames = ref(false)
const sidebarCollapsed = ref(false)
const sidebarPage = computed(() => page.value === "champion" ? "champions" : page.value)
const personalPages: Partial<Record<PageId, string>> = {
  matches: "Matches", review: "Match Review", progress: "Progress", skill: "Skill",
}
const hasAccount = computed(() => Boolean(accountPuuid.value || connected.value || showcaseMode))
const firstConnectionPage = computed(() => {
  if (hasAccount.value) return
  if (page.value === "champion" && detailChampionId.value) {
    return championNameById(allChampions.value, detailChampionId.value)
  }
  return personalPages[page.value]
})

let balanceRequest: Promise<void> | undefined
function fetchAramStats() {
  balanceRequest ??= fetchAramBalance().then(async (data) => {
    await api.saveAramStats(data)
    balance.value = data
  }).finally(() => { balanceRequest = undefined })
  return balanceRequest
}

async function loadChampions(revision: number) {
  try {
    const champions = await api.getChampions()
    if (revision === connectionRevision) allChampions.value = champions
  } catch (error) {
    console.warn("Could not load champion data", error)
  }
}

function updateConnection(status: Awaited<ReturnType<typeof api.getStatus>>) {
  const revision = ++connectionRevision
  const owner = status.summoner?.puuid ?? status.ownerPuuid
  // Ordinary disconnects omit the owner and retain offline history. An
  // explicit null after a history clear retires all account-specific UI.
  const ownerChanged = owner !== undefined && (owner ?? undefined) !== accountPuuid.value && revision > 1
  if (ownerChanged) {
    accountRevision.value++
    if (accountPuuid.value) resetAccountNavigation()
    allChampions.value = null
    clientVersion.value = undefined
    lastGame.value = null
    lastGameRecords.value = []
    recordNotifications.value = []
    hasFocusedLiveGame = false
  }
  if (owner !== undefined) accountPuuid.value = owner ?? undefined
  if (ownerChanged || !status.connected || status.connected !== connected.value) {
    refreshRevision++
    refreshMessage.value = null
    refreshing.value = false
  }
  connected.value = status.connected
  summoner.value = status.summoner
  if (status.connected) {
    void api.getClientGameVersion().then((version) => {
      if (revision === connectionRevision) clientVersion.value = version
    }).catch(() => {
      if (revision === connectionRevision) clientVersion.value = undefined
    })
  } else {
    clientVersion.value = undefined
  }
  void loadChampions(revision)
}

async function loadSettings() {
  const revision = settingsRevision
  try {
    const storedSettings = await api.getUiSettings()
    if (storedSettings && revision === settingsRevision) {
      isColoredWhenDone.value = storedSettings.isColoredWhenDone
      showChampionNames.value = storedSettings.showChampionNames
      sidebarCollapsed.value = storedSettings.sidebarCollapsed
    }
  } catch {
    if (revision === settingsRevision) preferenceError.value = "Couldn’t load your display preferences."
  }
}

async function persistSettings() {
  const revision = ++settingsRevision
  preferenceError.value = ""
  try {
    await api.saveUiSettings({
      isColoredWhenDone: isColoredWhenDone.value,
      showChampionNames: showChampionNames.value,
      sidebarCollapsed: sidebarCollapsed.value,
    })
  } catch {
    if (revision === settingsRevision) {
      preferenceError.value = "Display preferences changed for this session only. Recall couldn’t save them."
    }
  }
}

async function runStartupTransition() {
  if (showcaseMode) return
  let seenVersion: string | undefined
  try {
    seenVersion = await api.getLastSeenPatchNotesVersion()
  } catch {
    // Startup animation should still complete if settings are unavailable.
  }

  const hasNewPatchNotes = hasUnseenPatchNotes(seenVersion)
  startupAnimationPhase.value = seenVersion && hasNewPatchNotes
    ? "arrival"
    : "startup"

  const duration = 2_700
  await new Promise((resolve) => setTimeout(resolve, duration))
  startupAnimation.value = false

  if (!hasNewPatchNotes) return
  showPatchNotes.value = true
  void api.saveLastSeenPatchNotesVersion(currentAppVersion).catch(() => {
    console.warn("Recall could not remember the last opened patch notes")
  })
}

async function installUpdateWithRecall() {
  if (updateAnimation.value) return
  const version = updateStatus.value.kind === "downloaded"
    ? updateStatus.value.version
    : ""
  updateAnimation.value = { phase: "channeling", version }
  await new Promise((resolve) => setTimeout(resolve, 2_500))
  try {
    const installing = await api.installUpdate()
    if (!installing) updateAnimation.value = null
  } catch {
    updateAnimation.value = null
  }
}

async function refreshAll() {
  if (refreshing.value || !connected.value) return

  const revision = ++refreshRevision
  refreshing.value = true
  refreshMessage.value = null
  try {
    const result = await api.refreshAll()
    if (revision !== refreshRevision) return
    refreshMessage.value = result.historyUnavailable
      ? "Match history unavailable. Try again when League is ready."
      : result.inserted > 0
      ? `Refreshed: ${result.inserted} new match${result.inserted === 1 ? "" : "es"}`
      : "Refresh complete"
  } catch (error) {
    if (revision !== refreshRevision) return
    console.warn("Could not refresh client data", error)
    refreshMessage.value = "Refresh failed — check that League is open"
  } finally {
    if (revision === refreshRevision) refreshing.value = false
  }
}

function markRecordNotificationsRead() {
  recordNotifications.value = recordNotifications.value.map((notification) => ({
    ...notification,
    read: true,
  }))
}

function clearRecordNotifications() {
  recordNotifications.value = []
}

function openRecordNotification(gameId: number) {
  markRecordNotificationsRead()
  reviewMatch(gameId)
}

onMounted(async () => {
  // The update-guard renderer intentionally has no IPC handlers and must not
  // touch application state while the installer is replacing the old build.
  if (installingUpdateVersion) return
  try {
    startupState.value = await api.getStartupState()
  } catch {
    startupUnavailable.value = true
    return
  }
  events.on("startup:state-changed", (state: StartupState) => {
    startupState.value = state
  })
  if (startupState.value.kind !== "ready") return
  api.notifyReady()
  let timezoneChanged = false
  events.on("recall:timezone-changed", ({ timeZone }: { timeZone: string }) => {
    timezoneChanged = true
    setDisplayTimezone(timeZone)
  })
  void api.getDisplayTimezone().then(({ timeZone }) => {
    if (!timezoneChanged) setDisplayTimezone(timeZone)
  }).catch(() => { /* Keep the system fallback if the preference is unavailable. */ })
  void loadDataDragonVersion()
  void runStartupTransition()

  events.on("lcu:status", updateConnection)
  void api.getStatus().then((status) => {
    if (!connectionRevision) updateConnection(status)
  }).catch(() => {
    if (!connectionRevision) updateConnection({ connected: false, summoner: null })
  })
  void loadSettings()
  void api.getAramStats<AramBalance>().then((stored) => {
    if (isAramBalance(stored)) {
      balance.value = stored
      const age = Date.now() - stored.checkedAt
      if (age >= 0 && age < ARAM_REFRESH_MS) return
    }
    return fetchAramStats()
  }).catch(() => { /* Keep the live roster usable offline. */ })

  let liveEventReceived = false
  function showLiveGame(live: LiveSession) {
    document.documentElement.dataset.livePhase = live.phase
    if (live.phase === "Idle") {
      hasFocusedLiveGame = false
    } else if (!hasFocusedLiveGame) {
      goTo("live")
      hasFocusedLiveGame = true
    }
  }
  events.on("live:updated", (live: LiveSession) => {
    liveEventReceived = true
    showLiveGame(live)
  })
  void api.getLiveSession().then((live) => {
    if (!liveEventReceived && !showcaseMode) showLiveGame(live)
  }).catch(() => { /* A later live event will supply the current state. */ })

  let updateEventReceived = false
  events.onUpdateStatus((status) => {
    updateEventReceived = true
    updateStatus.value = status
  })
  void api.getUpdateStatus().then((status) => {
    if (!updateEventReceived) updateStatus.value = status
  }).catch(() => { /* Keep listening for the background update check. */ })

  // Shown wherever the user happens to be, and never steals focus.
  events.on("match:recorded", (match: MatchRow) => {
    lastGame.value = match
    lastGameRecords.value = []
  })
  events.on("match:records", (payload: { gameId: number; records: PersonalRecord[] }) => {
    if (lastGame.value?.gameId === payload.gameId) {
      lastGameRecords.value = payload.records
    }
  })
  events.on("record:notification", (payload: {
    gameId: number
    records: PersonalRecord[]
    createdAt: number
  }) => {
    if (!payload.records.length) return
    const recordKeys = payload.records.map((record) => record.key).sort().join("|")
    const id = `${payload.gameId}:${recordKeys}`
    if (recordNotifications.value.some((entry) => entry.id === id)) return
    recordNotifications.value = [
      {
        id,
        gameId: payload.gameId,
        records: payload.records,
        createdAt: payload.createdAt,
        read: false,
      },
      ...recordNotifications.value,
    ].slice(0, 20)
  })
})
</script>

<template>
  <UpdateRecallAnimation
    v-if="installingUpdateVersion"
    phase="installing"
    :version="installingUpdateVersion"
  />
  <div v-else class="app-window">
    <WindowTitleBar
      :record-notifications="recordNotifications"
      @mark-records-read="markRecordNotificationsRead"
      @clear-records="clearRecordNotifications"
      @open-record="openRecordNotification"
    />

    <DatabaseRecovery
      v-if="startupState && startupState.kind !== 'ready'"
      :state="startupState"
    />

    <div v-else-if="startupState" class="app">
      <AppSidebar
        :page="sidebarPage"
        :connected="connected"
        :client-version="clientVersion"
        :summoner="summoner"
        :refreshing="refreshing"
        :refresh-message="refreshMessage"
        :collapsed="sidebarCollapsed"
        @update:page="goTo"
        @update:collapsed="sidebarCollapsed = $event; persistSettings()"
        @refresh="refreshAll"
      />

      <main :key="accountRevision" class="content">
        <div v-if="preferenceError" class="settings-warning" role="alert">
          {{ preferenceError }}
          <button class="league-button" @click="preferenceError = ''">Dismiss</button>
        </div>
        <ChampSelectBanner :champions="allChampions" />

        <PostGameBanner
          v-if="lastGame"
          :match="lastGame"
          :records="lastGameRecords"
          :champions="allChampions"
          @dismiss="lastGame = null; lastGameRecords = []"
          @review="reviewMatch"
        />

        <UpdateReadyBanner
          v-if="updateStatus.kind === 'downloaded' && dismissedUpdateVersion !== updateStatus.version"
          :status="updateStatus"
          @dismiss="dismissedUpdateVersion = updateStatus.version"
          @install="installUpdateWithRecall"
        />

        <section v-if="firstConnectionPage" class="first-connection">
          <PageHeader :title="firstConnectionPage" eyebrow="Your League history" />
          <EmptyState
            title="Connect your League account"
            description="Open the League client and sign in. Recall will load your recent matches automatically and keep them available offline."
          />
        </section>
        <DashboardPage
          v-else-if="page === 'dashboard'"
          :champions="allChampions"
          :connected="connected"
        />

        <LiveGamePage
          v-else-if="page === 'live'"
          :champions="allChampions"
          :aram-stats="balance?.stats ?? null"
          :aram-modified-at="balance?.modifiedAt"
        />

        <ReviewPage
          v-else-if="page === 'review'"
          :champions="allChampions"
        />

        <ChallengesPage
          v-else-if="page === 'challenges'"
          :champions="allChampions"
          :connected="connected"
          :is-colored-when-done="isColoredWhenDone"
          :show-champion-names="showChampionNames"
        />

        <MatchesPage
          v-else-if="page === 'matches'"
          :champions="allChampions"
          :connected="connected"
        />

        <SkillPage
          v-else-if="page === 'skill'"
          :champions="allChampions"
          :connected="connected"
        />

        <ProgressPage
          v-else-if="page === 'progress'"
          :champions="allChampions"
          :connected="connected"
        />

        <ChampionsPage
          v-else-if="page === 'champions'"
          :champions="allChampions"
          :has-account="hasAccount"
        />

        <ChampionDetailPage
          v-else-if="page === 'champion' && detailChampionId !== null"
          :champion-id="detailChampionId"
          :champions="allChampions"
        />

        <SettingsPage
          v-else-if="page === 'settings'"
          :is-colored-when-done="isColoredWhenDone"
          :show-champion-names="showChampionNames"
          :connected="connected"
          @update:is-colored-when-done="
            isColoredWhenDone = $event;
            persistSettings()
          "
          @update:show-champion-names="
            showChampionNames = $event;
            persistSettings()
          "
          :refresh-aram-stats="fetchAramStats"
          :aram-modified-at="balance?.modifiedAt"
          @view-patch-notes="showPatchNotes = true"
          @install-update="installUpdateWithRecall"
        />
      </main>

      <PatchNotesModal
        v-if="showPatchNotes"
        @close="showPatchNotes = false"
      />

      <UpdateRecallAnimation
        v-if="startupAnimation"
        :phase="startupAnimationPhase"
        :version="currentAppVersion"
      />

      <UpdateRecallAnimation
        v-if="updateAnimation"
        :phase="updateAnimation.phase"
        :version="updateAnimation.version"
      />
    </div>
    <main v-else class="startup-loading" aria-label="Opening Recall">
      <div v-if="startupUnavailable" role="alert">
        <p>Recall couldn’t check your local history.</p>
        <button class="league-button" @click="reloadWindow">Try again</button>
      </div>
    </main>
  </div>
</template>

<style>
.app-window {
  display: flex;
  flex-direction: column;
  width: 100vw;
  height: 100vh;
  overflow: hidden;
  background: var(--ui-canvas);
}

.app {
  display: flex;
  min-height: 0;
  flex: 1;
  background: var(--ui-canvas);
  color: var(--ui-text);
}

.startup-loading {
  flex: 1;
  display: grid;
  place-items: center;
  color: var(--ui-text);
  text-align: center;
  background:
    radial-gradient(circle at 50% 30%, var(--ui-page-ambient-energy), transparent 30%),
    var(--ui-canvas);
}

.settings-warning {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--ui-space-3);
  padding: var(--ui-space-3);
  background: var(--ui-surface-panel);
  color: var(--ui-accent);
}

.first-connection {
  display: grid;
  gap: var(--ui-space-5);
}

.content {
  container-name: recall-content;
  container-type: inline-size;
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  padding: 28px clamp(var(--space-4), 2.4vw, var(--space-6));
  background:
    radial-gradient(circle at 82% 0%, var(--ui-page-ambient-energy), transparent 32%),
    radial-gradient(circle at 15% 0%, var(--ui-page-ambient-metal), transparent 28%),
    var(--ui-canvas);
}

@media (max-width: 700px) {
  .content {
    padding: var(--space-4);
  }
}
</style>
