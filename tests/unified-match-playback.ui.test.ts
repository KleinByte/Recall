// @vitest-environment happy-dom

import { mount } from "@vue/test-utils"
import { nextTick } from "vue"
import { describe, expect, it } from "vitest"
import MatchPlaybackMap from "../src/components/MatchPlaybackMap.vue"
import type { MinimapPathingReview } from "../src/shared/minimap/review"
import type { TimelineFrame } from "../src/types/review"
import type { MatchRow, ParticipantRow } from "../src/types/stats"

const match = {
  gameId: 42,
  playedAt: 1_725_000_000_000,
  durationSecs: 600,
  mode: "sr_normal",
  modeFamily: "sr",
  gameVersion: "16.14.1",
} as MatchRow

const owner = {
  gameId: 42,
  participantPuuid: "owner-puuid",
  puuid: "owner-puuid",
  participantId: 1,
  teamId: 100,
  isPlayer: 1,
  championId: 20,
  summonerName: "Owner#NA1",
  items: [],
  perks: [],
} as ParticipantRow

function frame(timestamp: number, position: { x: number; y: number }): TimelineFrame {
  return {
    timestamp,
    blueGold: 0,
    redGold: 0,
    ownerGold: 0,
    ownerLevel: 1,
    ownerXp: 0,
    ownerCs: 0,
    participants: [{
      participantId: 1,
      teamId: 100,
      currentGold: 0,
      totalGold: 0,
      level: 1,
      xp: 0,
      minionsKilled: 0,
      jungleMinionsKilled: 0,
      position,
    }],
  }
}

const minimapReview: MinimapPathingReview = {
  participants: [{
    participantKey: "ally:riot:owner#na1",
    championName: "Nunu & Willump",
    team: "ally",
    isLocal: true,
  }],
  segments: [{
    gameId: 42,
    participantKey: "ally:riot:owner#na1",
    startTimeMs: 59_000,
    endTimeMs: 61_000,
    kind: "observed",
    points: [{ x: .2, y: .7 }, { x: .3, y: .6 }],
    confidence: .94,
    modelVersion: 2,
  }, {
    gameId: 42,
    participantKey: "ally:riot:owner#na1",
    startTimeMs: 61_001,
    endTimeMs: 119_000,
    kind: "unknown",
    points: [],
    confidence: 0,
    modelVersion: 2,
  }],
  campClears: [{
    gameId: 42,
    puuid: "owner-puuid",
    campKey: "west_blue",
    clearedAtMs: 45_000,
    respawnAtMs: 315_000,
    source: "minimap_cv",
    sourceConfidence: .93,
    attribution: "local",
    attributionConfidence: .91,
    evidence: {
      campTransition: true,
      localPositionObserved: true,
      transitionConfidence: .93,
    },
    routeIndex: 0,
    algorithmVersion: 4,
  }],
}

