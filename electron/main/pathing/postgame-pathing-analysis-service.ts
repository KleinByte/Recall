import { createHash } from "node:crypto"
import type {
  ChampionPositionObservation,
  PathSegment,
  PathSegmentKind,
} from "../../../src/shared/minimap/contracts.js"
import {
  MinimapTelemetryRepository,
  type PathingReviewData,
} from "../database/minimap-telemetry-repo.js"
import {
  PathReconstructor,
  PATH_RECONSTRUCTION_MODEL_VERSION,
} from "./path-reconstructor.js"
import { PathingPolicyGate, type PathingPolicyContext } from "./pathing-policy-gate.js"
import { SUMMONERS_RIFT_GRAPH } from "./summoners-rift-graph.js"
import { verifiedPracticeClear, type PracticePlayback } from "../../../src/shared/minimap/review.js"
import { DEFAULT_MINIMAP_PLAYBACK_CONFIDENCE } from "../../../src/shared/minimap/path-processing.js"
import type { LiveGameCaptureRepository } from "../database/live-game-capture-repo.js"
import { deriveParticipantLifeIntervals } from "../matches/participant-life-intervals.js"

interface HistoryContext {
  livePhase: PathingPolicyContext["livePhase"]
  gameActive: boolean
  collectionDisabled: boolean
}

export interface PathingCoverage {
  participantCount: number
  observationCount: number
  segmentCount: number
  durationMs: number
  byKindMs: Record<PathSegmentKind, number>
  byKindPercent: Record<PathSegmentKind, number>
}

export interface PostGameAnalysisResult {
  analysisId: string
  reused: boolean
  coverage: PathingCoverage
  segments: PathSegment[]
}

function stableInputHash(observations: ChampionPositionObservation[]) {
  const canonical = [...observations]
    .sort((left, right) =>
      left.participantKey.localeCompare(right.participantKey) ||
      left.gameTimeMs - right.gameTimeMs ||
      left.frameSequence - right.frameSequence)
    .map((entry) => [
      entry.participantKey,
      entry.championName,
      entry.team,
      entry.isLocal ? 1 : 0,
      Math.round(entry.gameTimeMs),
      Math.round(entry.position.x * 10_000),
      Math.round(entry.position.y * 10_000),
      Math.round(entry.identityConfidence * 1_000),
      Math.round(entry.positionConfidence * 1_000),
      entry.frameSequence,
      entry.detectorVersion,
      entry.continuity ?? "legacy",
    ])
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex")
}

function coverageFor(
  participantCount: number,
  observationCount: number,
  segments: PathSegment[],
): PathingCoverage {
  const byKindMs: Record<PathSegmentKind, number> = {
    observed: 0,
    interpolated: 0,
    inferred: 0,
    unknown: 0,
  }
  for (const segment of segments) {
    byKindMs[segment.kind] += Math.max(0, segment.endTimeMs - segment.startTimeMs)
  }
  const durationMs = Object.values(byKindMs).reduce((sum, value) => sum + value, 0)
  const percentage = (value: number) => durationMs > 0 ? value / durationMs : 0
  return {
    participantCount,
    observationCount,
    segmentCount: segments.length,
    durationMs,
    byKindMs,
    byKindPercent: {
      observed: percentage(byKindMs.observed),
      interpolated: percentage(byKindMs.interpolated),
      inferred: percentage(byKindMs.inferred),
      unknown: percentage(byKindMs.unknown),
    },
  }
}

/**
 * Converts immutable, visibly observed minimap points into a versioned review
 * artifact. The policy gate is deliberately checked before any database read
 * or path calculation, so an active match cannot query inferred positions.
 */
export class PostGamePathingAnalysisService {
  constructor(
    private readonly repository: MinimapTelemetryRepository,
    private readonly gate = new PathingPolicyGate(),
    private readonly reconstructor = new PathReconstructor(gate),
  ) {}

