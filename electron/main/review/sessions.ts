import type { MatchRow, TrackedMode } from "../matches/types.js"
import { canonicalPlayEndMs, groupTimedGames } from "../../../src/helpers/time-contract-core.js"
import { terminatedMatch } from "../matches/eligibility.js"

export type SessionBoundaryAction = "split" | "join"

export interface ReviewSession {
  id: string
  startAt: number
  endAt: number
  playTimeSecs: number
  games: number
  wins: number
  losses: number
  winRate: number
  avgGradeScore?: number
  championCount: number
  bestMatch?: MatchRow
  lowestMatch?: MatchRow
  trend?: "improved" | "declined" | "stable"
  trendDelta?: number
  trendUnit?: "recall_score" | "normal_score"
  modes: { mode: TrackedMode; games: number; wins: number }[]
  champions: { championId: number; games: number; wins: number }[]
  matches: MatchRow[]
}

export function comparableReviewGame(match: MatchRow) {
  return match.isMatched !== 0 && match.durationSecs >= 300 &&
    canonicalPlayEndMs(match) !== undefined && match.ownerEligibleForProgression !== 0 &&
    match.durationQuality !== "invalid" && match.durationQuality !== "inconsistent" &&
    !terminatedMatch(match)
}

export function buildSessions(
  matches: MatchRow[],
  overrides: ReadonlyMap<number, SessionBoundaryAction> = new Map(),
): ReviewSession[] {
  return groupTimedGames(matches, undefined, overrides)
    .reverse()
    .map((group) => summarizeSession(group.matches, group))
}

function summarizeSession(
  matches: MatchRow[],
  timing?: { kind: "analytical" | "unanalysable"; startAt?: number; endAt?: number; playTimeMs: number },
): ReviewSession {
  const eligible = matches.filter(comparableReviewGame)
  const legacyGrades = eligible.filter((match) => Number.isFinite(match.gradeScore))
  const scored = eligible.filter(({ recallScore }) =>
    recallScore !== undefined && Number.isFinite(recallScore) && recallScore >= 0 && recallScore <= 100)
  // Never average across the two scales. Retain legacy-only summaries for
  // histories that predate the persisted 0–100 Recall Score.
  const graded = scored.length ? scored : legacyGrades
  const score = (row: MatchRow) => scored.length ? row.recallScore! : row.gradeScore!
  const modes = new Map<TrackedMode, { games: number; wins: number }>()
  const champions = new Map<number, { games: number; wins: number }>()
  for (const match of eligible) {
    const mode = modes.get(match.mode) ?? { games: 0, wins: 0 }
    mode.games += 1
    mode.wins += match.win
    modes.set(match.mode, mode)
    const champion = champions.get(match.championId) ?? { games: 0, wins: 0 }
    champion.games += 1
    champion.wins += match.win
    champions.set(match.championId, champion)
  }
  const sortedGraded = [...graded].sort((a, b) => score(b) - score(a))
  let trend: ReviewSession["trend"]
  let trendDelta: number | undefined
  if (graded.length >= 4) {
    const half = Math.floor(graded.length / 2)
    const average = (rows: MatchRow[]) =>
      rows.reduce((sum, match) => sum + score(match), 0) / rows.length
    trendDelta = average(graded.slice(half)) - average(graded.slice(0, half))
    const threshold = scored.length ? 10 : .25
    trend = trendDelta >= threshold
      ? "improved"
      : trendDelta <= -threshold
        ? "declined"
        : "stable"
  }
  const wins = eligible.reduce((sum, match) => sum + match.win, 0)
  const first = matches[0]
  return {
    id: `${first.gameId}`,
    startAt: timing?.startAt ?? first.playedAt,
    endAt: timing?.endAt ?? first.playedAt,
    playTimeSecs: timing ? timing.playTimeMs / 1000 :
      matches.reduce((sum, match) => sum + match.durationSecs, 0),
    games: eligible.length,
    wins,
    losses: eligible.length - wins,
    winRate: eligible.length ? wins / eligible.length : 0,
    avgGradeScore: legacyGrades.length
      ? legacyGrades.reduce((sum, match) => sum + match.gradeScore!, 0) / legacyGrades.length
      : undefined,
    championCount: champions.size,
    bestMatch: sortedGraded[0],
    lowestMatch: sortedGraded.at(-1),
    trend,
    trendDelta,
    trendUnit: trend ? (scored.length ? "recall_score" : "normal_score") : undefined,
    modes: [...modes].map(([mode, value]) => ({ mode, ...value })),
    champions: [...champions].map(([championId, value]) => ({ championId, ...value })),
    matches,
  }
}