describe("Practice Tool recording playback", () => {
  const recording = {
    gameId: 42, playedAt: match.playedAt, durationSecs: 600, championId: 20, modeFamily: "sr" as const,
  }
  const props = {
    practice: true, compact: true, match: recording, timestamp: 60_000,
    participants: [], events: [], frames: [], minimapReview,
  }

  it("uses one neutral You marker and plays the local trail and camp clears in both layouts", async () => {
    const wrapper = mount(MatchPlaybackMap, { props })
    const token = wrapper.get(".champion-token")
    expect(wrapper.findAll(".champion-token")).toHaveLength(1)
    expect(token.get(".participant-label").text()).toBe("You")
    expect(token.get("img").attributes("src")).toContain("/20.png")
    expect(token.classes()).toEqual(expect.arrayContaining(["owner", "practice-owner", "cv-observed"]))
    expect(token.classes()).not.toContain("red")
    expect(token.classes()).not.toContain("blue")
    expect(wrapper.find(".trail-segment.evidence-observed").exists()).toBe(true)
    expect(wrapper.find(".world-marker, .playback-event, .playback-roster").exists()).toBe(false)
    expect(wrapper.get(".scrubber").attributes("max")).toBe("600000")
    await wrapper.get(".camp-state-marker.local").trigger("click")
    expect(wrapper.emitted("update:timestamp")?.at(-1)).toEqual([45_000])
    await wrapper.get(".play-button").trigger("click")
    expect(wrapper.get(".play-button").attributes("aria-label")).toBe("Pause playback")
    await wrapper.get(".scrubber").setValue("60000")
    expect(wrapper.get(".play-button").attributes("aria-label")).toBe("Play playback")
    await wrapper.get('[aria-label="Expand map playback"]').trigger("click")
    await nextTick()
    const dialog = document.body.querySelector('[role="dialog"]')!
    expect(dialog.querySelector(".participant-label")?.textContent).toBe("You")
    expect(dialog.querySelector(".trail-segment.evidence-observed")).toBeTruthy()
    expect(dialog.querySelector(".scrubber")?.getAttribute("aria-valuetext")).toBe("1:00")
    wrapper.unmount()
  })

  it("opens at the first renderable sighting, skipping observations during death or disabling an empty run", async () => {
    const early = minimapReview.segments[0]
    const late = { ...early, startTimeMs: 120_275, endTimeMs: 122_275 }
    const wrapper = mount(MatchPlaybackMap, { props: {
      ...props, timestamp: 0,
      lifeIntervals: [{ participantId: 1, diedAtMs: 50_000, respawnAtMs: 70_000 }],
      minimapReview: { ...minimapReview, campClears: [], segments: [early, late] },
    } })
    await nextTick()
    expect(wrapper.emitted("update:timestamp")?.at(-1)).toEqual([120_275])
    expect(wrapper.find(".champion-token").exists()).toBe(true)
    await wrapper.get(".scrubber").trigger("keydown", { key: "ArrowRight", altKey: true })
    await wrapper.get(".playback-panel").trigger("keydown", { key: "ArrowLeft", altKey: true })
    expect(wrapper.emitted("update:timestamp")).toHaveLength(1)
    await wrapper.setProps({ minimapReview: { ...minimapReview, campClears: [], segments: [early] } })
    expect(wrapper.get(".play-button").attributes("disabled")).toBeDefined()
    expect(wrapper.find(".recorded-caption").exists()).toBe(false)
    wrapper.unmount()
  })

  it("respects local deaths and leaves unsupported gaps between observed runs empty", async () => {
    const wrapper = mount(MatchPlaybackMap, { props: {
      ...props,
      lifeIntervals: [{ participantId: 1, diedAtMs: 59_800, respawnAtMs: 60_500 }],
      minimapReview: {
        ...minimapReview,
        segments: [...minimapReview.segments, {
          ...minimapReview.segments[0], startTimeMs: 119_000, endTimeMs: 121_000,
        }],
      },
    } })
    expect(wrapper.find(".champion-token").exists()).toBe(false)
    await wrapper.setProps({ timestamp: 61_000 })
    expect(wrapper.find(".champion-token").exists()).toBe(true)
    await wrapper.setProps({ timestamp: 90_000 })
    expect(wrapper.find(".champion-token, .trail-segment").exists()).toBe(false)
    const jump = wrapper.get(".recorded-caption button")
    expect(jump.text()).toContain("Next position")
    await jump.trigger("click")
    expect(wrapper.emitted("update:timestamp")?.at(-1)).toEqual([119_000])
    expect(wrapper.find(".champion-token").exists()).toBe(true)
    await wrapper.setProps({ timestamp: 120_000 })
    expect(wrapper.find(".champion-token").exists()).toBe(true)
    expect(wrapper.find(".trail-segment.evidence-estimated").exists()).toBe(false)
    wrapper.unmount()
  })

  it("allows camp-only playback and drops stale evidence when switching recordings", async () => {
    const wrapper = mount(MatchPlaybackMap, { props: {
      ...props, minimapReview: { ...minimapReview, segments: [] },
    } })
    expect(wrapper.find(".champion-token, .focused-player").exists()).toBe(false)
    expect(wrapper.get(".play-button").attributes("disabled")).toBeUndefined()
    expect(wrapper.find(".camp-state-marker.local").exists()).toBe(true)
    await wrapper.setProps({ match: { ...recording, gameId: 43 }, minimapReview })
    expect(wrapper.find(".camp-state-marker, .champion-token").exists()).toBe(false)
    expect(wrapper.get(".play-button").attributes("disabled")).toBeDefined()
    wrapper.unmount()
  })

  it("keeps the practice list's .68 confidence threshold regardless of match settings", async () => {
    const evidence = (confidence: number) => ({
      ...minimapReview, campClears: [], segments: [{ ...minimapReview.segments[0], confidence }],
    })
    const wrapper = mount(MatchPlaybackMap, { props: {
      ...props, minimapReview: evidence(.67), minimumCvConfidence: .5,
    } })
    expect(wrapper.find(".champion-token").exists()).toBe(false)
    expect(wrapper.get(".play-button").attributes("disabled")).toBeDefined()
    await wrapper.setProps({ minimapReview: evidence(.68), minimumCvConfidence: .95 })
    expect(wrapper.find(".champion-token").exists()).toBe(true)
    expect(wrapper.get(".play-button").attributes("disabled")).toBeUndefined()
    wrapper.unmount()
  })
})

