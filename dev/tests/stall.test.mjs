// A reviewer that goes quiet, through host/review.js: what it takes to be called quiet, what happens to the review when
// it is, and that a review that is still working is left alone. The clock is a fake that the test moves by hand.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { GOOD_REVIEW, assistant, deferred, makeHarness, say, user } from './helpers/harness.mjs'
import { fakeClock } from './helpers/clock.mjs'

const MIN = 60_000
const textOf = (message) => message.content.map((block) => block.text).join('\n')
const GRACE = 20 // a real, tiny wait for a reviewer that cannot answer after it was interrupted

/** The review is over for good: reported, released, and its workspace gone, so that the next one may start. */
const over = (h) => h.until(() => h.leftoverWorkspaces().length === 0 && h.reviews.runs.size === 0 && h.reviews.pending.size === 0, 'the review to be cleaned up')

/** A review started with the silence watch on, on a clock the test moves. */
async function started(options = {}) {
  const clock = fakeClock()
  const h = makeHarness({
    config: { stallMinutes: 10, ...options.config },
    deps: { clock: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer }, stallGraceMs: GRACE, ...options.deps },
    ...options.harness,
  })
  const result = await h.run(options.input ?? '')
  assert.equal(result.kind, 'success', result.text)
  const { child } = h.started[0]
  const on = (name) => child.calls.on.find((entry) => entry.name === name)?.fn
  return {
    h, clock, child, result,
    /** The model sent something. */
    chunk: (agent = child) => on('agent/assistant-stream')({ agent, frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, time: 0, chunk: { type: 'text-delta', index: 0, text: 'x' } } }),
    frame: (frame, agent = child) => on('agent/assistant-stream')({ agent, frame }),
    /** The loop enters a step. */
    step: (agent = child) => on('agent/pre-step')({ agent, messages: [], turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] })),
    /** A tool call runs: resolves when `release()` is called. */
    call: (name, args, callId = `call-${name}-${Math.random().toString(16).slice(2, 8)}`) => {
      const gate = deferred()
      const running = on('tools/execute')({ callId, name, arguments: args }, () => gate.promise)
      return { release: (value = {}) => gate.resolve(value), fail: (error) => gate.reject(error), done: running, callId }
    },
    delivered: () => h.delivered.map(textOf),
  }
}

// ------------------------------------------------------------------ a reviewer that went quiet

test('a reviewer that shows nothing for the whole window is interrupted, and the author is told the review failed and why', async (t) => {
  const s = await started({ harness: { lastWords: 'Let me look at the tests next.' } })
  t.after(() => s.h.close())
  s.clock.advance(10 * MIN - 1)
  assert.deepEqual(s.h.interrupts, [], 'ten minutes less a millisecond')
  s.clock.advance(1)
  assert.equal(s.h.interrupts.length, 1)
  assert.equal(s.h.interrupts[0].childId, s.h.started[0].spec.childId)
  assert.deepEqual(s.h.interrupts[0].authority, { kind: 'ancestor', agent: s.h.author }, 'the author is the reviewer\'s creator, which is what the runtime asks of whoever interrupts it')
  await s.h.until(() => s.h.delivered.length === 1, 'the failure notice')
  const body = s.delivered()[0]
  assert.match(body, /^\[Independent review failed\]/)
  assert.match(body, /The reviewer did not finish: the reviewer showed no sign of life for 10m 00s \(it was waiting for its model\), so it was stopped\. Its last words: Let me look at the tests next\./)
  assert.doesNotMatch(body, /\bthe review was stopped\b/, 'a stall is not the user\'s stop')
  await over(s.h) // the workspace is removed like after any review
  assert.equal(s.h.started[0].activation.disposed, 1, 'and the reviewer is released')
})

