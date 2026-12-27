import type { CampClearEvent, PathSegment } from "./contracts.js"
import { SUMMONERS_RIFT_CAMPS } from "./camp-map.js"
import { DEFAULT_MINIMAP_PLAYBACK_CONFIDENCE } from "./path-processing.js"

/** A Practice recording has no roster to disambiguate other players' clears. */
export function verifiedPracticeClear(event: CampClearEvent) {
  return event.attribution === "local" && event.clearedAtMs >= 0 && Number.isFinite(event.clearedAtMs) &&
    event.attributionConfidence <= 1 && event.sourceConfidence <= 1 &&
    Math.min(event.attributionConfidence, event.sourceConfidence) >= DEFAULT_MINIMAP_PLAYBACK_CONFIDENCE &&
    SUMMONERS_RIFT_CAMPS.some((camp) => camp.key === event.campKey && camp.respawnRule !== "epic")
}

/** Practice Tool history has recordings but no competitive scoreboard. */
export interface PracticeRecording {
  gameId: number
  playedAt: number
  durationSecs: number
  championId: number
}

export interface PracticePlayback extends MinimapPathingReview {
  recording: PracticeRecording
  lifeIntervals: { participantId: number; diedAtMs: number; respawnAtMs?: number }[]
}

export interface MinimapPathingAnalysisSummary {
  analysisId: string
  gameId: number
  puuid: string
  inputHash: string
  graphVersion: number
  modelVersion: number
  status: "running" | "complete" | "failed"
  coverage: Record<string, unknown>
  createdAt: number
  completedAt?: number
  errorCode?: string
}

export interface MinimapPathingReview {
  analysis?: MinimapPathingAnalysisSummary
  participants?: Array<{
    participantKey: string
    championName: string
    team: "ally" | "enemy"
    isLocal: boolean
  }>
  segments: PathSegment[]
  campClears: CampClearEvent[]
}
