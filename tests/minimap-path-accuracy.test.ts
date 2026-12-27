import { describe, expect, it } from "vitest"
import type { ChampionPositionObservation } from "../src/shared/minimap/contracts.js"
import { preparePathRuns } from "../src/shared/minimap/path-processing.js"
import { reliableMinimapSegments, unifiedPlaybackPositionAt } from "../src/helpers/unified-playback"
import { PathReconstructor } from "../electron/main/pathing/path-reconstructor.js"

const policy = { gameId: 9, livePhase: "PostGame" as const, matchCompleted: true }

function observation(input: Partial<ChampionPositionObservation> = {}): ChampionPositionObservation {
  return {
    gameId: 9,
    participantKey: "ally:zac",
    championName: "Zac",
    team: "ally",
    isLocal: true,
    gameTimeMs: 10_000,
    position: { x: 0.1, y: 0.1 },
    source: "minimap_cv",
    identityConfidence: 0.9,
    positionConfidence: 0.9,
    frameSequence: 10,
    detectorVersion: 2,
    continuity: "continuous",
    ...input,
  }
}

describe("accuracy-first minimap paths", () => {
  it("accepts a large observed displacement without a champion speed cap", () => {
    const start = observation()
    const end = observation({
      gameTimeMs: 10_125,
      frameSequence: 11,
      position: { x: 0.82, y: 0.76 },
    })
    const segment = new PathReconstructor().reconstructGap({
      policy,
      gameId: 9,
      participantKey: start.participantKey,
      start,
      end,
    })
    expect(segment.kind).toBe("observed")
    expect(segment.points).toEqual([start.position, end.position])
  })

  it("estimates a graph-backed route across feasible missing visibility", () => {
    const start = observation({ position: { x: 0.266, y: 0.468 } })
    const end = observation({
      gameTimeMs: 30_000,
      frameSequence: 80,
      position: { x: 0.535, y: 0.733 },
      continuity: "relocation",
    })
    const segment = new PathReconstructor().reconstructGap({
      policy,
      gameId: 9,
      participantKey: start.participantKey,
      start,
      end,
    })
    expect(segment.kind).toBe("inferred")
    expect(segment.confidence).toBeGreaterThan(0)
    expect(segment.points[0]).toEqual(start.position)
    expect(segment.points.at(-1)).toEqual(end.position)
    expect(segment.points.length).toBeGreaterThan(2)
    expect(segment.inferenceMode).toBe("smoothed_postgame")
    expect(segment.uncertaintyRadius).toHaveLength(segment.points.length)
  })

  it("does not connect low-confidence detections", () => {
    const start = observation({ identityConfidence: 0.55 })
    const end = observation({ gameTimeMs: 10_125, frameSequence: 11 })
    const segments = new PathReconstructor().buildSegments({
      policy,
      gameId: 9,
      participantKey: start.participantKey,
      observations: [start, end],
    })
    expect(segments).toHaveLength(1)
    expect(segments[0].kind).toBe("unknown")
  })

  it("keeps a confirmed relocation as two sightings without a route", () => {
    const start = observation()
    const end = observation({
      gameTimeMs: 10_125,
      frameSequence: 11,
      position: { x: 0.8, y: 0.8 },
      continuity: "relocation",
    })
    const segment = new PathReconstructor().reconstructGap({
      policy,
      gameId: 9,
      participantKey: start.participantKey,
      start,
      end,
    })
    expect(segment.kind).toBe("unknown")
  })

  it("uses a brief sighting to split and refine the hidden route", () => {
    const start = observation({
      position: { x: 0.266, y: 0.468 },
    })
    const brief = observation({
      gameTimeMs: 20_000,
      frameSequence: 50,
      position: { x: 0.267, y: 0.563 },
      continuity: "relocation",
    })
    const end = observation({
      gameTimeMs: 30_000,
      frameSequence: 90,
      position: { x: 0.481, y: 0.638 },
      continuity: "relocation",
    })
    const segments = new PathReconstructor().buildSegments({
      policy,
      gameId: 9,
      participantKey: start.participantKey,
      observations: [start, brief, end],
    })

    expect(segments.map((segment) => segment.kind)).toEqual(["inferred", "inferred"])
    expect(segments[0].points.at(-1)).toEqual(brief.position)
    expect(segments[1].points[0]).toEqual(brief.position)
  })

  it("never connects legacy observations without explicit continuity", () => {
    const start = observation({ continuity: undefined })
    const end = observation({
      gameTimeMs: 10_125,
      frameSequence: 11,
      position: { x: 0.8, y: 0.8 },
      continuity: undefined,
    })
    const segment = new PathReconstructor().reconstructGap({
      policy,
      gameId: 9,
      participantKey: start.participantKey,
      start,
      end,
    })
    expect(segment.kind).toBe("unknown")
  })

  it("keeps both visible runs when one confirmed sample falls below the playback threshold", () => {
    const observations = [.92, .68, .95, .65, .91, .92, .90].map((identityConfidence, index) =>
      observation({
        identityConfidence, positionConfidence: 1,
        frameSequence: 10 + index, gameTimeMs: 10_000 + index * 250,
        position: { x: .1 + index * .01, y: .8 },
      }),
    )
    const participantKey = observations[0].participantKey
    const segments = new PathReconstructor().buildSegments({ policy, gameId: 9, participantKey, observations })
    expect(segments.map((segment) => segment.confidence)).toEqual([.68, .65, .90])
    expect(segments.map((segment) => segment.pointTimesMs)).toEqual([
      [10_000, 10_250, 10_500], [10_500, 10_750, 11_000], [11_000, 11_250, 11_500],
    ])
    expect(segments[0].points.at(-1)).toEqual(observations[2].position)
    expect(segments[2].points[0]).toEqual(observations[4].position)
    expect(preparePathRuns(segments).map((run) => run.confidence)).toEqual([.68, .65, .90])

    const minimapReview = { segments, campClears: [] }
    expect(reliableMinimapSegments(minimapReview)).toEqual([segments[0], segments[2]])
    const at = (timestamp: number) => unifiedPlaybackPositionAt({
      minimapReview, timestamp, mapId: 11, frames: [], events: [], participantId: 1,
      bindings: [{ participantKey, participantId: 1, reason: "local" }],
    })
    expect(at(10_500)?.source).toBe("cv_observed")
    expect(at(10_500)?.point.left).toBeCloseTo(12)
    expect(at(10_750)?.source).toBe("estimated")
    expect(at(11_000)?.source).toBe("cv_observed")
    expect(at(11_000)?.point.left).toBeCloseTo(14)
  })

  it("compacts continuous observations into one timed, smoothed run", () => {
    const observations = [
      observation({ gameTimeMs: 10_000, frameSequence: 10, position: { x: .2, y: .8 } }),
      observation({ gameTimeMs: 10_250, frameSequence: 11, position: { x: .212, y: .79 } }),
      observation({ gameTimeMs: 10_500, frameSequence: 12, position: { x: .202, y: .798 } }),
      observation({ gameTimeMs: 10_750, frameSequence: 13, position: { x: .224, y: .78 } }),
      observation({ gameTimeMs: 11_000, frameSequence: 14, position: { x: .235, y: .77 } }),
    ]
    const segments = new PathReconstructor().buildSegments({
      policy,
      gameId: 9,
      participantKey: "ally:zac",
      observations,
    })

    expect(segments).toHaveLength(1)
    expect(segments[0]).toMatchObject({
      kind: "observed",
      startTimeMs: 10_000,
      endTimeMs: 11_000,
      modelVersion: 4,
      pointTimesMs: [10_000, 10_250, 10_500, 10_750, 11_000],
    })
    expect(segments[0].points).toHaveLength(observations.length)
    expect(segments[0].points[0]).toEqual(observations[0].position)
    expect(segments[0].points.at(-1)).toEqual(observations.at(-1)!.position)
    expect(segments[0].points[2].x).toBeGreaterThan(observations[2].position.x)
  })
})