test('the same in Chinese when the user writes Chinese', async (t) => {
  const s = await started({ harness: { messages: [user('请帮我加一个 b 常量'), assistant(say('好了'))], lastWords: '我接下来看测试。' } })
  t.after(() => s.h.close())
  s.clock.advance(10 * MIN)
  await s.h.until(() => s.h.delivered.length === 1, 'the failure notice')
  const body = s.delivered()[0]
  assert.match(body, /^\[独立审查失败\]/)
  assert.match(body, /审查员没有完成：审查员已经 10m 00s 没有任何动静（它在等模型回复），所以被停止了\. Its last words: 我接下来看测试。/)
})

test('a reviewer that cannot answer after it was interrupted does not hold the report up: it goes out after a short wait, without last words', async (t) => {
  const s = await started({ harness: { interruptSettles: false } })
  t.after(() => s.h.close())
  s.clock.advance(10 * MIN)
  await s.h.until(() => s.h.delivered.length === 1, 'the failure notice')
  const body = s.delivered()[0]
  assert.match(body, /showed no sign of life for 10m 00s \(it was waiting for its model\), so it was stopped/)
  assert.doesNotMatch(body, /Its last words/)
  assert.equal(s.h.started[0].activation.disposed, 1)
})

test('when the runtime refuses the interruption the review still ends the same way, and the log says why', async (t) => {
  const s = await started({ harness: { interrupt: () => { throw Object.assign(new Error('not yours'), { code: 'UNAUTHORIZED' }) } } })
  t.after(() => s.h.close())
  s.clock.advance(10 * MIN)
  await s.h.until(() => s.h.delivered.length === 1, 'the failure notice')
  assert.match(s.delivered()[0], /showed no sign of life/)
  assert.ok(s.h.warnings.some((line) => /could not interrupt the quiet reviewer.*not yours/.test(line)), s.h.warnings.join('\n'))
})

test('what the reviewer was running when it went quiet is in the report: a command by its text, a tool by its name', async (t) => {
  const command = await started()
  t.after(() => command.h.close())
  command.call('review_exec', { command: 'npm test -- --watch `date`' })
  command.clock.advance(20 * MIN)
  await command.h.until(() => command.h.delivered.length === 1, 'the failure notice')
  assert.match(command.delivered()[0], /showed no sign of life for 20m 00s \(it was running the command `npm test -- --watch 'date'`\), so it was stopped/, 'a backtick in the command cannot break the quoting')

  const tool = await started({ harness: { messages: [user('请帮我加一个 b 常量'), assistant(say('好了'))] } })
  t.after(() => tool.h.close())
  tool.call('grep', { pattern: 'x' })
  tool.clock.advance(20 * MIN)
  await tool.h.until(() => tool.h.delivered.length === 1, 'the failure notice')
  assert.match(tool.delivered()[0], /已经 20m 00s 没有任何动静（它在运行 grep），所以被停止了/)
})

// ------------------------------------------------------------------ a reviewer that is still working

test('what the model sends, a step entered, and a call that starts or ends each count as a sign of life', async (t) => {
  const s = await started()
  t.after(() => s.h.close())
  s.clock.advance(9 * MIN); s.chunk()
  s.clock.advance(9 * MIN); await s.step()
  s.clock.advance(9 * MIN); s.frame({ type: 'end', attemptId: 'a1', revision: 1, index: 3, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 5 } })
  s.clock.advance(9 * MIN)
  const call = s.call('read', { file_path: 'src/a.js' })
  s.clock.advance(9 * MIN); call.release(); await call.done
  s.clock.advance(9 * MIN)
  assert.deepEqual(s.h.interrupts, [], 'fifty-four minutes in, and never quiet for ten')
  s.clock.advance(MIN)
  assert.equal(s.h.interrupts.length, 1)
})

