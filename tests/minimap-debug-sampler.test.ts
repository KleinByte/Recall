import { describe, expect, it, vi } from "vitest"
import { mkdir } from "node:fs/promises"
import { MinimapDebugSampler } from "../electron/main/minimap/minimap-debug-sampler.js"

vi.mock("electron", () => ({ nativeImage: {} }))
vi.mock("node:fs/promises", () => ({ mkdir: vi.fn(), writeFile: vi.fn() }))

describe("MinimapDebugSampler", () => {
  it("reports an unavailable sample directory without rejecting shutdown and can be re-enabled", async () => {
    vi.mocked(mkdir).mockRejectedValueOnce(new Error("storage unavailable"))
      .mockResolvedValueOnce(undefined)
    const sampler = new MinimapDebugSampler("debug")
    sampler.start(42)
    await expect(sampler.finish()).resolves.toBeUndefined()
    expect(sampler.getHealth()).toMatchObject({
      directory: undefined, lastError: "storage unavailable", sampleCount: 0,
    })
    sampler.start(42)
    await sampler.finish()
    expect(sampler.getHealth().lastError).toBeUndefined()
  })
})
