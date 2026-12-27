import { _electron as electron, expect, test } from "@playwright/test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ActiveGameRepository } from "../../electron/main/database/active-game-repo.js"
import { applyMigrations } from "../../electron/main/database/migrations.js"

const require = createRequire(import.meta.url)
const Database = require("better-sqlite3-node") as typeof import("better-sqlite3")
const fixture = fileURLToPath(new URL("./fixtures/gameflow-app.mjs", import.meta.url))

type Update = {
  gameId?: number; time?: number; level?: number; phase?: string; eventId?: number
  signedInAs?: string; practice?: boolean
}
type Control = (changes: Update) => { reads: number; snapshots: number }

test("a restarted game waits for identity, survives a missed end event and quits during backoff", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "recall-gameflow-"))
  try {
    const lock = path.join(home, "synthetic.lockfile")
    const dbPath = path.join(home, "stats.db")
    await writeFile(lock, "LeagueClient:1:54321:synthetic:https")
    await writeFile(path.join(home, "config.json"), JSON.stringify({
      "last-puuid": "test-player", "minimap-telemetry-enabled": false,
    }))
    const seed = new Database(dbPath)
    try {
      applyMigrations(seed)
      new ActiveGameRepository(seed).save("test-player", {
        phase: "InProgress", gameId: 181, queueId: 420, gameMode: "CLASSIC", mapId: 11,
        allies: [], enemies: [], benchChampionIds: [], updatedAt: Date.now() - 5_000,
      }, {
        stage: "tracking", gameId: 181, lcuConnected: true, portAvailable: true,
        startedAt: Date.now() - 800_000, lastPortSeenAt: Date.now() - 5_000,
      })
    } finally {
      seed.close()
    }

    const env = { ...process.env }
    for (const key of ["ELECTRON_RUN_AS_NODE", "VITE_DEV_SERVER_URL", "VSCODE_DEBUG", "RECALL_LEAGUE_DIR"]) {
      delete env[key]
    }
    const app = await electron.launch({
      executablePath: require("electron") as string,
      args: ["--no-sandbox", "--disable-gpu", "--host-resolver-rules=MAP * ~NOTFOUND", fixture],
      env: { ...env, RECALL_USER_DATA_DIR: home, RECALL_LCU_LOCKFILE: lock },
    })
    try {
      const page = await app.firstWindow()
      const errors: string[] = []
      page.on("pageerror", (error) => errors.push(error.message))
      await page.locator(".app-window").waitFor()
      const send = (value: Update = {}) => app.evaluate((_, changes) =>
        (globalThis as unknown as { gameflowFixture: Control }).gameflowFixture(changes), value)
      const db = new Database(dbPath, { readonly: true, fileMustExist: true })
      try {
        const snapshots = () => db.prepare(
          "SELECT game_id AS id, game_time_ms AS t FROM live_game_snapshots ORDER BY 1, 2",
        ).all()
        const first = { id: 182, t: 367_000 }
        await expect.poll(async () => (await send()).snapshots).toBeGreaterThanOrEqual(2)
        expect(snapshots()).toEqual([])
        await send({ gameId: 182 })
        await expect.poll(snapshots).toEqual([first])

        // The new game process starts before gameflow can identify it.
        const during = await send({ gameId: 0, time: 33, level: 2, phase: "InProgress", eventId: 183 })
        await expect.poll(async () => (await send()).reads).toBeGreaterThan(during.reads + 1)
        expect(snapshots()).toEqual([first])
        await send({ gameId: 183 })
        const second = { id: 183, t: 33_000 }
        await expect.poll(snapshots).toEqual([first, second])
        await send({ time: 108, level: 4, phase: "EndOfGame", eventId: 182 })
        const third = { id: 183, t: 108_000 }
        await expect.poll(snapshots).toEqual([first, second, third])
        expect(new ActiveGameRepository(db).get("test-player")?.lifecycle)
          .toMatchObject({ gameId: 183, stage: "tracking" })

        // No WebSocket event at all. The game clock has reset while the
        // session endpoint is still serving the previous game's ID.
        const beforeReset = await send({ time: 4, level: 1 })
        await expect.poll(async () => (await send()).reads).toBeGreaterThan(beforeReset.reads + 1)
        expect(snapshots()).toEqual([first, second, third])
        await send({ gameId: 184 })
        await expect.poll(snapshots).toEqual([first, second, third, { id: 184, t: 4_000 }])
        expect(new ActiveGameRepository(db).get("test-player")?.lifecycle)
          .toMatchObject({ gameId: 184, stage: "tracking" })

        // League can sign in a new account without changing the lockfile.
        // The first Practice frame must belong to the new account only.
        await send({ signedInAs: "second-account", practice: true,
          gameId: 185, time: 62, level: 3, phase: "InProgress", eventId: 185 })
        const owners = () => db.prepare(
          "SELECT DISTINCT puuid FROM live_game_snapshots WHERE game_id = 185",
        ).pluck().all()
        await expect.poll(owners, { timeout: 15_000 }).toEqual(["second-account"])
        expect(new ActiveGameRepository(db).get("test-player")).toBeUndefined()
        expect(new ActiveGameRepository(db).get("second-account")?.lifecycle)
          .toMatchObject({ gameId: 185, stage: "tracking" })
        expect(db.prepare("SELECT count(*) FROM live_game_snapshots WHERE game_id = 184 AND game_time_ms = 62000")
          .pluck().get()).toBe(0)
        expect(errors).toEqual([])
      } finally {
        db.close()
      }
    } finally {
      const start = Date.now()
      await app.close()
      expect(Date.now() - start).toBeLessThan(10_000)
    }
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})