  run(input: {
    gameId: number
    puuid: string
    policy: PathingPolicyContext
  }): PostGameAnalysisResult {
    this.gate.assertPostGame(input.policy)
    if (input.policy.gameId !== input.gameId) {
      throw new Error("pathing_policy_game_mismatch")
    }
    const observations = this.repository.loadChampionObservations(input.gameId, input.puuid)
    const grouped = new Map<string, ChampionPositionObservation[]>()
    for (const observation of observations) {
      const values = grouped.get(observation.participantKey) ?? []
      values.push(observation)
      grouped.set(observation.participantKey, values)
    }
    const inputHash = stableInputHash(observations)
    const existing = this.repository.findPathingAnalysis({
      gameId: input.gameId,
      puuid: input.puuid,
      inputHash,
      graphVersion: SUMMONERS_RIFT_GRAPH.version,
      modelVersion: PATH_RECONSTRUCTION_MODEL_VERSION,
    })
    if (existing?.status === "complete") {
      const { segments } = this.repository.getReview(input.gameId, input.puuid, existing.analysisId)
      return {
        analysisId: existing.analysisId,
        reused: true,
        coverage: coverageFor(grouped.size, observations.length, segments),
        segments,
      }
    }
    const segments = [...grouped.entries()].flatMap(([participantKey, points]) =>
      this.reconstructor.buildSegments({
        policy: input.policy,
        gameId: input.gameId,
        participantKey,
        observations: points,
      }))
    const coverage = coverageFor(grouped.size, observations.length, segments)
    const analysisId = this.repository.startPathingAnalysis({
      gameId: input.gameId,
      puuid: input.puuid,
      inputHash,
      graphVersion: SUMMONERS_RIFT_GRAPH.version,
      modelVersion: PATH_RECONSTRUCTION_MODEL_VERSION,
      coverage,
    })
    try {
      this.repository.replacePathSegments(analysisId, segments)
    } catch (error) {
      const code = error instanceof Error ? error.message : "postgame_pathing_analysis_failed"
      this.repository.failPathingAnalysis(analysisId, code)
      throw error
    }
    return { analysisId, reused: false, coverage, segments }
  }

  review(gameId: number, puuid: string): PathingReviewData {
    return this.repository.getReview(gameId, puuid)
  }

  /** Recover flushed tracks when capture stopped before post-game analysis. */
  reviewHistory(gameId: number, puuid: string, context: HistoryContext): PathingReviewData {
    const saved = this.review(gameId, puuid)
    // Participants are read from this owner's persisted track chunks. Skip
    // decoding entirely on normal reviews, or when only camp events exist.
    if (saved.analysis?.status === "complete" || !saved.participants.length ||
        context.collectionDisabled !== false || context.gameActive !== false ||
        (context.livePhase !== "Idle" && context.livePhase !== "PostGame")) return saved
    try {
      if (!this.repository.canRepairPathing(gameId, puuid)) return saved
      this.run({
        gameId, puuid,
        policy: { gameId, livePhase: "PostGame", matchCompleted: true },
      })
      return this.review(gameId, puuid)
    } catch {
      // Preserve independently recorded camp evidence even if a track is corrupt.
      this.repository.deferPathingRepair(gameId, puuid)
      return saved
    }
  }

  /** Practice has no competitive roster. Only the verified local track can
   * supply a marker. The render-only participant ID never enters grading. */
  reviewPractice(
    gameId: number,
    puuid: string,
    context: HistoryContext,
    captures: Pick<LiveGameCaptureRepository, "listSnapshots">,
  ): PracticePlayback {
    if (context.gameActive || !["Idle", "PostGame"].includes(context.livePhase)) {
      throw new Error("Finish the current game before opening a practice recording.")
    }
    if (context.collectionDisabled) throw new Error("Practice playback is paused during database maintenance.")
    const [recording] = this.repository.listPracticeRecordings(puuid, gameId)
    if (!recording) throw new Error("This practice recording is no longer available.")
    const review = this.reviewHistory(gameId, puuid, context)
    const participants = review.participants.filter((player) => player.isLocal && player.team === "ally")
    if (participants.length !== 1) throw new Error("The local champion could not be verified.")
    const segments = review.segments.filter((entry) =>
      entry.participantKey === participants[0].participantKey && entry.kind === "observed" &&
      entry.modelVersion >= 2 && entry.confidence >= DEFAULT_MINIMAP_PLAYBACK_CONFIDENCE)
    const campClears = review.campClears.filter(verifiedPracticeClear)
    if (!segments.length && !campClears.length) {
      throw new Error("This recording has too little tracking data to replay.")
    }
    const lifeIntervals = deriveParticipantLifeIntervals(captures.listSnapshots(gameId, puuid), [
      { participantId: 1, isPlayer: 1 },
    ])
    return { recording, participants, segments, campClears, lifeIntervals }
  }
}
