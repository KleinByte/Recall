import type { LcuClient } from "./lcu-client.js"
import type { LiveGameSnapshot } from "./game-client.js"
import type { TrackedMode } from "./matches/types.js"
import { LEAGUE_CLASSIC_QUEUE_IDS, RANKED_CLASSIC_QUEUE_ID } from "./matches/eligibility.js"
import {
  isArenaMatch, isMayhemMatch, isUrfMatch, PRACTICE_TOOL_QUEUE_ID,
} from "../../src/shared/league-queues.js"

export type LivePhase = "Idle" | "ChampSelect" | "InProgress"

export interface LivePlayer {
  cellId: number
  championId: number
  championPickIntent: number
  summonerId?: number
  displayName?: string
  puuid?: string
  /** The client's own champion select assignment: TOP, JUNGLE, MIDDLE, BOTTOM or UTILITY. */
  assignedPosition?: string
}

export interface LiveSession {
  phase: LivePhase
  /** Do not publish or persist this read until the signed-in account refreshes. */
  ownerMismatch?: true
  gameId?: number
  queueId?: number
  queueName?: string
  isRanked?: boolean
  mode?: TrackedMode
  gameMode?: string
  gameType?: string
  mapId?: number
  secondsRemaining?: number
  localPlayerCellId?: number
  rerollsRemaining?: number
  benchChampionIds: number[]
  allies: LivePlayer[]
  enemies: LivePlayer[]
  game?: LiveGameSnapshot
  updatedAt: number
}

export interface ReadLiveSessionOptions {
  /** Identity enrichment is never required to start live capture. */
  resolvePlayerNames?: boolean
  requestTimeoutMs?: number
}

/**
 * Riot can emit InProgress before `/lol-gameflow/v1/session` has finished
 * populating its durable game identity and classification fields. Port 2999
 * repairs map/mode data later, but it does not expose the game id, so callers
 * must keep refreshing the LCU snapshot until these fields become usable.
 */
export function needsInProgressMetadataRefresh(session: LiveSession) {
  if (session.phase !== "InProgress") return false
  const mapKnown = positiveId(session.mapId) ?? positiveId(session.game?.mapNumber)
  const classificationKnown = positiveId(session.queueId) !== undefined ||
    Boolean(session.gameType?.trim()) || Boolean(session.game?.gameType?.trim())
  return !positiveId(session.gameId) || !mapKnown || !classificationKnown
}

/**
 * Repairs eventual LCU metadata without discarding a newer Port 2999 snapshot.
 * Roster/queue fields come from the refreshed LCU document; rendered live-game
 * telemetry remains owned by the previous aggregate snapshot.
 */
export function mergeInProgressSessionMetadata(
  previous: LiveSession,
  refreshed: LiveSession,
): LiveSession {
  return {
    ...previous,
    ...refreshed,
    gameId: positiveId(refreshed.gameId) ?? positiveId(previous.gameId),
    queueId: positiveId(refreshed.queueId) ?? previous.queueId ?? refreshed.queueId,
    queueName: refreshed.queueName ?? previous.queueName,
    isRanked: refreshed.isRanked ?? previous.isRanked,
    mode: refreshed.mode ?? previous.mode,
    gameMode: refreshed.gameMode ?? previous.gameMode ?? previous.game?.gameMode,
    gameType: refreshed.gameType ?? previous.gameType ?? previous.game?.gameType,
    mapId: positiveId(refreshed.mapId) ?? positiveId(previous.mapId) ?? positiveId(previous.game?.mapNumber),
    localPlayerCellId: refreshed.localPlayerCellId ?? previous.localPlayerCellId,
    allies: refreshed.allies.length > 0 ? refreshed.allies : previous.allies,
    enemies: refreshed.enemies.length > 0 ? refreshed.enemies : previous.enemies,
    game: previous.game,
    updatedAt: Math.max(previous.updatedAt, refreshed.updatedAt),
  }
}

const idle = (): LiveSession => ({
  phase: "Idle",
  benchChampionIds: [],
  allies: [],
  enemies: [],
  updatedAt: Date.now(),
})

const number = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

function positiveId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function playerEntries(entries: unknown): Record<string, unknown>[] {
  return Array.isArray(entries)
    ? entries.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry))
    : []
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined

function identifiedPuuid(value: unknown) {
  const id = text(value)
  return id && !/^[0-]+$/.test(id) ? id : undefined
}

