import { _electron as electron, expect, test } from "@playwright/test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { savePlaybackFixture, saveReviewPages } from "./saved-match.js"

const require = createRequire(import.meta.url)
const electronExecutable = require("electron") as string
const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
)

const layoutMatrix = [
  { label: "minimum", width: 1_080, height: 700, zoom: 1 },
  { label: "laptop-125", width: 1_366, height: 768, zoom: 1.25 },
  { label: "desktop-150", width: 1_920, height: 1_080, zoom: 1.5 },
] as const

async function launchOffline(userData: string) {
  const environment = { ...process.env }
  for (const key of [
    "ELECTRON_RUN_AS_NODE",
    "RECALL_LCU_LOCKFILE",
    "RECALL_LEAGUE_DIR",
    "VITE_DEV_SERVER_URL",
    "VSCODE_DEBUG",
  ]) {
    delete environment[key]
  }
  return electron.launch({
    executablePath: electronExecutable,
    args: ["--no-sandbox", "--disable-gpu", "--host-resolver-rules=MAP * ~NOTFOUND", "."],
    cwd: repositoryRoot,
    env: {
      ...environment,
      ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
      // A configured-but-absent lockfile prevents normal Windows discovery,
      // so this test can never connect to the developer's live League client.
      RECALL_LCU_LOCKFILE: path.join(userData, "league-client-not-running.lockfile"),
      RECALL_USER_DATA_DIR: userData,
    },
  })
}

