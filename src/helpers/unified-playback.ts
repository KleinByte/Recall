import { canonicalChampionId } from "./format"
import portraitManifest from "../../resources/champion-portraits/manifest.json"
import { mapPositionPercent, type ReviewMapId } from "./map-coordinate"
import { isUsableMapPosition } from "./timeline-playback"
import {
  campRespawnDurationMs,
  SUMMONERS_RIFT_CAMPS,
} from "../shared/minimap/camp-map"
import type {
  CampClearEvent,
  NormalizedPoint,
  PathSegment,
  PathSegmentKind,
} from "../shared/minimap/contracts"
import {
  DEFAULT_MINIMAP_PLAYBACK_CONFIDENCE,
  pointAtTimedPath,
  simplifyTimedPath,
  smoothTimedPath,
  timedPathPoints,
  type TimedPathPoint,
} from "../shared/minimap/path-processing"
import { verifiedPracticeClear, type MinimapPathingReview, type PracticeRecording } from "../shared/minimap/review"
import type {
  ParticipantLifeInterval,
  TimelineEvent,
  TimelineFrame,
} from "../types/review"
import type { ParticipantRow } from "../types/stats"

export { DEFAULT_MINIMAP_PLAYBACK_CONFIDENCE }
export const MIN_MINIMAP_PLAYBACK_CONFIDENCE = 0.5
export const MAX_MINIMAP_PLAYBACK_CONFIDENCE = 0.95
export const DEFAULT_PLAYBACK_TRAIL_LOOKBACK_MS = 30_000
export const DEFAULT_PLAYBACK_TRAIL_WINDOW_MS = 15_000
export const DEFAULT_PLAYBACK_TRAIL_STEP_MS = 250
const INSTANT_SEGMENT_HOLD_MS = 1_500
const RESPAWN_SOON_MS = 30_000
const CAMP_CLEAR_PULSE_MS = 3_000
const ROUTE_TIME_EPSILON_MS = 2
const MAXIMUM_CONTINUOUS_CV_GAP_MS = 1_000
const BASE_TRAVEL_ALLOWANCE = 0.035
const TRAVEL_ALLOWANCE_PER_SECOND = 0.045
const IMPOSSIBLE_TRANSITION_PENALTY = 55
const RESPAWN_MOVEMENT_DISTANCE = 0.012
const FOUNTAIN_EVIDENCE_RADIUS = 0.13
const LIFE_INTERVAL_MATCH_TOLERANCE_MS = 2_000
const MINIMUM_FALLBACK_DEATH_MS = 10_000

interface ParticipantSegmentIndex {
  segments: PathSegment[]
  /** Nondecreasing maximum end time through each segment index. */
  prefixMaximumEnd: number[]
}

const minimapSegmentIndexCache = new WeakMap<
  MinimapPathingReview,
  Map<string, ParticipantSegmentIndex>
>()
const timedSegmentCache = new WeakMap<PathSegment, TimedPathPoint[]>()

interface ParticipantDeathIndex {
  events: TimelineEvent[]
  timestamps: number[]
}

const deathEventIndexCache = new WeakMap<
  TimelineEvent[],
  Map<number, ParticipantDeathIndex>
>()

function indexedParticipantDeaths(events: TimelineEvent[], participantId: number) {
  let byParticipant = deathEventIndexCache.get(events)
  if (!byParticipant) {
    byParticipant = new Map()
    for (const event of events) {
      if (event.type !== "CHAMPION_KILL" || event.targetId === undefined) continue
      const index = byParticipant.get(event.targetId) ?? { events: [], timestamps: [] }
      index.events.push(event)
      byParticipant.set(event.targetId, index)
    }
    for (const index of byParticipant.values()) {
      index.events.sort((left, right) => left.timestamp - right.timestamp)
      index.timestamps = index.events.map((event) => event.timestamp)
    }
    deathEventIndexCache.set(events, byParticipant)
  }
  return byParticipant.get(participantId) ?? { events: [], timestamps: [] }
}

export type UnifiedPlaybackSource =
  | "cv_observed"
  | "riot_snapshot"
  | "estimated"

export interface MinimapParticipantBinding {
  participantKey: string
  participantId: number
  reason: "local" | "riot_id" | "team_champion" | "team_slot"
}

export interface UnifiedPlaybackPosition {
  participantId: number
  point: { left: number; top: number }
  source: UnifiedPlaybackSource
  origin: "minimap_cv" | "riot_timeline"
  exact: boolean
  confidence: number
  fromTimestamp: number
  toTimestamp: number
  segmentKind?: PathSegmentKind
}

export interface UnifiedPlaybackTrail {
  key: string
  participantId: number
  source: UnifiedPlaybackSource
  origin: "minimap_cv" | "riot_timeline"
  confidence: number
  points: Array<{ left: number; top: number }>
}

export interface UnifiedPlaybackTrailSegment {
  key: string
  participantId: number
  fromTimestamp: number
  toTimestamp: number
  from: { left: number; top: number }
  to: { left: number; top: number }
  evidence: "observed" | "estimated"
  origin: "minimap_cv" | "riot_timeline"
  confidence: number
}

export interface UnifiedCampMarker {
  key: CampClearEvent["campKey"]
  center: NormalizedPoint
  state: "available" | "cleared" | "respawning"
  latestClear?: CampClearEvent
  justCleared: boolean
  respawnInMs?: number
}

interface UnifiedRouteControl {
  timestamp: number
  point: NormalizedPoint
  source: "cv_observed" | "cv_estimated" | "riot_snapshot"
  origin: "minimap_cv" | "riot_timeline"
  confidence: number
  runKey?: string
}

interface CvRouteRun {
  key: string
  controls: UnifiedRouteControl[]
  confidence: number
}

interface UnifiedParticipantRoute {
  controls: UnifiedRouteControl[]
  timestamps: number[]
  teamId?: number
  life?: {
    events: TimelineEvent[]
    intervals?: ParticipantLifeInterval[]
    windows: PlaybackLifeWindow[]
  }
}

interface PlaybackLifeWindow {
  diedAtMs: number
  respawnAtMs?: number
  renderableRespawnAtMs?: number
  death?: TimelineEvent
}

const noMinimapReviewCacheKey = {}
const unifiedRouteCache = new WeakMap<
  TimelineFrame[],
  WeakMap<object, Map<string, UnifiedParticipantRoute>>
>()

function normalizeIdentity(value?: string) {
  return value?.trim().toLowerCase().replace(/\s+/g, " ") ?? ""
}

function resolveRiotId(value: string, candidates: ParticipantRow[]) {
  const wanted = normalizeIdentity(value)
  if (!wanted) return undefined
  const exact = candidates.filter((entry) => normalizeIdentity(entry.summonerName) === wanted)
  if (exact.length === 1 && wanted.includes("#")) return exact[0]
  // Older scoreboards omitted tags. Never collapse two distinct full Riot IDs.
  const matches = candidates.filter((entry) => {
    const name = normalizeIdentity(entry.summonerName)
    return (!name.includes("#") || !wanted.includes("#")) &&
      name.split("#")[0] === wanted.split("#")[0]
  })
  return matches.length === 1 ? matches[0] : undefined
}

function normalizeChampionName(value?: string) {
  return value?.toLowerCase().replace(/[^a-z0-9]/g, "") ?? ""
}

