/**
 * Catching a game the moment it finishes.
 *
 * The client announces the end of a game before its history has been written,
 * and how long that takes varies with the length of the game and how busy the
 * machine is. A single fixed delay is therefore always either too early — and
 * the game is missed until the next periodic sync — or needlessly late.
 *
 * Asking repeatedly, quickly at first and then less often, catches the game
 * within a second or two in the common case without pestering the client when
 * something has gone wrong.
 */

import { setTimeout as sleep } from "node:timers/promises"

export interface SyncOutcome {
  inserted: number
}

/** Milliseconds to wait before each retry, in order. */
export function retryDelays(): number[] {
  return [1_500, 2_500, 4_000, 6_000, 10_000, 15_000, 20_000, 30_000, 40_000]
}

/**
 * Syncs until a game is actually recorded, or the retries run out.
 *
 * A failed request counts as "nothing yet" rather than an error worth giving
 * up over: a client still writing its end-of-game data often refuses one.
 *
 * @returns how many attempts were made.
 */
export async function syncUntilRecorded(
  sync: () => Promise<SyncOutcome>,
  wait: (ms: number, signal?: AbortSignal) => Promise<void> =
    (ms, signal) => sleep(ms, undefined, { signal }),
  signal?: AbortSignal,
): Promise<number> {
  const delays = retryDelays()
  let attempts = 0

  for (let index = 0; index <= delays.length; index += 1) {
    if (signal?.aborted) break
    attempts += 1

    try {
      const result = await sync()
      if (result.inserted > 0) return attempts
    } catch (error) {
      if (signal?.aborted) break
      console.warn(`Post-game sync attempt failed: ${(error as Error).message}`)
    }

    // Let the in-flight database transaction finish. Only the idle time
    // before another request is interruptible on account change or exit.
    if (index < delays.length && !signal?.aborted) {
      try {
        await wait(delays[index], signal)
      } catch (error) {
        if (signal?.aborted) break
        throw error
      }
    }
  }

  return attempts
}