test("the real Electron shell remains readable without page-level overflow", async ({}, testInfo) => {
  const userData = await mkdtemp(path.join(os.tmpdir(), "recall-e2e-"))
  const application = await launchOffline(userData)
  try {
    const page = await application.firstWindow()
    await page.waitForLoadState("domcontentloaded")
    await page.locator(".app-window").waitFor({ state: "visible" })
    await page.locator(".update-recall").waitFor({ state: "detached", timeout: 8_000 })

    const closePatchNotes = page.getByLabel("Close patch notes")
    if (await closePatchNotes.isVisible().catch(() => false)) {
      await closePatchNotes.click()
    }

    const surfaces = [
      { name: "dashboard", navLabel: "Dashboard", heading: "Performance dashboard" },
      { name: "champions", navLabel: "Champions", heading: "Champions" },
      { name: "skill", navLabel: "Skill", heading: "Skill" },
      { name: "progress", navLabel: "Progress", heading: "Progress" },
      { name: "matches", navLabel: "Matches", heading: "Matches" },
      { name: "review", navLabel: "Review", heading: "Match Review" },
      { name: "settings", navLabel: "Settings", heading: "Settings" },
    ] as const

    for (const surface of surfaces) {
      await page.locator(".nav-item").filter({ hasText: surface.navLabel }).click()
      await expect(page.getByRole("heading", { name: surface.heading, exact: true }))
        .toBeVisible()

      if (surface.name === "champions") {
        await expect(page.locator("main.content")).toContainText("Browse the roster.")
        await expect(page.locator(".champion-row").first()).toBeVisible()
        await expect(page.locator("main.content")).not.toContainText("Some champion data is unavailable")
      } else if (surface.name !== "dashboard" && surface.name !== "settings") {
        await expect(page.getByRole("heading", { name: "Connect your League account" })).toBeVisible()
        await expect(page.locator("main.content")).not.toContainText("Error invoking remote method")
      }
      if (surface.name === "settings") {
        await page.getByRole("tab", { name: "Gameplay", exact: true }).click()
        const tracking = page.getByRole("checkbox", { name: /Track minimap movement/ })
        await expect(tracking).toBeChecked()
        await expect(page.locator(".tracking-status")).toContainText("Waiting for a Summoner")
        await tracking.click()
        await expect(tracking).not.toBeChecked()
        await expect(page.locator(".tracking-status")).toHaveCount(0)
        await expect(page.getByRole("button", { name: "Refresh challenges" })).toBeDisabled()
        await tracking.click()
        await expect(tracking).toBeChecked()
        await expect(page.locator(".tracking-status")).toContainText("Waiting for a Summoner")
        await page.getByRole("tab", { name: "Data", exact: true }).click()
        const createBackup = page.getByRole("button", { name: "Create backup" })
        await expect(createBackup).toBeEnabled()
        await createBackup.click()
        await expect(page.locator(".backup-row")).toHaveCount(1)
      }

      for (const sample of layoutMatrix) {
        await application.evaluate(
          ({ BrowserWindow }, dimensions) => {
            const window = BrowserWindow.getAllWindows()[0]
            if (!window) throw new Error("Recall did not create a BrowserWindow.")
            window.setSize(dimensions.width, dimensions.height)
            window.webContents.setZoomFactor(dimensions.zoom)
            return true
          },
          sample,
        )
        await page.waitForTimeout(200)

        const result = await page.evaluate(() => {
          const root = document.documentElement
          const body = document.body
          const app = document.querySelector<HTMLElement>(".app-window")
          const primaryRegions = [
            document.querySelector<HTMLElement>("nav.sidebar"),
            document.querySelector<HTMLElement>("main.content"),
          ].filter((entry): entry is HTMLElement => entry !== null)

          const overflow = Math.max(
            root.scrollWidth - root.clientWidth,
            body.scrollWidth - root.clientWidth,
            (app?.scrollWidth ?? 0) - root.clientWidth,
          )
          const escapedRegions = primaryRegions.flatMap((region) => {
            const rect = region.getBoundingClientRect()
            return rect.left < -1 || rect.right > root.clientWidth + 1
              ? [`${region.tagName.toLowerCase()}.${region.className}: ${rect.left}..${rect.right}`]
              : []
          })

          const tinyText = Array.from(
            document.querySelectorAll<HTMLElement>("nav.sidebar *, main.content *"),
          ).flatMap((element) => {
            const hasDirectText = Array.from(element.childNodes).some(
              (node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim(),
            )
            if (!hasDirectText || element.closest('[aria-hidden="true"], svg, canvas')) return []

            const style = getComputedStyle(element)
            const rect = element.getBoundingClientRect()
            if (
              style.display === "none" ||
              style.visibility === "hidden" ||
              Number(style.opacity) === 0 ||
              rect.width === 0 ||
              rect.height === 0
            ) return []

            const size = Number.parseFloat(style.fontSize)
            return size < 11
              ? [`${element.tagName.toLowerCase()}.${element.className}: ${size}px “${element.textContent?.trim().slice(0, 50)}”`]
              : []
          })

          return { overflow, escapedRegions, tinyText }
        })

        const problems = [
          ...(result.overflow > 1 ? [`page overflow: ${result.overflow}px`] : []),
          ...result.escapedRegions,
          ...result.tinyText,
        ]
        if (problems.length > 0) {
          await testInfo.attach(`${surface.name}-${sample.label}.png`, {
            body: await page.screenshot(),
            contentType: "image/png",
          })
        }
        expect(problems, `${surface.name} at ${sample.label}`).toEqual([])
      }
    }
  } finally {
    await application.close()
    await rm(userData, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

test("a saved match reopens offline with working playback controls", async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), "recall-playback-e2e-"))
  try {
    await savePlaybackFixture(userData)
    const application = await launchOffline(userData)
    try {
      const page = await application.firstWindow()
      const errors: string[] = []
      page.on("pageerror", (error) => errors.push(error.message))
      await page.locator(".app-window").waitFor()
      await page.locator(".update-recall").waitFor({ state: "detached" })
      const notes = page.getByLabel("Close patch notes")
      if (await notes.isVisible()) await notes.click()
      await page.locator("nav .nav-item").filter({ hasText: "Matches" }).click()
      await page.locator(".card-button").click()
      await page.getByLabel("New tag").fill("Late fights")
      await page.getByRole("button", { name: "Add tag" }).click()
      const tag = page.getByRole("button", { name: "Late fights", exact: true })
      await page.getByLabel("Match notes").fill("Check the first rotation")
      await tag.click()
      await expect(tag).toHaveAttribute("aria-pressed", "true")
      await page.getByRole("tab", { name: "Timeline", exact: true }).click()
      await page.getByRole("tab", { name: "Playback", exact: true }).click()
      await page.getByLabel("Expand map playback").click()
      const dialog = page.getByRole("dialog")
      const time = dialog.getByLabel("Playback time", { exact: true })
      await expect(dialog.locator(".playback-roster button")).toHaveCount(10)
      await expect(time).toHaveAttribute("max", "1200000")
      await dialog.getByLabel("Forward 15 seconds").click()
      await expect(time).toHaveValue("15000")
      await dialog.getByLabel("Playback speed").selectOption("4")
      await dialog.getByLabel("Play playback").click()
      await expect.poll(async () => Number(await time.inputValue())).toBeGreaterThan(15_000)
      await dialog.getByLabel("Pause playback").click()
      const paused = Number(await time.inputValue())
      await dialog.getByLabel("Back 15 seconds").click()
      await expect(time).toHaveValue(String(paused - 15_000))
      await page.keyboard.press("Escape")
      await expect(dialog).toHaveCount(0)
      await expect(page.locator(".playback-panel")).toBeVisible()
      await page.locator("nav .nav-item").filter({ hasText: "Matches" }).click()
      await page.locator(".card-button").click()
      await expect(page.getByLabel("Match notes")).toHaveValue("Check the first rotation")
      await expect(tag).toHaveAttribute("aria-pressed", "true")
      await application.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0].webContents.send("lcu:status", { connected: false, summoner: null })
      })
      await page.locator("nav .nav-item").filter({ hasText: "Skill" }).click()
      await expect(page.getByLabel("Skill analysis")).toBeVisible()
      await expect(page.locator(".first-connection")).toHaveCount(0)
      expect(errors).toEqual([])
    } finally {
      await application.close()
    }
  } finally {
    await rm(userData, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

test("review can edit sessions across pages and open bookmarks beyond the first hundred", async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), "recall-pages-e2e-"))
  try {
    await saveReviewPages(userData)
    const application = await launchOffline(userData)
    try {
      const page = await application.firstWindow()
      const errors: string[] = []
      page.on("pageerror", (error) => errors.push(error.message))
      await page.locator(".app-window").waitFor()
      await page.locator(".update-recall").waitFor({ state: "detached" })
      const notes = page.getByLabel("Close patch notes")
      if (await notes.isVisible()) await notes.click()
      await page.locator("nav .nav-item").filter({ hasText: "Review" }).click()
      const sessions = page.getByRole("tab", { name: "Sessions", exact: true })
      const bookmarks = page.getByRole("tab", { name: "Bookmarks", exact: true })
      const pagination = page.locator(".review-page .pagination").first()
      const range = pagination.locator(".range")
      await sessions.click()
      await expect(range).toHaveText("1–25 of 101")
      await pagination.getByRole("button", { name: "Next" }).click()
      await expect(range).toHaveText("26–50 of 101")
      const last = page.locator(".session-list article").last()
      await last.locator(".boundary summary").click()
      await last.getByRole("button", { name: "Join previous" }).click()
      await expect(range).toHaveText("26–50 of 100")
      await expect(last.locator(".match-chip")).toHaveCount(2)
      await last.locator(".boundary summary").last().click()
      await last.getByRole("button", { name: "Split here" }).click()
      await expect(range).toHaveText("26–50 of 101")
      await bookmarks.click()
      await pagination.locator("select").selectOption("100")
      await expect(range).toHaveText("1–100 of 101")
      await pagination.getByRole("button", { name: "Last" }).click()
      await expect(range).toHaveText("101–101 of 101")
      await page.locator(".bookmark-row").click()
      await expect(page.getByLabel("Match notes")).toHaveValue("Practice 1")
      await sessions.click()
      await expect(range).toHaveText("26–50 of 101")
      await bookmarks.click()
      await expect(range).toHaveText("101–101 of 101")
      expect(errors).toEqual([])
    } finally {
      await application.close()
    }
  } finally {
    await rm(userData, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

test("a damaged database opens recovery without changing the original", async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), "recall-recovery-e2e-"))
  const database = path.join(userData, "stats.db")
  const fixture = Buffer.from("This disposable file is not a SQLite database.".repeat(12))
  try {
    await writeFile(database, fixture)
    const application = await launchOffline(userData)
    try {
      const page = await application.firstWindow()
      await expect(page.getByRole("heading", { name: "Recall opened without your database" })).toBeVisible()
      await expect(page.getByText("Recall found damage in the active history database.")).toBeVisible()
      await expect(page.getByText("No backups were found", { exact: false })).toBeVisible()
      await expect(page.getByRole("button", { name: "Restore selected backup" })).toBeDisabled()
      await expect(page.locator(".sidebar, .update-recall")).toHaveCount(0)
    } finally {
      await application.close()
    }
    expect(await readFile(database)).toEqual(fixture)
  } finally {
    await rm(userData, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

test("Practice Tool playback opens without a scored match and seeks to recorded clears", async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), "recall-practice-e2e-"))
  try {
    await savePlaybackFixture(userData, "practice")
    const application = await launchOffline(userData)
    try {
      const page = await application.firstWindow()
      const errors: string[] = []
      page.on("pageerror", (error) => errors.push(error.message))
      await page.locator(".app-window").waitFor()
      await page.locator(".update-recall").waitFor({ state: "detached" })
      const notes = page.getByLabel("Close patch notes")
      if (await notes.isVisible()) await notes.click()
      await page.locator("nav .nav-item").filter({ hasText: "Review" }).click()
      await expect(page.getByText("No match selected", { exact: true })).toBeVisible()
      await page.getByRole("tab", { name: "Practice", exact: true }).click()
      await expect(page.getByLabel("Practice recording")).toContainText("Nunu")
      const time = page.getByLabel("Playback time", { exact: true })
      await expect(time).toHaveValue("120000")
      await time.fill("120275")
      await time.press("ArrowRight")
      await expect(time).toHaveValue("121275")
      await time.press("ArrowLeft")
      await expect(time).toHaveValue("120275")
      await expect(page.locator(".champion-token")).toHaveCount(1)
      const owner = page.locator(".champion-token.owner.cv-observed")
      await expect(owner).toHaveAttribute("title", /You.*Observed CV.*2:00/)
      await page.locator(".clear-splits button").click()
      await expect(time).toHaveValue("125000")
      await expect(owner).toBeVisible()
      await page.getByLabel("Expand map playback").click()
      const dialog = page.getByRole("dialog")
      await dialog.getByLabel("Playback time", { exact: true }).fill("129000")
      await expect(dialog.locator(".champion-token")).toHaveCount(1)
      await expect(dialog.locator(".map-clock")).toHaveText("2:09")
      // Escape should close an expanded map even with the player selected
      // and keyboard focus on a playback button.
      await dialog.getByLabel("Play playback").focus()
      await page.keyboard.press("Escape")
      await expect(time).toHaveValue("129000")
      await time.fill("150000")
      await expect(page.locator(".champion-token")).toHaveCount(0)
      await page.getByRole("button", { name: /First position/ }).click()
      await expect(time).toHaveValue("120000")
      await expect(owner).toBeVisible()
      await page.getByRole("tab", { name: "Sessions", exact: true }).click()
      await expect(page.locator(".match-chip, .champion-token, .practice-panel")).toHaveCount(0)
      expect(errors).toEqual([])
    } finally {
      await application.close()
    }
  } finally {
    await rm(userData, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

test("interrupted minimap paths recover and play offline without a League timeline", async () => {
  const userData = await mkdtemp(path.join(os.tmpdir(), "recall-minimap-e2e-"))
  try {
    await savePlaybackFixture(userData, "minimap")
    const application = await launchOffline(userData)
    try {
      const page = await application.firstWindow()
      const errors: string[] = []
      page.on("pageerror", (error) => errors.push(error.message))
      await page.locator(".app-window").waitFor()
      await page.locator(".update-recall").waitFor({ state: "detached" })
      const notes = page.getByLabel("Close patch notes")
      if (await notes.isVisible()) await notes.click()
      await page.locator("nav .nav-item").filter({ hasText: "Matches" }).click()
      await page.locator(".card-button").click()
      await page.getByRole("tab", { name: "Timeline", exact: true }).click()
      await expect(page.locator(".timeline-playback-fallback")).toBeVisible()
      await expect(page.locator(".gold-chart-wrap, .event-row, .turning-points")).toHaveCount(0)
      const inlineTime = page.getByLabel("Playback time", { exact: true })
      await expect(inlineTime).toBeEnabled()
      await expect(inlineTime).toHaveAttribute("max", "1200000")
      await expect(inlineTime).toHaveValue("0")
      await expect(page.locator(".champion-token, .camp-state-marker.local")).toHaveCount(0)

      // Play jumps past the empty opening to the first recorded observation at 2:00.
      await page.getByLabel("Play playback").click()
      await expect.poll(async () => Number(await inlineTime.inputValue())).toBeGreaterThan(120_000)
      await page.getByLabel("Pause playback").click()
      await inlineTime.fill("121000")
      const owner = page.locator(".champion-token.owner.cv-observed.cv-origin")
      await expect(owner).toHaveAttribute("title", /Player 1.*Observed CV.*2:01/)
      await expect(page.locator(".champion-token.red.cv-observed")).toHaveAttribute("title", /Player 6/)
      await expect(page.locator(".champion-token")).toHaveCount(2)
      const left = await owner.evaluate((token) => parseFloat(token.style.getPropertyValue("--token-x")))
      await expect(page.locator(".camp-state-marker.local")).toHaveCount(0)

      await page.getByLabel("Expand map playback").click()
      const dialog = page.getByRole("dialog")
      const expandedTime = dialog.getByLabel("Playback time", { exact: true })
      await expect(expandedTime).toHaveValue("121000")
      await expandedTime.fill("124000")
      await expect(dialog.locator(".champion-token.red")).toHaveCount(0)
      await expect(owner).toBeVisible()
      await expandedTime.fill("129000")
      await expect(dialog.locator(".champion-token.red")).toHaveAttribute("title", /Player 6/)
      await expect(dialog.locator(".map-clock")).toHaveText("2:09")
      const moved = await owner.evaluate((token) => parseFloat(token.style.getPropertyValue("--token-x")))
      expect(moved).toBeGreaterThan(left + 5)
      const clear = dialog.locator(".camp-state-marker.local")
      await expect(clear).toHaveAttribute("aria-label", /West Blue · cleared by you at 2:05.*Minimap CV/)
      await clear.click()
      await expect(expandedTime).toHaveValue("125000")
      await expect(dialog.locator(".riot-snapshot, .playback-event")).toHaveCount(0)

      await expandedTime.press("End")
      await expect(dialog.locator(".map-clock")).toHaveText("20:00")
      await expect(dialog.locator(".champion-token, .playback-event")).toHaveCount(0)
      await expect(clear).toHaveAttribute("aria-label", /available/)
      await page.keyboard.press("Escape")
      await expect(dialog).toHaveCount(0)
      await expect(inlineTime).toHaveValue("1200000")
      await page.locator(".clear-splits button").click()
      await expect(inlineTime).toHaveValue("125000")
      await expect(owner).toBeVisible()
      expect(errors).toEqual([])
    } finally {
      await application.close()
    }
  } finally {
    await rm(userData, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})
