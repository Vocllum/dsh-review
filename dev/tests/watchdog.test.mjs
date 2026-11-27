// The silence watch (host/watchdog.js), run on a clock the test moves by hand: no test here waits for anything.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_TIMEOUT_MS } from '../../host/exec.js'
import {
  DEFAULT_STALL_MINUTES, MAX_STALL_MINUTES, MIN_STALL_MINUTES, TOOL_ALLOWANCE_MS, createWatchdog, stallMsFrom,
} from '../../host/watchdog.js'
import { fakeClock } from './helpers/clock.mjs'

const MIN = 60_000

/** A watch on a fake clock, and what it reported. */
function watch(windowMs = 10 * MIN, extra = {}) {
  const clock = fakeClock()
  const stalls = []
  const dog = createWatchdog({ windowMs, onStall: (info) => stalls.push(info), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, ...extra })
  return { dog, clock, stalls }
}

// ------------------------------------------------------------------ the setting

test('the setting is minutes: 0 is off, a number in range is that many minutes, and anything else is the default and never "off by accident"', () => {
  assert.equal(stallMsFrom(10), 10 * MIN)
  assert.equal(stallMsFrom(MIN_STALL_MINUTES), MIN_STALL_MINUTES * MIN)
  assert.equal(stallMsFrom(MAX_STALL_MINUTES), MAX_STALL_MINUTES * MIN)
  assert.equal(stallMsFrom(0), 0, 'off')
  assert.equal(stallMsFrom('0'), 0, 'off, typed as text')
  assert.equal(stallMsFrom(' 15 '), 15 * MIN)
  assert.equal(stallMsFrom(0.1), 6000, 'a fraction is allowed for a hand-edited file, and for tests')
  const fallback = DEFAULT_STALL_MINUTES * MIN
  for (const bad of [undefined, null, '', '   ', 'soon', NaN, Infinity, -Infinity, -1, MAX_STALL_MINUTES + 1, 1e9, true, {}, [], [5]]) {
    assert.equal(stallMsFrom(bad), fallback, `${JSON.stringify(bad)} is not a number of minutes`)
  }
  assert.equal(DEFAULT_STALL_MINUTES, 10)
  assert.ok(DEFAULT_STALL_MINUTES >= MIN_STALL_MINUTES && DEFAULT_STALL_MINUTES <= MAX_STALL_MINUTES)
})

test('a window that is not positive watches nothing at all', () => {
  for (const windowMs of [0, -5, NaN, undefined]) {
    const clock = fakeClock()
    const dog = createWatchdog({ windowMs, onStall: () => assert.fail('nothing is watched'), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer })
    dog.sign()
    dog.toolStarted('c1', { kind: 'command', label: 'x' })
    clock.advance(1000 * MIN)
    dog.toolEnded('c1')
    assert.equal(clock.pending(), 0, 'no timer is ever set')
    assert.equal(dog.stalled(), false)
    assert.equal(dog.quietMs(), 0)
    assert.equal(dog.limitMs(), 0)
    assert.deepEqual(dog.doing(), { kind: 'model' })
    dog.stop()
  }
})

// ------------------------------------------------------------------ silence

test('silence for the whole window is reported once, with how long it was and what the reviewer was doing', () => {
  const { dog, clock, stalls } = watch()
  clock.advance(10 * MIN - 1)
  assert.deepEqual(stalls, [], 'one millisecond short')
  assert.equal(dog.stalled(), false)
  clock.advance(1)
  assert.equal(stalls.length, 1)
  assert.deepEqual(stalls[0], { quietMs: 10 * MIN, limitMs: 10 * MIN, doing: { kind: 'model' } })
  assert.equal(dog.stalled(), true)
  clock.advance(100 * MIN)
  assert.equal(stalls.length, 1, 'once')
  assert.equal(clock.pending(), 0, 'and the timer is gone')
})

test('a sign of life moves the end of the silence, however many there are', () => {
  const { dog, clock, stalls } = watch()
  clock.advance(9 * MIN)
  dog.sign()
  clock.advance(9 * MIN)
  dog.sign()
  clock.advance(9 * MIN)
  assert.deepEqual(stalls, [], '27 minutes in, never quiet for ten')
  assert.equal(dog.quietMs(), 9 * MIN)
  clock.advance(MIN - 1)
  assert.deepEqual(stalls, [])
  clock.advance(1)
  assert.equal(stalls.length, 1, 'ten minutes after the last one')
  assert.equal(stalls[0].quietMs, 10 * MIN)
})