// Capture can store the display name or the portrait asset key, even within
// a single recording after reconnecting. Both identify the same champion.
const championIdsByName = new Map<string, number>()
for (const { id, name, assetKey } of portraitManifest.champions) {
  championIdsByName.set(normalizeChampionName(name), id)
  championIdsByName.set(normalizeChampionName(assetKey), id)
}
const knownChampionIds = new Set(championIdsByName.values())

function recordedChampionId(name?: string) {
  return championIdsByName.get(normalizeChampionName(name))
}

function teamFor(
  telemetryTeam: "ally" | "enemy",
  ownerTeamId: number | undefined,
) {
  if (ownerTeamId !== 100 && ownerTeamId !== 200) return undefined
  return telemetryTeam === "ally"
    ? ownerTeamId
    : ownerTeamId === 100 ? 200 : 100
}

function participantKeyMetadata(participantKey: string) {
  const riot = participantKey.match(/^(ally|enemy):riot:(.+)$/i)
  if (riot) {
    return {
      team: riot[1].toLocaleLowerCase() as "ally" | "enemy",
      riotId: riot[2],
    }
  }
  const slot = participantKey.match(/^(ally|enemy):slot:([0-9]+):(.+)$/i)
  if (!slot) return undefined
  return {
    team: slot[1].toLocaleLowerCase() as "ally" | "enemy",
    slot: Number(slot[2]),
    championName: slot[3],
  }
}

function indexedSegments(review: MinimapPathingReview | undefined) {
  if (!review) return new Map<string, ParticipantSegmentIndex>()
  const cached = minimapSegmentIndexCache.get(review)
  if (cached) return cached
  const grouped = new Map<string, PathSegment[]>()
  for (const segment of review.segments) {
    const segments = grouped.get(segment.participantKey) ?? []
    segments.push(segment)
    grouped.set(segment.participantKey, segments)
  }
  const result = new Map<string, ParticipantSegmentIndex>()
  for (const [participantKey, segments] of grouped) {
    segments.sort((left, right) =>
      left.startTimeMs - right.startTimeMs || left.endTimeMs - right.endTimeMs,
    )
    let maximumEnd = Number.NEGATIVE_INFINITY
    result.set(participantKey, {
      segments,
      prefixMaximumEnd: segments.map((segment) => {
        maximumEnd = Math.max(maximumEnd, segment.endTimeMs)
        return maximumEnd
      }),
    })
  }
  minimapSegmentIndexCache.set(review, result)
  return result
}

function upperBound(values: number[], target: number) {
  let low = 0
  let high = values.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (values[middle] <= target) low = middle + 1
    else high = middle
  }
  return low
}

function lowerBound(values: number[], target: number) {
  let low = 0
  let high = values.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (values[middle] < target) low = middle + 1
    else high = middle
  }
  return low
}

/**
 * Binds capture-time participant keys to the persisted post-game scoreboard.
 * Every scoreboard participant is used at most once. Ambiguous champion-only
 * matches are deliberately left unbound rather than attaching CV evidence to
 * the wrong player.
 */
export function bindMinimapParticipants(
  review: MinimapPathingReview | undefined,
  scoreboard: ParticipantRow[],
): MinimapParticipantBinding[] {
  if (!review || scoreboard.length === 0) return []
  const owner = scoreboard.find((participant) => participant.isPlayer === 1)
  const ownerTeamId = owner?.teamId
  const unused = new Set(scoreboard.map((participant) => participant.participantId))
  const bindings: MinimapParticipantBinding[] = []

  // Current captures persist complete participant metadata. Older captures may
  // only have path keys, so recover the team, slot, champion, and Riot ID from
  // the canonical participant-key format instead of discarding their evidence.
  const metadataByKey = new Map((review.participants ?? []).map((participant) => [
    participant.participantKey,
    participant,
  ]))
  for (const participantKey of indexedSegments(review).keys()) {
    if (metadataByKey.has(participantKey)) continue
    const parsed = participantKeyMetadata(participantKey)
    if (!parsed) continue
    metadataByKey.set(participantKey, {
      participantKey,
      championName: parsed.championName ?? "",
      team: parsed.team,
      isLocal: false,
    })
  }

  const metadata = [...metadataByKey.values()].sort((left, right) =>
    Number(right.isLocal) - Number(left.isLocal) ||
    left.participantKey.localeCompare(right.participantKey),
  )

  for (const participant of metadata) {
    const parsed = participantKeyMetadata(participant.participantKey)
    const keyIdentity = normalizeIdentity(parsed?.riotId)
    const namedChampion = recordedChampionId(participant.championName)
    const slotChampion = recordedChampionId(parsed?.championName)
    if (namedChampion && slotChampion && namedChampion !== slotChampion) continue
    const wantedChampion = namedChampion ?? slotChampion
    const bind = (row: ParticipantRow | undefined, reason: MinimapParticipantBinding["reason"]) => {
      if (!row || !unused.has(row.participantId)) return
      // Neither a roster slot nor the local marker can override a known
      // conflict. A legacy capture can belong to a different game of this owner.
      const name = normalizeIdentity(row.summonerName)
      if (keyIdentity.includes("#") && name.includes("#") && name !== keyIdentity) return
      // Unknown or localized display names alone cannot prove a conflict.
      const champion = canonicalChampionId(row.championId)
      if (wantedChampion && knownChampionIds.has(champion) && wantedChampion !== champion) return
      bindings.push({ participantKey: participant.participantKey, participantId: row.participantId, reason })
      unused.delete(row.participantId)
    }
    if (participant.isLocal) {
      if (participant.team === "ally") bind(owner, "local")
      continue
    }

    const expectedTeamId = teamFor(participant.team, ownerTeamId)
    // Test uniqueness against the entire team. Consuming one binding must
    // never disambiguate a later untagged name.
    const teamCandidates = scoreboard.filter((candidate) =>
      expectedTeamId === undefined || candidate.teamId === expectedTeamId,
    )

    if (keyIdentity) {
      const match = resolveRiotId(keyIdentity, teamCandidates)
      if (match) {
        bind(match, match === owner ? "local" : "riot_id")
        continue
      }
    }

    if (wantedChampion) {
      const championMatches = teamCandidates.filter((candidate) =>
        canonicalChampionId(candidate.championId) === wantedChampion,
      )
      if (championMatches.length === 1) {
        bind(championMatches[0], "team_champion")
        continue
      }
    }

    const slot = parsed?.slot
    if (slot !== undefined && expectedTeamId !== undefined) {
      const orderedTeam = scoreboard.filter((candidate) => candidate.teamId === expectedTeamId)
        .sort((left, right) => left.participantId - right.participantId)
      bind(orderedTeam[slot], "team_slot")
    }
  }

  return bindings
}

export function clampMinimapPlaybackConfidence(value: number | undefined) {
  if (!Number.isFinite(value)) return DEFAULT_MINIMAP_PLAYBACK_CONFIDENCE
  return Math.max(
    MIN_MINIMAP_PLAYBACK_CONFIDENCE,
    Math.min(MAX_MINIMAP_PLAYBACK_CONFIDENCE, value as number),
  )
}

function usableNormalizedPoint(point: NormalizedPoint | undefined): point is NormalizedPoint {
  return Boolean(
    point &&
    Number.isFinite(point.x) &&
    Number.isFinite(point.y) &&
    point.x >= 0 && point.x <= 1 &&
    point.y >= 0 && point.y <= 1,
  )
}

