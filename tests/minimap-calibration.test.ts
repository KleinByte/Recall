import { describe, expect, it, vi } from "vitest"
import {
  MINIMAP_CALIBRATION_VERSION,
  calibrationMatchesHints,
  createCalibration,
  createCalibrationContextSignature,
  expectedMinimapFraction,
  validateCalibration,
} from "../electron/main/minimap/calibration.js"
import { evaluateMinimapVisualCv, OpenCvMinimapLocator } from
  "../electron/main/vision/opencv-calibration.js"
import { loadOpenCv } from "../electron/main/vision/opencv-runtime.js"
import { VisionPipeline } from "../electron/main/vision/vision-pipeline.js"
import {
  calibrationHintsFromLeagueSettings,
  parseLeagueGameConfig,
  readLeagueMinimapSettings,
} from "../electron/main/minimap/league-minimap-settings.js"
import type { RgbaFrame } from "../src/shared/minimap/contracts.js"

function frame(width: number, height: number, rgba: [number, number, number, number]) {
  const data = new Uint8Array(width * height * 4)
  for (let index = 0; index < width * height; index += 1) data.set(rgba, index * 4)
  return { width, height, data, capturedMonotonicMs: 1, frameSequence: 1 }
}

function pixel(target: RgbaFrame, x: number, y: number, rgba: readonly number[]) {
  target.data.set(rgba, (y * target.width + x) * 4)
}

function drawMap(target: RgbaFrame, placement: "left" | "right", size: number, margin = 0) {
  const originX = placement === "left" ? margin : target.width - size - margin
  const originY = target.height - size - margin
  const palette = [
    [15, 23, 25, 255],
    [27, 54, 47, 255],
    [35, 69, 66, 255],
    [49, 74, 58, 255],
    [25, 42, 61, 255],
  ] as const
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (x < 11 || y < 11 || x >= size - 11 || y >= size - 11) {
        const gold = (x + y) % 9 < 3
        pixel(target, originX + x, originY + y, gold
          ? [104, 83, 42, 255]
          : [8, 19, 22, 255])
        continue
      }
      const cellX = Math.floor(x / 13)
      const cellY = Math.floor(y / 11)
      const road = Math.abs((y - 22) - x * 0.73) < 7 ||
        Math.abs((size - y - 26) - x * 0.54) < 6
      const color = road
        ? [60, 67, 59, 255] as const
        : palette[(cellX * 7 + cellY * 11 + Math.floor((x + y) / 29)) % palette.length]
      pixel(target, originX + x, originY + y, color)
    }
  }
  const markers = [
    [0.23, 0.31, [225, 40, 39, 255]],
    [0.69, 0.25, [47, 116, 235, 255]],
    [0.46, 0.72, [211, 50, 45, 255]],
    [0.78, 0.61, [42, 138, 235, 255]],
  ] as const
  for (const [fractionX, fractionY, color] of markers) {
    const centerX = Math.round(originX + fractionX * size)
    const centerY = Math.round(originY + fractionY * size)
    for (let y = -7; y <= 7; y += 1) {
      for (let x = -7; x <= 7; x += 1) {
        if (Math.hypot(x, y) <= 7) pixel(target, centerX + x, centerY + y, color)
      }
    }
  }
}

function drawTrim(target: RgbaFrame, placement: "left" | "right", size: number, margin = 0) {
  const originX = placement === "left" ? margin : target.width - size - margin
  const originY = target.height - size - margin
  for (let d = 0; d < 5; d++) {
    const color = d === 1 || d === 2 ? [136, 113, 74, 255] : [10, 14, 17, 255]
    for (let i = d; i < size - d; i++) {
      pixel(target, originX + i, originY + d, color)
      pixel(target, originX + i, originY + size - 1 - d, color)
      pixel(target, originX + d, originY + i, color)
      pixel(target, originX + size - 1 - d, originY + i, color)
    }
  }
}

function drawHudPanel(target: RgbaFrame, placement: "left" | "right", size: number) {
  const originX = placement === "left" ? 0 : target.width - size
  const originY = target.height - size
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const separator = y % 34 <= 2
      const textDash = y % 34 >= 9 && y % 34 <= 12 && x % 51 < 31
      pixel(target, originX + x, originY + y, separator
        ? [82, 72, 41, 255]
        : textDash ? [125, 130, 125, 255] : [10, 15, 18, 255])
    }
  }
}

