import { describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import {
  configuredLcuLockfilePath,
  LcuDiscovery,
  leagueInstallDirectoryFromLockfilePath,
  parseLeagueClientInstallPath,
  parseLcuLockfile,
} from "../electron/main/lcu-discovery.js"
import path from "node:path"

describe("parseLeagueClientInstallPath", () => {
  it("extracts the installation directory when League quotes the complete switch", () => {
    const commandLine =
      '"C:\\Riot Games\\League of Legends\\LeagueClientUx.exe" "--install-directory=C:\\Riot Games\\League of Legends" --app-name=LeagueClient'

    expect(parseLeagueClientInstallPath(commandLine)).toBe(
      "C:\\Riot Games\\League of Legends",
    )
  })

  it("extracts a quoted League installation directory from PowerShell process output", () => {
    const commandLine =
      '"C:\\Riot Games\\League of Legends\\LeagueClientUx.exe" --install-directory="C:\\Riot Games\\League of Legends" --app-name=LeagueClient'

    expect(parseLeagueClientInstallPath(commandLine)).toBe(
      "C:\\Riot Games\\League of Legends",
    )
  })

  it("returns undefined when the process command line has no install directory", () => {
    expect(parseLeagueClientInstallPath("LeagueClientUx.exe")).toBeUndefined()
  })
})

describe("parseLcuLockfile", () => {
  it("converts a valid lockfile into LCU credentials", () => {
    expect(
      parseLcuLockfile(
        "LeagueClient:8675:12345:secret-password:https",
      ),
    ).toEqual({
      address: "127.0.0.1",
      port: 12345,
      username: "riot",
      password: "secret-password",
      protocol: "https",
    })
  })

  it("rejects malformed lockfile content", () => {
    expect(parseLcuLockfile("not-a-lockfile")).toBeUndefined()
    expect(parseLcuLockfile("LeagueClient:0:12345:test:https")).toBeUndefined()
    expect(parseLcuLockfile("LeagueClient:1:65536:test:https")).toBeUndefined()
    expect(parseLcuLockfile("LeagueClient:1:12345:test:http")).toBeUndefined()
    expect(parseLcuLockfile("LeagueClient:1:1e3:test:https")).toBeUndefined()
    expect(parseLcuLockfile("LeagueClient:1:1:test:https:more")).toBeUndefined()
  })

  it("recovers from an incomplete initial read without a second filesystem event", () => {
    vi.useFakeTimers()
    const root = mkdtempSync(path.join(tmpdir(), "recall-lcu-"))
    const file = path.join(root, "lockfile")
    const discovery = new LcuDiscovery()
    const connect = vi.fn()
    try {
      vi.stubEnv("RECALL_LCU_LOCKFILE", file)
      discovery.on("connect", connect)
      writeFileSync(file, "LeagueClient:8675:")
      discovery.start()
      expect(connect).not.toHaveBeenCalled()
      writeFileSync(file, "LeagueClient:8675:12345:test:https")
      vi.advanceTimersByTime(250)
      expect(connect).toHaveBeenCalledOnce()
      discovery.stop()
      writeFileSync(file, "")
      discovery.start()
      discovery.stop()
      writeFileSync(file, "LeagueClient:8675:12345:test:https")
      vi.advanceTimersByTime(4_000)
      expect(connect).toHaveBeenCalledOnce()
    } finally {
      discovery.stop()
      vi.unstubAllEnvs()
      vi.useRealTimers()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("configuredLcuLockfilePath", () => {
  it("allows a non-Windows container to discover an explicitly mounted lockfile", () => {
    expect(configuredLcuLockfilePath({ RECALL_LCU_LOCKFILE: "/league-client/lockfile" }))
      .toBe(path.resolve("/league-client/lockfile"))
    expect(configuredLcuLockfilePath({ RECALL_LCU_LOCKFILE: "  " })).toBeUndefined()
  })

  it("derives game.cfg discovery from an explicitly mounted League lockfile", () => {
    expect(leagueInstallDirectoryFromLockfilePath(
      path.join("C:", "Riot Games", "League of Legends", "lockfile"),
    )).toBe(path.resolve(path.join("C:", "Riot Games", "League of Legends")))
  })
})
