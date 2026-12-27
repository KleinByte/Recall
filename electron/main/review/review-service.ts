import type { Database } from "better-sqlite3"
import type { MatchesRepository } from "../database/matches-repo.js"
import type { ParticipantsRepository } from "../database/participants-repo.js"
import type { ReviewRepository } from "../database/review-repo.js"
import type { MatchGradingService } from "../matches/match-grading-service.js"
import { recordScopeForMatch } from "../matches/records.js"
import { scoreboardPosition } from "../matches/position.js"
import { reviewChange } from "../../../src/shared/performance-vocabulary.js"
import type { MatchRow } from "../matches/types.js"
import type { LcuTimelineService } from "../lcu-timeline-service.js"
import { confidenceForGames, type GradeBreakdown } from "./types.js"
import { buildSessions, comparableReviewGame } from "./sessions.js"

export class ReviewService {
  constructor(
    private readonly db: Database,
    private readonly matches: MatchesRepository,
    private readonly participants: ParticipantsRepository,
    private readonly reviews: ReviewRepository,
    private readonly timelines: LcuTimelineService,
    private readonly recall?: MatchGradingService,
  ) {}

  overview(puuid: string) {
    const latest = this.matches.getRecentMatches({ puuid }, 1)[0]
    const latestReview = latest ? this.match(latest.gameId, puuid) : undefined
    const all = this.matches.getAllMatches(puuid)
    return {
      latest: latestReview,
      recentSession: buildSessions(
        all,
        this.reviews.getBoundaryOverrides(puuid),
      )[0],
      bookmarkCount: (this.db.prepare(
        `SELECT COUNT(*) AS count
         FROM match_annotations a
         JOIN matches m ON m.game_id = a.game_id AND m.puuid = a.puuid
         WHERE a.puuid = ? AND a.bookmarked = 1 AND m.is_matched = 1`,
      ).get(puuid) as { count: number }).count,
    }
  }

  match(gameId: number, puuid: string) {
    // Reading a retained timeline can repair its mapping and refresh derived evidence.
    const timeline = this.timelines.get(gameId, puuid)
    let match = this.matches.getMatch(gameId, puuid)
    if (!match) throw new Error("Match not found")
    let detail = this.participants.getMatchDetail(gameId, puuid)
    const owner = detail.participants.find((participant) => participant.isPlayer === 1)
    if (owner && this.matches.needsLabelEvaluation(gameId, puuid)) {
      this.matches.refreshPerformanceLabels(match, detail.participants)
    }
    let grade = owner
      ? this.reviews.getGradeBreakdown(gameId, puuid, owner.participantId)
      : undefined
    if (!grade && owner && this.regrade(match, puuid)) {
      // The same transaction that restored the breakdown rewrote the owner
      // and participant caches. Return them together on the very first read.
      match = this.matches.getMatch(gameId, puuid) ?? match
      detail = this.participants.getMatchDetail(gameId, puuid)
      grade = this.reviews.getGradeBreakdown(gameId, puuid, owner.participantId)
    }
    const baseline = this.baseline(match, puuid)
    return {
      match,
      records: this.matches
        .getRecords({ puuid, ...recordScopeForMatch(match) })
        .filter((record) => record.gameId === match.gameId),
      scoreboard: detail.participants,
      teams: detail.teams,
      labels: this.matches.getPerformanceLabels(gameId, puuid),
      grade,
      baseline,
      highlights: highlights(grade, baseline),
      annotation: this.reviews.getAnnotation(gameId, puuid),
      timeline,
    }
  }

  /** Rebuilds missing review evidence from the already stored full lobby. */
  private regrade(match: MatchRow, puuid: string): boolean {
    return this.recall?.gradeStoredMatch(match.gameId, puuid) === "ready"
  }

  sessions(puuid: string, page: number, pageSize = 20) {
    const all = buildSessions(
      this.matches.getAllMatches(puuid),
      this.reviews.getBoundaryOverrides(puuid),
    )
    const size = Math.min(100, Math.max(1, pageSize))
    const current = Math.max(1, Math.min(page, Math.ceil(all.length / size)))
    return {
      rows: all.slice((current - 1) * size, current * size),
      total: all.length,
      page: current,
      pageSize: size,
      nextSessionPlayable: (all[current * size]?.playTimeSecs ?? 0) > 0,
    }
  }