function usableRouteSegment(segment: PathSegment, minimumConfidence: number) {
  if (segment.kind === "observed") {
    return segment.modelVersion >= 2 && segment.confidence >= minimumConfidence &&
      segment.points.length > 0 && segment.points.every(usableNormalizedPoint)
  }
  return segment.kind === "inferred" && segment.modelVersion >= 3 &&
    segment.confidence >= Math.max(0.35, minimumConfidence * 0.65) &&
    segment.points.length >= 2 && segment.points.every(usableNormalizedPoint)
}

function interpolatePoint(left: NormalizedPoint, right: NormalizedPoint, amount: number) {
  return {
    x: left.x + (right.x - left.x) * amount,
    y: left.y + (right.y - left.y) * amount,
  }
}

function pointDistance(left: NormalizedPoint, right: NormalizedPoint) {
  return Math.hypot(left.x - right.x, left.y - right.y)
}

function segmentContainsTimestamp(segment: PathSegment, timestamp: number) {
  if (segment.endTimeMs > segment.startTimeMs) {
    return timestamp >= segment.startTimeMs && timestamp <= segment.endTimeMs
  }
  return Math.abs(timestamp - segment.startTimeMs) <= INSTANT_SEGMENT_HOLD_MS
}

function timedSegment(segment: PathSegment) {
  let timed = timedSegmentCache.get(segment)
  if (!timed) {
    timed = timedPathPoints(segment)
    timedSegmentCache.set(segment, timed)
  }
  return timed
}

function normalizedPercent(value: number) {
  return Number((value * 100).toFixed(10))
}

/**
 * Add a control without allowing two sources at the same timestamp to create
 * a zero-duration jump. Riot's post-game snapshot is the authoritative anchor;
 * duplicate CV endpoints otherwise retain their strongest confidence.
 */
function appendRouteControl(
  controls: UnifiedRouteControl[],
  incoming: UnifiedRouteControl,
) {
  const existing = controls.at(-1)
  if (!existing || Math.abs(existing.timestamp - incoming.timestamp) > ROUTE_TIME_EPSILON_MS) {
    controls.push(incoming)
    return
  }
  const sourcePriority = (source: UnifiedRouteControl["source"]) =>
    source === "riot_snapshot" ? 3 : source === "cv_observed" ? 2 : 1
  if (sourcePriority(incoming.source) > sourcePriority(existing.source) ||
      (sourcePriority(incoming.source) === sourcePriority(existing.source) &&
        incoming.confidence > existing.confidence)) {
    controls[controls.length - 1] = incoming
  }
}

function normalizeRouteControls(controls: UnifiedRouteControl[]) {
  controls.sort((left, right) => left.timestamp - right.timestamp)
  const normalized: UnifiedRouteControl[] = []
  for (const control of controls) appendRouteControl(normalized, control)
  controls.length = 0
  for (const control of normalized) controls.push(control)
}

function timelineRouteControls(
  frames: TimelineFrame[],
  participantId: number,
  mapId: ReviewMapId,
) {
  const controls: UnifiedRouteControl[] = []
  for (const frame of frames) {
    const participant = frame.participants.find((entry) =>
      entry.participantId === participantId,
    )
    const position = participant?.position
    if (!isUsableMapPosition(position, mapId)) continue
    const percent = mapPositionPercent(position!, mapId)
    appendRouteControl(controls, {
      timestamp: frame.timestamp,
      point: { x: percent.left / 100, y: percent.top / 100 },
      source: "riot_snapshot",
      origin: "riot_timeline",
      confidence: 1,
    })
  }
  return controls.sort((left, right) => left.timestamp - right.timestamp)
}

function smoothedRunControls(controls: UnifiedRouteControl[]) {
  const smoothed = smoothTimedPath(controls.map((control) => ({
    timestamp: control.timestamp,
    point: control.point,
  })), {
    strength: 0.64,
    maximumGapMs: MAXIMUM_CONTINUOUS_CV_GAP_MS,
    maximumNeighbourDistance: 0.08,
  })
  return controls.map((control, index) => ({
    ...control,
    point: smoothed[index].point,
  }))
}

function observedCvRouteRuns(
  index: ParticipantSegmentIndex | undefined,
  minimumConfidence: number,
) {
  if (!index) return []
  const runs: CvRouteRun[] = []
  for (const segment of index.segments) {
    if (segment.kind !== "observed" || !usableRouteSegment(segment, minimumConfidence)) continue
    const segmentControls = timedSegment(segment).map((sample) => ({
      timestamp: sample.timestamp,
      point: sample.point,
      source: "cv_observed" as const,
      origin: "minimap_cv" as const,
      confidence: segment.confidence,
    }))
    const previous = runs.at(-1)
    const previousControl = previous?.controls.at(-1)
    const firstControl = segmentControls[0]
    const continuous = Boolean(
      previous && previousControl &&
      Math.abs(firstControl.timestamp - previousControl.timestamp) <= ROUTE_TIME_EPSILON_MS &&
      pointDistance(previousControl.point, firstControl.point) <= 0.005,
    )
    const run = continuous ? previous! : {
      key: `cv-run:${runs.length}:${Math.round(segment.startTimeMs)}`,
      controls: [],
      confidence: segment.confidence,
    }
    if (!continuous) runs.push(run)
    for (const control of segmentControls) {
      appendRouteControl(run.controls, { ...control, runKey: run.key })
    }
    run.confidence = Math.max(run.confidence, segment.confidence)
  }
  for (const run of runs) {
    normalizeRouteControls(run.controls)
    run.controls = smoothedRunControls(run.controls)
  }
  return runs.filter((run) => run.controls.length > 0)
}

function transitionPenalty(
  from: UnifiedRouteControl,
  to: UnifiedRouteControl,
) {
  const elapsedMs = to.timestamp - from.timestamp
  if (elapsedMs <= 0) return Number.POSITIVE_INFINITY
  const allowance = BASE_TRAVEL_ALLOWANCE +
    elapsedMs / 1_000 * TRAVEL_ALLOWANCE_PER_SECOND
  const excess = Math.max(0, pointDistance(from.point, to.point) - allowance)
  return excess * IMPOSSIBLE_TRANSITION_PENALTY
}

function cvRunReward(run: CvRouteRun) {
  const durationMs = Math.max(
    0,
    run.controls.at(-1)!.timestamp - run.controls[0].timestamp,
  )
  return run.confidence * (
    0.45 +
    Math.min(2.2, durationMs / 1_000 * 0.65) +
    Math.min(1.15, Math.log2(run.controls.length + 1) * 0.34)
  )
}

/**
 * Selects coherent CV runs between mandatory Riot anchors, or to either
 * side of the first and last positioned snapshots. Short CV
 * sightings are valuable, but a map-wide two-frame identity swap costs more
 * than it contributes. This turns missing/rejected runs into an estimated
 * bridge instead of snapping the token to each detector decision.
 */
