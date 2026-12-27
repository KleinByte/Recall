import {
  DEFAULT_BOOTSTRAP_DRAWS,
  interpolatedQuantile,
  keyedRandom,
  type ConfidenceInterval,
} from "./statistics.js"

export const CONDITION_MINIMUM_ARM_GAMES = 8
export const CONDITION_FDR_Q = .10

export interface ConditionObservation {
  id: string | number
  sessionId: string | number
  selected: boolean
  gradeScore: number
}

export interface ConditionFinding {
  status: "ready" | "insufficient_evidence" | "unstable"
  estimator: "arithmetic_mean_difference" | "median_difference"
  selectedGames: number
  complementGames: number
  sessions: number
  effect: number | null
  interval: ConfidenceInterval | null
  pValue: number | null
  draws: number
  seedKey: string
}

/** Sort once. A sampled session contributes its multiplicity to every game it contains. */
function sessionStatistic(
  rows: readonly ConditionObservation[],
  sessionIndex: ReadonlyMap<string | number, number>,
  estimator: ConditionFinding["estimator"],
) {
  const sorted = [...rows].sort((left, right) => left.gradeScore - right.gradeScore)
  const sizes = new Uint32Array(sessionIndex.size)
  const sessions = Uint32Array.from(sorted, (row) => sessionIndex.get(row.sessionId)!)
  for (const session of sessions) sizes[session] += 1
  const evaluate = (counts: Uint32Array, size: number): number | undefined => {
    if (!size) return undefined
    if (estimator === "arithmetic_mean_difference") {
      let sum = 0
      for (let i = 0; i < sessions.length; i++) sum += counts[sessions[i]] * sorted[i].gradeScore
      return sum / size
    }
    const lower = Math.floor((size - 1) / 2)
    const upper = Math.floor(size / 2)
    let cumulative = 0
    let first: number | undefined
    for (let i = 0; i < sessions.length; i++) {
      cumulative += counts[sessions[i]]
      if (cumulative > lower) first ??= sorted[i].gradeScore
      if (cumulative > upper) return (first! + sorted[i].gradeScore) / 2
    }
    return undefined
  }
  return { sizes, evaluate }
}

/** Session-cluster bootstrap over a selected group and its true complement. */
export function conditionFinding(
  input: readonly ConditionObservation[],
  findingKey: string,
  draws = DEFAULT_BOOTSTRAP_DRAWS,
  estimator: ConditionFinding["estimator"] = "arithmetic_mean_difference",
): ConditionFinding {
  if (!Number.isSafeInteger(draws) || draws <= 0) throw new RangeError("draws_must_be_positive_integer")
  const observations = input.filter((value) => Number.isFinite(value.gradeScore))
  const selected = observations.filter((value) => value.selected)
  const complement = observations.filter((value) => !value.selected)
  const seedKey = `condition:v3:${findingKey}`
  const sessionIds = [...new Set(observations.map((row) => row.sessionId))]
    .sort((left, right) => String(left).localeCompare(String(right)) ||
      (typeof left).localeCompare(typeof right))
  const base = {
    estimator,
    selectedGames: selected.length,
    complementGames: complement.length,
    sessions: sessionIds.length,
    seedKey,
  }
  if (selected.length < CONDITION_MINIMUM_ARM_GAMES ||
      complement.length < CONDITION_MINIMUM_ARM_GAMES ||
      new Set(selected.map((row) => row.sessionId)).size < 2 ||
      new Set(complement.map((row) => row.sessionId)).size < 2) {
    return { ...base, status: "insufficient_evidence", effect: null, interval: null,
      pValue: null, draws: 0 }
  }
  const sessionIndex = new Map(sessionIds.map((id, index) => [id, index]))
  const left = sessionStatistic(selected, sessionIndex, estimator)
  const right = sessionStatistic(complement, sessionIndex, estimator)
  const counts = new Uint32Array(sessionIds.length).fill(1)
  const effect = left.evaluate(counts, selected.length)! - right.evaluate(counts, complement.length)!
  const rng = keyedRandom(seedKey)
  const differences: number[] = []
  for (let attempt = 0; attempt < 5 * draws && differences.length < draws; attempt += 1) {
    counts.fill(0)
    // Count both populations during resampling. The median lookup then only
    // scans as far as the middle, with no per-draw copies or sort.
    let leftSize = 0
    let rightSize = 0
    for (let index = 0; index < counts.length; index += 1) {
      const session = Math.floor(rng() * counts.length)
      counts[session] += 1
      leftSize += left.sizes[session]
      rightSize += right.sizes[session]
    }
    const selectedValue = left.evaluate(counts, leftSize)
    const complementValue = right.evaluate(counts, rightSize)
    if (selectedValue === undefined || complementValue === undefined) continue
    differences.push(selectedValue - complementValue)
  }
  if (differences.length < draws) {
    return { ...base, status: "unstable", effect, interval: null, pValue: null,
      draws: differences.length }
  }
  const lessOrEqual = differences.filter((value) => value <= 0).length / differences.length
  const greaterOrEqual = differences.filter((value) => value >= 0).length / differences.length
  return {
    ...base,
    status: "ready",
    effect,
    interval: { low: interpolatedQuantile(differences, .025)!,
      high: interpolatedQuantile(differences, .975)!, level: .95 },
    pValue: Math.min(1, 2 * Math.min(lessOrEqual, greaterOrEqual)),
    draws: differences.length,
  }
}

export interface FdrResult {
  key: string
  pValue: number
  adjustedPValue: number
  passes: boolean
}

/** Benjamini-Hochberg correction across one complete report family. */
export function benjaminiHochberg(
  findings: readonly { key: string; pValue: number }[],
  q = CONDITION_FDR_Q,
): FdrResult[] {
  const ordered = findings.map((entry, index) => ({ ...entry, index }))
    .filter((entry) => Number.isFinite(entry.pValue) && entry.pValue >= 0 && entry.pValue <= 1)
    .sort((left, right) => left.pValue - right.pValue || left.key.localeCompare(right.key))
  let runningAdjusted = 1
  const adjusted = new Map<number, number>()
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    runningAdjusted = Math.min(runningAdjusted, ordered[index].pValue * ordered.length / (index + 1))
    adjusted.set(ordered[index].index, Math.min(1, runningAdjusted))
  }
  return findings.map((entry, index) => ({
    key: entry.key,
    pValue: entry.pValue,
    adjustedPValue: adjusted.get(index) ?? 1,
    passes: adjusted.has(index) && adjusted.get(index)! <= q,
  }))
}
