import { shallowRef } from "vue"

/** Native status events can arrive before an older IPC request resolves. */
export function useOverlayStatus<T extends { locked: boolean; visible: boolean }>(initial: T) {
  const status = shallowRef<T>(initial)
  let revision = 0
  function receive(next: T) {
    revision++
    status.value = next
  }
  async function request(read: () => Promise<T>, onFailure?: () => void) {
    const current = ++revision
    try {
      const next = await read()
      if (current === revision) status.value = next
    } catch {
      // Retain the last confirmed lock state and listen for native updates.
      if (current === revision) onFailure?.()
    }
  }
  return { status, receive, request }
}
