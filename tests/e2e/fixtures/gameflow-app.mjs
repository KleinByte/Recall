import { registerHooks } from "node:module"

// Run the built main process with synthetic HTTP and gameflow feeds. Only the
// entry module imports the doubles. No League client or listening port is used.
if (!process.env.RECALL_USER_DATA_DIR || !process.env.RECALL_LCU_LOCKFILE) {
  throw new Error("The gameflow fixture needs an isolated profile and lockfile")
}
const entry = new URL("../../../dist-electron/main/index.js", import.meta.url).href
const transport = new URL("./gameflow-transport.mjs", import.meta.url).href
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === entry && (specifier === "node:https" || specifier === "ws")) {
      return { url: transport, shortCircuit: true }
    }
    return next(specifier, context)
  },
})
await import(entry)