describe("minimap calibration", () => {
  it("uses League's 1.5 scale as a roughly 600 px 4K geometry prior", () => {
    expect(expectedMinimapFraction(1.5)).toBeCloseTo(0.285)
    expect(2_160 * expectedMinimapFraction(1.5)).toBeCloseTo(615.6)
  })

  it("accepts League's current maximum minimap scale", () => {
    expect(expectedMinimapFraction(3)).toBeCloseTo(0.39)
    expect(900 * expectedMinimapFraction(3)).toBeCloseTo(351)
  })

  it("finds a bottom-right map at the configured side and scale", async () => {
    const screenshot = frame(1_920, 1_080, [11, 13, 16, 255])
    drawHudPanel(screenshot, "left", 308)
    drawMap(screenshot, "right", 308)
    const locator = new OpenCvMinimapLocator(await loadOpenCv())
    const calibration = locator.locate(screenshot, {
      placement: "right",
      minimapScale: 1.5,
    }).calibration

    expect(calibration).toBeDefined()
    expect(calibration?.placement).toBe("right")
    expect(calibration?.calibrationVersion).toBe(MINIMAP_CALIBRATION_VERSION)
    expect(calibration?.minimapRect.x).toBeGreaterThan(1_580)
    expect(calibration?.minimapRect.width).toBeGreaterThanOrEqual(275)
    expect(calibration?.minimapRect.width).toBeLessThanOrEqual(330)
    expect(calibration?.innerMapRect.width).toBeGreaterThan(
      (calibration?.minimapRect.width ?? 0) * 0.9,
    )
  })

  it("rejects a generic striped HUD panel as a minimap", async () => {
    const cv = await loadOpenCv()
    const screenshot = frame(1_280, 720, [8, 10, 12, 255])
    drawHudPanel(screenshot, "right", 205)
    expect(new OpenCvMinimapLocator(cv).locate(screenshot, {
      placement: "right",
      minimapScale: 1.5,
    }).calibration).toBeUndefined()

    const panel = frame(160, 160, [10, 15, 18, 255])
    drawHudPanel(panel, "right", 160)
    expect(evaluateMinimapVisualCv(cv, panel).valid).toBe(false)
  })

  it.each(["left", "right"] as const)("measures a framed %s map when the HUD scale is missing", async (placement) => {
    const screenshot = frame(1_920, 1_080, [11, 13, 16, 255])
    drawMap(screenshot, placement, 308, 9)
    drawTrim(screenshot, placement, 308, 9)
    const result = new OpenCvMinimapLocator(await loadOpenCv()).locate(screenshot)
    expect(result.visual?.valid).toBe(true)
    expect(result.calibration?.placement).toBe(placement)
    const bounds = result.calibration!.innerMapRect
    expect(Math.abs(bounds.width - 282)).toBeLessThan(4)
    expect(Math.abs(bounds.y - (1_080 - 9 - 308 + 13))).toBeLessThan(3)
    expect(Math.abs(bounds.x - (placement === "left" ? 22 : 1_920 - 9 - 308 + 13))).toBeLessThan(3)
  })

  it("corrects a still-textured cached crop after a same-side HUD resize", async () => {
    const pipeline = new VisionPipeline(await loadOpenCv(), 320)
    const input = { sessionId: "session", hints: { placement: "right" as const, minimapScale: 1 } }
    const screenshot = frame(1_920, 1_080, [11, 13, 16, 255])
    try {
      drawMap(screenshot, "right", 270)
      drawTrim(screenshot, "right", 270)
      const before = pipeline.calibrate({ ...input, frame: screenshot })
      expect(before.calibration?.minimapRect.width).toBe(270)
      drawMap(screenshot, "right", 308)
      drawTrim(screenshot, "right", 308)
      const resized = pipeline.calibrate({ ...input, frame: screenshot, calibration: before.calibration })
      expect(resized.calibration?.minimapRect.width).toBe(308)
      expect(resized.diagnostics.evaluatedCandidates).toBeGreaterThan(0)
      const repeated = pipeline.calibrate({ ...input, frame: screenshot, calibration: resized.calibration })
      expect(repeated.calibration).toEqual(resized.calibration)
      expect(repeated.diagnostics.evaluatedCandidates).toBe(0)
    } finally {
      pipeline.close()
    }
  })

  it("does not inset the map twice when its only trim follows the inner edge", async () => {
    const screenshot = frame(1_920, 1_080, [11, 13, 16, 255])
    drawMap(screenshot, "left", 308)
    drawTrim(screenshot, "left", 288, 10)
    const locator = new OpenCvMinimapLocator(await loadOpenCv())
    const { calibration } = locator.locate(screenshot, { placement: "left", minimapScale: 1.5 })
    expect(calibration?.minimapRect).toEqual({ x: 0, y: 772, width: 308, height: 308 })
    expect(calibration?.innerMapRect.width).toBeCloseTo(282.128)
  })

  it("requires map evidence inside a frame and rejects conflicting corners", async () => {
    const screenshot = frame(1_280, 720, [10, 14, 17, 255])
    const locator = new OpenCvMinimapLocator(await loadOpenCv())
    drawHudPanel(screenshot, "left", 205)
    drawTrim(screenshot, "left", 205)
    expect(locator.locate(screenshot, { placement: "left" }).calibration).toBeUndefined()
    drawMap(screenshot, "right", 205)
    drawTrim(screenshot, "right", 205)
    expect(locator.locate(screenshot, { placement: "left" }).calibration).toBeUndefined()
    expect(locator.getDiagnostics().failureReason).toBe("hint_mismatch")
    expect(locator.locate(screenshot, { placement: "right", minimapScale: 3 }).calibration).toBeUndefined()
    expect(locator.getDiagnostics().failureReason).toBe("hint_mismatch")
    drawMap(screenshot, "left", 205)
    drawTrim(screenshot, "left", 205)
    expect(locator.locate(screenshot).calibration).toBeUndefined()
    expect(locator.getDiagnostics().failureReason).toBe("ambiguous_corner")
    expect(locator.locate(screenshot, { placement: "right" }).calibration?.placement).toBe("right")
  })

  it("relocates a visually stale cached crop and reuses only a verified crop", async () => {
    const pipeline = new VisionPipeline(await loadOpenCv(), 320)
    const screenshot = frame(1_280, 720, [8, 10, 12, 255])
    const cached = createCalibration({
      sourceWidth: 1_280,
      sourceHeight: 720,
      minimapRect: { x: 1_075, y: 515, width: 205, height: 205 },
      placement: "right",
    })
    const input = { sessionId: "session", frame: screenshot, hints: { minimapScale: 1.5 } }
    try {
      expect(pipeline.calibrate({ ...input, calibration: cached }).calibration).toBeUndefined()
      drawMap(screenshot, "left", 205)
      const recovered = pipeline.calibrate({ ...input, calibration: cached })
      expect(recovered.calibration?.placement).toBe("left")
      expect(recovered.diagnostics.evaluatedCandidates).toBeGreaterThan(0)
      expect(recovered.visual?.valid).toBe(true)
      const verified = pipeline.calibrate({ ...input, calibration: recovered.calibration })
      expect(verified.diagnostics.evaluatedCandidates).toBe(0)
      expect(verified.visual?.valid).toBe(true)
    } finally {
      pipeline.close()
    }
  })

  it("invalidates old versions and cached crops that disagree with League HUD scale", () => {
    const current = createCalibration({
      sourceWidth: 3_840,
      sourceHeight: 2_160,
      minimapRect: { x: 3_224, y: 1_544, width: 616, height: 616 },
      placement: "right",
    })
    expect(validateCalibration({ ...current, calibrationVersion: 1 })).toBe(false)
    expect(calibrationMatchesHints(current, {
      placement: "right",
      minimapScale: 1.5,
    })).toBe(true)

    const staleSmall = createCalibration({
      sourceWidth: 3_840,
      sourceHeight: 2_160,
      minimapRect: { x: 3_494, y: 1_814, width: 346, height: 346 },
      placement: "right",
    })
    expect(calibrationMatchesHints(staleSmall, {
      placement: "right",
      minimapScale: 1.5,
    })).toBe(false)
    expect(calibrationMatchesHints(staleSmall, {
      placement: "right",
      expectedMinimapFraction: 0.4,
    })).toBe(false)
  })

  it("changes the persistence signature with placement, scale, and version", () => {
    const right = createCalibrationContextSignature({
      sourceWidth: 3_840,
      sourceHeight: 2_160,
      hints: { placement: "right", minimapScale: 1.5, displayScaleFactor: 1 },
    })
    const left = createCalibrationContextSignature({
      sourceWidth: 3_840,
      sourceHeight: 2_160,
      hints: { placement: "left", minimapScale: 1.5, displayScaleFactor: 1 },
    })
    expect(right).toContain(`recall-minimap-v${MINIMAP_CALIBRATION_VERSION}`)
    expect(right).not.toBe(left)
  })
})