  private baseline(match: MatchRow, puuid: string) {
    if (!comparableReviewGame(match)) return undefined
    const previous = this.matches.getAllMatches(puuid)
      .filter((candidate) => comparableReviewGame(candidate) && candidate.mode === match.mode &&
        (match.mode !== "other" || candidate.queueId === match.queueId) &&
        (candidate.playedAt < match.playedAt ||
          (candidate.playedAt === match.playedAt && candidate.gameId < match.gameId)))
      .sort((a, b) => b.playedAt - a.playedAt || b.gameId - a.gameId)
    const championMode = previous.filter((row) => row.championId === match.championId).slice(0, 20)
    const lanes = match.modeFamily === "sr" || match.modeFamily === "classic"
    const position = lanes ? scoreboardPosition(match) : "UNKNOWN"
    const roleMode = position !== "UNKNOWN"
      ? previous.filter((row) => scoreboardPosition(row) === position).slice(0, 20)
      : []
    const selected = championMode.length >= 5
      ? { rows: championMode, scope: "champion_mode" as const }
      : roleMode.length >= 5
        ? { rows: roleMode, scope: "role_mode" as const }
        : { rows: previous.slice(0, 20), scope: "mode" as const }
    if (selected.rows.length < 5) return undefined
    const minute = (row: MatchRow) => row.durationSecs / 60
    const gold = (row: MatchRow) => row.goldEarned / minute(row)
    const cs = (row: MatchRow) => (row.totalMinionsKilled + row.neutralMinions) / minute(row)
    const metrics = [
      metric("grade", "Recall Score", match.recallScore, selected.rows, (row) => row.recallScore, "higher"),
      metric("kda", "KDA", (match.kills + match.assists) / Math.max(1, match.deaths), selected.rows, (row) => (row.kills + row.assists) / Math.max(1, row.deaths), "higher"),
      metric("damage", "Damage / min", match.damageToChampions / minute(match), selected.rows, (row) => row.damageToChampions / minute(row), "higher"),
      metric("deaths", "Deaths", match.deaths, selected.rows, (row) => row.deaths, "lower"),
      metric("gold", "Gold / min", gold(match), selected.rows, gold, "higher"),
      metric("cs", "CS / min", cs(match), selected.rows, cs, "higher"),
      lanes ? metric("vision", "Vision / min", match.visionScore / minute(match), selected.rows, (row) => row.visionScore / minute(row), "higher") : undefined,
      metric("objectives", "Objective damage / min", match.damageObjectives / minute(match), selected.rows, (row) => row.damageObjectives / minute(row), "higher"),
    ].filter((entry) => entry !== undefined)
    return {
      scope: selected.scope,
      games: selected.rows.length,
      confidence: confidenceForGames(selected.rows.length),
      metrics,
    }
  }
}

function metric(
  key: string,
  label: string,
  current: number | undefined,
  rows: MatchRow[],
  get: (row: MatchRow) => number | undefined,
  preferredDirection: "higher" | "lower",
) {
  const values = rows.map(get).filter((value): value is number =>
    value !== undefined && Number.isFinite(value))
  const floor = REVIEW_METRIC_FLOORS[key as keyof typeof REVIEW_METRIC_FLOORS]
  if (current === undefined || !Number.isFinite(current) || values.length < 5 || floor === undefined) {
    return undefined
  }
  const baseline = median(values)
  const mad = median(values.map((value) => Math.abs(value - baseline)))
  const robustScale = Math.max(1.4826 * mad, floor)
  const direction = preferredDirection === "higher" ? 1 : -1
  const effect = direction * (current - baseline) / robustScale
  return { key, label, current, baseline, difference: current - baseline,
    preferredDirection, evidenceGames: values.length, robustScale, effect }
}

export const REVIEW_METRIC_FLOORS = {
  // A 0.25 normal-score change at the median is about 10 Recall points.
  grade: 10,
  kda: .50,
  damage: 50,
  deaths: 1,
  gold: 25,
  cs: .50,
  vision: .10,
  objectives: 25,
} as const

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function highlights(
  grade: GradeBreakdown | undefined,
  baseline: ReturnType<ReviewService["baseline"]>,
) {
  const result: Array<Record<string, string>> = []
  const weighted = [...(grade?.components ?? [])]
    .sort((a, b) => b.contribution - a.contribution || a.key.localeCompare(b.key))
  const strength = weighted.find((component) => component.percentile >= .6)
  if (strength) result.push({
    kind: "strength", title: "Strength",
    detail: `${strength.label} scored ${Math.round(strength.percentile * 100)} out of 100.`,
    metricKey: strength.key,
  })
  const opportunity = [...weighted]
    .sort((a, b) => a.percentile - b.percentile || a.key.localeCompare(b.key))
    .find((component) => component.percentile <= .4)
  if (opportunity) result.push({
    kind: "opportunity", title: "Opportunity",
    detail: `${opportunity.label} scored ${Math.round(opportunity.percentile * 100)} out of 100.`,
    metricKey: opportunity.key,
  })
  const personal = [...(baseline?.metrics ?? [])]
    .map((entry) => ({
      ...entry,
      directional: entry.effect,
      scale: Math.abs(entry.effect),
    }))
    .sort((a, b) => b.scale - a.scale || a.key.localeCompare(b.key))[0]
  if (personal && reviewChange(personal.effect) !== "close") result.push({
    kind: personal.directional >= 0 ? "improvement" : "regression",
    title: personal.directional >= 0 ? "Personal improvement" : "Personal regression",
    detail: `${personal.label} was ${Math.abs(personal.difference).toFixed(1)} ${personal.directional >= 0 ? "better" : "worse"} than the selected baseline.`,
    metricKey: personal.key,
  })
  return result
}
