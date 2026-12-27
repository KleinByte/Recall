/** Offline, aggregate-only check of the shipped minimap detector on AAAI26 replay crops. */
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createServer } from "vite"

const root = resolve(import.meta.dirname, "..")
const regression = join(root, ".minimap-training/data/live-regression")
const prepared = "recall-live-v1/object"
const publicReplays = "sources/aaai26/replays"
const model = join(root, "resources/minimap-model")
const portraits = join(root, "resources/champion-portraits")
const python = process.env.RECALL_TRAINING_PYTHON?.trim() || join(
  root, ".minimap-training/python", process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
)
const canonicalSize = 320
const centerTolerance = 8 / canonicalSize

function gameLimit(args) {
  if (args[0] === "--") args = args.slice(1)
  if (!args.length) return Infinity
  const match = args.length === 1 && /^--games=([1-9]\d*)$/.exec(args[0])
  if (!match || !Number.isSafeInteger(Number(match[1]))) {
    throw new Error("Usage: pnpm minimap:vision:evaluate [--games=POSITIVE_INTEGER]")
  }
  return Number(match[1])
}

function runPython(source, input) {
  const result = spawnSync(python, ["-B", "-c", source], {
    cwd: root,
    input: JSON.stringify(input),
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error || result.status !== 0) {
    throw new Error(
      "Could not read the replay config or images. Check the dataset and use " +
      "pnpm minimap:setup or set RECALL_TRAINING_PYTHON to Python with Pillow and PyYAML.",
    )
  }
  return result.stdout
}

// Decode a bounded batch in memory. Each record starts with the square side in pixels.
function decodeImages(files) {
  const bytes = runPython(`
import json, struct, sys
from PIL import Image
for path in json.load(sys.stdin.buffer):
    with Image.open(path) as image:
        if image.width != image.height or not 1 <= image.width <= 1024:
            raise ValueError("Invalid minimap or portrait dimensions")
        sys.stdout.buffer.write(struct.pack("<I", image.width))
        sys.stdout.buffer.write(image.convert("RGBA").tobytes())
`, files)
  let offset = 0
  return files.map(() => {
    const size = bytes.readUInt32LE(offset)
    offset += 4
    const data = bytes.subarray(offset, offset + size * size * 4)
    offset += data.length
    return { width: size, height: size, data }
  })
}

function readClasses(dataset, modelClasses) {
  const config = join(regression, dataset, "config.yaml")
  if (!existsSync(config)) {
    throw new Error("Missing AAAI26 dataset. See Replay vision check in minimap_training/README.md.")
  }
  const { nc, names } = JSON.parse(runPython(`
import json, sys, yaml
with open(json.load(sys.stdin.buffer), encoding="utf-8") as stream:
    config = yaml.safe_load(stream)
print(json.dumps({"names": config["names"], "nc": config["nc"]}))
`, config))
  if (!Array.isArray(names) || nc !== names.length || !nc || names.some((name) => typeof name !== "string")) {
    throw new Error("Invalid replay class list.")
  }
  // The original AAAI26 class indices differ from Recall's. Match asset keys by
  // name, including the upstream FiddleSticks capitalization, before scoring.
  const assets = new Map(modelClasses.map((name) => [name.toLowerCase(), name]))
  const mapped = names.map((name) => assets.get(name.toLowerCase()))
  if (mapped.includes(undefined) || new Set(mapped).size !== nc) {
    throw new Error("Unknown or duplicate champion asset in AAAI26 classes.")
  }
  if (dataset === prepared && (nc !== modelClasses.length || mapped.some((name, i) => name !== modelClasses[i]))) {
    throw new Error("Prepared replay class order differs from the shipped model. Check the roster and dataset.")
  }
  return mapped
}

function readLabels(file, names) {
  if (!existsSync(file)) throw new Error("Missing AAAI26 replay annotation.")
  const rows = readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean)
  const labels = rows.map((row) => {
    const fields = row.trim().split(/\s+/)
    const [id, x, y, width, height] = fields.map(Number)
    if (fields.length !== 5 || !/^\d+$/.test(fields[0]) || !names[id] ||
        !fields.slice(1).every((value) => /^\d+(?:\.\d+)?$/.test(value)) ||
        ![x, y, width, height].every((n) => Number.isFinite(n) && n >= 0 && n <= 1) ||
        width <= 0 || height <= 0) {
      throw new Error("Invalid YOLO class or normalized bounding box in the AAAI26 split.")
    }
    return { championName: names[id], x, y, width }
  })
  if (labels.length > 10 || new Set(labels.map((l) => l.championName)).size !== labels.length) {
    throw new Error("Expected at most ten distinct champions per replay frame.")
  }
  return labels
}