describe("unified match timeline playback", () => {
  it("keeps minimap-only matches seekable and stops when the timeline selects a time", async () => {
    const wrapper = mount(MatchPlaybackMap, {
      props: {
        match,
        participants: [owner],
        frames: [],
        events: [],
        minimapReview,
        timestamp: 60_000,
      },
    })
    await wrapper.get(".scrubber").setValue("59000")
    expect(wrapper.emitted("update:timestamp")?.at(-1)).toEqual([59_000])
    await wrapper.get(".play-button").trigger("click")
    expect(wrapper.get(".play-button").attributes("aria-label")).toBe("Pause playback")
    await wrapper.setProps({ timestamp: 45_000 })
    expect(wrapper.get(".play-button").attributes("aria-label")).toBe("Play playback")
    expect(wrapper.get(".map-clock").text()).toBe("0:45")
    await wrapper.get('[aria-label="Forward 15 seconds"]').trigger("click")
    expect(wrapper.get(".map-clock").text()).toBe("1:00")
    await wrapper.setProps({ match: { ...match, gameId: 43 } })
    expect(wrapper.get(".map-clock").text()).toBe("0:45")
    wrapper.unmount()
  })

  it("renders CV evidence and jungle clears on the primary shared clock", async () => {
    const wrapper = mount(MatchPlaybackMap, {
      props: {
        match,
        participants: [owner],
        frames: [
          frame(30_000, { x: 1_000, y: 1_000 }),
          frame(120_000, { x: 7_000, y: 7_000 }),
        ],
        events: [],
        timestamp: 60_000,
        minimapReview,
      },
    })

    const token = wrapper.get(".champion-token")
    expect(token.classes()).toContain("cv-observed")
    expect(token.classes()).toContain("cv-origin")
    expect(token.attributes("title")).toContain("Observed CV")
    expect(token.attributes("title")).toContain("94% confidence")
    expect(wrapper.findAll(".trail-layer .trail-segment")).toHaveLength(0)
    expect(wrapper.find(".trail-hint").exists()).toBe(false)
    expect(wrapper.find(".evidence-legend").exists()).toBe(false)
    expect(wrapper.find(".visibility-controls").exists()).toBe(false)
    expect(wrapper.find(".camp-summary").exists()).toBe(false)
    expect(wrapper.find(".scrubber").exists()).toBe(false)
    const speedSelect = wrapper.get(".speed-control select")
    expect(speedSelect.findAll("option").map((option) => option.text()))
      .toEqual(["1×", "2×", "4×", "10×"])
    const selectSpace = new KeyboardEvent("keydown", {
      code: "Space",
      bubbles: true,
      cancelable: true,
    })
    speedSelect.element.dispatchEvent(selectSpace)
    expect(selectSpace.defaultPrevented).toBe(false)
    expect(wrapper.findAll(".champion-token .token-badge")).toHaveLength(2)
    expect(wrapper.findAll(".playback-roster .roster-badge")).toHaveLength(2)
    await token.trigger("click")
    expect(wrapper.findAll(".trail-layer .trail-segment").length).toBeGreaterThan(0)
    expect(wrapper.findAll(".trail-layer .origin-minimap_cv").length).toBeGreaterThan(0)
    const stableSegment = wrapper.findAll(".trail-layer .trail-segment").at(-1)!
    const stableSegmentKey = stableSegment.attributes("data-segment-key")
    const stableSegmentElement = stableSegment.element
    expect(wrapper.findAll(".camp-state-marker.local")).toHaveLength(1)

    await wrapper.setProps({ timestamp: 60_100 })
    const sharedSegment = wrapper.findAll(".trail-layer .trail-segment").find(
      (segment) => segment.attributes("data-segment-key") === stableSegmentKey,
    )
    expect(sharedSegment?.element).toBe(stableSegmentElement)

    await wrapper.get(".camp-state-marker.local").trigger("click")
    expect(wrapper.emitted("update:timestamp")?.at(-1)).toEqual([45_000])

    await wrapper.setProps({ timestamp: 90_000 })
    const fallback = wrapper.get(".champion-token")
    expect(fallback.classes()).toContain("estimated")
    expect(fallback.classes()).toContain("cv-origin")
    expect(fallback.attributes("title")).toContain("CV reconstructed")

    await fallback.trigger("click")
    expect(wrapper.findAll(".trail-layer .trail-segment")).toHaveLength(0)

    await wrapper.get('[aria-label="Expand map playback"]').trigger("click")
    await nextTick()
    expect(document.body.querySelector('[role="dialog"] #match-map-popout-title')?.textContent)
      .toContain("Map playback")
    expect(document.body.querySelectorAll('[role="dialog"] .scrubber')).toHaveLength(1)
    expect(document.body.querySelector('[role="dialog"] .event-tick')).toBeNull()
    expect(document.body.querySelector('[role="dialog"] .camp-clear-tick')).toBeNull()
    const expanded = document.body.querySelector('[role="dialog"] .playback-layout')!
    expanded.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))
    await nextTick()
    expect(wrapper.emitted("update:timestamp")?.at(-1)).toEqual([105_000])
    ;(document.body.querySelector('[aria-label="Close expanded map"]') as HTMLButtonElement).click()
    await nextTick()
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()

    wrapper.unmount()
  })

  it("does not render camp availability markers without recorded camp evidence", () => {
    const wrapper = mount(MatchPlaybackMap, {
      props: {
        match,
        participants: [owner],
        frames: [
          frame(30_000, { x: 1_000, y: 1_000 }),
          frame(120_000, { x: 7_000, y: 7_000 }),
        ],
        events: [],
        timestamp: 60_000,
        minimapReview: { participants: [], segments: [], campClears: [] },
      },
    })

    expect(wrapper.findAll(".camp-state-marker")).toHaveLength(0)
    wrapper.unmount()
  })

  it("falls back to the timeline when recorded minimap evidence contradicts the owner's Riot ID", () => {
    const wrapper = mount(MatchPlaybackMap, {
      props: {
        match,
        participants: [{ ...owner, summonerName: "Owner#EUW" }],
        frames: [
          frame(30_000, { x: 1_000, y: 1_000 }),
          frame(120_000, { x: 7_000, y: 7_000 }),
        ],
        events: [],
        timestamp: 60_000,
        minimapReview,
      },
    })
    const token = wrapper.get(".champion-token")
    expect(token.classes()).toContain("estimated")
    expect(token.classes()).not.toContain("cv-origin")
    wrapper.unmount()
  })

  it.each([80_000, undefined])("keeps the token hidden until movement after death (respawn timer %s)", async (respawnAtMs) => {
    const wrapper = mount(MatchPlaybackMap, {
      props: {
        match,
        participants: [owner],
        frames: [
          frame(0, { x: 1_482, y: 1_488 }),
          frame(30_000, { x: 7_410, y: 7_440 }),
          frame(60_000, { x: 7_410, y: 7_440 }),
          frame(90_000, { x: 1_482, y: 1_488 }),
        ],
        events: [{
          eventId: "owner-death",
          timestamp: 20_000,
          type: "CHAMPION_KILL",
          category: "kill" as const,
          targetId: 1,
          position: { x: 7_410, y: 7_440 },
        }],
        lifeIntervals: [{
          participantId: 1,
          diedAtMs: 20_000,
          respawnAtMs,
        }],
        timestamp: 60_000,
      },
    })

    expect(wrapper.find(".champion-token").exists()).toBe(false)
    await wrapper.setProps({ timestamp: 19_500 })
    expect(wrapper.find(".playback-event").exists()).toBe(false)
    await wrapper.setProps({ timestamp: 20_000 })
    expect(wrapper.find(".playback-event").exists()).toBe(true)
    await wrapper.setProps({ timestamp: 90_000 })
    expect(wrapper.find(".champion-token").exists()).toBe(true)
    wrapper.unmount()
  })
})