test('a frame that only opens or gives up an attempt proves nothing, and neither does a stranger\'s frame', async (t) => {
  const s = await started()
  t.after(() => s.h.close())
  for (let i = 0; i < 9; i += 1) {
    s.clock.advance(MIN)
    s.frame({ type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 })
    s.frame({ type: 'end', attemptId: 'a1', revision: 1, index: 0, outcome: { kind: 'abandoned' } })
    s.chunk({ id: 'someone-else' })
  }
  assert.deepEqual(s.h.interrupts, [])
  s.clock.advance(MIN)
  assert.equal(s.h.interrupts.length, 1, 'ten minutes after the reviewer last showed anything')
})

test('a step the reviewer takes is a sign of life only for the reviewer: another agent\'s steps are not', async (t) => {
  const s = await started()
  t.after(() => s.h.close())
  s.clock.advance(9 * MIN)
  await s.step({ id: 'someone-else' })
  s.clock.advance(MIN)
  assert.equal(s.h.interrupts.length, 1)
})

test('a long command is not a quiet reviewer: ten minutes of nothing while it runs, and the watch starts again when it ends', async (t) => {
  const s = await started()
  t.after(() => s.h.close())
  const run = s.call('review_exec', { command: 'npm test' })
  s.clock.advance(19 * MIN)
  assert.deepEqual(s.h.interrupts, [], 'nineteen minutes into a command')
  run.release()
  await run.done
  s.clock.advance(9 * MIN + 59_999)
  assert.deepEqual(s.h.interrupts, [], 'and ten minutes less a millisecond after it')
  s.clock.advance(1)
  assert.equal(s.h.interrupts.length, 1)
})

test('a call that fails or throws still ends: the reviewer is not stuck in a command that is already over', async (t) => {
  const s = await started()
  t.after(() => s.h.close())
  const first = s.call('read', { file_path: 'x' })
  first.fail(new Error('no such file'))
  await assert.rejects(first.done, /no such file/)
  s.clock.advance(10 * MIN)
  assert.equal(s.h.interrupts.length, 1, 'the call is over, so the usual ten minutes apply, not twenty')
})

// ------------------------------------------------------------------ the setting

test('0 turns the watch off: a reviewer can be silent for any length of time', async (t) => {
  const s = await started({ config: { stallMinutes: 0 } })
  t.after(() => s.h.close())
  s.clock.advance(1000 * MIN)
  assert.deepEqual(s.h.interrupts, [])
  assert.equal(s.clock.pending(), 0, 'and no timer is kept for it')
})

test('the window is the setting as it is when the review starts: a change applies to the next review, and a running one keeps its own', async (t) => {
  let minutes = 5
  const clock = fakeClock()
  const h = makeHarness({ config: { stallMinutes: { get: () => minutes } }, deps: { clock: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer }, stallGraceMs: GRACE } })
  t.after(() => h.close())
  await h.run('')
  minutes = 30
  clock.advance(5 * MIN)
  assert.equal(h.interrupts.length, 1, 'the running review was started at five minutes')
  await h.until(() => h.delivered.length === 1, 'the first notice')
  await over(h)
  const next = await h.run('')
  assert.equal(next.kind, 'success', next.text)
  clock.advance(29 * MIN)
  assert.equal(h.interrupts.length, 1, 'the next one has the new half hour')
  clock.advance(MIN)
  assert.equal(h.interrupts.length, 2)
})

test('a setting that is not a number of minutes is the default of ten', async (t) => {
  for (const bad of ['soon', -3, 500, '']) {
    const s = await started({ config: { stallMinutes: bad } })
    t.after(() => s.h.close())
    s.clock.advance(10 * MIN - 1)
    assert.deepEqual(s.h.interrupts, [], `${JSON.stringify(bad)}: not before ten minutes`)
    s.clock.advance(1)
    assert.equal(s.h.interrupts.length, 1, `${JSON.stringify(bad)}: at ten`)
    await s.h.until(() => s.h.delivered.length === 1, 'the failure notice')
    await s.h.close()
  }
})

// ------------------------------------------------------------------ the end of the watch

