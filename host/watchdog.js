// Is the reviewer still doing anything?
//
// A review has no clock, and its steps are limited generously (budget.js). What neither catches is a reviewer that has
// simply stopped: a model request that never answers, a tool call that never returns. That reviewer is not working and
// not finished; without this it would sit in the subagent list until someone noticed and typed `/review stop`.
//
// Stopped is judged by silence, never by duration. A review that has run for an hour and is still reading, thinking and
// running commands is fine; one that has shown nothing for ten minutes is not. A sign of life is anything that shows the
// harness moving: the model sending something (text, reasoning, the start of a tool call), a new step being taken, a tool
// call starting or finishing. The silence is measured from the last of them.
//
//   - While a tool call is running, silence is allowed for longer, by the longest a review command may run (exec.js; a
//     test compares): a long test run says nothing for minutes and is not stuck. A tool that outlives even its own limit
//     is. (A window shorter than five minutes, which only a hand-edited setting or a test has, gets twice its own length.)
//   - The host already abandons a model request that streams nothing for five minutes (its stream idle timeout) and, by
//     default, tries again, up to five times: a connection that is dead for good could hold a reviewer for half an hour
//     that way. The default window is twice the five minutes, so a request that is lost once gets the host's retry, and one
//     that is lost twice is not waited for.
//   - The clock is monotonic, so a machine that was asleep does not wake up to a reviewer it thinks went quiet for hours,
//     and the timer never keeps the process alive and never throws into it.
//
// The clock and the timer functions are parameters, so that the logic is tested without waiting.

/** Minutes of silence after which a reviewer is stopped, when the setting is absent or unusable. */
export const DEFAULT_STALL_MINUTES = 10
/** The lowest value the settings page offers: the host itself gives a silent model request five minutes before it retries it. */
export const MIN_STALL_MINUTES = 5
export const MAX_STALL_MINUTES = 240

const MINUTE = 60_000

/** How much longer silence is allowed while a tool call runs: the longest a review command may run (`MAX_TIMEOUT_MS` in exec.js; a test compares). */
export const TOOL_ALLOWANCE_MS = 10 * MINUTE

/**
 * The silence limit, in milliseconds, for the setting as a user left it (minutes): 0 is "off", and anything that is not a
 * number in range is the default, never "off" by accident (an empty box reads as 0 to `Number`).
 */
export function stallMsFrom(setting) {
  const value = typeof setting === 'string' && setting.trim() !== '' ? Number(setting) : setting
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_STALL_MINUTES) return DEFAULT_STALL_MINUTES * MINUTE
  return value === 0 ? 0 : Math.max(1, Math.round(value * MINUTE))
}

/** What a reviewer that is not watched looks like: every call does nothing, and nothing is ever reported. */
const off = () => ({
  windowMs: 0,
  sign: () => {},
  toolStarted: () => {},
  toolEnded: () => {},
  quietMs: () => 0,
  limitMs: () => 0,
  doing: () => ({ kind: 'model' }),
  stalled: () => false,
  stop: () => {},
})

/**
 * Watch one reviewer for silence.
 * @param {object} input
 * @param {number} input.windowMs how long it may be silent; 0 or less watches nothing
 * @param {(info: { quietMs: number, limitMs: number, doing: { kind: 'model' | 'command' | 'tool', label?: string } }) => void} [input.onStall]
 *   called once, when the silence has outlasted the limit; the watch is over after that
 * @param {() => number} [input.now] a monotonic clock, in milliseconds
 * @param {Function} [input.setTimer] `setTimeout`
 * @param {Function} [input.clearTimer] `clearTimeout`
 */
export function createWatchdog({ windowMs, onStall = () => {}, now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  if (!(windowMs > 0)) return off()
  const allowance = Math.min(TOOL_ALLOWANCE_MS, 2 * windowMs)
  /** call id -> what is running (the one that started first is listed first) */
  const running = new Map()
  let last = now()
  let timer
  let over = false
  let stalled = false

  /** How long the silence may last right now. */
  const limit = () => windowMs + (running.size > 0 ? allowance : 0)
  const doing = () => running.values().next().value ?? { kind: 'model' }

  const arm = (ms) => {
    timer = setTimer(check, Math.max(1, Math.ceil(ms)))
    timer?.unref?.()
  }

  // One timer, set for the earliest moment the silence could be too long. A sign of life only moves `last`; the timer finds
  // out when it fires, and sets itself again for what is left. A sign costs a clock read, however often the model talks.
  function check() {
    timer = undefined
    if (over) return
    const left = last + limit() - now()
    if (left > 1) {
      arm(left)
      return
    }
    over = true
    stalled = true
    try {
      onStall({ quietMs: now() - last, limitMs: limit(), doing: doing() })
    } catch { /* the caller's handler is its own business: a timer callback must not throw into the host */ }
  }

  arm(windowMs)

  return {
    windowMs,
    /** Something happened. */
    sign() {
      if (!over) last = now()
    },
    /** A tool call is about to run. `what`: `{ kind: 'command', label }` or `{ kind: 'tool', label }`, for the report if it never returns. */
    toolStarted(callId, what) {
      if (over) return
      running.set(callId, what ?? { kind: 'tool' })
      last = now()
    },
    toolEnded(callId) {
      if (over) return
      running.delete(callId)
      last = now()
      // The limit just got shorter, and the timer may be set for the longer one: set it again for what is left.
      if (running.size === 0 && timer !== undefined) {
        clearTimer(timer)
        arm(windowMs)
      }
    },
    /** How long it has been silent (nothing, once the watch is over). */
    quietMs: () => (over ? 0 : now() - last),
    /** How long it may be silent before it is stopped, as things stand. */
    limitMs: limit,
    /** What it is doing, as far as the harness shows: running a command or a tool, or else waiting on its model. */
    doing,
    stalled: () => stalled,
    /** The review is over, or the reviewer is: nothing more will be reported. Safe to call again. */
    stop() {
      over = true
      if (timer !== undefined) clearTimer(timer)
      timer = undefined
      running.clear()
    },
  }
}
