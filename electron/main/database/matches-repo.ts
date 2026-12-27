import type { Database, Statement } from "better-sqlite3"
import type {
  MatchRow,
  ModeFamily,
  ParticipantRow,
  PerformanceLabel,
  TrackedMode,
} from "../matches/types.js"
import type { StyleAverages } from "../matches/style.js"
import { evaluateMatchLabels, LABEL_EVALUATOR_VERSION } from "../matches/labels.js"
import { optionalMetric } from "../matches/rvi-summary.js"
import { TimelineRepository } from "./timeline-repo.js"
import {
  evaluateRecords,
  type PersonalRecord,
  type RecordContext,
  type RecordParticipant,
} from "../matches/records.js"
import type { CompactTimeline } from "../riot/timeline-mapper.js"
import {
  LEAGUE_CLASSIC_QUEUE_IDS,
  PERSONAL_RECORD_RIFT_QUEUE_IDS,
  RANKED_CLASSIC_QUEUE_ID,
} from "../matches/eligibility.js"
import { MAX_ANALYTIC_MATCH_DURATION_SECS } from "../../../src/helpers/time-contract-core.js"
import { CANONICAL_GRADE_STORAGE_PARTITION } from "../matches/match-grade-recipe.js"
import {
  getCompatibleGradeRecipeSelection,
  getCompatibleRviRecipeSelection,
} from "./grade-recipe-selection.js"

export interface StatsFilter {
  puuid: string
  mode?: TrackedMode
  modes?: TrackedMode[]
  modeFamily?: ModeFamily
  sinceMs?: number
  untilMs?: number
  championIds?: number[]
  roles?: string[]
  excludeQueueIds?: number[]
  excludeLeagueClassic?: boolean
}

export interface StatsSummary {
  games: number
  wins: number
  losses: number
  winRate: number
  avgKills: number
  avgDeaths: number
  avgAssists: number
  kda: number
  avgDamageToChampions: number
  avgDamageTaken: number
  avgGold: number
  avgDurationSecs: number
  pentaKills: number
  currentStreak: number
  longestWinStreak: number
  /** Average frozen-reference grade normal score, or undefined if none. */
  avgGradeScore?: number
  /** Average authoritative Recall score (0-100), or undefined if none. */
  averageRecallScore?: number
  gradedGames: number
}

export interface ChampionStatRow {
  championId: number
  games: number
  wins: number
  winRate: number
  avgKills: number
  avgDeaths: number
  avgAssists: number
  kda: number
  avgDamageToChampions: number
  /** Average frozen-reference grade normal score for this champion. */
  avgGradeScore?: number
  /** Average authoritative Recall score (0-100) for this champion. */
  averageRecallScore?: number
  gradedGames: number
}

/** How many games to read, counting back from the most recent. */
export interface MatchWindow {
  limit?: number
  offset?: number
}

export type { PersonalRecord } from "../matches/records.js"

export interface GradeCount {
  grade: string
  count: number
}

export interface MatchQuery extends StatsFilter {
  modes?: TrackedMode[]
  rankedOnly?: boolean
  result?: "win" | "loss"
  /** Legacy/internal compatibility-score filter. */
  minGradeScore?: number
  /** Authoritative Recall filter (0-100). */
  minRecallScore?: number
  minDurationSecs?: number
  sortBy?: "played_at" | "kda" | "damage" | "grade" | "duration"
  sortDir?: "asc" | "desc"
  bookmarked?: boolean
  hasNotes?: boolean
  tagIds?: number[]
}

export interface MatchPage {
  rows: MatchRow[]
  total: number
  page: number
  pageSize: number
}

function hasAnyGradeRecipeSelection(db: Database): boolean {
  const table = db.prepare(`
    SELECT 1 FROM sqlite_master
    WHERE type = 'table' AND name = 'grade_recipe_selections'
  `).get()
  if (!table) return false
  return !!db.prepare(
    "SELECT 1 FROM grade_recipe_selections WHERE algorithm_version = ? LIMIT 1",
  ).get(CANONICAL_GRADE_STORAGE_PARTITION)
}

/**
 * `undefined` means a pre-selection database where legacy caches remain the
 * only available data; `null` means an incompatible selection whose caches
 * must be hidden; a string is the one exact compatible recipe readers expose.
 */
interface VisibleGradeRecipe {
  storageRecipeId: string
  publicRecipeId: string
}
type GradeRecipeVisibility = VisibleGradeRecipe | null | undefined

function gradeRecipeVisibility(db: Database): GradeRecipeVisibility {
  const selected = getCompatibleGradeRecipeSelection(db)
  if (selected) return {
    storageRecipeId: selected.recipeId,
    publicRecipeId: selected.publicRecipeId,
  }
  return hasAnyGradeRecipeSelection(db) ? null : undefined
}

interface GradeAggregate {
  avgGradeScore?: number
  averageRecallScore?: number
  gradedGames: number
}

/**
 * Account-wide totals from completed, matched games stored by Recall.
 *
 * Player fields come from the owner row in `matches`. Team objectives are
 * deliberately nested because they describe the owner's team, not individual
 * credit, and are only summed where a complete team scoreboard identifies the
 * owner's team.
 */
export interface LifetimeTotals {
  recordedGames: number
  wins: number
  losses: number
  winRate: number
  timePlayedSecs: number
  championTakedowns: number
  kills: number
  deaths: number
  assists: number
  largestKillingSpree: number
  largestMultiKill: number
  doubleKills: number
  tripleKills: number
  quadraKills: number
  surrenders: number
  earlySurrenders: number
  totalCs: number
  damageToChampions: number
  damageTaken: number
  damageSelfMitigated: number
  totalHeal: number
  totalUnitsHealed: number
  crowdControlSecs: number
  goldEarned: number
  visionScore: number
  wardsPlaced: number
  wardsKilled: number
  controlWards: number
  neutralObjectiveDamage: number
  structureDamage: number
  turretKills: number
  inhibitorKills: number
  firstBloods: number
  pentaKills: number
  detailContext: {
    measuredGames: number
    neutralMinions: number
    goldSpent: number
    totalDamageDealt: number
    magicDamageToChampions: number
    physicalDamageToChampions: number
    trueDamageToChampions: number
    controlWardsPurchased: number
    teammateHealing: number
    teammateShielding: number
    longestLifeSecs: number
  }
  teamContext: {
    measuredGames: number
    dragons: number
    barons: number
    heralds: number
    voidGrubs: number
    turrets: number
    inhibitors: number
  }
}

/**
 * Aggregate immutable owner results for the exact recipe selected by Recall.
 * The scoped CTE keeps the existing filter contract without trusting the
 * denormalized match Grade cache for any returned Grade value.
 */
function selectedRecipeGradeAggregate(
  db: Database,
  clause: string,
  params: Array<string | number>,
  recipeId: string,
): GradeAggregate {
  const row = db.prepare(`
    WITH scoped_matches AS (
      SELECT game_id AS scoped_game_id, puuid AS scoped_puuid
      FROM matches ${clause}
    )
    SELECT AVG(r.grade_score) AS avgGradeScore,
           AVG(r.role_fit_score) AS averageRecallScore,
           COUNT(r.role_fit_score) AS gradedGames
    FROM scoped_matches sm
    JOIN match_grade_attempts a
      ON a.game_id = sm.scoped_game_id AND a.puuid = sm.scoped_puuid
     AND a.algorithm_version = ?
     AND a.recipe_id = ?
     AND a.grade_status = 'ready'
     AND a.owner_participant_id IS NOT NULL
    JOIN match_grade_results r
      ON r.game_id = a.game_id AND r.puuid = a.puuid
     AND r.participant_id = a.owner_participant_id
     AND r.algorithm_version = a.algorithm_version
     AND r.recipe_id = a.recipe_id
     AND r.grade_status = 'ready'
     AND r.role_fit_score IS NOT NULL
     AND a.role_fit_score = r.role_fit_score
  `).get(...params, CANONICAL_GRADE_STORAGE_PARTITION, recipeId) as {
    avgGradeScore: number | null
    averageRecallScore: number | null
    gradedGames: number
  }
  return {
    avgGradeScore: row.avgGradeScore ?? undefined,
    averageRecallScore: row.averageRecallScore ?? undefined,
    gradedGames: row.gradedGames,
  }
}

function selectedRecipeChampionGrades(
  db: Database,
  clause: string,
  params: Array<string | number>,
  recipeId: string,
): Map<number, GradeAggregate> {
  const rows = db.prepare(`
    WITH scoped_matches AS (
      SELECT game_id AS scoped_game_id, puuid AS scoped_puuid,
             champion_id AS scoped_champion_id
      FROM matches ${clause}
    )
    SELECT sm.scoped_champion_id AS championId,
           AVG(r.grade_score) AS avgGradeScore,
           AVG(r.role_fit_score) AS averageRecallScore,
           COUNT(r.role_fit_score) AS gradedGames
    FROM scoped_matches sm
    JOIN match_grade_attempts a
      ON a.game_id = sm.scoped_game_id AND a.puuid = sm.scoped_puuid
     AND a.algorithm_version = ?
     AND a.recipe_id = ?
     AND a.grade_status = 'ready'
     AND a.owner_participant_id IS NOT NULL
    JOIN match_grade_results r
      ON r.game_id = a.game_id AND r.puuid = a.puuid
     AND r.participant_id = a.owner_participant_id
     AND r.algorithm_version = a.algorithm_version
     AND r.recipe_id = a.recipe_id
     AND r.grade_status = 'ready'
     AND r.role_fit_score IS NOT NULL
     AND a.role_fit_score = r.role_fit_score
    GROUP BY sm.scoped_champion_id
  `).all(...params, CANONICAL_GRADE_STORAGE_PARTITION, recipeId) as Array<{
    championId: number
    avgGradeScore: number | null
    averageRecallScore: number | null
    gradedGames: number
  }>
  return new Map(rows.map((row) => [row.championId, {
    avgGradeScore: row.avgGradeScore ?? undefined,
    averageRecallScore: row.averageRecallScore ?? undefined,
    gradedGames: row.gradedGames,
  }]))
}

