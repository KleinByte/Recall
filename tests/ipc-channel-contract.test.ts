import { EventEmitter } from "node:events"
import { globSync, readFileSync } from "node:fs"
import ts from "typescript"
import { describe, expect, it, vi } from "vitest"

/** Inspect literal IPC routes, including generic invokes and multiline registrations. */
function calls(files: string[]) {
  const result: Array<{ name: string; channel: string; call: ts.CallExpression }> = []
  for (const file of files) {
    const content = readFileSync(file, "utf8")
    const script = file.endsWith(".vue")
      ? content.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)?.[1] ?? ""
      : content
    if (!/ipcMain\.|webContents\.send|broadcast\(|\.on\(|\binvoke\b/.test(script)) continue
    const source = ts.createSourceFile(file, script, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS)
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node)) {
        const name = node.expression.getText(source)
        const channel = node.arguments[name === "broadcast" ? 1 : 0]
        if (channel && ts.isStringLiteralLike(channel)) {
          result.push({ name, channel: channel.text, call: node })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return result
}

const renderer = calls(globSync("src/**/*.{vue,ts}", { exclude: ["src/showcase/**"] }))
const main = calls(globSync("electron/main/**/*.ts"))

describe("renderer and main IPC contracts", () => {
  it("matches each renderer call to one handler with compatible argument counts", () => {
    const requests = renderer.filter(({ name }) => name === "invoke" || name === "send")
    expect(requests.length).toBeGreaterThan(0)
    for (const { name, channel, call } of requests) {
      const target = name === "invoke" ? "ipcMain.handle" : "ipcMain.on"
      const handlers = main.filter((entry) => entry.name === target && entry.channel === channel)
      expect(handlers, channel).toHaveLength(1)
      const handler = handlers[0].call.arguments[1]
      if (!ts.isArrowFunction(handler) && !ts.isFunctionExpression(handler)) continue
      const payload = handler.parameters.slice(1) // Electron supplies the event.
      const required = payload.filter((parameter) =>
        !parameter.questionToken && !parameter.initializer && !parameter.dotDotDotToken)
      const sent = call.arguments.length - 1
      expect(sent, channel).toBeGreaterThanOrEqual(required.length)
      if (!payload.some((parameter) => parameter.dotDotDotToken)) {
        expect(sent, channel).toBeLessThanOrEqual(payload.length)
      }
    }
  })

  it("provides a publisher for each subscribed renderer event", () => {
    const publishers = new Set(main.filter(({ name }) =>
      name === "broadcast" || name.endsWith(".webContents.send")).map((entry) => entry.channel))
    const subscriptions = renderer.filter(({ name }) =>
      name === "subscribe" || name === "events.on" || name === "useApiEvents().on")
    expect(subscriptions.length).toBeGreaterThan(0)
    for (const { channel } of subscriptions) expect(publishers, channel).toContain(channel)
  })

  it("forwards invokes, sends, events and unsubscribe calls through the real preload", async () => {
    const ipc = Object.assign(new EventEmitter(), {
      invoke: vi.fn().mockResolvedValue({ kind: "ready" }), send: vi.fn(),
    })
    const expose = vi.fn()
    vi.doMock("electron", () => ({ ipcRenderer: ipc, contextBridge: { exposeInMainWorld: expose } }))
    vi.stubGlobal("location", { search: "?surface=tempo-overlay" })
    vi.stubGlobal("window", {})
    vi.stubGlobal("document", { createElement: () => ({}) })
    vi.useFakeTimers()
    try {
      await import("../electron/preload/index.js")
      const [name, bridge] = expose.mock.calls[0]
      expect(name).toBe("ipcRenderer")
      await expect(bridge.invoke("startup:state")).resolves.toEqual({ kind: "ready" })
      expect(ipc.invoke).toHaveBeenCalledWith("startup:state")
      bridge.send("app-ready")
      expect(ipc.send).toHaveBeenCalledWith("app-ready")
      const listener = vi.fn()
      bridge.on("live:updated", listener, "overlay")
      ipc.emit("live:updated", {}, { phase: "Idle" })
      expect(listener).toHaveBeenCalledWith({}, { phase: "Idle" })
      bridge.off("live:updated", listener, "overlay")
      expect(ipc.listenerCount("live:updated")).toBe(0)
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
      vi.doUnmock("electron")
    }
  })
})