function orderedRoster(frames) {
  // AAAI26 preserves the relative order of the ten slots when some champions disappear.
  const full = frames.find((frame) => frame.labels.length === 10)
  if (!full) throw new Error("Each game needs a frame with all ten champions.")
  const roster = full.labels.map((label) => label.championName)
  for (const frame of frames) {
    let previous = -1
    for (const label of frame.labels) {
      const slot = roster.indexOf(label.championName)
      if (slot <= previous) throw new Error("Inconsistent five-versus-five replay roster or label order.")
      previous = slot
    }
  }
  return roster
}

function readGames(dataset, names, limit) {
  const images = join(regression, dataset, "test/images")
  const labels = join(regression, dataset, "test/labels")
  const prefix = dataset === prepared ? "aaai26-test-" : ""
  const games = new Map()
  for (const file of readdirSync(images).sort()) {
    const match = /^(.+)_(\d+)\.jpg$/.exec(file)
    if (!file.startsWith(prefix) || !match || !Number.isSafeInteger(Number(match[2]))) {
      throw new Error("Expected only AAAI26 test JPEGs with numeric game times.")
    }
    const [, key, time] = match
    if (!games.has(key)) games.set(key, [])
    games.get(key).push({ file, gameTimeMs: Number(time) })
  }
  if (!games.size) throw new Error("No AAAI26 replay games found.")

  return [...games.values()].slice(0, limit).map((records) => {
    const frames = records.sort((a, b) => a.gameTimeMs - b.gameTimeMs).map(({ file, gameTimeMs }) => ({
      image: join(images, file),
      gameTimeMs,
      labels: readLabels(join(labels, file.replace(/\.jpg$/, ".txt")), names),
    }))
    if (frames.some((frame, i) => frame.gameTimeMs === frames[i - 1]?.gameTimeMs)) {
      throw new Error("Duplicate timestamp in AAAI26 replay.")
    }
    return { frames, roster: orderedRoster(frames) }
  })
}

function score(stage, labels, detections) {
  const matches = new Set()
  for (const detection of detections) {
    const { championName, position, centerX, centerY } = detection
    const { x, y } = position ?? { x: centerX, y: centerY }
    const label = labels.find((l) => l.championName === championName)
    if (label && Math.hypot(label.x - x, label.y - y) <= centerTolerance) {
      matches.add(championName)
    }
  }
  stage.predictions += detections.length
  stage.correct += matches.size
  return matches
}

function scoreFrame(totals, labels, all, active, result) {
  totals.frames++
  if (result.visual.valid) totals.validFrames++
  totals.labels += labels.length
  score(totals.allClasses, labels, all.detections)
  const proposed = score(totals.activeRoster, labels, active.detections)
  const accepted = score(totals.filtered, labels, result.championObservations)
  for (const label of labels) {
    const crowded = labels.some((other) => other !== label &&
      Math.hypot(label.x - other.x, label.y - other.y) < (label.width + other.width) / 2)
    const group = crowded ? totals.crowded : totals.isolated
    group.labels++
    if (accepted.has(label.championName)) {
      group.correct++
      if (!proposed.has(label.championName)) totals.gained++
    } else if (proposed.has(label.championName)) {
      totals.lost++
    }
  }
}

// Replay inputs are already cropped. Match the worker's OpenCV resize before inference.
function canonicalFrame(runtime, cv, image, gameTimeMs, frameSequence) {
  if (image.width !== 256) throw new Error("Expected 256px square AAAI26 minimaps.")
  const source = runtime.frameToMat(cv, image)
  let resized
  try {
    const rect = { x: 0, y: 0, width: image.width, height: image.height }
    resized = runtime.cropAndResize(cv, source, rect, canonicalSize, canonicalSize)
    return runtime.matToFrame(resized, gameTimeMs, frameSequence)
  } finally {
    runtime.safeDelete(resized, source)
  }
}