function coherentCvRunsBetween(
  runs: CvRouteRun[],
  left: UnifiedRouteControl | undefined,
  right: UnifiedRouteControl | undefined,
) {
  const earliest = left ? left.timestamp + ROUTE_TIME_EPSILON_MS : Number.NEGATIVE_INFINITY
  const latest = right ? right.timestamp - ROUTE_TIME_EPSILON_MS : Number.POSITIVE_INFINITY
  const candidates = runs.flatMap((run) => {
    if (run.controls[0].timestamp >= latest || run.controls.at(-1)!.timestamp <= earliest) return []
    const controls = run.controls.filter((control) =>
      control.timestamp > earliest && control.timestamp < latest,
    )
    return controls.length ? [{ ...run, controls }] : []
  }).sort((first, second) =>
    first.controls[0].timestamp - second.controls[0].timestamp,
  )
  if (candidates.length === 0) return []

  const scores = candidates.map((run) =>
    cvRunReward(run) - (left ? transitionPenalty(left, run.controls[0]) : 0),
  )
  const previous = candidates.map(() => -1)
  for (let current = 0; current < candidates.length; current += 1) {
    const reward = cvRunReward(candidates[current])
    for (let candidate = 0; candidate < current; candidate += 1) {
      const from = candidates[candidate].controls.at(-1)!
      const to = candidates[current].controls[0]
      if (to.timestamp <= from.timestamp) continue
      const score = scores[candidate] + reward - transitionPenalty(from, to)
      if (score > scores[current]) {
        scores[current] = score
        previous[current] = candidate
      }
    }
  }

  let bestScore = 0
  let bestIndex = -1
  for (let index = 0; index < candidates.length; index += 1) {
    const score = scores[index] - (right
      ? transitionPenalty(candidates[index].controls.at(-1)!, right)
      : 0)
    if (score > bestScore) {
      bestScore = score
      bestIndex = index
    }
  }
  const selected: CvRouteRun[] = []
  while (bestIndex >= 0) {
    selected.unshift(candidates[bestIndex])
    bestIndex = previous[bestIndex]
  }
  return selected
}

function routeControlPointAt(
  controls: UnifiedRouteControl[],
  timestamps: number[],
  timestamp: number,
) {
  if (controls.length === 0) return undefined
  const afterIndex = upperBound(timestamps, timestamp)
  const before = afterIndex > 0 ? controls[afterIndex - 1] : undefined
  if (before && Math.abs(before.timestamp - timestamp) <= ROUTE_TIME_EPSILON_MS) {
    return before.point
  }
  const after = afterIndex < controls.length ? controls[afterIndex] : undefined
  if (!before || !after || after.timestamp <= before.timestamp) return undefined
  return interpolatePoint(
    before.point,
    after.point,
    (timestamp - before.timestamp) / (after.timestamp - before.timestamp),
  )
}

/**
 * Adds graph-backed model-three inference only when it agrees with the
 * already-selected evidence endpoints. This preserves the navigation shape
 * through fog without allowing a rejected CV identity jump back into playback.
 */
function appendCoherentInferredControls(input: {
  controls: UnifiedRouteControl[]
  segmentIndex?: ParticipantSegmentIndex
  hasObservedCvRuns: boolean
  minimumConfidence: number
}) {
  const inferredSegments = input.segmentIndex?.segments.filter((segment) =>
    segment.kind === "inferred" && usableRouteSegment(segment, input.minimumConfidence),
  ) ?? []
  if (inferredSegments.length === 0) return
  normalizeRouteControls(input.controls)
  // Validate every estimate against the original evidence. An earlier
  // estimate must not legitimize a later conflicting route.
  const timestamps = input.controls.map((control) => control.timestamp)
  const accepted: UnifiedRouteControl[] = []
  for (const [segmentIndex, segment] of inferredSegments.entries()) {
    const first = segment.points[0]
    const last = segment.points.at(-1)!
    const baselineStart = routeControlPointAt(input.controls, timestamps, segment.startTimeMs)
    const baselineEnd = routeControlPointAt(input.controls, timestamps, segment.endTimeMs)
    if (input.hasObservedCvRuns && (
      !baselineStart || !baselineEnd ||
      pointDistance(baselineStart, first) > 0.065 ||
      pointDistance(baselineEnd, last) > 0.065
    )) continue
    const runKey = `cv-inferred:${segmentIndex}:${Math.round(segment.startTimeMs)}`
    for (const { timestamp, point } of timedSegment(segment)) accepted.push({
      timestamp,
      point,
      source: "cv_estimated",
      origin: "minimap_cv",
      confidence: segment.confidence,
      runKey,
    })
  }
  for (const control of accepted) input.controls.push(control)
}

function buildUnifiedParticipantRoute(input: {
  frames: TimelineFrame[]
  minimapReview?: MinimapPathingReview
  participantKey?: string
  participantId: number
  mapId: ReviewMapId
  minimumConfidence: number
}): UnifiedParticipantRoute {
  const riot = timelineRouteControls(input.frames, input.participantId, input.mapId)
  const segmentIndex = input.participantKey
    ? indexedSegments(input.minimapReview).get(input.participantKey)
    : undefined
  const cvRuns = observedCvRouteRuns(segmentIndex, input.minimumConfidence)
  const controls: UnifiedRouteControl[] = []

  if (riot.length) {
    for (let index = 0; index <= riot.length; index += 1) {
      const left = riot[index - 1]
      const right = riot[index]
      for (const run of coherentCvRunsBetween(cvRuns, left, right)) {
        for (const control of run.controls) appendRouteControl(controls, control)
      }
      if (right) appendRouteControl(controls, right)
    }
  } else {
    for (const run of cvRuns) {
      for (const control of run.controls) appendRouteControl(controls, control)
    }
  }

  appendCoherentInferredControls({
    controls,
    segmentIndex,
    hasObservedCvRuns: cvRuns.length > 0,
    minimumConfidence: input.minimumConfidence,
  })

  normalizeRouteControls(controls)
  const teamId = input.frames.flatMap((frame) => frame.participants)
    .find((participant) => participant.participantId === input.participantId)?.teamId
  return {
    controls,
    timestamps: controls.map((control) => control.timestamp),
    teamId,
  }
}

function cachedUnifiedParticipantRoute(input: {
  frames: TimelineFrame[]
  minimapReview?: MinimapPathingReview
  participantKey?: string
  participantId: number
  mapId: ReviewMapId
  minimumConfidence: number
}) {
  let byReview = unifiedRouteCache.get(input.frames)
  if (!byReview) {
    byReview = new WeakMap()
    unifiedRouteCache.set(input.frames, byReview)
  }
  const reviewKey = input.minimapReview ?? noMinimapReviewCacheKey
  let routes = byReview.get(reviewKey)
  if (!routes) {
    routes = new Map()
    byReview.set(reviewKey, routes)
  }
  const cacheKey = [
    input.participantId,
    input.participantKey ?? "riot-only",
    input.mapId,
    input.minimumConfidence,
    input.frames.length,
    input.minimapReview?.segments.length ?? 0,
  ].join(":")
  let route = routes.get(cacheKey)
  if (!route) {
    route = buildUnifiedParticipantRoute(input)
    routes.set(cacheKey, route)
  }
  return route
}

function playbackResultFromControl(
  participantId: number,
  control: UnifiedRouteControl,
): UnifiedPlaybackPosition {
  return {
    participantId,
    point: {
      left: normalizedPercent(control.point.x),
      top: normalizedPercent(control.point.y),
    },
    source: control.source === "cv_estimated" ? "estimated" : control.source,
    origin: control.origin,
    exact: control.source !== "cv_estimated",
    confidence: control.confidence,
    fromTimestamp: control.timestamp,
    toTimestamp: control.timestamp,
    segmentKind: control.source === "cv_observed"
      ? "observed"
      : control.source === "cv_estimated" ? "inferred" : undefined,
  }
}

function deathPoint(event: TimelineEvent | undefined, mapId: ReviewMapId) {
  if (!event || !isUsableMapPosition(event.position, mapId)) return undefined
  const percent = mapPositionPercent(event.position!, mapId)
  return { x: percent.left / 100, y: percent.top / 100 }
}

