import { classifyMatch } from "./classify.js"
import { isEligibleMatch } from "./eligibility.js"
import type { QueueInfo } from "./queues.js"
import type { LcuGame, MatchRow } from "./types.js"
import { normalizePosition, POSITION_RESOLVER_VERSION } from "./position.js"

export const LCU_MATCH_MAPPER_VERSION = 4

const int = (value: number | undefined) => Math.trunc(value ?? 0)
const bool = (value: boolean | undefined) => (value ? 1 : 0)

/**
 * Converts a match history game into a database row.
 *
 * Returns `undefined` only when the payload is missing the player's
 * participant entry. Unknown queues are retained in the "other" family.
 */
export function mapMatchRow(
  game: LcuGame,
  puuid: string,
  queue?: QueueInfo,
): MatchRow | undefined {
  const modeInfo = classifyMatch(game, queue)
  if (!modeInfo) return undefined

  const identities = game.participantIdentities ?? []
  const owner = identities.find((entry) => entry.player?.puuid === puuid)
  if (!owner && identities.some((entry) => entry.player?.puuid)) return undefined
  const participant = owner
    ? game.participants?.find((entry) => entry.participantId === owner.participantId)
    : game.participants?.length === 1 ? game.participants[0] : undefined
  if (!participant) return undefined

  const stats = participant.stats

  // Derived from totals rather than the timeline's per-minute deltas, which
  // only cover early windows and are missing from some payloads.
  const minutes = Math.max(1, int(game.gameDuration) / 60)
  const creepScore =
    int(stats.totalMinionsKilled) + int(stats.neutralMinionsKilled)

  return {
    gameId: game.gameId,
    puuid,
    queueId: int(game.queueId),
    gameMode: game.gameMode,
    mode: modeInfo.mode,
    modeFamily: modeInfo.family,
    isRanked: modeInfo.isRanked ? 1 : 0,
    isMatched: isEligibleMatch(game, queue) ? 1 : 0,
    playedAt: int(game.gameCreation),
    durationSecs: int(game.gameDuration),
    gameVersion: game.gameVersion ?? "",
    mapId: int(game.mapId),
    gameType: game.gameType,
    endOfGameResult: game.endOfGameResult,
    durationQuality: "source_reported",
    resolvedPosition: normalizePosition({
      lcuLane: participant.timeline?.lane,
      lcuRole: participant.timeline?.role,
      spell1Id: int(participant.spell1Id),
      spell2Id: int(participant.spell2Id),
    }),
    positionResolverVersion: POSITION_RESOLVER_VERSION,
    championId: int(participant.championId),
    win: bool(stats.win),
    kills: int(stats.kills),
    deaths: int(stats.deaths),
    assists: int(stats.assists),
    champLevel: int(stats.champLevel),
    goldEarned: int(stats.goldEarned),
    damageToChampions: int(stats.totalDamageDealtToChampions),
    damageTaken: int(stats.totalDamageTaken),
    damageSelfMitigated: int(stats.damageSelfMitigated),
    totalHeal: int(stats.totalHeal),
    totalUnitsHealed: int(stats.totalUnitsHealed),
    timeCcingOthers: int(stats.timeCCingOthers),
    largestKillingSpree: int(stats.largestKillingSpree),
    largestMultiKill: int(stats.largestMultiKill),
    doubleKills: int(stats.doubleKills),
    tripleKills: int(stats.tripleKills),
    quadraKills: int(stats.quadraKills),
    pentaKills: int(stats.pentaKills),
    totalMinionsKilled: int(stats.totalMinionsKilled),
    visionScore: int(stats.visionScore),
    endedInSurrender: bool(stats.gameEndedInSurrender),
    endedInEarlySurrender: bool(stats.gameEndedInEarlySurrender),
    lane: participant.timeline?.lane,
    role: participant.timeline?.role,
    neutralMinions: int(stats.neutralMinionsKilled),
    wardsPlaced: int(stats.wardsPlaced),
    wardsKilled: int(stats.wardsKilled),
    controlWards: int(stats.visionWardsBoughtInGame),
    damageObjectives: int(stats.damageDealtToObjectives),
    damageTurrets: int(stats.damageDealtToTurrets),
    turretKills: int(stats.turretKills),
    inhibitorKills: int(stats.inhibitorKills),
    firstBlood: bool(stats.firstBloodKill),
    csPerMin: creepScore / minutes,
    goldPerMin: int(stats.goldEarned) / minutes,
    queueName: modeInfo.queueName,
  }
}