function modeFor(queueId?: number, gameMode?: string, mapId?: number): TrackedMode | undefined {
  if ((queueId !== undefined && LEAGUE_CLASSIC_QUEUE_IDS.some((id) => id === queueId)) || gameMode === "JADE") {
    return "league_classic"
  }
  const queue = { queueId, gameMode, mapId }
  if (isArenaMatch(queue)) return undefined
  if (isMayhemMatch(queue)) return "mayhem"
  if (mapId === 12 || (!mapId && (queueId === 450 || gameMode?.toUpperCase().startsWith("ARAM")))) {
    return "aram"
  }
  if (isUrfMatch(queue)) return "urf"
  if (mapId !== 11) return undefined
  if (queueId === 420) return "sr_ranked_solo"
  if (queueId === 440) return "sr_ranked_flex"
  if (queueId === 480) return "sr_swiftplay"
  if (queueId === 490) return "sr_quickplay"
  return "sr_normal"
}

function player(entry: Record<string, unknown>): LivePlayer {
  const gameName = text(entry.gameName)
  const tagLine = text(entry.tagLine)
  return {
    cellId: number(entry.cellId) ?? -1,
    championId: positiveId(entry.championId) ?? 0,
    championPickIntent: positiveId(entry.championPickIntent) ?? 0,
    summonerId: number(entry.summonerId),
    displayName:
      gameName && tagLine
        ? `${gameName}#${tagLine}`
        : gameName ??
          text(entry.riotId) ??
          text(entry.summonerName) ??
          text(entry.name),
    puuid: text(entry.puuid),
    assignedPosition: text(entry.assignedPosition)?.toUpperCase(),
  }
}

interface SummonerIdentity {
  displayName?: string
  gameName?: string
  tagLine?: string
}

function displayName(identity: SummonerIdentity) {
  const gameName = text(identity.gameName)
  const tagLine = text(identity.tagLine)
  if (gameName && tagLine) return `${gameName}#${tagLine}`
  return gameName ?? text(identity.displayName)
}

async function resolveNames(
  client: LcuClient,
  players: LivePlayer[],
  requestTimeoutMs?: number,
): Promise<LivePlayer[]> {
  const identities = new Map<number, Promise<string | undefined>>()

  return Promise.all(
    players.map(async (entry) => {
      if (entry.displayName || !entry.summonerId) return entry

      let pending = identities.get(entry.summonerId)
      if (!pending) {
        pending = client
          .request<SummonerIdentity>(
            `/lol-summoner/v1/summoners/${entry.summonerId}`,
            { timeoutMs: requestTimeoutMs },
          )
          .then(displayName)
          .catch(() => undefined)
        identities.set(entry.summonerId, pending)
      }

      return { ...entry, displayName: await pending }
    }),
  )
}

function hidesPlayerNames(session: LiveSession) {
  return session.isRanked || session.queueId === 420 || session.queueId === 440 ||
    session.queueId === RANKED_CLASSIC_QUEUE_ID
}

/** Adds optional display names after the critical game identity has published. */
export async function enrichLiveSessionNames(
  client: LcuClient,
  session: LiveSession,
  requestTimeoutMs = 1_500,
): Promise<LiveSession> {
  if (hidesPlayerNames(session)) return session
  const [allies, enemies] = await Promise.all([
    resolveNames(client, session.allies, requestTimeoutMs),
    session.phase === "InProgress"
      ? resolveNames(client, session.enemies, requestTimeoutMs)
      : Promise.resolve(session.enemies),
  ])
  return { ...session, allies, enemies }
}

function roster(
  entries: unknown,
  cellOffset: number,
): LivePlayer[] {
  return playerEntries(entries).map((entry, index) => ({
    ...player(entry),
    cellId: cellOffset + index,
  }))
}

/**
 * Reads only state already shown by the local client. The deliberately loose
 * shape lets Recall degrade safely when Riot adds or removes LCU fields.
 */