function selectedRecipeGradeDistribution(
  db: Database,
  clause: string,
  params: Array<string | number>,
  recipeId: string,
): GradeCount[] {
  return db.prepare(`
    WITH scoped_matches AS (
      SELECT game_id AS scoped_game_id, puuid AS scoped_puuid
      FROM matches ${clause}
    )
    SELECT r.grade, COUNT(*) AS count
    FROM scoped_matches sm
    JOIN match_grade_attempts a
      ON a.game_id = sm.scoped_game_id AND a.puuid = sm.scoped_puuid
     AND a.algorithm_version = ?
     AND a.recipe_id = ?
     AND a.grade_status = 'ready'
     AND a.owner_participant_id IS NOT NULL
    JOIN match_grade_results r
      ON r.game_id = a.game_id AND r.puuid = a.puuid
     AND r.participant_id = a.owner_participant_id
     AND r.algorithm_version = a.algorithm_version
     AND r.recipe_id = a.recipe_id
     AND r.grade_status = 'ready'
     AND r.role_fit_score IS NOT NULL
     AND a.role_fit_score = r.role_fit_score
    GROUP BY r.grade
  `).all(...params, CANONICAL_GRADE_STORAGE_PARTITION, recipeId) as GradeCount[]
}


const COLUMNS = [
  "game_id",
  "puuid",
  "queue_id",
  "game_mode",
  "mode",
  "is_matched",
  "played_at",
  "duration_secs",
  "game_version",
  "map_id",
  "game_type",
  "game_end_timestamp",
  "end_of_game_result",
  "owner_eligible_for_progression",
  "duration_quality",
  "resolved_position",
  "position_resolver_version",
  "champion_id",
  "win",
  "kills",
  "deaths",
  "assists",
  "champ_level",
  "gold_earned",
  "damage_to_champions",
  "damage_taken",
  "damage_self_mitigated",
  "total_heal",
  "total_units_healed",
  "time_ccing_others",
  "largest_killing_spree",
  "largest_multi_kill",
  "double_kills",
  "triple_kills",
  "quadra_kills",
  "penta_kills",
  "total_minions_killed",
  "vision_score",
  "ended_in_surrender",
  "ended_in_early_surrender",
  "mode_family",
  "is_ranked",
  "lane",
  "role",
  "neutral_minions",
  "wards_placed",
  "wards_killed",
  "control_wards",
  "damage_objectives",
  "damage_turrets",
  "turret_kills",
  "inhibitor_kills",
  "first_blood",
  "cs_per_min",
  "gold_per_min",
  "queue_name",
  "riot_match_id",
] as const

const insertSql = (columns: readonly string[]) => `
  INSERT OR IGNORE INTO matches (${columns.join(", ")})
  VALUES (${columns.map(() => "?").join(", ")})
`

// Recalculate both cached rates from the same totals and denominator as the
// stored match. An overlapping import can change the duration independently
// of the original scoreboard. Older databases may already have stale caches.
const durationAndRatesSql = `
  (duration_secs, cs_per_min, gold_per_min) = (
    SELECT seconds,
           CASE WHEN seconds > 0 THEN (total_minions_killed + neutral_minions) * 60.0 / seconds ELSE cs_per_min END,
           CASE WHEN seconds > 0 THEN gold_earned * 60.0 / seconds ELSE gold_per_min END
    FROM (SELECT COALESCE(?, matches.duration_secs) AS seconds)
  )
`

function toValues(row: MatchRow) {
  return [
    row.gameId,
    row.puuid,
    row.queueId,
    row.gameMode,
    row.mode,
    row.isMatched,
    row.playedAt,
    row.durationSecs,
    row.gameVersion,
    row.mapId ?? null,
    row.gameType ?? null,
    row.gameEndTimestamp ?? null,
    row.endOfGameResult ?? null,
    row.ownerEligibleForProgression ?? null,
    row.durationQuality ?? null,
    row.resolvedPosition ?? null,
    row.positionResolverVersion ?? null,
    row.championId,
    row.win,
    row.kills,
    row.deaths,
    row.assists,
    row.champLevel,
    row.goldEarned,
    row.damageToChampions,
    row.damageTaken,
    row.damageSelfMitigated,
    row.totalHeal,
    row.totalUnitsHealed,
    row.timeCcingOthers,
    row.largestKillingSpree,
    row.largestMultiKill,
    row.doubleKills,
    row.tripleKills,
    row.quadraKills,
    row.pentaKills,
    row.totalMinionsKilled,
    row.visionScore,
    row.endedInSurrender,
    row.endedInEarlySurrender,
    row.modeFamily,
    row.isRanked,
    row.lane ?? null,
    row.role ?? null,
    row.neutralMinions,
    row.wardsPlaced,
    row.wardsKilled,
    row.controlWards,
    row.damageObjectives,
    row.damageTurrets,
    row.turretKills,
    row.inhibitorKills,
    row.firstBlood,
    row.csPerMin,
    row.goldPerMin,
    row.queueName ?? null,
    row.riotMatchId ?? null,
  ]
}

export class MatchesRepository {
  private readonly insertStatement: Statement
  private readonly insertColumnIndexes: number[]
  private readonly enrichStatement?: Statement
  private readonly repairDurationStatement?: Statement
  private recordsRevision?: string
  private readonly recordsByFilter = new Map<string, PersonalRecord[]>()

  constructor(private readonly db: Database) {
    // Migration tests intentionally construct the repository against an
    // historical schema, insert representative rows, then resume migrations.
    // Prepare against the columns actually present so newly-added source facts
    // do not make those upgrade paths impossible to exercise.
    const available = new Set((db.pragma("table_info(matches)") as { name: string }[])
      .map((column) => column.name))
    this.insertColumnIndexes = COLUMNS.flatMap((column, index) =>
      available.has(column) ? [index] : [])
    const insertColumns = this.insertColumnIndexes.map((index) => COLUMNS[index])
    this.insertStatement = db.prepare(insertSql(insertColumns))
    const enrichmentColumns = [
      "map_id", "game_type", "game_end_timestamp", "end_of_game_result",
      "owner_eligible_for_progression", "duration_secs", "duration_quality", "resolved_position",
      "position_resolver_version", "queue_name", "riot_match_id",
      "total_minions_killed", "neutral_minions", "gold_earned", "cs_per_min", "gold_per_min",
    ]
    if (!enrichmentColumns.every((column) => available.has(column))) return
    this.repairDurationStatement = db.prepare(`
      UPDATE matches SET ${durationAndRatesSql}, duration_quality = 'source_reported'
      WHERE game_id = ? AND puuid = ? AND champion_id = ? AND riot_match_id IS NULL
        AND (duration_secs <= 0 OR duration_secs > ${MAX_ANALYTIC_MATCH_DURATION_SECS})
        AND COALESCE(duration_quality, 'legacy') NOT IN ('verified', 'inconsistent')
    `)
    this.enrichStatement = db.prepare(`
      UPDATE matches SET
        map_id = COALESCE(?, map_id),
        game_type = COALESCE(?, game_type),
        game_end_timestamp = COALESCE(?, game_end_timestamp),
        end_of_game_result = COALESCE(?, end_of_game_result),
        owner_eligible_for_progression = COALESCE(?, owner_eligible_for_progression),
        ${durationAndRatesSql},
        duration_quality = CASE
          WHEN ? IS NOT NULL THEN COALESCE(?, duration_quality)
          WHEN ? = 'verified' OR duration_quality IS NULL THEN COALESCE(?, duration_quality)
          ELSE duration_quality END,
        resolved_position = CASE
          WHEN ? IS NOT NULL AND ? <> 'UNKNOWN' THEN ?
          ELSE resolved_position END,
        position_resolver_version = CASE
          WHEN ? IS NOT NULL AND ? <> 'UNKNOWN' THEN COALESCE(?, position_resolver_version)
          ELSE position_resolver_version END,
        queue_name = COALESCE(?, queue_name),
        riot_match_id = COALESCE(?, riot_match_id)
      WHERE game_id = ? AND puuid = ?
    `)
  }

  /**
   * Stores matches, skipping any already recorded.
   *
   * Sync repeatedly re-reads the client's rolling 20-game window, so the same
   * games arrive many times. `INSERT OR IGNORE` against the
   * `(game_id, puuid)` primary key makes that free.
   *
   * @returns how many rows were newly stored.
   */
  insertMany(rows: MatchRow[]): number {
    return this.storeSummaries(rows).inserted
  }

  storeSummaries(rows: MatchRow[]) {
    if (rows.length === 0) return { inserted: 0, repairedDurations: 0 }

    const insertAll = this.db.transaction((batch: MatchRow[]) => {
      let inserted = 0
      let repairedDurations = 0
      for (const row of batch) {
        const values = toValues(row)
        const created = this.insertStatement.run(
          this.insertColumnIndexes.map((index) => values[index]),
        ).changes
        inserted += created
        // League sometimes publishes a zero-duration summary before the
        // game result settles. Practice games never receive a scored lobby
        // to reconcile this value, so accept a usable later summary once.
        if (!created && !row.riotMatchId && row.durationQuality === "source_reported" &&
            Number.isSafeInteger(row.durationSecs) && row.durationSecs > 0 &&
            row.durationSecs <= MAX_ANALYTIC_MATCH_DURATION_SECS) {
          repairedDurations += this.repairDurationStatement?.run(
            row.durationSecs, row.gameId, row.puuid, row.championId,
          ).changes ?? 0
        }
        const replacementDuration = row.riotMatchId != null ? row.durationSecs : null
        this.enrichStatement?.run(
          row.mapId || null,
          row.gameType || null,
          row.gameEndTimestamp ?? null,
          row.endOfGameResult ?? null,
          row.ownerEligibleForProgression ?? null,
          replacementDuration,
          row.riotMatchId ?? null,
          row.durationQuality ?? null,
          row.durationQuality ?? null,
          row.durationQuality ?? null,
          row.resolvedPosition ?? null,
          row.resolvedPosition ?? null,
          row.resolvedPosition ?? null,
          row.resolvedPosition ?? null,
          row.resolvedPosition ?? null,
          row.positionResolverVersion ?? null,
          row.queueName ?? null,
          row.riotMatchId ?? null,
          row.gameId,
          row.puuid,
        )
      }
      return { inserted, repairedDurations }
    })

    return insertAll(rows)
  }