function isFountainControl(control: UnifiedRouteControl, teamId: number | undefined) {
  const fountain = teamId === 100
    ? { x: 0.035, y: 0.965 }
    : teamId === 200 ? { x: 0.965, y: 0.035 } : undefined
  return fountain !== undefined && pointDistance(control.point, fountain) <= FOUNTAIN_EVIDENCE_RADIUS
}

function credibleRespawnControlAt(input: {
  route: UnifiedParticipantRoute
  death?: TimelineEvent
  diedAtMs: number
  earliestTimestamp?: number
  mapId: ReviewMapId
}) {
  const firstCandidate = input.earliestTimestamp === undefined
    ? upperBound(input.route.timestamps, input.diedAtMs)
    : lowerBound(
      input.route.timestamps,
      Math.max(input.diedAtMs + ROUTE_TIME_EPSILON_MS, input.earliestTimestamp),
    )
  const candidates = input.route.controls.slice(firstCandidate)
    .filter((control) => control.source !== "cv_estimated")
  const reference = deathPoint(input.death, input.mapId)

  if (reference) {
    return candidates.find((control) =>
      pointDistance(control.point, reference) >= RESPAWN_MOVEMENT_DISTANCE,
    )?.timestamp
  }

  let previous: UnifiedRouteControl | undefined
  for (const control of candidates) {
    if (isFountainControl(control, input.route.teamId)) return control.timestamp
    if (previous && pointDistance(previous.point, control.point) >= RESPAWN_MOVEMENT_DISTANCE) {
      return control.timestamp
    }
    previous = control
  }
  return undefined
}

function participantLifeWindows(input: {
  route: UnifiedParticipantRoute
  events: TimelineEvent[]
  lifeIntervals?: ParticipantLifeInterval[]
  participantId: number
  mapId: ReviewMapId
}) {
  // The same route supplies every token and trail sample until review data changes.
  const cached = input.route.life
  if (cached && cached.events === input.events && cached.intervals === input.lifeIntervals) {
    return cached.windows
  }
  const deaths = indexedParticipantDeaths(input.events, input.participantId).events
  const explicit = (input.lifeIntervals ?? []).filter((interval) =>
    interval.participantId === input.participantId &&
    Number.isFinite(interval.diedAtMs) && interval.diedAtMs >= 0,
  ).sort((left, right) => left.diedAtMs - right.diedAtMs)
  const usedExplicit = new Set<ParticipantLifeInterval>()
  const windows: PlaybackLifeWindow[] = deaths.map((death) => {
    const matching = explicit.filter((interval) => !usedExplicit.has(interval) &&
      Math.abs(interval.diedAtMs - death.timestamp) <= LIFE_INTERVAL_MATCH_TOLERANCE_MS)
      .sort((left, right) =>
        Math.abs(left.diedAtMs - death.timestamp) - Math.abs(right.diedAtMs - death.timestamp),
      )[0]
    if (matching) usedExplicit.add(matching)
    const diedAtMs = matching
      ? Math.min(death.timestamp, matching.diedAtMs)
      : death.timestamp
    const explicitRespawnAtMs = matching?.respawnAtMs
    return {
      diedAtMs,
      respawnAtMs: Number.isFinite(explicitRespawnAtMs) && explicitRespawnAtMs! > diedAtMs
        ? explicitRespawnAtMs
        : undefined,
      death,
    }
  })

  for (const interval of explicit) {
    if (usedExplicit.has(interval)) continue
    windows.push({
      diedAtMs: interval.diedAtMs,
      respawnAtMs: Number.isFinite(interval.respawnAtMs) &&
        interval.respawnAtMs! > interval.diedAtMs
        ? interval.respawnAtMs
        : undefined,
    })
  }
  windows.sort((left, right) => left.diedAtMs - right.diedAtMs)
  for (const window of windows) {
    window.renderableRespawnAtMs = renderableRespawnAt(input.route, window, input.mapId)
  }
  input.route.life = { events: input.events, intervals: input.lifeIntervals, windows }
  return windows
}

function renderableRespawnAt(
  route: UnifiedParticipantRoute,
  window: PlaybackLifeWindow,
  mapId: ReviewMapId,
) {
  // If recording stopped mid-death without a timer, apply the same movement
  // and minimum-delay requirements as for a kill without a live observation.
  if (window.respawnAtMs === undefined) {
    return credibleRespawnControlAt({
      route,
      death: window.death,
      diedAtMs: window.diedAtMs,
      earliestTimestamp: window.diedAtMs + MINIMUM_FALLBACK_DEATH_MS,
      mapId,
    })
  }
  if (!window.death || !deathPoint(window.death, mapId)) {
    const firstControl = lowerBound(route.timestamps, window.respawnAtMs)
    return route.controls.slice(firstControl)
      .find((control) => control.source !== "cv_estimated")?.timestamp
  }
  return credibleRespawnControlAt({
    route,
    death: window.death,
    diedAtMs: window.diedAtMs,
    earliestTimestamp: window.respawnAtMs,
    mapId,
  })
}

function latestLifeWindowAt(windows: PlaybackLifeWindow[], timestamp: number) {
  return windows.findLast((window) => window.diedAtMs <= timestamp)
}

function routePositionAt(input: {
  route: UnifiedParticipantRoute
  events: TimelineEvent[]
  lifeIntervals?: ParticipantLifeInterval[]
  lifeWindows?: PlaybackLifeWindow[]
  participantId: number
  timestamp: number
  mapId: ReviewMapId
}): UnifiedPlaybackPosition | undefined {
  const { controls, timestamps } = input.route
  if (controls.length === 0) return undefined
  const lifeWindows = input.lifeWindows ?? participantLifeWindows(input)
  const currentLifeWindow = latestLifeWindowAt(lifeWindows, input.timestamp)
  const resumeAt = currentLifeWindow?.renderableRespawnAtMs
  if (currentLifeWindow && input.timestamp >= currentLifeWindow.diedAtMs &&
      (resumeAt === undefined || input.timestamp < resumeAt)) return undefined

  const afterIndex = upperBound(timestamps, input.timestamp)
  const before = afterIndex > 0 ? controls[afterIndex - 1] : undefined
  if (currentLifeWindow && resumeAt !== undefined && input.timestamp >= resumeAt &&
      (!before || before.timestamp < resumeAt)) return undefined
  if (before && Math.abs(before.timestamp - input.timestamp) <= ROUTE_TIME_EPSILON_MS) {
    return playbackResultFromControl(input.participantId, before)
  }
  let after = afterIndex < controls.length ? controls[afterIndex] : undefined
  if (!before || !after) return undefined

  const nextLifeWindow = lifeWindows.find((window) =>
    window.diedAtMs > input.timestamp && window.diedAtMs < after!.timestamp,
  )
  if (nextLifeWindow) {
    const point = deathPoint(nextLifeWindow.death, input.mapId) ?? before.point
    after = {
      timestamp: nextLifeWindow.diedAtMs,
      point,
      source: "riot_snapshot",
      origin: "riot_timeline",
      confidence: 1,
    }
  }

  const progress = Math.max(0, Math.min(
    1,
    (input.timestamp - before.timestamp) / (after.timestamp - before.timestamp),
  ))
  const point = interpolatePoint(before.point, after.point, progress)
  const cvObserved = before.source === "cv_observed" &&
    after.source === "cv_observed" && before.runKey === after.runKey
  const gapMs = after.timestamp - before.timestamp
  const confidence = cvObserved
    ? Math.min(before.confidence, after.confidence)
    : Math.max(
      0.35,
      Math.min(before.confidence, after.confidence) * Math.exp(-gapMs / 240_000),
    )
  return {
    participantId: input.participantId,
    point: { left: normalizedPercent(point.x), top: normalizedPercent(point.y) },
    source: cvObserved ? "cv_observed" : "estimated",
    origin: before.origin === "minimap_cv" || after.origin === "minimap_cv"
      ? "minimap_cv"
      : "riot_timeline",
    exact: false,
    confidence,
    fromTimestamp: before.timestamp,
    toTimestamp: after.timestamp,
    segmentKind: cvObserved ? "observed" : undefined,
  }
}

