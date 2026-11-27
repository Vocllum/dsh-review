// The step budget (host/budget.js): how many steps a reviewer gets, when it is told to wrap up, when it is held to the
// report, and when its turn is ended. Pure, no host needed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_STEPS, GRACE_STEPS, MAX_STEPS, MIN_STEPS, createBudget, stepsFrom } from '../../host/budget.js'

/** What each of `count` steps was told: 'stop', the text of a message, or '' for nothing. */
function walk(budget, count) {
  const told = []
  for (let i = 0; i < count; i += 1) {
    const verdict = budget.step()
    told.push(verdict.stop ? 'stop' : verdict.nudge ?? '')
  }
  return told
}

test('stepsFrom takes a number a user typed: whole numbers in range stand, a fraction is rounded down, nonsense is the default', () => {
  assert.equal(stepsFrom(60), 60)
  assert.equal(stepsFrom(MIN_STEPS), MIN_STEPS)
  assert.equal(stepsFrom(MAX_STEPS), MAX_STEPS)
  assert.equal(stepsFrom('25'), 25)
  assert.equal(stepsFrom(24.9), 24)
  for (const bad of [undefined, null, '', 'many', NaN, Infinity, -1, 0, MIN_STEPS - 1, MAX_STEPS + 1, 7.9, 1e9, {}, []]) {
    assert.equal(stepsFrom(bad), DEFAULT_STEPS, `${String(bad)} is not a usable number of steps`)
  }
  assert.ok(DEFAULT_STEPS >= MIN_STEPS && DEFAULT_STEPS <= MAX_STEPS)
  // The limit is a safety net, not a way to make reviews short: a review that took 72 steps was an ordinary one, and
  // Hermes, the reference for /review, gives a subagent 250 (raised there from 50).
  assert.equal(DEFAULT_STEPS, 256)
  assert.ok(DEFAULT_STEPS >= 250, `the default of ${DEFAULT_STEPS} steps must leave room for a thorough review`)
  assert.ok(MAX_STEPS >= 3 * DEFAULT_STEPS, 'and a user who wants almost no limit can say so')
})

test('a reviewer is left alone for three quarters of its steps, then asked once to wrap up', () => {
  const told = walk(createBudget({ limit: 8 }), 8)
  assert.deepEqual(told.map((text) => text !== ''), [false, false, false, false, false, true, false, false], 'step 6 of 8 is where it is asked')
  assert.match(told[5], /You are at step 6 of 8/)
  assert.match(told[5], /call `structured_output` with your review/)
  assert.match(told[5], /"unverified"/)
  assert.match(told[5], /After step 8, every other tool is refused/)
  const long = createBudget({ limit: 60 })
  assert.equal(long.warnAt, 45)
  assert.deepEqual(walk(long, 60).flatMap((text, index) => (text === '' ? [] : [index + 1])), [45])
})

test('once the steps are used up it is told so once, refused every tool, and a few steps later its turn ends', () => {
  const budget = createBudget({ limit: 8 })
  const told = walk(budget, 8 + GRACE_STEPS + 2)
  assert.equal(budget.spent(), true)
  assert.equal(told[8], budget.refusal(), 'the first step beyond the budget brings the refusal as a message')
  assert.deepEqual(told.slice(9, 8 + GRACE_STEPS), Array(GRACE_STEPS - 1).fill(''), 'and the steps after it bring nothing more')
  assert.deepEqual(told.slice(8 + GRACE_STEPS), ['stop', 'stop'], 'past the grace steps the turn is ended, and stays ended')
  assert.equal(budget.halted(), true)
})

test('a reviewer is only refused after the budget, not on its last step', () => {
  const budget = createBudget({ limit: 8 })
  walk(budget, 8)
  assert.equal(budget.spent(), false, 'step 8 of 8 may still call tools')
  assert.equal(budget.halted(), false)
  budget.step()
  assert.equal(budget.spent(), true)
  assert.equal(budget.halted(), false, 'refused is not stopped: it still has its grace steps')
})

test('a reviewer that reports in time is never stopped', () => {
  const budget = createBudget({ limit: 20 })
  walk(budget, 15)
  assert.equal(budget.halted(), false)
  assert.equal(budget.used(), 15)
})

test('what the reviewer is told follows the language of the user', () => {
  const zh = createBudget({ limit: 8, say: (en, cn) => cn })
  const told = walk(zh, 9)
  assert.match(told[5], /你已走到第 6 步（共 8 步）/)
  assert.match(told[5], /`structured_output`/)
  assert.match(told[8], /这次审查的 8 步已用完/)
  assert.match(zh.refusal(), /除 `structured_output` 外的工具都会被拒绝/)
  assert.match(createBudget({ limit: 8 }).refusal(), /This review's 8 steps are used up/)
})

test('a budget of the smallest size still warns before it refuses', () => {
  const budget = createBudget({ limit: MIN_STEPS })
  assert.ok(budget.warnAt < MIN_STEPS)
  assert.deepEqual(walk(budget, MIN_STEPS).filter((text) => text !== '').length, 1)
})

test('budgets are independent: one reviewer\'s steps are not another\'s', () => {
  const a = createBudget({ limit: 8 })
  const b = createBudget({ limit: 8 })
  walk(a, 12)
  assert.equal(a.halted(), true)
  assert.equal(b.halted(), false)
  assert.equal(b.used(), 0)
})