  countMatches(puuid: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS total FROM matches WHERE puuid = ?")
      .get(puuid) as { total: number }

    return row.total
  }

  getMatch(gameId: number, puuid: string): MatchRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM matches WHERE game_id = ? AND puuid = ?")
      .get(gameId, puuid) as Record<string, never> | undefined
    return row ? toMatchRow(row, gradeRecipeVisibility(this.db)) : undefined
  }

  hasPendingGrade(gameId: number, puuid: string): boolean {
    return Boolean(this.db.prepare(
      "SELECT 1 FROM pending_match_grades WHERE game_id = ? AND puuid = ?",
    ).get(gameId, puuid))
  }

  /** A prior attempt is sufficient unless the lobby or timeline changed. */
  missingLobbyGrades(puuid: string, completeLobbyIds: number[]): number[] {
    if (!completeLobbyIds.length) return []
    const selected = getCompatibleGradeRecipeSelection(this.db)
    if (!selected || !getCompatibleRviRecipeSelection(this.db, selected)) return []
    // Drive both primary-key lookups from the short client window. A mode
    // filter plus IN here makes SQLite scan the owner's full mode history.
    const requested = [...new Set(completeLobbyIds)]
    const rows = this.db.prepare(`
      WITH requested(game_id) AS (VALUES ${requested.map(() => "(?)").join(", ")})
      SELECT m.game_id AS gameId FROM requested
      JOIN matches m ON m.game_id = requested.game_id AND m.puuid = ?
      WHERE m.is_matched = 1 AND m.mode_family IN ('sr', 'aram', 'classic')
        AND (
          EXISTS (
            SELECT 1 FROM pending_match_grades p
            WHERE p.game_id = m.game_id AND p.puuid = m.puuid
          ) OR NOT EXISTS (
            SELECT 1 FROM match_grade_attempts a
            WHERE a.game_id = m.game_id AND a.puuid = m.puuid
              AND a.algorithm_version = ? AND a.recipe_id = ?
              AND a.grade_status <> 'incomplete_lobby'
          )
        )
    `).all(...requested, puuid, selected.algorithmVersion, selected.recipeId) as { gameId: number }[]
    return rows.map((row) => row.gameId)
  }

  /**
   * Reconciles the LCU history summary duration with its independently fetched
   * full-scoreboard duration before any per-minute observations are graded.
   * A conflict is retained as evidence and fails grade eligibility; a valid
   * detail may repair an invalid/missing summary, but never hides a conflict
   * between two valid source values.
   */
  reconcileLcuDetailDuration(
    gameId: number,
    puuid: string,
    rawDetailDuration: unknown,
  ): MatchRow["durationQuality"] | undefined {
    const detailDuration = typeof rawDetailDuration === "number" &&
        Number.isFinite(rawDetailDuration)
      ? Math.trunc(rawDetailDuration)
      : null
    const detailValid = detailDuration !== null &&
      Number.isSafeInteger(detailDuration) && detailDuration > 0 &&
      detailDuration <= MAX_ANALYTIC_MATCH_DURATION_SECS

    const reconcile = this.db.transaction(() => {
      const row = this.db.prepare(`
        SELECT duration_secs AS durationSecs
        FROM matches WHERE game_id = ? AND puuid = ?
      `).get(gameId, puuid) as { durationSecs: number } | undefined
      if (!row) return undefined

      const summaryValid = Number.isSafeInteger(row.durationSecs) &&
        row.durationSecs > 0 && row.durationSecs <= MAX_ANALYTIC_MATCH_DURATION_SECS
      let quality: NonNullable<MatchRow["durationQuality"]>
      let duration = row.durationSecs
      if (!detailValid) {
        quality = "invalid"
      } else if (!summaryValid) {
        duration = detailDuration
        quality = "source_reported"
      } else if (Math.abs(row.durationSecs - detailDuration) > 2) {
        quality = "inconsistent"
      } else {
        quality = "verified"
      }
      this.db.prepare(`
        UPDATE matches SET ${durationAndRatesSql}, duration_quality = ?
        WHERE game_id = ? AND puuid = ?
      `).run(duration, quality, gameId, puuid)
      return quality
    })
    return reconcile.immediate()
  }

  setRiotMatchId(gameId: number, puuid: string, riotMatchId: string) {
    this.db
      .prepare(
        "UPDATE matches SET riot_match_id = ? WHERE game_id = ? AND puuid = ?",
      )
      .run(riotMatchId, gameId, puuid)
  }

  needsLabelEvaluation(
    gameId: number,
    puuid: string,
    evaluatorVersion = LABEL_EVALUATOR_VERSION,
  ): boolean {
    const row = this.db.prepare(
      `SELECT evaluator_version AS evaluatorVersion, status
       FROM match_label_evaluations
       WHERE game_id = ? AND puuid = ?`,
    ).get(gameId, puuid) as
      | { evaluatorVersion: number; status: "ready" | "unavailable" }
      | undefined

    return !row || row.evaluatorVersion < evaluatorVersion
  }

  markLabelsUnavailable(
    gameId: number,
    puuid: string,
    evaluatorVersion = LABEL_EVALUATOR_VERSION,
    now = Date.now(),
  ) {
    const mark = this.db.transaction(() => {
      this.db.prepare(
        "DELETE FROM match_performance_labels WHERE game_id = ? AND puuid = ?",
      ).run(gameId, puuid)
      this.db.prepare(
        `INSERT INTO match_label_evaluations
         (game_id, puuid, evaluator_version, source, status, evaluated_at)
         VALUES (?, ?, ?, 'match_v5', 'unavailable', ?)
         ON CONFLICT(game_id, puuid) DO UPDATE SET
           evaluator_version = excluded.evaluator_version,
           source = excluded.source,
           status = excluded.status,
           evaluated_at = excluded.evaluated_at`,
      ).run(gameId, puuid, evaluatorVersion, now)
    })
    mark()
  }

  /** Re-evaluate against the same authoritative timeline used by grading.
   * A detail retry can arrive after either source has already supplied it. */
  refreshPerformanceLabels(match: MatchRow, participants: ParticipantRow[]) {
    const player = participants.find((row) => row.isPlayer === 1)
    if (!player) return []
    const timeline = match.modeFamily === "sr" || match.modeFamily === "classic"
      ? new TimelineRepository(this.db).selected(match.gameId, match.puuid)?.summary
      : undefined
    const labels = evaluateMatchLabels({
      match, player, participants, timeline,
    })
    this.replacePerformanceLabels(match.gameId, match.puuid, labels)
    return labels
  }

  /** Upgrade only visible cards, reusing the scoreboards loaded for the page. */
  refreshMatchCardLabels<T extends MatchRow & { participants: ParticipantRow[] }>(cards: T[]): T[] {
    if (!cards.length) return cards
    const stale = this.db.prepare(
      `SELECT card.key AS pageIndex FROM json_each(?) card
       WHERE NOT EXISTS (
         SELECT 1 FROM match_label_evaluations e
         WHERE e.game_id = json_extract(card.value, '$.gameId')
           AND e.puuid = json_extract(card.value, '$.puuid')
           AND e.evaluator_version >= ?
       )`,
    ).all(JSON.stringify(cards.map(({ gameId, puuid }) => ({ gameId, puuid }))),
      LABEL_EVALUATOR_VERSION) as Array<{ pageIndex: number }>
    if (!stale.length) return cards
    const updated = cards.slice()
    this.db.transaction(() => {
      for (const { pageIndex } of stale) {
        const card = cards[pageIndex]
        const labels = this.refreshPerformanceLabels(card, card.participants)
        updated[pageIndex] = { ...card, labelNames: labels.length ? labels.map((label) => label.name) : undefined }
      }
    }).immediate()
    return updated
  }

  replacePerformanceLabels(
    gameId: number,
    puuid: string,
    labels: PerformanceLabel[],
    evaluatorVersion = LABEL_EVALUATOR_VERSION,
    now = Date.now(),
  ) {
    const replace = this.db.transaction(() => {
      this.db.prepare(
        "DELETE FROM match_performance_labels WHERE game_id = ? AND puuid = ?",
      ).run(gameId, puuid)

      const insert = this.db.prepare(
        `INSERT INTO match_performance_labels
         (game_id, puuid, label_id, name, category, polarity, tooltip,
          evidence_json, source, confidence, priority, evaluator_version,
          created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const label of labels) {
        insert.run(
          gameId,
          puuid,
          label.id,
          label.name,
          label.category,
          label.polarity,
          label.tooltip,
          JSON.stringify(label.evidence),
          label.source,
          label.confidence,
          label.priority,
          evaluatorVersion,
          now,
        )
      }

      this.db.prepare(
        `INSERT INTO match_label_evaluations
         (game_id, puuid, evaluator_version, source, status, evaluated_at)
         VALUES (?, ?, ?, ?, 'ready', ?)
         ON CONFLICT(game_id, puuid) DO UPDATE SET
           evaluator_version = excluded.evaluator_version,
           source = excluded.source,
           status = excluded.status,
           evaluated_at = excluded.evaluated_at`,
      ).run(
        gameId,
        puuid,
        evaluatorVersion,
        labels.some((label) => label.source === "timeline") ? "timeline" : "match_v5",
        now,
      )
    })
    replace()
  }

  getPerformanceLabels(gameId: number, puuid: string): PerformanceLabel[] {
    const rows = this.db.prepare(
      `SELECT label_id AS id, name, category, polarity, tooltip,
              evidence_json AS evidenceJson, source, confidence, priority
       FROM match_performance_labels
       WHERE game_id = ? AND puuid = ? AND evaluator_version = ?
       ORDER BY priority DESC, label_id`,
    ).all(gameId, puuid, LABEL_EVALUATOR_VERSION) as Array<Omit<PerformanceLabel, "evidence"> & {
      evidenceJson: string
    }>

    return rows.map(({ evidenceJson, ...row }) => {
      try {
        return { ...row, evidence: JSON.parse(evidenceJson) }
      } catch {
        return { ...row, evidence: {} }
      }
    })
  }

  hasCompleteMatch(gameId: number, puuid: string): boolean {
    const row = this.db
      .prepare(
        `SELECT riot_match_id AS riotMatchId
         FROM matches WHERE game_id = ? AND puuid = ? LIMIT 1`,
      )
      .get(gameId, puuid) as
      | { riotMatchId: string | null }
      | undefined

    // A grade is a derived product, not evidence that Match-V5 source facts
    // were captured. The durable Riot match identity is installed by the
    // Match-V5 mapper; an LCU-only lobby has none and is enriched once.
    return row?.riotMatchId != null
  }

  getOldestPlayedAt(puuid: string): number | undefined {
    const row = this.db
      .prepare("SELECT MIN(played_at) AS oldest FROM matches WHERE puuid = ?")
      .get(puuid) as { oldest: number | null }

    return row.oldest ?? undefined
  }

  /**
   * How often each grade was earned.
   *
   * Takes the same query as the match list so a page can describe exactly the
   * games it is showing, right down to a single champion.
   */
  getGradeDistribution(query: MatchQuery): GradeCount[] {
    const visibility = gradeRecipeVisibility(this.db)
    const { clause, params } = buildQuery(query, visibility)

    if (visibility) {
      return selectedRecipeGradeDistribution(
        this.db,
        clause,
        params,
        visibility.storageRecipeId,
      )
    }
    if (visibility === null) return []

    return this.db
      .prepare(
        `SELECT grade, COUNT(*) AS count FROM matches ${clause}
           AND grade IS NOT NULL AND role_fit_score IS NOT NULL
         GROUP BY grade`,
      )
      .all(...params) as GradeCount[]
  }

  /**
   * Aggregate statistics for a set of matches.
   *
   * It accepts the same query the match list uses, so a page can show totals
   * that describe exactly the games it is displaying.
   */
  getSummary(query: MatchQuery): StatsSummary {
    const visibility = gradeRecipeVisibility(this.db)
    const { clause, params } = buildQuery(query, visibility)

    const totals = this.db
      .prepare(
        `SELECT
           COUNT(*)                  AS games,
           COALESCE(SUM(win), 0)     AS wins,
           COALESCE(SUM(kills), 0)   AS kills,
           COALESCE(SUM(deaths), 0)  AS deaths,
           COALESCE(SUM(assists), 0) AS assists,
           COALESCE(AVG(kills), 0)   AS avgKills,
           COALESCE(AVG(deaths), 0)  AS avgDeaths,
           COALESCE(AVG(assists), 0) AS avgAssists,
           COALESCE(AVG(damage_to_champions), 0) AS avgDamageToChampions,
           COALESCE(AVG(damage_taken), 0)        AS avgDamageTaken,
           COALESCE(AVG(gold_earned), 0)         AS avgGold,
           COALESCE(AVG(duration_secs), 0)       AS avgDurationSecs,
           COALESCE(SUM(penta_kills), 0)         AS pentaKills,
           AVG(CASE WHEN role_fit_score IS NOT NULL THEN grade_score END)
                                                 AS avgGradeScore,
           AVG(role_fit_score)                   AS averageRecallScore,
           COUNT(role_fit_score)                 AS gradedGames
         FROM matches ${clause}`,
      )
      .get(...params) as Record<string, number>

    const results = this.db
      .prepare(
        `SELECT win FROM matches ${clause} ORDER BY played_at DESC, game_id DESC`,
      )
      .all(...params) as { win: number }[]

    const games = totals.games
    const gradeAggregate = visibility
      ? selectedRecipeGradeAggregate(
          this.db,
          clause,
          params,
          visibility.storageRecipeId,
        )
      : visibility === null
        ? { gradedGames: 0 }
        : {
          avgGradeScore: totals.avgGradeScore ?? undefined,
          averageRecallScore: totals.averageRecallScore ?? undefined,
          gradedGames: totals.gradedGames,
        }

    return {
      games,
      wins: totals.wins,
      losses: games - totals.wins,
      winRate: games === 0 ? 0 : totals.wins / games,
      avgKills: totals.avgKills,
      avgDeaths: totals.avgDeaths,
      avgAssists: totals.avgAssists,
      kda: computeKda(totals.kills, totals.deaths, totals.assists),
      avgDamageToChampions: totals.avgDamageToChampions,
      avgDamageTaken: totals.avgDamageTaken,
      avgGold: totals.avgGold,
      avgDurationSecs: totals.avgDurationSecs,
      pentaKills: totals.pentaKills,
      avgGradeScore: gradeAggregate.avgGradeScore,
      averageRecallScore: gradeAggregate.averageRecallScore,
      gradedGames: gradeAggregate.gradedGames,
      currentStreak: computeCurrentStreak(results.map((row) => row.win === 1)),
      longestWinStreak: computeLongestWinStreak(
        results.map((row) => row.win === 1),
      ),
    }
  }

  /**
   * Lifetime archive across every completed matched game stored for an account.
   * This is intentionally unfiltered: mode-specific records live separately,
   * while this contract answers the Progress page's lifetime-total question.
   */
  getLifetimeTotals(puuid: string): LifetimeTotals {
    const player = this.db.prepare(`
      SELECT COUNT(*) AS recordedGames,
             COALESCE(SUM(win), 0) AS wins,
             COALESCE(SUM(duration_secs), 0) AS timePlayedSecs,
             COALESCE(SUM(kills + assists), 0) AS championTakedowns,
             COALESCE(SUM(kills), 0) AS kills,
             COALESCE(SUM(deaths), 0) AS deaths,
             COALESCE(SUM(assists), 0) AS assists,
             COALESCE(MAX(largest_killing_spree), 0) AS largestKillingSpree,
             COALESCE(MAX(largest_multi_kill), 0) AS largestMultiKill,
             COALESCE(SUM(double_kills), 0) AS doubleKills,
             COALESCE(SUM(triple_kills), 0) AS tripleKills,
             COALESCE(SUM(quadra_kills), 0) AS quadraKills,
             COALESCE(SUM(ended_in_surrender), 0) AS surrenders,
             COALESCE(SUM(ended_in_early_surrender), 0) AS earlySurrenders,
             COALESCE(SUM(total_minions_killed), 0) AS laneMinions,
             COALESCE(SUM(damage_to_champions), 0) AS damageToChampions,
             COALESCE(SUM(damage_taken), 0) AS damageTaken,
             COALESCE(SUM(damage_self_mitigated), 0) AS damageSelfMitigated,
             COALESCE(SUM(total_heal), 0) AS totalHeal,
             COALESCE(SUM(total_units_healed), 0) AS totalUnitsHealed,
             COALESCE(SUM(time_ccing_others), 0) AS crowdControlSecs,
             COALESCE(SUM(gold_earned), 0) AS goldEarned,
             COALESCE(SUM(vision_score), 0) AS visionScore,
             COALESCE(SUM(wards_placed), 0) AS wardsPlaced,
             COALESCE(SUM(wards_killed), 0) AS wardsKilled,
             COALESCE(SUM(control_wards), 0) AS controlWards,
             COALESCE(SUM(MAX(0, damage_objectives - damage_turrets)), 0)
               AS neutralObjectiveDamage,
             COALESCE(SUM(damage_turrets), 0) AS structureDamage,
             COALESCE(SUM(turret_kills), 0) AS turretKills,
             COALESCE(SUM(inhibitor_kills), 0) AS inhibitorKills,
             COALESCE(SUM(first_blood), 0) AS firstBloods,
             COALESCE(SUM(penta_kills), 0) AS pentaKills
      FROM matches
      WHERE puuid = ? AND is_matched = 1 AND duration_secs > 0
    `).get(puuid) as Omit<LifetimeTotals, "losses" | "winRate" | "totalCs" | "detailContext" | "teamContext"> & {
      laneMinions: number
    }

    // Statistics added after Recall's first database version are summed only
    // from games with an owner participant row. The UI reports this measured
    // game count instead of pretending migrated zero defaults were observed.
    const detailContext = this.db.prepare(`
      WITH owner_detail AS (
        SELECT p.game_id,
               MAX(p.neutral_minions) AS neutralMinions,
               MAX(p.gold_spent) AS goldSpent,
               MAX(p.total_damage_dealt) AS totalDamageDealt,
               MAX(p.magic_damage_to_champions) AS magicDamageToChampions,
               MAX(p.physical_damage_to_champions) AS physicalDamageToChampions,
               MAX(p.true_damage_to_champions) AS trueDamageToChampions,
               MAX(p.control_wards_purchased) AS controlWardsPurchased,
               MAX(p.total_heals_on_teammates) AS teammateHealing,
               MAX(p.total_damage_shielded_on_teammates) AS teammateShielding,
               MAX(p.longest_time_living) AS longestLifeSecs,
               MAX(p.wards_placed) AS wardsPlaced,
               MAX(p.wards_killed) AS wardsKilled,
               MAX(p.control_wards) AS controlWards,
               MAX(MAX(0, p.damage_objectives - p.damage_turrets)) AS neutralObjectiveDamage,
               MAX(p.damage_turrets) AS structureDamage,
               MAX(p.turret_kills) AS turretKills,
               MAX(p.inhibitor_kills) AS inhibitorKills,
               MAX(p.first_blood) AS firstBloods
        FROM match_participants p
        JOIN matches m ON m.game_id = p.game_id AND m.puuid = p.puuid
        WHERE p.puuid = ? AND p.is_player = 1
          -- Original archive rows were migrated with zero-filled detail
          -- columns and detail_version = 0. Those values are unavailable,
          -- not observed zeroes, so they cannot enter detailed totals.
          AND p.detail_version > 0
          AND m.is_matched = 1 AND m.duration_secs > 0
        GROUP BY p.game_id
      )
      SELECT COUNT(*) AS measuredGames,
             COALESCE(SUM(neutralMinions), 0) AS neutralMinions,
             COALESCE(SUM(goldSpent), 0) AS goldSpent,
             COALESCE(SUM(totalDamageDealt), 0) AS totalDamageDealt,
             COALESCE(SUM(magicDamageToChampions), 0) AS magicDamageToChampions,
             COALESCE(SUM(physicalDamageToChampions), 0) AS physicalDamageToChampions,
             COALESCE(SUM(trueDamageToChampions), 0) AS trueDamageToChampions,
             COALESCE(SUM(controlWardsPurchased), 0) AS controlWardsPurchased,
             COALESCE(SUM(teammateHealing), 0) AS teammateHealing,
             COALESCE(SUM(teammateShielding), 0) AS teammateShielding,
             COALESCE(MAX(longestLifeSecs), 0) AS longestLifeSecs,
             COALESCE(SUM(wardsPlaced), 0) AS wardsPlaced,
             COALESCE(SUM(wardsKilled), 0) AS wardsKilled,
             COALESCE(SUM(controlWards), 0) AS controlWards,
             COALESCE(SUM(neutralObjectiveDamage), 0) AS neutralObjectiveDamage,
             COALESCE(SUM(structureDamage), 0) AS structureDamage,
             COALESCE(SUM(turretKills), 0) AS turretKills,
             COALESCE(SUM(inhibitorKills), 0) AS inhibitorKills,
             COALESCE(SUM(firstBloods), 0) AS firstBloods
      FROM owner_detail
    `).get(puuid) as LifetimeTotals["detailContext"] & Pick<LifetimeTotals,
      "wardsPlaced" | "wardsKilled" | "controlWards" | "neutralObjectiveDamage" |
      "structureDamage" | "turretKills" | "inhibitorKills" | "firstBloods">

    // Team totals require a proven standard scoreboard: one ten-player/two-team
    // capture, five distinct participants per side, two persisted team rows,
    // and one owner whose team maps to exactly one of them. Partial or legacy
    // rows remain stored, but they cannot turn missing team context into zeroes.
    const team = this.db.prepare(`
      WITH scoped_matches AS (
        SELECT game_id
        FROM matches
        WHERE puuid = ? AND is_matched = 1 AND duration_secs > 0
      ), participant_team_shapes AS (
        SELECT sm.game_id, p.team_id,
               COUNT(*) AS participantRows,
               COUNT(DISTINCT p.participant_id) AS distinctParticipants,
               SUM(CASE WHEN p.is_player = 1 THEN 1 ELSE 0 END) AS ownerRows
        FROM scoped_matches sm
        JOIN match_participants p
          ON p.game_id = sm.game_id AND p.puuid = ?
        GROUP BY sm.game_id, p.team_id
      ), participant_scoreboards AS (
        SELECT game_id,
               COUNT(*) AS participantTeams,
               SUM(participantRows) AS participantRows,
               SUM(distinctParticipants) AS distinctParticipants,
               MIN(participantRows) AS smallestTeam,
               MAX(participantRows) AS largestTeam,
               SUM(ownerRows) AS ownerRows
        FROM participant_team_shapes
        GROUP BY game_id
      ), team_scoreboards AS (
        SELECT sm.game_id,
               COUNT(*) AS teamRows,
               COUNT(DISTINCT t.team_id) AS distinctTeams
        FROM scoped_matches sm
        JOIN match_teams t
          ON t.game_id = sm.game_id AND t.puuid = ?
        GROUP BY sm.game_id
      ), aligned_scoreboards AS (
        SELECT pts.game_id, COUNT(*) AS alignedTeams
        FROM participant_team_shapes pts
        JOIN match_teams t
          ON t.game_id = pts.game_id AND t.puuid = ? AND t.team_id = pts.team_id
        GROUP BY pts.game_id
      ), complete_scoreboards AS (
        SELECT sm.game_id
        FROM scoped_matches sm
        JOIN match_capture_manifests cm
          ON cm.game_id = sm.game_id AND cm.puuid = ?
         AND cm.participant_count = 10 AND cm.team_count = 2
        JOIN participant_scoreboards ps ON ps.game_id = sm.game_id
        JOIN team_scoreboards ts ON ts.game_id = sm.game_id
        JOIN aligned_scoreboards als ON als.game_id = sm.game_id
        WHERE ps.participantTeams = 2
          AND ps.participantRows = 10
          AND ps.distinctParticipants = 10
          AND ps.smallestTeam = 5 AND ps.largestTeam = 5
          AND ps.ownerRows = 1
          AND ts.teamRows = 2 AND ts.distinctTeams = 2
          AND als.alignedTeams = 2
      ), owner_teams AS (
        SELECT cs.game_id,
               MAX(t.dragon_kills) AS dragons,
               MAX(t.baron_kills) AS barons,
               MAX(t.herald_kills) AS heralds,
               MAX(t.horde_kills) AS voidGrubs,
               MAX(t.tower_kills) AS turrets,
               MAX(t.inhibitor_kills) AS inhibitors
        FROM complete_scoreboards cs
        JOIN match_participants p
          ON p.game_id = cs.game_id AND p.puuid = ? AND p.is_player = 1
        JOIN match_teams t
          ON t.game_id = cs.game_id AND t.puuid = p.puuid AND t.team_id = p.team_id
        GROUP BY cs.game_id
        HAVING COUNT(*) = 1
      )
      SELECT COUNT(*) AS measuredGames,
             COALESCE(SUM(dragons), 0) AS dragons,
             COALESCE(SUM(barons), 0) AS barons,
             COALESCE(SUM(heralds), 0) AS heralds,
             COALESCE(SUM(voidGrubs), 0) AS voidGrubs,
             COALESCE(SUM(turrets), 0) AS turrets,
             COALESCE(SUM(inhibitors), 0) AS inhibitors
      FROM owner_teams
    `).get(puuid, puuid, puuid, puuid, puuid, puuid) as LifetimeTotals["teamContext"]

    const { laneMinions, ...playerTotals } = player
    return {
      ...playerTotals,
      losses: player.recordedGames - player.wins,
      winRate: player.recordedGames === 0 ? 0 : player.wins / player.recordedGames,
      totalCs: laneMinions + detailContext.neutralMinions,
      wardsPlaced: detailContext.wardsPlaced,
      wardsKilled: detailContext.wardsKilled,
      controlWards: detailContext.controlWards,
      neutralObjectiveDamage: detailContext.neutralObjectiveDamage,
      structureDamage: detailContext.structureDamage,
      turretKills: detailContext.turretKills,
      inhibitorKills: detailContext.inhibitorKills,
      firstBloods: detailContext.firstBloods,
      detailContext: {
        measuredGames: detailContext.measuredGames,
        neutralMinions: detailContext.neutralMinions,
        goldSpent: detailContext.goldSpent,
        totalDamageDealt: detailContext.totalDamageDealt,
        magicDamageToChampions: detailContext.magicDamageToChampions,
        physicalDamageToChampions: detailContext.physicalDamageToChampions,
        trueDamageToChampions: detailContext.trueDamageToChampions,
        controlWardsPurchased: detailContext.controlWardsPurchased,
        teammateHealing: detailContext.teammateHealing,
        teammateShielding: detailContext.teammateShielding,
        longestLifeSecs: detailContext.longestLifeSecs,
      },
      teamContext: team,
    }
  }

  getChampionStats(filter: StatsFilter): ChampionStatRow[] {
    const { clause, params } = buildFilter(filter)

    const rows = this.db
      .prepare(
        `SELECT
           champion_id               AS championId,
           COUNT(*)                  AS games,
           COALESCE(SUM(win), 0)     AS wins,
           COALESCE(SUM(kills), 0)   AS totalKills,
           COALESCE(SUM(deaths), 0)  AS totalDeaths,
           COALESCE(SUM(assists), 0) AS totalAssists,
           COALESCE(AVG(kills), 0)   AS avgKills,
           COALESCE(AVG(deaths), 0)  AS avgDeaths,
           COALESCE(AVG(assists), 0) AS avgAssists,
           COALESCE(AVG(damage_to_champions), 0) AS avgDamageToChampions,
           AVG(CASE WHEN role_fit_score IS NOT NULL THEN grade_score END)
                                                 AS avgGradeScore,
           AVG(role_fit_score)                   AS averageRecallScore,
           COUNT(role_fit_score)                 AS gradedGames
         FROM matches ${clause}
         GROUP BY champion_id
         ORDER BY games DESC, wins DESC`,
      )
      .all(...params) as Record<string, number>[]

    const visibility = gradeRecipeVisibility(this.db)
    const selectedGrades = visibility
      ? selectedRecipeChampionGrades(
          this.db,
          clause,
          params,
          visibility.storageRecipeId,
        )
      : undefined
    const hideGradeCaches = visibility === null

    return rows.map((row) => ({
      championId: row.championId,
      games: row.games,
      wins: row.wins,
      winRate: row.games === 0 ? 0 : row.wins / row.games,
      avgKills: row.avgKills,
      avgDeaths: row.avgDeaths,
      avgAssists: row.avgAssists,
      kda: computeKda(row.totalKills, row.totalDeaths, row.totalAssists),
      avgDamageToChampions: row.avgDamageToChampions,
      avgGradeScore: hideGradeCaches
        ? undefined
        : selectedGrades
        ? selectedGrades.get(row.championId)?.avgGradeScore
        : row.avgGradeScore ?? undefined,
      averageRecallScore: hideGradeCaches
        ? undefined
        : selectedGrades
        ? selectedGrades.get(row.championId)?.averageRecallScore
        : row.averageRecallScore ?? undefined,
      gradedGames: hideGradeCaches
        ? 0
        : selectedGrades
        ? selectedGrades.get(row.championId)?.gradedGames ?? 0
        : row.gradedGames,
    }))
  }

  /**
   * Per-game averages describing how the player plays.
   *
   * Every proportion is worked out for each game and only then averaged, so a
   * single very long game cannot outweigh the rest. The maths runs in SQL
   * because history is unbounded and there is no reason to carry thousands of
   * rows into memory to average them.
   *
   * `window` reads a slice counting back from the most recent game, which is
   * how the page compares recent form against everything before it.
   */
  getStyleAverages(
    query: MatchQuery,
    window: MatchWindow = {},
  ): StyleAverages | undefined {
    const { clause, params } = buildQuery(query, gradeRecipeVisibility(this.db))

    // A negative limit means no limit in SQLite, and an offset needs one.
    const limit = window.limit ?? -1
    const offset = window.offset ?? 0

    // Each rate uses its own observed denominator. SQLite AVG ignores missing
    // rates, so an invalid duration cannot inflate the other games' pace.
    const ratio = (part: string, whole: string) =>
      `CASE WHEN (${whole}) > 0 THEN (${part}) * 1.0 / (${whole}) ELSE 0 END`

    const perMinute = (column: string) =>
      `CASE WHEN duration_secs BETWEEN 1 AND ${MAX_ANALYTIC_MATCH_DURATION_SECS}
          AND COALESCE(duration_quality, 'legacy') NOT IN ('invalid', 'inconsistent')
        THEN (${column}) * 60.0 / duration_secs END`

    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS games,
           COALESCE(AVG(${ratio("kills", "kills + assists")}), 0) AS aggression,
           COALESCE(AVG(${ratio(
             "damage_to_champions",
             "damage_to_champions + damage_taken",
           )}), 0) AS damage,
           COALESCE(AVG(${ratio(
             "damage_self_mitigated",
             "damage_self_mitigated + damage_taken",
           )}), 0) AS durability,
           0 AS farming,
           COALESCE(AVG(${ratio(
             "damage_objectives",
             "damage_objectives + damage_to_champions",
           )}), 0) AS objectives,
           COALESCE(AVG(${ratio(
             "total_heal",
             "total_heal + damage_taken",
           )}), 0) AS sustain,
           COALESCE(AVG(${perMinute("vision_score")}), 0)        AS visionPerMin,
           COALESCE(AVG(${perMinute("time_ccing_others")}), 0)   AS ccPerMin,
           COALESCE(AVG(${perMinute("damage_to_champions")}), 0) AS damagePerMin,
           COALESCE(AVG(${perMinute("gold_earned")}), 0) AS goldPerMin,
           COALESCE(AVG(${perMinute("total_minions_killed + neutral_minions")}), 0) AS csPerMin,
           COALESCE(AVG(deaths), 0)         AS avgDeaths,
           COALESCE(AVG(largest_killing_spree), 0) AS avgLargestSpree,
           COALESCE(SUM(double_kills), 0)   AS doubleKills,
           COALESCE(SUM(triple_kills), 0)   AS tripleKills,
           COALESCE(SUM(quadra_kills), 0)   AS quadraKills,
           COALESCE(SUM(penta_kills), 0)    AS pentaKills
         FROM (
           SELECT * FROM matches ${clause}
           ORDER BY played_at DESC, game_id DESC
           LIMIT ? OFFSET ?
         )`,
      )
      .get(...params, limit, offset) as StyleAverages

    return row.games === 0 ? undefined : row
  }

  getRecentMatches(filter: StatsFilter, limit: number): MatchRow[] {
    const { clause, params } = buildFilter(filter)

    const rows = this.db
      .prepare(
        `SELECT * FROM matches ${clause}
         ORDER BY played_at DESC, game_id DESC
         LIMIT ?`,
      )
      .all(...params, limit) as Record<string, never>[]

    const visibility = gradeRecipeVisibility(this.db)
    return rows.map((row) => toMatchRow(row, visibility))
  }

  /** Recent win/loss flags ordered oldest to newest, for the form strip. */
  getRecentForm(filter: StatsFilter, limit: number): boolean[] {
    const { clause, params } = buildFilter(filter)

    const rows = this.db
      .prepare(
        `SELECT win FROM matches ${clause}
         ORDER BY played_at DESC, game_id DESC
         LIMIT ?`,
      )
      .all(...params, limit) as { win: number }[]

    return rows.map((row) => row.win === 1).reverse()
  }

  getAllMatches(puuid: string): MatchRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM matches
         WHERE puuid = ? AND is_matched = 1
         ORDER BY played_at DESC`,
      )
      .all(puuid) as Record<string, never>[]

    const visibility = gradeRecipeVisibility(this.db)
    return rows.map((row) => toMatchRow(row, visibility))
  }

  /**
   * A page of match history.
   *
   * The database keeps every game ever played, so the renderer is never given
   * the whole table. Paging and counting both run in SQL against the same
   * filter, which keeps the reported total honest.
   */
  listMatches(
    query: MatchQuery,
    page: number,
    pageSize: number,
  ): MatchPage {
    const visibility = gradeRecipeVisibility(this.db)
    const { clause, params } = buildQuery(query, visibility)

    const { total } = this.db
      .prepare(`SELECT COUNT(*) AS total FROM matches ${clause}`)
      .get(...params) as { total: number }

    const size = Math.max(1, pageSize)
    const lastPage = Math.max(1, Math.ceil(total / size))
    const current = Math.min(Math.max(1, page), lastPage)

    const rows = this.db
      .prepare(
        `SELECT matches.*,
                EXISTS (
                  SELECT 1 FROM match_annotations ma
                  WHERE ma.game_id = matches.game_id AND ma.puuid = matches.puuid
                    AND ma.bookmarked = 1
                ) AS bookmarked,
                EXISTS (
                  SELECT 1 FROM match_annotations ma
                  WHERE ma.game_id = matches.game_id AND ma.puuid = matches.puuid
                    AND LENGTH(TRIM(ma.note)) > 0
                ) AS has_note,
                COALESCE((
                  SELECT GROUP_CONCAT(t.name, ' · ')
                  FROM match_annotation_tags mat
                  JOIN annotation_tags t ON t.id = mat.tag_id
                  WHERE mat.game_id = matches.game_id AND mat.puuid = matches.puuid
                ), '') AS tag_names,
                COALESCE((
                  SELECT GROUP_CONCAT(name, ' · ')
                  FROM (
                    SELECT mpl.name
                    FROM match_performance_labels mpl
                    WHERE mpl.game_id = matches.game_id
                      AND mpl.puuid = matches.puuid
                      AND mpl.evaluator_version = ${LABEL_EVALUATOR_VERSION}
                    ORDER BY mpl.priority DESC, mpl.label_id
                    LIMIT 6
                  )
                ), '') AS label_names,
                (SELECT mp.assigned_position FROM match_participants mp
                 WHERE mp.game_id = matches.game_id AND mp.puuid = matches.puuid
                   AND mp.is_player = 1)
                  AS assigned_position,
                ${LOBBY_PLACE_SQL}
         FROM matches ${clause}
         ORDER BY ${orderBy(query, visibility)}
         LIMIT ? OFFSET ?`,
      )
      .all(...params, size, (current - 1) * size) as Record<string, never>[]

    return {
      rows: rows.map((row) => toMatchRow(row, visibility)),
      total,
      page: current,
      pageSize: size,
    }
  }

  /**
   * The best single game for each record the Progress page shows.
   *
   * Records are evaluated from the stored match, complete scoreboard, and any
   * available timeline. A missing rich source simply omits the records that
   * cannot be proved rather than inventing a value from partial data.
   */
  getRecords(filter: StatsFilter): PersonalRecord[] {
    // Browsing adjacent games reuses the same mode's record holders. Local
    // writes change total_changes(), worker commits change data_version.
    // Never expose or cache speculative values from a caller's transaction.
    if (this.db.inTransaction) return this.computeRecords(filter)
    const revision = this.db.prepare(
      "SELECT total_changes() || ':' || data_version FROM pragma_data_version",
    ).pluck().get() as string
    if (this.recordsRevision !== revision) {
      this.recordsByFilter.clear()
      this.recordsRevision = revision
    }
    const key = JSON.stringify(buildFilter(filter))
    const previous = this.recordsByFilter.get(key)
    if (previous) return previous.map((record) => ({ ...record }))

    const records = this.db.transaction(() => this.computeRecords(filter))()
    // Keep only small summaries, never the decoded lobby or event streams.
    if (this.recordsByFilter.size >= 8) this.recordsByFilter.delete(this.recordsByFilter.keys().next().value!)
    this.recordsByFilter.set(key, records.map((record) => ({ ...record })))
    return records
  }

  private computeRecords(filter: StatsFilter): PersonalRecord[] {
    const matches = this.getRecentMatches(filter, 1_000_000).filter((match) =>
      match.mode === "aram" || match.mode === "mayhem" ||
      match.mode === "league_classic" ||
      PERSONAL_RECORD_RIFT_QUEUE_IDS.includes(match.queueId as never),
    )
    if (!matches.length) return []

    // Filter before SQLite hands the main process large JSON payloads. A
    // single-mode review should never deserialize every mode in a career.
    const gameIds = JSON.stringify(matches.map((match) => match.gameId))
    const participants = this.recordParticipants(filter.puuid, gameIds)
    const byGame = new Map<number, RecordParticipant[]>()
    for (const participant of participants) {
      const rows = byGame.get(participant.gameId) ?? []
      rows.push(participant.row)
      byGame.set(participant.gameId, rows)
    }
    const timelines = this.recordTimelines(filter.puuid, gameIds)
    const augmentDetails = this.recordAugmentDetails(filter.puuid, gameIds)

    const contexts: RecordContext[] = matches.map((match) => {
      const gameParticipants = byGame.get(match.gameId) ?? []
      return {
        match,
        player: gameParticipants.find((participant) => participant.isPlayer === 1),
        participants: gameParticipants,
        timeline: timelines.get(match.gameId),
        augmentCount: augmentDetails.get(match.gameId)?.count ?? 0,
        firstAugmentAtMs: augmentDetails.get(match.gameId)?.firstAtMs,
      }
    })
    return evaluateRecords(contexts)
  }

  private recordParticipants(puuid: string, gameIds: string) {
    const rows = this.db.prepare(
      `SELECT game_id AS gameId, participant_id AS participantId,
              team_id AS teamId, is_player AS isPlayer, kills, deaths,
              assists, gold_earned AS goldEarned,
              damage_to_champions AS damageToChampions,
              damage_objectives AS damageObjectives, role, lane,
              assigned_position AS assignedPosition,
              match_v5_team_position AS matchV5TeamPosition,
              match_v5_individual_position AS matchV5IndividualPosition,
              lcu_lane AS lcuLane, lcu_role AS lcuRole,
              spell1_id AS spell1Id, spell2_id AS spell2Id,
              resolved_position AS resolvedPosition, position_resolver_version AS positionResolverVersion,
              longest_time_living AS longestTimeLiving,
              total_heal_on_teammates AS totalHealOnTeammates,
              total_heals_on_teammates AS totalHealsOnTeammates,
              total_damage_shielded_on_teammates AS totalDamageShieldedOnTeammates,
              extended_metrics_json AS extendedMetricsJson
       FROM match_participants
       WHERE puuid = ? AND game_id IN (SELECT value FROM json_each(?))`,
    ).all(puuid, gameIds) as Array<{
      gameId: number
      participantId: number
      teamId: number
      isPlayer: number
      kills: number
      deaths: number
      assists: number
      goldEarned: number
      damageToChampions: number
      damageObjectives: number
      role?: string
      lane?: string
      assignedPosition?: string
      matchV5TeamPosition: string | null
      matchV5IndividualPosition: string | null
      lcuLane: string | null
      lcuRole: string | null
      spell1Id: number
      spell2Id: number
      resolvedPosition: string | null
      positionResolverVersion: number | null
      longestTimeLiving: number
      totalHealOnTeammates: number
      totalHealsOnTeammates: number | null
      totalDamageShieldedOnTeammates: number | null
      extendedMetricsJson: string
    }>

    return rows.map((entry) => {
      const extendedMetrics = parseMetrics(entry.extendedMetricsJson)
      return {
        gameId: entry.gameId,
        row: {
          participantId: entry.participantId,
          teamId: entry.teamId,
          isPlayer: entry.isPlayer,
          kills: entry.kills,
          deaths: entry.deaths,
          assists: entry.assists,
          goldEarned: entry.goldEarned,
          damageToChampions: entry.damageToChampions,
          damageObjectives: entry.damageObjectives,
          role: entry.role ?? undefined,
          lane: entry.lane ?? undefined,
          assignedPosition: entry.assignedPosition ?? undefined,
          matchV5TeamPosition: entry.matchV5TeamPosition,
          matchV5IndividualPosition: entry.matchV5IndividualPosition,
          lcuLane: entry.lcuLane,
          lcuRole: entry.lcuRole,
          spell1Id: entry.spell1Id,
          spell2Id: entry.spell2Id,
          resolvedPosition: entry.resolvedPosition ?? undefined,
          positionResolverVersion: entry.positionResolverVersion ?? undefined,
          longestTimeLiving: entry.longestTimeLiving,
          totalHealOnTeammates: optionalMetric(entry.totalHealsOnTeammates, extendedMetrics,
            "totalHealsOnTeammates") ?? entry.totalHealOnTeammates,
          totalDamageShieldedOnTeammates: optionalMetric(entry.totalDamageShieldedOnTeammates,
            extendedMetrics, "totalDamageShieldedOnTeammates") ?? 0,
          objectivesStolen: metricNumber(extendedMetrics, "objectivesStolen"),
          turretPlatesTaken: metricNumber(extendedMetrics, "challenge.turretPlatesTaken"),
          extendedMetrics,
        },
      }
    })
  }

  private recordTimelines(puuid: string, gameIds: string) {
    const rows = this.db.prepare(
      `SELECT game_id AS gameId, data_json AS dataJson
       FROM selected_match_timelines
       WHERE puuid = ? AND game_id IN (SELECT value FROM json_each(?))`,
    ).all(puuid, gameIds) as Array<{ gameId: number; dataJson: string }>
    const result = new Map<number, CompactTimeline>()
    for (const row of rows) {
      try {
        result.set(row.gameId, JSON.parse(row.dataJson) as CompactTimeline)
      } catch {
        // A corrupt compact source should not hide match-backed records.
      }
    }
    return result
  }

  private recordAugmentDetails(puuid: string, gameIds: string) {
    const rows = this.db.prepare(
      `SELECT a.game_id AS gameId, COUNT(*) AS count,
              MIN(a.selected_at_ms) AS firstAtMs
       FROM participant_augments a
       JOIN match_participants p
         ON p.game_id = a.game_id AND p.puuid = a.puuid
        AND p.participant_id = a.participant_id
       WHERE a.puuid = ? AND p.is_player = 1 AND a.game_id IN (SELECT value FROM json_each(?))
       GROUP BY a.game_id`,
    ).all(puuid, gameIds) as Array<{ gameId: number; count: number; firstAtMs?: number }>
    return new Map(rows.map((row) =>
      [row.gameId, { count: row.count, firstAtMs: row.firstAtMs ?? undefined }] as const))
  }

  /** Champions the player has actually played, for filter options. */
  getPlayedChampionIds(puuid: string): number[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT champion_id AS id FROM matches
         WHERE puuid = ? AND is_matched = 1`,
      )
      .all(puuid) as { id: number }[]

    return rows.map((row) => row.id)
  }
}