/**
 * Resolves one continuous evidence route. Riot snapshots remain mandatory
 * anchors, coherent CV sightings bend the route between them, and every
 * missing interval is estimated between the surrounding accepted controls.
 */
export function unifiedPlaybackPositionAt(input: {
  frames: TimelineFrame[]
  events: TimelineEvent[]
  lifeIntervals?: ParticipantLifeInterval[]
  minimapReview?: MinimapPathingReview
  bindings: MinimapParticipantBinding[]
  participantId: number
  timestamp: number
  mapId: ReviewMapId
  minimumConfidence?: number
}): UnifiedPlaybackPosition | undefined {
  const minimumConfidence = clampMinimapPlaybackConfidence(input.minimumConfidence)
  const participantKey = input.bindings.find(
    (binding) => binding.participantId === input.participantId,
  )?.participantKey
  const route = cachedUnifiedParticipantRoute({
    frames: input.frames,
    minimapReview: input.minimapReview,
    participantKey,
    participantId: input.participantId,
    mapId: input.mapId,
    minimumConfidence,
  })
  const lifeWindows = participantLifeWindows({
    route,
    events: input.events,
    lifeIntervals: input.lifeIntervals,
    participantId: input.participantId,
    mapId: input.mapId,
  })
  return routePositionAt({
    route,
    events: input.events,
    lifeIntervals: input.lifeIntervals,
    lifeWindows,
    participantId: input.participantId,
    timestamp: input.timestamp,
    mapId: input.mapId,
  })
}

export function unifiedPlaybackPositionsAt(input: Omit<
  Parameters<typeof unifiedPlaybackPositionAt>[0],
  "participantId"
> & { participantIds: number[] }) {
  return input.participantIds.flatMap((participantId) => {
    const position = unifiedPlaybackPositionAt({ ...input, participantId })
    return position ? [position] : []
  })
}

/** Use the map's accepted controls, including its death/respawn cutoffs, for
 * navigation. A raw observation can have been rejected as a misplaced icon. */
export function practiceMovementWindows(input: {
  frames: TimelineFrame[]
  events: TimelineEvent[]
  lifeIntervals?: ParticipantLifeInterval[]
  minimapReview?: MinimapPathingReview
  bindings: MinimapParticipantBinding[]
}) {
  const windows: { start: number; end: number }[] = []
  const owner = input.bindings[0]
  if (!owner) return windows
  const route = cachedUnifiedParticipantRoute({
    ...input, ...owner, mapId: 11, minimumConfidence: DEFAULT_MINIMAP_PLAYBACK_CONFIDENCE,
  })
  const life = participantLifeWindows({
    route, events: input.events, lifeIntervals: input.lifeIntervals,
    participantId: owner.participantId, mapId: 11,
  })
  let runKey: string | undefined
  for (const control of route.controls) {
    const time = control.timestamp
    const death = latestLifeWindowAt(life, time)
    if (control.source !== "cv_observed" || (death && time < (death.renderableRespawnAtMs ?? Infinity))) {
      runKey = undefined
      continue
    }
    const last = windows.at(-1)
    if (last && runKey && control.runKey === runKey && !intervalOverlapsLifeGap(life, last.end, time)) {
      last.end = time
    } else {
      windows.push({ start: time, end: time })
    }
    runKey = control.runKey
  }
  return windows
}

function positiveMilliseconds(value: number | undefined, fallback: number) {
  return Number.isFinite(value) && (value as number) > 0
    ? Math.max(1, Math.round(value as number))
    : fallback
}

function intervalOverlapsUnknownSegment(
  index: ParticipantSegmentIndex | undefined,
  fromTimestamp: number,
  toTimestamp: number,
) {
  if (!index) return false
  const firstCandidate = lowerBound(index.prefixMaximumEnd, fromTimestamp)
  for (let segmentIndex = firstCandidate; segmentIndex < index.segments.length; segmentIndex += 1) {
    const segment = index.segments[segmentIndex]
    if (segment.startTimeMs >= toTimestamp) break
    if (
      segment.modelVersion >= 2 &&
      segment.kind === "unknown" &&
      segment.startTimeMs < toTimestamp &&
      segment.endTimeMs > fromTimestamp
    ) return true
  }
  return false
}

function intervalOverlapsLifeGap(
  windows: PlaybackLifeWindow[],
  fromTimestamp: number,
  toTimestamp: number,
) {
  for (const window of windows) {
    if (window.diedAtMs >= toTimestamp) break
    const resumeTimestamp = window.renderableRespawnAtMs
    if (window.diedAtMs < toTimestamp &&
        (resumeTimestamp === undefined || resumeTimestamp > fromTimestamp)) return true
  }
  return false
}

/**
 * Returns a short trail as immutable absolute-clock segments. Segment geometry
 * depends only on its participant and time bounds, never on the current cursor;
 * advancing playback therefore adds or expires whole SVG-ready segments instead
 * of trimming and re-simplifying an existing polyline.
 */
