import type {
  CompactTimelineFrame,
  CompactTimelineParticipantField,
  CompactTimelineParticipantFrame,
} from "../riot/timeline-mapper.js"
import { RVI_PHASE_FRAME_TOLERANCE_MS } from "./rvi-timeline.js"

/** Use the same phase tolerance as Grade for labels and personal records. */
export function phaseFrame(frames: readonly CompactTimelineFrame[], timestamp: number) {
  const frame = frames.reduce<CompactTimelineFrame | undefined>((closest, frame) =>
    !closest || Math.abs(frame.timestamp - timestamp) < Math.abs(closest.timestamp - timestamp)
      ? frame : closest, undefined)
  return frame && Math.abs(frame.timestamp - timestamp) <= RVI_PHASE_FRAME_TOLERANCE_MS
    ? frame : undefined
}

/** The compact mapper writes zero placeholders for missing source fields. */
export function observedFrameValue(
  row: CompactTimelineParticipantFrame | undefined,
  field: CompactTimelineParticipantField,
): number | undefined {
  if (!row || row.missingFields?.includes(field)) return undefined
  return Number.isFinite(row[field]) && row[field] >= 0 ? row[field] : undefined
}

export function frameDifference(
  frame: CompactTimelineFrame | undefined,
  playerId: number,
  opponentId: number,
  metric: "totalGold" | "level" | "cs",
): number | undefined {
  if (!frame) return undefined
  const read = (id: number) => {
    const row = frame.participants.find((entry) => entry.participantId === id)
    if (metric !== "cs") return observedFrameValue(row, metric)
    const lane = observedFrameValue(row, "minionsKilled")
    const jungle = observedFrameValue(row, "jungleMinionsKilled")
    return lane !== undefined && jungle !== undefined ? lane + jungle : undefined
  }
  const mine = read(playerId)
  const theirs = read(opponentId)
  return mine !== undefined && theirs !== undefined ? mine - theirs : undefined
}