test('a sign costs a clock read, not a timer: the watch keeps one timer however often the model talks', () => {
  const { dog, clock } = watch()
  for (let i = 0; i < 1000; i += 1) { clock.advance(500); dog.sign() }
  assert.equal(clock.pending(), 1)
})

test('the timer never keeps the process alive', () => {
  const { dog, clock } = watch()
  assert.equal(clock.allUnrefed(), true)
  clock.advance(9 * MIN)
  dog.sign()
  clock.advance(MIN + 1) // the first timer fires, finds the silence short, and sets itself again
  assert.equal(clock.pending(), 1)
  assert.equal(clock.allUnrefed(), true)
  dog.stop()
})

// ------------------------------------------------------------------ tool calls

test('while a command runs, silence is allowed for as long as a review command may run, and the report says which command', () => {
  const { dog, clock, stalls } = watch()
  clock.advance(MIN)
  dog.toolStarted('c1', { kind: 'command', label: 'npm test' })
  assert.equal(dog.limitMs(), 20 * MIN)
  assert.deepEqual(dog.doing(), { kind: 'command', label: 'npm test' })
  clock.advance(20 * MIN - 1)
  assert.deepEqual(stalls, [], 'twenty minutes of nothing at all, with a command running')
  clock.advance(1)
  assert.equal(stalls.length, 1)
  assert.deepEqual(stalls[0], { quietMs: 20 * MIN, limitMs: 20 * MIN, doing: { kind: 'command', label: 'npm test' } })
})

test('a tool call that ends is a sign of life, and the shorter limit applies again from that moment', () => {
  const { dog, clock, stalls } = watch()
  dog.toolStarted('c1', { kind: 'command', label: 'sleep 900' })
  clock.advance(15 * MIN)
  dog.toolEnded('c1')
  assert.equal(dog.limitMs(), 10 * MIN)
  assert.equal(dog.quietMs(), 0)
  assert.deepEqual(dog.doing(), { kind: 'model' })
  clock.advance(10 * MIN - 1)
  assert.deepEqual(stalls, [], 'not at 15 + 10 minutes minus a millisecond')
  clock.advance(1)
  assert.equal(stalls.length, 1)
  assert.equal(stalls[0].quietMs, 10 * MIN)
  assert.deepEqual(stalls[0].doing, { kind: 'model' }, 'it is the model it waits for now')
})

test('when the last call ends the moment of the stop can come sooner than the timer was set for, and the watch follows it', () => {
  const { dog, clock, stalls } = watch()
  dog.toolStarted('a', { kind: 'command', label: 'make' })
  clock.advance(5 * MIN)
  dog.sign() // quiet since minute 5, with the longer limit: the timer finds the silence too short at minute 10 and is set for minute 25
  clock.advance(6 * MIN) // minute 11
  dog.toolEnded('a') // quiet since minute 11, with the shorter limit: the stop is due at minute 21, not 25
  clock.advance(10 * MIN - 1)
  assert.deepEqual(stalls, [], 'minute 21, one millisecond short')
  clock.advance(1)
  assert.equal(stalls.length, 1, 'stopped at minute 21')
  assert.equal(stalls[0].quietMs, 10 * MIN)
})

test('with several calls running the longer allowance stays until the last has ended, and the oldest is the one named', () => {
  const { dog, clock, stalls } = watch()
  dog.toolStarted('a', { kind: 'tool', label: 'read' })
  clock.advance(MIN)
  dog.toolStarted('b', { kind: 'command', label: 'make' })
  assert.deepEqual(dog.doing(), { kind: 'tool', label: 'read' })
  dog.toolEnded('a')
  assert.equal(dog.limitMs(), 20 * MIN, 'b is still running')
  assert.deepEqual(dog.doing(), { kind: 'command', label: 'make' })
  clock.advance(20 * MIN - 1)
  assert.deepEqual(stalls, [])
  clock.advance(1)
  assert.equal(stalls[0].doing.label, 'make')
})

test('a call that ends twice, or one that never started, changes nothing', () => {
  const { dog, clock, stalls } = watch()
  dog.toolEnded('never-started')
  dog.toolStarted('a', { kind: 'tool', label: 'read' })
  dog.toolEnded('a')
  dog.toolEnded('a')
  assert.equal(dog.limitMs(), 10 * MIN)
  clock.advance(10 * MIN)
  assert.equal(stalls.length, 1)
})

