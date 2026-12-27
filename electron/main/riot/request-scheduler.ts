import { RiotRateLimiter } from "./rate-limiter.js"

type Priority = "interactive" | "background"

interface Pending<T> {
  priority: Priority
  scope: string
  signal?: AbortSignal
  task: () => Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
  dequeue?: () => void
}

/**
 * One scheduler per regional route. Requests are deliberately serialized:
 * Riot's fixed-window limiter still controls throughput, while serialization
 * makes it possible for an interactive timeline request to run immediately
 * after the in-flight history request.
 */
export class RiotRequestScheduler {
  private readonly limiter = new RiotRateLimiter()
  private readonly queue: Pending<unknown>[] = []
  private running = false

  schedule<T>(
    scope: string,
    priority: Priority,
    task: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      signal?.throwIfAborted()
      const pending: Pending<T> = { priority, scope, task, signal, resolve, reject }
      if (signal) {
        const abort = () => {
          const index = this.queue.indexOf(pending as Pending<unknown>)
          if (index >= 0) this.queue.splice(index, 1)
          reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
        }
        signal.addEventListener("abort", abort, { once: true })
        pending.dequeue = () => signal.removeEventListener("abort", abort)
      }
      const firstBackground = this.queue.findIndex(
        (entry) => entry.priority === "background",
      )
      if (priority === "interactive" && firstBackground >= 0) {
        this.queue.splice(firstBackground, 0, pending as Pending<unknown>)
      } else {
        this.queue.push(pending as Pending<unknown>)
      }
      void this.drain()
    })
  }

  observe(scope: string, headers: Headers) {
    this.limiter.observe(scope, headers)
  }

  snapshot() {
    return this.limiter.snapshot()
  }

  private async drain() {
    if (this.running) return
    this.running = true
    try {
      while (this.queue.length) {
        const pending = this.queue.shift()!
        pending.dequeue?.()
        if (pending.signal?.aborted) {
          pending.reject(pending.signal.reason ?? new DOMException("Aborted", "AbortError"))
          continue
        }
        try {
          await this.limiter.acquire(pending.scope, pending.signal)
          pending.signal?.throwIfAborted()
          pending.resolve(await pending.task())
        } catch (error) {
          pending.reject(error)
        }
      }
    } finally {
      this.running = false
    }
  }
}

const schedulers = new Map<string, RiotRequestScheduler>()

export function schedulerForRoute(route: string) {
  let scheduler = schedulers.get(route)
  if (!scheduler) {
    scheduler = new RiotRequestScheduler()
    schedulers.set(route, scheduler)
  }
  return scheduler
}