export function unifiedPlaybackTrailSegments(input: {
  frames: TimelineFrame[]
  events: TimelineEvent[]
  lifeIntervals?: ParticipantLifeInterval[]
  minimapReview?: MinimapPathingReview
  bindings: MinimapParticipantBinding[]
  participantId: number
  timestamp: number
  mapId: ReviewMapId
  windowMs?: number
  stepMs?: number
  minimumConfidence?: number
  observedOnly?: boolean
}): UnifiedPlaybackTrailSegment[] {
  const minimumConfidence = clampMinimapPlaybackConfidence(input.minimumConfidence)
  const stepMs = positiveMilliseconds(input.stepMs, DEFAULT_PLAYBACK_TRAIL_STEP_MS)
  const windowMs = Math.max(
    stepMs,
    positiveMilliseconds(input.windowMs, DEFAULT_PLAYBACK_TRAIL_WINDOW_MS),
  )
  const timestamp = Math.max(0, Number.isFinite(input.timestamp) ? input.timestamp : 0)
  const completedThrough = Math.floor(timestamp / stepMs) * stepMs
  if (completedThrough <= 0) return []

  const participantKey = input.bindings.find(
    (binding) => binding.participantId === input.participantId,
  )?.participantKey
  const route = cachedUnifiedParticipantRoute({
    frames: input.frames,
    minimapReview: input.minimapReview,
    participantKey,
    participantId: input.participantId,
    mapId: input.mapId,
    minimumConfidence,
  })
  const segmentIndex = participantKey
    ? indexedSegments(input.minimapReview).get(participantKey)
    : undefined
  const lifeWindows = participantLifeWindows({
    route,
    events: input.events,
    lifeIntervals: input.lifeIntervals,
    participantId: input.participantId,
    mapId: input.mapId,
  })
  const cutoff = Math.max(0, timestamp - windowMs)
  const firstBoundary = Math.floor(cutoff / stepMs) * stepMs
  const segments: UnifiedPlaybackTrailSegment[] = []

  for (let fromTimestamp = firstBoundary;
    fromTimestamp < completedThrough;
    fromTimestamp += stepMs) {
    const toTimestamp = fromTimestamp + stepMs
    if (toTimestamp <= cutoff ||
        intervalOverlapsUnknownSegment(segmentIndex, fromTimestamp, toTimestamp) ||
        intervalOverlapsLifeGap(
          lifeWindows,
          fromTimestamp,
          toTimestamp,
        )) continue

    const midpointTimestamp = fromTimestamp + stepMs / 2
    const from = routePositionAt({
      route,
      events: input.events,
      lifeIntervals: input.lifeIntervals,
      lifeWindows,
      participantId: input.participantId,
      timestamp: fromTimestamp,
      mapId: input.mapId,
    })
    const midpoint = routePositionAt({
      route,
      events: input.events,
      lifeIntervals: input.lifeIntervals,
      lifeWindows,
      participantId: input.participantId,
      timestamp: midpointTimestamp,
      mapId: input.mapId,
    })
    const to = routePositionAt({
      route,
      events: input.events,
      lifeIntervals: input.lifeIntervals,
      lifeWindows,
      participantId: input.participantId,
      timestamp: toTimestamp,
      mapId: input.mapId,
    })
    if (!from || !midpoint || !to) continue

    const positions = [from, midpoint, to]
    const observed = positions.every((position) => position.source === "cv_observed")
    if (input.observedOnly) {
      // A brief loss of tracking can fall entirely between the three trail samples.
      const first = route.controls[upperBound(route.timestamps, fromTimestamp) - 1]
      const last = route.controls[lowerBound(route.timestamps, toTimestamp)]
      if (!observed || !first?.runKey || first.runKey !== last?.runKey) continue
    }
    segments.push({
      key: `trail:${input.participantId}:${fromTimestamp}:${toTimestamp}`,
      participantId: input.participantId,
      fromTimestamp,
      toTimestamp,
      from: from.point,
      to: to.point,
      evidence: observed ? "observed" : "estimated",
      origin: positions.some((position) => position.origin === "minimap_cv")
        ? "minimap_cv"
        : "riot_timeline",
      confidence: Math.min(...positions.map((position) => position.confidence)),
    })
  }
  return segments
}

function dedupePoints(points: NormalizedPoint[]) {
  return points.filter((point, index) => {
    if (index === 0) return true
    const previous = points[index - 1]
    return Math.abs(point.x - previous.x) > 0.0001 || Math.abs(point.y - previous.y) > 0.0001
  })
}

function decimate<T>(values: T[], maximum = 96) {
  if (values.length <= maximum) return values
  return Array.from({ length: maximum }, (_, index) =>
    values[Math.round(index * (values.length - 1) / (maximum - 1))],
  )
}

function segmentPointsBetween(
  segment: PathSegment,
  fromTimestamp: number,
  toTimestamp: number,
) {
  if (segment.points.length === 0 || segment.points.some((point) => !usableNormalizedPoint(point))) return []
  if (segment.endTimeMs <= segment.startTimeMs) {
    return segmentContainsTimestamp(segment, toTimestamp) ? [segment.points[0]] : []
  }
  const start = Math.max(segment.startTimeMs, fromTimestamp)
  const end = Math.min(segment.endTimeMs, toTimestamp)
  if (end < start) return []

  const points: NormalizedPoint[] = []
  const timed = timedSegment(segment)
  const startPoint = pointAtTimedPath(timed, start)?.point
  if (startPoint) points.push(startPoint)
  for (const { timestamp, point } of timed) {
    if (timestamp > start && timestamp < end) points.push(point)
  }
  const endPoint = pointAtTimedPath(timed, end)?.point
  if (endPoint) points.push(endPoint)
  return decimate(dedupePoints(points))
}

/** Returns separate CV polylines so visibility gaps remain visible gaps. */
export function minimapPlaybackTrails(input: {
  minimapReview?: MinimapPathingReview
  bindings: MinimapParticipantBinding[]
  participantIds: number[]
  timestamp: number
  lookbackMs?: number
  minimumConfidence?: number
}): UnifiedPlaybackTrail[] {
  const minimumConfidence = clampMinimapPlaybackConfidence(input.minimumConfidence)
  const lookbackMs = input.lookbackMs ?? DEFAULT_PLAYBACK_TRAIL_LOOKBACK_MS
  const earliest = Math.max(0, input.timestamp - lookbackMs)
  const keyByParticipantId = new Map(input.bindings.map((binding) => [
    binding.participantId,
    binding.participantKey,
  ]))

  return input.participantIds.flatMap((participantId) => {
    const participantKey = keyByParticipantId.get(participantId)
    if (!participantKey) return []
    const runs: Array<{
      startTimeMs: number
      endTimeMs: number
      source: UnifiedPlaybackSource
      confidence: number
      points: NormalizedPoint[]
    }> = []
    const segmentIndex = indexedSegments(input.minimapReview).get(participantKey)
    if (!segmentIndex) return []
    const firstCandidate = lowerBound(segmentIndex.prefixMaximumEnd, earliest)
    for (let segmentNumber = firstCandidate;
      segmentNumber < segmentIndex.segments.length;
      segmentNumber += 1) {
      const segment = segmentIndex.segments[segmentNumber]
      if (segment.startTimeMs > input.timestamp) break
      if (
        segment.modelVersion < 2 ||
        segment.confidence < minimumConfidence ||
        segment.kind === "unknown" ||
        segment.endTimeMs < earliest ||
        segment.startTimeMs > input.timestamp
      ) continue
      const points = segmentPointsBetween(segment, earliest, input.timestamp)
      if (points.length < 2) continue
      const source = segment.kind === "observed"
        ? "cv_observed" as const
        : "estimated" as const
      const previous = runs.at(-1)
      const previousPoint = previous?.points.at(-1)
      const firstPoint = points[0]
      const continuous = Boolean(
        previous &&
        previous.source === source &&
        segment.startTimeMs <= previous.endTimeMs + 1 &&
        previousPoint &&
        Math.abs(previousPoint.x - firstPoint.x) <= 0.0001 &&
        Math.abs(previousPoint.y - firstPoint.y) <= 0.0001,
      )
      if (previous && continuous) {
        previous.endTimeMs = Math.max(previous.endTimeMs, segment.endTimeMs)
        previous.confidence = Math.min(previous.confidence, segment.confidence)
        previous.points = dedupePoints([...previous.points, ...points])
      } else {
        runs.push({
          startTimeMs: segment.startTimeMs,
          endTimeMs: segment.endTimeMs,
          source,
          confidence: segment.confidence,
          points,
        })
      }
    }
    return runs.map((run, index) => ({
      key: `cv:${participantId}:${run.startTimeMs}:${run.endTimeMs}:${index}`,
      participantId,
      source: run.source,
      origin: "minimap_cv" as const,
      confidence: run.confidence,
      points: decimate(dedupePoints(run.points)).map((point) => ({
        left: normalizedPercent(point.x),
        top: normalizedPercent(point.y),
      })),
    }))
  })
}