test('a tool call without a description is still a tool call', () => {
  const { dog, clock, stalls } = watch()
  dog.toolStarted('a')
  assert.deepEqual(dog.doing(), { kind: 'tool' })
  clock.advance(20 * MIN)
  assert.deepEqual(stalls[0].doing, { kind: 'tool' })
})

test('the allowance is the longest a review command may run, and a short window gets no more than twice its own length', () => {
  assert.equal(TOOL_ALLOWANCE_MS, MAX_TIMEOUT_MS, 'a command is killed by its own limit; a watch that gave up before that would kill healthy reviews')
  const { dog, clock, stalls } = watch(1000)
  dog.toolStarted('a', { kind: 'command', label: 'x' })
  assert.equal(dog.limitMs(), 3000)
  clock.advance(2999)
  assert.deepEqual(stalls, [])
  clock.advance(1)
  assert.equal(stalls.length, 1)
})

// ------------------------------------------------------------------ the end of the watch

test('stopping ends the watch: no report, no timer, and nothing that happens afterwards counts', () => {
  const { dog, clock, stalls } = watch()
  clock.advance(5 * MIN)
  dog.stop()
  assert.equal(clock.pending(), 0)
  dog.sign()
  dog.toolStarted('a', { kind: 'command', label: 'x' })
  dog.toolEnded('a')
  clock.advance(100 * MIN)
  assert.deepEqual(stalls, [])
  assert.equal(dog.stalled(), false, 'it was stopped, not stalled')
  assert.equal(dog.quietMs(), 0)
  dog.stop()
})

test('once it has reported, later signs change nothing and stopping is harmless', () => {
  const { dog, clock, stalls } = watch()
  clock.advance(10 * MIN)
  assert.equal(stalls.length, 1)
  dog.sign()
  dog.toolStarted('a', { kind: 'tool', label: 'read' })
  dog.toolEnded('a')
  clock.advance(100 * MIN)
  assert.equal(stalls.length, 1)
  assert.equal(dog.quietMs(), 0, 'it is over; there is no silence to measure')
  dog.stop()
})

test('a handler that throws does not throw into the timer, and is not called again', () => {
  let calls = 0
  const { clock, dog } = watch(10 * MIN, { onStall: () => { calls += 1; throw new Error('boom') } })
  assert.doesNotThrow(() => clock.advance(10 * MIN))
  clock.advance(10 * MIN)
  assert.equal(calls, 1)
  assert.equal(dog.stalled(), true)
})

test('the default clock is monotonic and the default timer is the real one: a short window really does fire, and the timer is unreferenced', async () => {
  const stalls = []
  const dog = createWatchdog({ windowMs: 30, onStall: (info) => stalls.push(info) })
  const deadline = Date.now() + 5000
  while (stalls.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(stalls.length, 1, 'it fired (the wait is only a ceiling, nothing here depends on how soon)')
  // A real timer may fire a hair before its time by the monotonic clock, and the watch stops a reviewer that is within a
  // millisecond of its limit (the next test pins that), so the silence is the window less that millisecond at the least.
  assert.ok(stalls[0].quietMs >= 30 - 1, `the silence was ${stalls[0].quietMs} ms`)
  assert.equal(stalls[0].limitMs, 30)
  dog.stop()
})

test('a timer that fires a hair early still ends the silence: within a millisecond of the limit is enough, more than that sets the timer again for what is left', () => {
  let time = 1000
  const timers = []
  const stalls = []
  const setTimer = (fn, ms) => { const timer = { fn, ms, unref() { return this } }; timers.push(timer); return timer }
  const dog = createWatchdog({ windowMs: 30, onStall: (info) => stalls.push(info), now: () => time, setTimer, clearTimer: () => {} })
  assert.equal(timers.length, 1)
  assert.equal(timers[0].ms, 30)
  // The times are halves and quarters, so the clock's arithmetic is exact in binary and nothing here depends on rounding.
  time = 1028.5
  timers[0].fn()
  assert.deepEqual(stalls, [], '1.5 ms short of the limit: not yet')
  assert.equal(timers.length, 2, 'the timer is set again')
  assert.equal(timers[1].ms, 2, 'for what is left, rounded up')
  time = 1029.25
  timers[1].fn()
  assert.equal(stalls.length, 1, '0.75 ms short of the limit is enough')
  assert.equal(stalls[0].quietMs, 29.25, 'how long it was quiet, as the clock read it')
  assert.equal(stalls[0].limitMs, 30)
  assert.equal(dog.stalled(), true)
})