/**
 * Sortable columns, resolved through a fixed map.
 *
 * A column name cannot be a bound parameter, so anything reaching the SQL text
 * must come from this table rather than from the caller.
 */
const SORT_COLUMNS: Record<string, string> = {
  played_at: "played_at",
  kda: "(kills + assists) * 1.0 / MAX(1, deaths)",
  damage: "damage_to_champions",
  duration: "duration_secs",
}

/**
 * Read one authoritative owner score from the exact selected Grade recipe.
 *
 * `matches.grade_score` and `matches.role_fit_score` are renderer caches. A
 * rebuild can leave those columns stale without changing the immutable result,
 * so predicates and ordering must not use them after a recipe is selected.
 * The fallback preserves history browsing in databases that have not crossed
 * the recipe-selection cutover yet.
 */
const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`

function selectedOwnerScore(
  column: "grade_score" | "role_fit_score",
  visibility: GradeRecipeVisibility,
): string {
  const cacheColumn = column === "grade_score" ? "grade_score" : "role_fit_score"
  if (visibility === undefined) return `matches.${cacheColumn}`
  if (visibility === null) return "NULL"
  return `(
      SELECT result.${column}
      FROM match_grade_attempts attempt
      JOIN match_grade_results result
        ON result.game_id = attempt.game_id
       AND result.puuid = attempt.puuid
       AND result.participant_id = attempt.owner_participant_id
       AND result.algorithm_version = attempt.algorithm_version
       AND result.recipe_id = attempt.recipe_id
       AND result.grade_status = 'ready'
       AND result.role_fit_score IS NOT NULL
       AND attempt.role_fit_score = result.role_fit_score
      WHERE attempt.game_id = matches.game_id
       AND attempt.puuid = matches.puuid
       AND attempt.algorithm_version = ${CANONICAL_GRADE_STORAGE_PARTITION}
       AND attempt.recipe_id = ${sqlString(visibility.storageRecipeId)}
       AND attempt.grade_status = 'ready'
       AND attempt.owner_participant_id IS NOT NULL
      LIMIT 1
    )`
}

/**
 * Where the player finished among the ten, ranked by Recall grade.
 *
 * Mirrors `lobbyStandings` in the renderer, including its refusal to place
 * anyone in a lobby that is not graded end to end: a partial order would
 * flatter whoever happens to have a grade. Zero means no placement.
 */
const LOBBY_PLACE_SQL = `
  COALESCE((
    SELECT CASE
      WHEN COUNT(*) < 2 OR SUM(lobby.role_fit_score IS NULL) > 0 THEN 0
      ELSE SUM(
        lobby.role_fit_score > me.role_fit_score
        OR (lobby.role_fit_score = me.role_fit_score
            AND lobby.participant_id < me.participant_id)
      ) + 1
    END
    FROM match_participants lobby
    JOIN match_participants me
      ON me.game_id = lobby.game_id AND me.puuid = lobby.puuid AND me.is_player = 1
    WHERE lobby.game_id = matches.game_id AND lobby.puuid = matches.puuid
  ), 0) AS lobby_place,
  COALESCE((
    SELECT COUNT(*) FROM match_participants mp
    WHERE mp.game_id = matches.game_id AND mp.puuid = matches.puuid
  ), 0) AS lobby_size`

function orderBy(query: MatchQuery, visibility: GradeRecipeVisibility): string {
  const column = query.sortBy === "grade"
    ? selectedOwnerScore("role_fit_score", visibility)
    : SORT_COLUMNS[query.sortBy ?? "played_at"] ?? "played_at"
  const direction = query.sortDir === "asc" ? "ASC" : "DESC"

  // game_id breaks ties so paging cannot repeat or skip a row.
  return `${column} ${direction}, game_id ${direction}`
}

function buildQuery(query: MatchQuery, visibility: GradeRecipeVisibility) {
  const { clause, params } = buildFilter(query)
  const conditions = [clause.replace(/^WHERE /, "")]

  if (query.modes?.length) {
    conditions.push(`mode IN (${query.modes.map(() => "?").join(", ")})`)
    params.push(...query.modes)
  }

  // Older releases unconditionally stored all Classic matches as unranked.
  if (query.rankedOnly) conditions.push(`(is_ranked = 1 OR queue_id = ${RANKED_CLASSIC_QUEUE_ID})`)

  if (query.result === "win") conditions.push("win = 1")
  if (query.result === "loss") conditions.push("win = 0")

  if (query.minGradeScore !== undefined) {
    conditions.push(`${selectedOwnerScore("grade_score", visibility)} >= ?`)
    params.push(query.minGradeScore)
  }

  if (query.minRecallScore !== undefined) {
    conditions.push(`${selectedOwnerScore("role_fit_score", visibility)} >= ?`)
    params.push(query.minRecallScore)
  }

  if (query.minDurationSecs !== undefined) {
    conditions.push("duration_secs >= ?")
    params.push(query.minDurationSecs)
  }

  if (query.bookmarked !== undefined) {
    conditions.push(
      `${query.bookmarked ? "" : "NOT "}EXISTS (
        SELECT 1 FROM match_annotations ma
        WHERE ma.game_id = matches.game_id AND ma.puuid = matches.puuid
          AND ma.bookmarked = 1
      )`,
    )
  }

  if (query.hasNotes !== undefined) {
    conditions.push(
      `${query.hasNotes ? "" : "NOT "}EXISTS (
        SELECT 1 FROM match_annotations ma
        WHERE ma.game_id = matches.game_id AND ma.puuid = matches.puuid
          AND LENGTH(TRIM(ma.note)) > 0
      )`,
    )
  }

  if (query.tagIds?.length) {
    conditions.push(
      `EXISTS (
        SELECT 1 FROM match_annotation_tags mat
        WHERE mat.game_id = matches.game_id AND mat.puuid = matches.puuid
          AND mat.tag_id IN (${query.tagIds.map(() => "?").join(", ")})
      )`,
    )
    params.push(...query.tagIds)
  }

  return { clause: `WHERE ${conditions.join(" AND ")}`, params }
}

function buildFilter(filter: StatsFilter) {
  const conditions = ["puuid = ?", "is_matched = 1"]
  const params: (string | number)[] = [filter.puuid]

  if (filter.mode) {
    conditions.push("mode = ?")
    params.push(filter.mode)
  } else if (filter.modes?.length) {
    conditions.push(`mode IN (${filter.modes.map(() => "?").join(", ")})`)
    params.push(...filter.modes)
  }

  if (filter.modeFamily) {
    conditions.push("mode_family = ?")
    params.push(filter.modeFamily)
  }

  if (filter.sinceMs !== undefined) {
    conditions.push("played_at >= ?")
    params.push(filter.sinceMs)
  }

  if (filter.untilMs !== undefined) {
    conditions.push("played_at <= ?")
    params.push(filter.untilMs)
  }

  if (filter.championIds?.length) {
    conditions.push(
      `champion_id IN (${filter.championIds.map(() => "?").join(", ")})`,
    )
    params.push(...filter.championIds)
  }

  if (filter.roles?.length) {
    conditions.push(
      `${normalizedRole()} IN (${filter.roles.map(() => "?").join(", ")})`,
    )
    params.push(...filter.roles)
  }

  if (filter.excludeQueueIds?.length) {
    conditions.push(
      `queue_id NOT IN (${filter.excludeQueueIds.map(() => "?").join(", ")})`,
    )
    params.push(...filter.excludeQueueIds)
  }

  if (filter.excludeLeagueClassic) {
    conditions.push(
      `NOT (
        mode = 'league_classic'
        OR
        queue_id IN (${LEAGUE_CLASSIC_QUEUE_IDS.join(", ")})
        OR (
          UPPER(COALESCE(game_mode, '')) = 'CLASSIC'
          AND LOWER(COALESCE(queue_name, '')) LIKE '%classic%'
        )
      )`,
    )
  }

  return { clause: `WHERE ${conditions.join(" AND ")}`, params }
}

/** Uses the persisted resolver result before every legacy role/lane fallback. */
function normalizedRole(alias = ""): string {
  const prefix = alias ? `${alias}.` : ""
  const outer = alias || "matches"
  const assigned = `(SELECT mp.assigned_position
    FROM match_participants mp
    WHERE mp.game_id = ${outer}.game_id AND mp.puuid = ${outer}.puuid
      AND mp.is_player = 1
    LIMIT 1)`
  return `CASE
    WHEN UPPER(COALESCE(${prefix}resolved_position, '')) IN
        ('TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY')
      THEN UPPER(${prefix}resolved_position)
    WHEN UPPER(COALESCE(${prefix}role, '')) IN ('TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY')
      THEN UPPER(${prefix}role)
    WHEN UPPER(COALESCE(${assigned}, '')) IN ('TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY')
      THEN UPPER(${assigned})
    WHEN UPPER(COALESCE(${prefix}lane, '')) IN ('BOTTOM', 'BOT') THEN
      CASE WHEN UPPER(COALESCE(${prefix}role, '')) IN ('SUPPORT', 'DUO_SUPPORT')
        THEN 'UTILITY' ELSE 'BOTTOM' END
    WHEN UPPER(COALESCE(${prefix}lane, '')) IN ('TOP', 'JUNGLE', 'MIDDLE')
      THEN UPPER(${prefix}lane)
    ELSE NULL
  END`
}

/**
 * Kills plus assists per death. A record with no deaths has no meaningful
 * divisor, so the raw kill participation is used instead.
 */
function computeKda(kills: number, deaths: number, assists: number): number {
  if (kills + deaths + assists === 0) return 0
  if (deaths === 0) return kills + assists
  return (kills + assists) / deaths
}

function parseMetrics(value: string): Record<string, number | boolean | string> {
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, number | boolean | string>
      : {}
  } catch {
    return {}
  }
}

function metricNumber(
  metrics: Record<string, number | boolean | string>,
  key: string,
) {
  const value = metrics[key]
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

/** Positive for a winning streak, negative for a losing one. */
function computeCurrentStreak(newestFirst: boolean[]): number {
  if (newestFirst.length === 0) return 0

  const streakIsWin = newestFirst[0]
  let length = 0

  for (const won of newestFirst) {
    if (won !== streakIsWin) break
    length += 1
  }

  return streakIsWin ? length : -length
}

function computeLongestWinStreak(results: boolean[]): number {
  let longest = 0
  let running = 0

  for (const won of results) {
    running = won ? running + 1 : 0
    longest = Math.max(longest, running)
  }

  return longest
}

function toMatchRow(
  row: Record<string, never>,
  visibility: GradeRecipeVisibility,
): MatchRow {
  const gradeVisible = visibility === undefined || (
    visibility !== null && visibility !== undefined &&
    row.grade_algorithm_version === CANONICAL_GRADE_STORAGE_PARTITION &&
    row.grade_recipe_id === visibility.storageRecipeId
  )
  return {
    gameId: row.game_id,
    puuid: row.puuid,
    queueId: row.queue_id,
    gameMode: row.game_mode,
    mode: row.mode,
    isMatched: row.is_matched,
    playedAt: row.played_at,
    durationSecs: row.duration_secs,
    gameVersion: row.game_version,
    mapId: row.map_id ?? undefined,
    gameType: row.game_type ?? undefined,
    gameEndTimestamp: row.game_end_timestamp ?? undefined,
    endOfGameResult: row.end_of_game_result ?? undefined,
    ownerEligibleForProgression: row.owner_eligible_for_progression ?? undefined,
    durationQuality: row.duration_quality ?? undefined,
    resolvedPosition: row.resolved_position ?? undefined,
    positionResolverVersion: row.position_resolver_version ?? undefined,
    championId: row.champion_id,
    win: row.win,
    kills: row.kills,
    deaths: row.deaths,
    assists: row.assists,
    champLevel: row.champ_level,
    goldEarned: row.gold_earned,
    damageToChampions: row.damage_to_champions,
    damageTaken: row.damage_taken,
    damageSelfMitigated: row.damage_self_mitigated,
    totalHeal: row.total_heal,
    totalUnitsHealed: row.total_units_healed,
    timeCcingOthers: row.time_ccing_others,
    largestKillingSpree: row.largest_killing_spree,
    largestMultiKill: row.largest_multi_kill,
    doubleKills: row.double_kills,
    tripleKills: row.triple_kills,
    quadraKills: row.quadra_kills,
    pentaKills: row.penta_kills,
    totalMinionsKilled: row.total_minions_killed,
    visionScore: row.vision_score,
    endedInSurrender: row.ended_in_surrender,
    endedInEarlySurrender: row.ended_in_early_surrender,
    grade: gradeVisible ? row.grade ?? undefined : undefined,
    gradeScore: gradeVisible ? row.grade_score ?? undefined : undefined,
    gradeAlgorithmVersion: gradeVisible ? row.grade_algorithm_version ?? undefined : undefined,
    recallScore: gradeVisible ? row.role_fit_score ?? undefined : undefined,
    gradeRecipeId: gradeVisible
      ? (visibility?.publicRecipeId ?? row.grade_recipe_id ?? undefined)
      : undefined,
    gradeStatus: gradeVisible ? row.grade_status ?? undefined : undefined,
    gradeEvidenceCoverage: gradeVisible ? row.grade_evidence_coverage ?? undefined : undefined,
    gradeReferenceSampleCount: gradeVisible
      ? row.grade_reference_sample_count ?? undefined
      : undefined,
    modeFamily: row.mode_family,
    isRanked: row.queue_id === RANKED_CLASSIC_QUEUE_ID ? 1 : row.is_ranked,
    lane: row.lane ?? undefined,
    role: row.role ?? undefined,
    assignedPosition: row.assigned_position ?? undefined,
    neutralMinions: row.neutral_minions,
    wardsPlaced: row.wards_placed,
    wardsKilled: row.wards_killed,
    controlWards: row.control_wards,
    damageObjectives: row.damage_objectives,
    damageTurrets: row.damage_turrets,
    turretKills: row.turret_kills,
    inhibitorKills: row.inhibitor_kills,
    firstBlood: row.first_blood,
    csPerMin: row.duration_secs > 0
      ? (row.total_minions_killed + row.neutral_minions) * 60 / row.duration_secs : row.cs_per_min,
    goldPerMin: row.duration_secs > 0
      ? row.gold_earned * 60 / row.duration_secs : row.gold_per_min,
    queueName: row.queue_name ?? undefined,
    riotMatchId: row.riot_match_id ?? undefined,
    bookmarked: row.bookmarked === undefined ? undefined : row.bookmarked === 1,
    hasNote: row.has_note === undefined ? undefined : row.has_note === 1,
    tagNames: typeof row.tag_names === "string" && row.tag_names
      ? (row.tag_names as unknown as string).split(" · ")
      : undefined,
    labelNames: typeof row.label_names === "string" && row.label_names
      ? (row.label_names as unknown as string).split(" · ")
      : undefined,
    lobbyPlace: gradeVisible ? row.lobby_place || undefined : undefined,
    lobbySize: row.lobby_size || undefined,
  }
}