describe("League minimap settings", () => {
  const gameConfig = `
    [General]
    Width=3840
    Height=2160
    WindowMode=2

    [HUD]
    MinimapScale=1.5000
    FlipMiniMap=0
  `

  it("parses placement, scale, resolution, and window mode", () => {
    expect(parseLeagueGameConfig(gameConfig)).toEqual({
      placement: "right",
      minimapScale: 1.5,
      resolutionWidth: 3_840,
      resolutionHeight: 2_160,
      windowMode: 2,
    })
    expect(calibrationHintsFromLeagueSettings(parseLeagueGameConfig(gameConfig), 1.25))
      .toEqual({ placement: "right", minimapScale: 1.5, displayScaleFactor: 1.25 })
  })

  it("uses an injectable reader and ignores malformed values", async () => {
    const reader = vi.fn(async () => `[General]\nWidth=nope\n[HUD]\nMinimapScale=99\nFlipMiniMap=1`)
    await expect(readLeagueMinimapSettings("virtual/game.cfg", reader)).resolves.toEqual({
      placement: "left",
      minimapScale: undefined,
      resolutionWidth: undefined,
      resolutionHeight: undefined,
      windowMode: undefined,
    })
    expect(reader).toHaveBeenCalledWith("virtual/game.cfg")
  })

  it("parses the current 3.0 League minimap scale", () => {
    expect(parseLeagueGameConfig("[HUD]\nMinimapScale=3.0000\nFlipMiniMap=0"))
      .toMatchObject({ minimapScale: 3, placement: "right" })
  })

  it("accepts legacy General-section minimap keys used by some game.cfg files", () => {
    expect(parseLeagueGameConfig(`
      [General]
      MinimapScale=1.25
      FlipMiniMap=1
    `)).toMatchObject({
      placement: "left",
      minimapScale: 1.25,
    })
  })
})