test('a reviewer that hands in its report is not interrupted afterwards, and nothing is left running', async (t) => {
  const s = await started()
  t.after(() => s.h.close())
  s.clock.advance(5 * MIN)
  s.h.started[0].finish({ output: [], stopReason: 'completed', structured: GOOD_REVIEW })
  await s.h.until(() => s.h.delivered.length === 1, 'the report')
  assert.equal(s.clock.pending(), 0)
  s.clock.advance(1000 * MIN)
  assert.deepEqual(s.h.interrupts, [])
  assert.match(s.delivered()[0], /^\[Independent review of your recent work\./)
  assert.equal(s.h.delivered.length, 1)
})

test('a stop by the user ends the watch: no interruption, no second notice', async (t) => {
  const s = await started()
  t.after(() => s.h.close())
  s.clock.advance(5 * MIN)
  const stopped = await s.h.run('stop')
  assert.equal(stopped.kind, 'success')
  assert.equal(s.clock.pending(), 0)
  s.clock.advance(1000 * MIN)
  assert.deepEqual(s.h.interrupts, [])
  assert.equal(s.h.delivered.length, 0, 'a stop tells the author nothing')
})

test('closing the plugin ends the watch of a review that is running', async () => {
  const s = await started()
  s.clock.advance(5 * MIN)
  await s.h.close()
  assert.equal(s.clock.pending(), 0)
  s.clock.advance(1000 * MIN)
  assert.deepEqual(s.h.interrupts, [])
})

test('a review that was reported as quiet frees the way for the next one, which has its own watch', async (t) => {
  const clock = fakeClock()
  const h = makeHarness({ config: { stallMinutes: 10 }, deps: { clock: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer }, stallGraceMs: GRACE } })
  t.after(() => h.close())
  await h.run('')
  clock.advance(10 * MIN)
  await h.until(() => h.delivered.length === 1, 'the first notice')
  assert.match(textOf(h.delivered[0]), /^\[Independent review failed\]/)
  await over(h)
  const next = await h.run('')
  assert.equal(next.kind, 'success', next.text)
  assert.equal(h.started.length, 2)
  clock.advance(9 * MIN)
  assert.equal(h.interrupts.length, 1, 'the second reviewer has its ten minutes')
  clock.advance(MIN)
  assert.equal(h.interrupts.length, 2)
})

// ------------------------------------------------------------------ what /review status says

test('/review status says how long the reviewer has been quiet once it matters, and when it will be stopped', async (t) => {
  const s = await started()
  t.after(() => s.h.close())
  s.clock.advance(59_000)
  assert.doesNotMatch(await statusOf(s), /quiet/, 'not for a minute')
  s.clock.advance(1000)
  assert.match(await statusOf(s), /A review is running \(.*· quiet for 1m 00s, stopped at 10m 00s\): the reviewer is working\./)
  s.chunk()
  assert.doesNotMatch(await statusOf(s), /quiet/, 'a sign of life clears it')
  const run = s.call('review_exec', { command: 'make' })
  s.clock.advance(3 * MIN)
  assert.match(await statusOf(s), /quiet for 3m 00s, stopped at 20m 00s/, 'the limit it is given while a command runs')
  run.release()
  await run.done
})

test('/review status in Chinese, and nothing about silence when the watch is off', async (t) => {
  const zh = await started({ harness: { messages: [user('请帮我加一个 b 常量'), assistant(say('好了'))] } })
  t.after(() => zh.h.close())
  zh.clock.advance(2 * MIN)
  assert.match(await statusOf(zh), /已无动静 2m 00s，到 10m 00s 会被停止/)
  const off = await started({ config: { stallMinutes: 0 } })
  t.after(() => off.h.close())
  off.clock.advance(50 * MIN)
  assert.doesNotMatch(await statusOf(off), /quiet/)
})

async function statusOf(s) {
  const status = await s.h.run('status')
  assert.equal(status.kind, 'success', status.text)
  return status.text
}
