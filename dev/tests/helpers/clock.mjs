// A clock and timers the test moves by hand, for code that is handed `{ now, setTimer, clearTimer }`.
//
// `advance(ms)` runs every timer that falls due on the way, in order, each at its own moment (so a callback that sets
// another timer is heard again within the same advance), and leaves the clock where it was told to go.

export function fakeClock(start = 1000) {
  let time = start
  let nextId = 1
  /** @type {Map<number, { at: number, fn: Function, unrefed: boolean }>} */
  const timers = new Map()

  const clock = {
    now: () => time,
    setTimer(fn, ms) {
      const id = nextId
      nextId += 1
      const timer = { at: time + Math.max(0, Number(ms) || 0), fn, unrefed: false }
      timers.set(id, timer)
      return { id, unref() { timer.unrefed = true; return this }, ref() { timer.unrefed = false; return this } }
    },
    clearTimer(handle) { if (handle !== undefined && handle !== null) timers.delete(handle.id) },
    /** Move the clock forward, running the timers that come due. */
    advance(ms) {
      const target = time + ms
      for (;;) {
        let due
        for (const [id, timer] of timers) if (timer.at <= target && (due === undefined || timer.at < due.timer.at)) due = { id, timer }
        if (due === undefined) break
        timers.delete(due.id)
        time = Math.max(time, due.timer.at)
        due.timer.fn()
      }
      time = target
    },
    /** How many timers are waiting. */
    pending: () => timers.size,
    /** Whether every waiting timer was told not to keep the process alive. */
    allUnrefed: () => [...timers.values()].every((timer) => timer.unrefed),
  }
  return clock
}