export async function readLiveSession(
  client: LcuClient,
  phase: LivePhase,
  localPuuid?: string,
  options: ReadLiveSessionOptions = {},
): Promise<LiveSession> {
  if (phase === "Idle") return idle()

  const expectedOwner = identifiedPuuid(localPuuid)
  const requestOptions = { timeoutMs: options.requestTimeoutMs }
  const flow = await client.request<Record<string, any>>(
    "/lol-gameflow/v1/session",
    requestOptions,
  )
  const data = (flow.gameData ?? {}) as Record<string, any>
  const queue = (data.queue ?? {}) as Record<string, any>
  const queueId = positiveId(queue.id) ?? positiveId(data.queueId) ??
    (queue.id === 0 || data.queueId === 0 ? 0 : undefined)
  const gameType = text(queue.type) ?? text(data.gameType)
  const gameMode =
    text(data.gameMode) ?? text(queue.gameMode) ?? gameType
  const mapId = positiveId(data.mapId) ?? positiveId(queue.mapId)
  const result: LiveSession = {
    phase,
    gameId: positiveId(data.gameId),
    queueId,
    queueName: text(queue.name) ?? text(queue.shortName),
    isRanked: typeof queue.isRanked === "boolean" ? queue.isRanked : undefined,
    mode: modeFor(queueId, gameMode, mapId),
    gameMode,
    gameType,
    mapId,
    benchChampionIds: [],
    allies: [],
    enemies: [],
    updatedAt: Date.now(),
  }

  if (phase === "ChampSelect") {
    const select = await client.request<Record<string, any>>(
      "/lol-champ-select/v1/session",
      requestOptions,
    )
    // Current champ-select sessions expose their own gameId. Prefer the
    // gameflow value when present, but do not wait for InProgress to persist
    // assignments when champ select already identifies the match.
    result.gameId ??= positiveId(select.gameId)
    result.localPlayerCellId = number(select.localPlayerCellId)
    result.rerollsRemaining = number(select.rerollsRemaining)
    result.secondsRemaining = Math.max(0, Math.ceil((number(select.timer?.adjustedTimeLeftInPhase) ?? 0) / 1000))
    // LCU versions expose either numeric ids or champion records on the bench.
    if (Array.isArray(select.benchChampions)) {
      const ids = new Set<number>()
      for (const entry of select.benchChampions) {
        const id = number(entry?.championId ?? entry)
        if (id && Number.isSafeInteger(id) && id > 0) ids.add(id)
      }
      result.benchChampionIds = [...ids]
    }
    result.allies = playerEntries(select.myTeam).map(player)
    result.enemies = playerEntries(select.theirTeam).map(player)

    // Only the local cell identifies the signed-in player. Other cells can
    // be hidden, incomplete, or temporarily duplicated during a draft update.
    const localCell = result.localPlayerCellId
    if (expectedOwner && localCell !== undefined && Number.isSafeInteger(localCell) && localCell >= 0) {
      const locals = result.allies.filter((entry) => entry.cellId === localCell)
      const reported = locals.length === 1 && identifiedPuuid(locals[0].puuid)
      if (reported && reported !== expectedOwner) return { ...idle(), phase, ownerMismatch: true }
    }

    // Ranked champion select intentionally hides teammate identities. In
    // queues where the client shows them, resolve missing Riot IDs through the
    // local summoner endpoint instead of spending Web API requests.
    if (options.resolvePlayerNames !== false && !hidesPlayerNames(result)) {
      result.allies = await resolveNames(
        client,
        result.allies,
        options.requestTimeoutMs,
      )
    }
  } else {
    const teamOne = roster(data.teamOne, 0)
    const teamTwo = roster(data.teamTwo, 100)
    const players = teamOne.length || teamTwo.length
      ? [...teamOne, ...teamTwo]
      : roster(data.playerChampionSelections, 0)
    const fullTeams = teamOne.length === 5 && teamTwo.length === 5
    const soloPractice = players.length === 1 && (queueId === PRACTICE_TOOL_QUEUE_ID ||
      [gameMode, gameType].some((value) => value?.toUpperCase() === "PRACTICETOOL"))
    if (expectedOwner && (fullTeams || soloPractice)) {
      const ids = new Set(players.map((entry) => identifiedPuuid(entry.puuid)))
      // Spectators also lack a roster slot. Only a current-summoner read
      // can confirm an account switch, and partial rosters need no lookup.
      if (ids.size === players.length && !ids.has(undefined) && !ids.has(expectedOwner)) {
        const current = await client.request<{ puuid?: string }>(
          "/lol-summoner/v1/current-summoner", requestOptions,
        ).catch(() => undefined)
        const reported = identifiedPuuid(current?.puuid)
        if (reported && reported !== expectedOwner) return { ...idle(), phase, ownerMismatch: true }
      }
    }
    const localIsTeamTwo = localPuuid && teamTwo.some((entry) => entry.puuid === localPuuid)

    if (localIsTeamTwo) {
      result.allies = teamTwo
      result.enemies = teamOne
    } else {
      // The client normally supplies the local PUUID. Team one is a stable
      // fallback for older payloads where it is absent.
      result.allies = teamOne
      result.enemies = teamTwo
    }

    const local = localPuuid && result.allies.find((entry) => entry.puuid === localPuuid)
    if (local) result.localPlayerCellId = local.cellId

    if (options.resolvePlayerNames !== false) {
      result.allies = await resolveNames(
        client,
        result.allies,
        options.requestTimeoutMs,
      )
      result.enemies = await resolveNames(
        client,
        result.enemies,
        options.requestTimeoutMs,
      )
    }

    // Some older gameflow payloads omit team rosters but retain selections.
    if (result.allies.length === 0 && result.enemies.length === 0) {
      result.allies = options.resolvePlayerNames === false
        ? players
        : await resolveNames(client, players, options.requestTimeoutMs)
      const selectedLocal = localPuuid && result.allies.find(
        (entry) => entry.puuid === localPuuid,
      )
      if (selectedLocal) result.localPlayerCellId = selectedLocal.cellId
    }
  }

  return result
}