/** Returns the same fused route used by champion tokens, including its current point. */
export function unifiedPlaybackTrails(input: {
  frames: TimelineFrame[]
  events: TimelineEvent[]
  lifeIntervals?: ParticipantLifeInterval[]
  minimapReview?: MinimapPathingReview
  bindings: MinimapParticipantBinding[]
  participantIds: number[]
  timestamp: number
  mapId: ReviewMapId
  lookbackMs?: number
  minimumConfidence?: number
}): UnifiedPlaybackTrail[] {
  const minimumConfidence = clampMinimapPlaybackConfidence(input.minimumConfidence)
  const lookbackMs = input.lookbackMs ?? DEFAULT_PLAYBACK_TRAIL_LOOKBACK_MS
  const keyByParticipantId = new Map(input.bindings.map((binding) => [
    binding.participantId,
    binding.participantKey,
  ]))
  return input.participantIds.flatMap((participantId) => {
    const route = cachedUnifiedParticipantRoute({
      frames: input.frames,
      minimapReview: input.minimapReview,
      participantKey: keyByParticipantId.get(participantId),
      participantId,
      mapId: input.mapId,
      minimumConfidence,
    })
    const lifeWindows = participantLifeWindows({
      route,
      events: input.events,
      lifeIntervals: input.lifeIntervals,
      participantId,
      mapId: input.mapId,
    })
    const current = routePositionAt({
      route,
      events: input.events,
      lifeIntervals: input.lifeIntervals,
      lifeWindows,
      participantId,
      timestamp: input.timestamp,
      mapId: input.mapId,
    })
    if (!current) return []
    const latestLifeWindow = latestLifeWindowAt(lifeWindows, input.timestamp)
    const latestResumeAt = latestLifeWindow?.renderableRespawnAtMs
    const earliest = Math.max(
      0,
      input.timestamp - lookbackMs,
      latestResumeAt ?? latestLifeWindow?.diedAtMs ?? 0,
    )
    const points: NormalizedPoint[] = []
    const start = routePositionAt({
      route,
      events: input.events,
      lifeIntervals: input.lifeIntervals,
      lifeWindows,
      participantId,
      timestamp: earliest,
      mapId: input.mapId,
    })
    if (start) points.push({ x: start.point.left / 100, y: start.point.top / 100 })
    const firstControl = upperBound(route.timestamps, earliest)
    const lastControl = lowerBound(route.timestamps, input.timestamp)
    const includedControls = route.controls.slice(firstControl, lastControl)
    points.push(...includedControls.map((control) => control.point))
    points.push({ x: current.point.left / 100, y: current.point.top / 100 })
    const routePoints = simplifyTimedPath(
      dedupePoints(points).map((point, index) => ({ timestamp: index, point })),
      0.0025,
      192,
    ).map((sample) => sample.point)
    if (routePoints.length < 2) return []
    const hasCvEvidence = includedControls.some((control) =>
      control.origin === "minimap_cv",
    ) || current.origin === "minimap_cv"
    return [{
      // Vue must patch this polyline in place while playback advances. Including
      // the clock bounds in the key recreated the SVG node every tick, which
      // made its antialiasing and drop shadow visibly flash.
      key: `fused:${participantId}`,
      participantId,
      source: current.source,
      origin: hasCvEvidence ? "minimap_cv" as const : "riot_timeline" as const,
      confidence: current.confidence,
      points: routePoints.map((point) => ({
        left: normalizedPercent(point.x),
        top: normalizedPercent(point.y),
      })),
    }]
  })
}

export function reliableMinimapSegments(
  review: MinimapPathingReview | undefined,
  minimumConfidence?: number,
) {
  const threshold = clampMinimapPlaybackConfidence(minimumConfidence)
  return (review?.segments ?? []).filter((segment) => usableRouteSegment(segment, threshold))
}

/** Practice Tool has no scoreboard. ID 1 exists only on the map and its local life intervals. */
export function practiceMapEvidence(
  recording: Pick<PracticeRecording, "gameId" | "championId">,
  review: MinimapPathingReview | undefined,
) {
  if (!review || (review.analysis && (
    review.analysis.gameId !== recording.gameId || review.analysis.status !== "complete"
  ))) return undefined

  const campClears = review.campClears.filter((clear) =>
    clear.gameId === recording.gameId && verifiedPracticeClear(clear))
  const locals = review.participants?.filter((participant) => participant.isLocal) ?? []
  const local = locals.length === 1 ? locals[0] : undefined
  const key = local && participantKeyMetadata(local.participantKey)
  const champion = canonicalChampionId(recording.championId)
  const verified = local && local.team === "ally" && local.participantKey.trim().length > 0 &&
    !/^enemy:/i.test(local.participantKey) &&
    recordedChampionId(local.championName) === champion &&
    (!key?.championName || recordedChampionId(key.championName) === champion) &&
    !review.participants?.some((other) => other !== local && other.participantKey === local.participantKey)
  const segments = verified ? reliableMinimapSegments(review).filter((segment) =>
    segment.gameId === recording.gameId && segment.participantKey === local.participantKey &&
    segment.kind === "observed" && segment.startTimeMs >= 0 &&
    Number.isFinite(segment.endTimeMs) && segment.endTimeMs >= segment.startTimeMs,
  ) : []
  const binding: MinimapParticipantBinding | undefined = local && segments.length
    ? { participantId: 1, participantKey: local.participantKey, reason: "local" }
    : undefined
  return {
    review: { segments, campClears },
    bindings: binding ? [binding] : [],
    participants: binding ? [{
      participantId: binding.participantId,
      championId: recording.championId,
      isPlayer: 1,
      summonerName: "You",
    }] : [],
  }
}

export function minimapPlaybackDuration(review: MinimapPathingReview | undefined) {
  return Math.max(
    0,
    ...(review?.segments ?? []).map((segment) => segment.endTimeMs),
    ...(review?.campClears ?? []).map((clear) => clear.clearedAtMs),
  )
}

export function minimapFirstEvidenceTimestamp(
  review: MinimapPathingReview | undefined,
  minimumConfidence?: number,
) {
  const segments = reliableMinimapSegments(review, minimumConfidence)
  const timestamps = [
    ...segments.map((segment) => segment.startTimeMs),
    ...(review?.campClears ?? []).map((clear) => clear.clearedAtMs),
  ]
  return timestamps.length ? Math.min(...timestamps) : Number.POSITIVE_INFINITY
}

export function minimapCampMarkersAt(
  campClears: CampClearEvent[],
  timestamp: number,
): UnifiedCampMarker[] {
  return SUMMONERS_RIFT_CAMPS
    .filter((camp) => camp.respawnRule !== "epic")
    .map((camp) => {
      const latestClear = campClears.filter((clear) =>
        clear.campKey === camp.key && clear.clearedAtMs <= timestamp,
      ).sort((left, right) => left.clearedAtMs - right.clearedAtMs).at(-1)
      const fallbackRespawnDuration = campRespawnDurationMs(camp.key)
      const respawnAtMs = latestClear?.respawnAtMs ?? (
        latestClear && fallbackRespawnDuration !== undefined
          ? latestClear.clearedAtMs + fallbackRespawnDuration
          : undefined
      )
      const respawnInMs = respawnAtMs === undefined
        ? undefined
        : respawnAtMs - timestamp
      const available = !latestClear || (respawnInMs !== undefined && respawnInMs <= 0)
      return {
        key: camp.key,
        center: camp.center,
        latestClear,
        state: available
          ? "available" as const
          : respawnInMs !== undefined && respawnInMs <= RESPAWN_SOON_MS
            ? "respawning" as const
            : "cleared" as const,
        justCleared: Boolean(
          latestClear && timestamp - latestClear.clearedAtMs <= CAMP_CLEAR_PULSE_MS,
        ),
        respawnInMs: !available && respawnInMs !== undefined ? respawnInMs : undefined,
      }
    })
}

export function campClearName(campKey: CampClearEvent["campKey"]) {
  return campKey.split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ")
}
