export const rank = { centre: 0, pointer: 1, nearby: 2, active: 3, visible: 4, fallback: 5 }
export type TaskPriority = keyof typeof rank

interface QueuedTask {
  signal: AbortSignal
  task: () => Promise<unknown>
  priority?: () => TaskPriority
  resolve: (result: unknown) => void
  reject: (error: unknown) => void
  onAbort: () => void
}

/** A bounded async pool that drops queued work as soon as its signal aborts. */
export class AbortableTaskPool {
  private active = 0
  private readonly pending: QueuedTask[] = []
  private readonly initialConcurrency: number
  private maxConcurrency: number
  private concurrency: number
  private halveAfter = 0
  private rampAfter = 0
  private resumeTimer?: ReturnType<typeof setTimeout>
  private deadlineTimer?: ReturnType<typeof setTimeout>
  private beforeResume?: () => void
  private activeStarts = 0

  constructor(concurrency: number, maxConcurrency = concurrency) {
    this.initialConcurrency = Math.max(1, Math.floor(concurrency))
    this.maxConcurrency = Math.max(this.initialConcurrency, Math.floor(maxConcurrency))
    this.concurrency = this.initialConcurrency
  }

  run<Result>(
    signal: AbortSignal,
    task: () => Promise<Result>,
    priority?: () => TaskPriority,
  ): Promise<Result> {
    if (signal.aborted) return Promise.reject(signal.reason)
    if (!this.active && !this.pending.length && this.rampAfter && performance.now() >= this.rampAfter) {
      this.concurrency = this.initialConcurrency
      this.rampAfter = 0
    }
    return new Promise<Result>((resolve, reject) => {
      const queued: QueuedTask = {
        signal,
        task,
        priority,
        resolve: (result) => resolve(result as Result),
        reject,
        onAbort: () => {
          const index = this.pending.indexOf(queued)
          if (index < 0) return
          this.pending.splice(index, 1)
          reject(signal.reason)
        },
      }
      signal.addEventListener('abort', queued.onAbort, { once: true })
      this.pending.push(queued)
      this.pump()
    })
  }

  /** Do not mistake a long retry for a slow, successful network round trip. */
  backOff(delayMs = 0): void {
    const now = performance.now()
    // Cut once per burst. Further errors postpone recovery without moving
    // the next time sustained throttling can reduce the limit again.
    const cooldown = Math.max(1000, delayMs)
    if (now >= this.halveAfter) {
      this.concurrency = Math.max(1, Math.floor(this.concurrency / 2))
      this.halveAfter = now + cooldown
    }
    this.rampAfter = Math.max(this.rampAfter, now + cooldown)
  }

  /** Leave excess work in our priority queue on a single HTTP/1.1 origin. */
  limitToInitial(): void {
    this.concurrency = Math.min(this.concurrency, this.initialConcurrency)
    this.maxConcurrency = this.initialConcurrency
  }

  get capacity(): number {
    return this.maxConcurrency
  }

  /** Hold new work during a gesture. Superseded tasks still abort immediately. */
  deferStarts(ms: number, maxWait: number, beforeResume?: () => void): void {
    clearTimeout(this.resumeTimer)
    this.beforeResume = beforeResume
    this.resumeTimer = setTimeout(() => this.resumeStarts(), ms)
    this.deadlineTimer ??= setTimeout(() => this.resumeStarts(), maxWait)
  }

  resumeStarts(): void {
    const beforeResume = this.beforeResume
    this.beforeResume = undefined
    try {
      beforeResume?.()
    } finally {
      clearTimeout(this.resumeTimer)
      clearTimeout(this.deadlineTimer)
      this.resumeTimer = undefined
      this.deadlineTimer = undefined
      this.pump()
    }
  }

  private nextIndex(): number {
    if (!this.pending[0].priority) return 0
    // Allow two extra starts for centre and pointer. Even a focal tile
    // spanning many chunks must leave slots for the other visible panes.
    let active = -1
    let visible = -1
    let best = rank.visible
    for (let i = 0; i < this.pending.length; i++) {
      const priority = this.pending[i].priority?.() ?? 'fallback'
      if (priority === 'visible' && visible < 0) visible = i
      if (rank[priority] < best) {
        active = i
        best = rank[priority]
        if (best === rank.centre && this.activeStarts < 4) break
      }
      if (visible >= 0 && this.activeStarts >= 4) break
    }
    if (active >= 0 && this.activeStarts < (best <= rank.pointer ? 4 : 2)) {
      this.activeStarts++
      return active
    }
    this.activeStarts = 0
    return visible >= 0 ? visible : Math.max(0, active)
  }

  private pump(): void {
    if (this.resumeTimer !== undefined) return
    while (this.active < this.concurrency && this.pending.length) {
      const [queued] = this.pending.splice(this.nextIndex(), 1)
      queued.signal.removeEventListener('abort', queued.onAbort)
      if (queued.signal.aborted) {
        queued.reject(queued.signal.reason)
        continue
      }
      this.active++
      const started = this.concurrency < this.maxConcurrency ? performance.now() : undefined
      let settled = false
      let released = false
      const release = (): void => {
        if (released) return
        released = true
        this.active--
        if (!this.active && !this.pending.length && !this.rampAfter) this.concurrency = this.initialConcurrency
        this.pump()
      }
      const onActiveAbort = (): void => {
        if (!settled) {
          settled = true
          queued.reject(queued.signal.reason)
        }
        // Fetch cancellation can take time to unwind. Make the slot available
        // to the replacement plan as soon as cancellation is requested.
        release()
      }
      queued.signal.addEventListener('abort', onActiveAbort, { once: true })
      Promise.resolve()
        .then(queued.task)
        .then(
          (result) => {
            if (settled) return
            settled = true
            // Start centre-first. For a queue of slow native reads, overlap
            // more round trips as each response arrives. Fast local reads,
            // errors and cancelled requests never increase the limit.
            if (started !== undefined && started >= this.rampAfter &&
                this.pending.length && performance.now() - started >= 100) {
              this.concurrency = Math.min(this.maxConcurrency, this.concurrency + 1)
            }
            queued.resolve(result)
          },
          (error) => {
            if (settled) return
            settled = true
            queued.reject(error)
          },
        )
        .finally(() => {
          queued.signal.removeEventListener('abort', onActiveAbort)
          release()
        })
    }
  }
}