async function evaluate(server, games, names) {
  const load = (file) => server.ssrLoadModule("/electron/main/" + file + ".ts")
  const { OnnxChampionDetector } = await load("vision/onnx-champion-detector")
  const { VisionPipeline } = await load("vision/vision-pipeline")
  const { createChampionMarkerTemplate } = await load("minimap/champion-marker-detector")
  const runtime = await load("vision/opencv-runtime")
  const catalog = JSON.parse(readFileSync(join(portraits, "manifest.json"), "utf8"))
  const icons = decodeImages(catalog.champions.map((entry) => join(portraits, entry.file)))
  const byName = new Map(catalog.champions.map((entry, i) => [entry.assetKey, icons[i]]))
  const stage = () => ({ predictions: 0, correct: 0 })
  const totals = {
    games: games.length, frames: 0, validFrames: 0, labels: 0,
    allClasses: stage(), activeRoster: stage(), filtered: stage(),
    gained: 0, lost: 0,
    crowded: { labels: 0, correct: 0 }, isolated: { labels: 0, correct: 0 },
  }
  // The ONNX stage uses only the class name. Team and local identity apply in the pipeline.
  const allClasses = names.map((championName, i) => {
    if (!byName.has(championName)) throw new Error("Missing model class in the champion portrait manifest.")
    return createChampionMarkerTemplate({
      championName, participantKey: String(i), team: "ally", isLocal: false,
    }, byName.get(championName))
  })
  const cv = await runtime.loadOpenCv()
  const pipeline = new VisionPipeline(cv, canonicalSize)
  let detector
  try {
    detector = await OnnxChampionDetector.load(model)
    for (const [game, { roster, frames }] of games.entries()) {
      const gameId = game + 1
      const sessionId = String(gameId)
      const templates = roster.map((championName, i) => createChampionMarkerTemplate({
        championName, participantKey: String(i), team: i < 5 ? "ally" : "enemy", isLocal: false,
      }, byName.get(championName)))
      pipeline.setRoster(sessionId, gameId, templates)
      const images = decodeImages(frames.map((frame) => frame.image))
      for (const [i, { gameTimeMs, labels }] of frames.entries()) {
        const frame = canonicalFrame(runtime, cv, images[i], gameTimeMs, i + 1)
        detector.setTemplates(allClasses)
        const all = await detector.detect(frame)
        detector.setTemplates(templates)
        const learned = await detector.detect(frame)
        const result = pipeline.processFrame({
          sessionId, gameId, gameTimeMs, frame, includeCamps: true, includeVisualValidation: true, learned,
        })
        scoreFrame(totals, labels, all, learned, result)
      }
    }
  } finally {
    try {
      pipeline.close()
    } finally {
      await detector?.close()
    }
  }
  for (const stage of [totals.allClasses, totals.activeRoster, totals.filtered]) {
    stage.precision = stage.predictions ? stage.correct / stage.predictions : null
    stage.recall = stage.correct / totals.labels
  }
  for (const group of [totals.crowded, totals.isolated]) {
    group.recall = group.labels ? group.correct / group.labels : null
  }
  return { portraitPatch: catalog.patch, canonicalSize, centerTolerance, ...totals }
}

async function main() {
  const limit = gameLimit(process.argv.slice(2))
  const manifest = JSON.parse(readFileSync(join(model, "manifest.json"), "utf8"))
  const modelClasses = JSON.parse(readFileSync(join(model, manifest.labelsFile), "utf8"))
  const dataset = existsSync(join(regression, prepared, "config.yaml")) ? prepared : publicReplays
  const games = readGames(dataset, readClasses(dataset, modelClasses), limit)
  // Load the actual TypeScript modules without starting Electron or the Vite dev server.
  const server = await createServer({
    root, configFile: false, envFile: false, logLevel: "silent",
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  })
  try {
    const metrics = await evaluate(server, games, modelClasses)
    console.log(JSON.stringify({ dataset, split: "test", modelSha256: manifest.artifactSha256, ...metrics }, null, 2))
  } finally {
    await server.close()
  }
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
