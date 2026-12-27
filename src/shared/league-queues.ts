export const ARENA_QUEUE_IDS = [1700, 1704, 1710, 1740, 1750] as const
export const MAYHEM_QUEUE_IDS = [2400, 2410, 2450, 3270, 3280, 4400] as const
export const URF_QUEUE_IDS = [900, 1900, 3150] as const
export const PRACTICE_TOOL_QUEUE_ID = 3140
export type AugmentMode = "mayhem" | "arena"

interface QueueMetadata {
  gameMode?: string
  queueId?: number
  queueName?: string
  mapId?: number
}

/** A custom lobby can still report the standard CLASSIC game mode. */
export function isCustomOrPractice(session: QueueMetadata & { gameType?: string }) {
  return session.queueId === PRACTICE_TOOL_QUEUE_ID ||
    [session.gameMode, session.gameType].some((value) =>
      /^(PRACTICETOOL|CUSTOM_GAME|CUSTOM)$/i.test(value?.trim() ?? ""))
}

/** The client and Match-V5 may supply different subsets of these fields. */
export function isArenaMatch(match?: QueueMetadata) {
  return match?.gameMode?.toUpperCase() === "CHERRY" || ARENA_QUEUE_IDS.some((id) => match?.queueId === id) ||
    /\barena\b/i.test(match?.queueName ?? "")
}

export function isMayhemMatch(match?: QueueMetadata) {
  // Queue 3500 also advertises KIWI, but runs on map 120.
  return match?.queueId !== 3500 && (!match?.mapId || match.mapId === 12) && (
    match?.gameMode?.toUpperCase().startsWith("KIWI") === true ||
    MAYHEM_QUEUE_IDS.some((id) => match?.queueId === id)
  )
}

export function isUrfMatch(match?: QueueMetadata) {
  return URF_QUEUE_IDS.some((id) => match?.queueId === id) ||
    /URF/i.test(match?.gameMode ?? "") || /URF/i.test(match?.queueName ?? "")
}

interface LiveMap {
  gameMode?: string
  mapNumber?: number
}

export function isLiveArena(game?: LiveMap, session?: QueueMetadata) {
  return game?.mapNumber === 30 || session?.mapId === 30 ||
    isArenaMatch(game) || isArenaMatch(session)
}

/** Only Rift and Howling Abyss have live gold and death-rate assumptions. */
export function liveEstimateMode(game?: LiveMap, session?: QueueMetadata & { mode?: string }) {
  const mapId = game?.mapNumber || session?.mapId
  if (isLiveArena(game, session) || isUrfMatch(game) || isUrfMatch(session) ||
      session?.mode === "urf" || session?.queueId === 3500 ||
      (mapId && mapId !== 11 && mapId !== 12)) return "unsupported"

  // The in-process feed carries a game mode. The LCU can temporarily put a
  // generic queue type in that field, so use it only for positive evidence.
  const mode = game?.gameMode?.toUpperCase()
  if (mode && !/^(?:ARAM|KIWI)/.test(mode) &&
      !["CLASSIC", "JADE", "SWIFTPLAY", "QUICKPLAY"].includes(mode)) return "unsupported"
  if (mapId === 12) return "aram"
  if (mapId === 11) return "rift"
  if (session?.mode === "aram" || session?.mode === "mayhem" || session?.queueId === 450 ||
      isMayhemMatch(session) || isMayhemMatch(game) ||
      mode?.startsWith("ARAM") || session?.gameMode?.toUpperCase().startsWith("ARAM")) return "aram"
  if (mode || session?.mode?.startsWith("sr_") || session?.mode === "league_classic" ||
      /^(CLASSIC|JADE|SWIFTPLAY|QUICKPLAY)$/i.test(session?.gameMode ?? "")) return "rift"
  return undefined
}

/** Arena reports transport sides. Only split real opponents from the local team. */
export function hasLiveTeams(game: LiveMap & {
  allies: readonly { team: string; isLocal: boolean }[]
  enemies: readonly { team: string }[]
}, session?: QueueMetadata) {
  if (isLiveArena(game, session) || game.allies.length > 5 || game.enemies.length > 5) return false
  const local = game.allies.find((player) => player.isLocal)?.team
  const opposing = game.enemies[0]?.team
  return !!local && local !== "UNKNOWN" && !!opposing && opposing !== "UNKNOWN" &&
    local !== opposing && game.allies.every((player) => player.team === local) &&
    game.enemies.every((player) => player.team === opposing)
}
