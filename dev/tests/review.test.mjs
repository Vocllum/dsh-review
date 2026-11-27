// /review from the command line to the delivered report, against a fake harness (see helpers/harness.mjs).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { REVIEW_SCHEMA } from '../../host/prompt.js'
import { assistant, call, checkpoint, deferred, GOOD_REVIEW, makeHarness, makeProject, SANDBOX_OK, say, toolResult, user } from './helpers/harness.mjs'
import { isReviewerId } from '../../host/reviewer.js'
import { DEFAULT_STEPS } from '../../host/budget.js'

const ok = (structured) => ({ output: [], stopReason: 'completed', structured })

async function finishWith(h, value, index = 0) {
  await h.until(() => h.started.length > index, `reviewer ${index} to start`)
  h.started[index].finish(value)
}

test('a review starts a fresh reviewer with the dossier, a private work-tree copy and a forced-read-only session', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'success')
  const lines = result.text.split('\n')
  assert.equal(lines[0], 'Review running in the background · the report comes back here · /review stop cancels')
  assert.equal(lines[1], 'Scope: 1 round · 1 edit in 1 file · 1 command')
  assert.equal(lines.length, 2, 'no focus line when none was given, and nothing about the sandbox when it holds')

  assert.equal(h.started.length, 1)
  const { spec, child, workspaceSnapshot } = h.started[0]
  assert.equal(spec.provider, 'spawn', 'a fresh context, not a fork')
  assert.equal(spec.delivery, 'caller', 'the plugin, not the harness, delivers the result')
  assert.equal(spec.parent, h.author)
  assert.equal(spec.name, 'review')
  assert.equal(spec.label, 'Review')
  assert.equal(spec.outputSchema, REVIEW_SCHEMA)
  assert.match(spec.childId, /^[0-9a-f-]{36}$/)
  assert.match(spec.cwd, /\/dsh-review-[0-9a-f]{8}\/work$/, 'the reviewer starts in its own private workspace')
  assert.equal(spec.agentOptions, undefined, 'without overrides it inherits the author\'s model')

  const prompt = spec.prompt[0].text
  assert.match(prompt, /Add the b constant and keep a in sync/, 'the user request, verbatim')
  assert.match(prompt, /All tests pass/, 'the author\'s claim')
  assert.match(prompt, /npm test/, 'the ledger')
  assert.match(prompt, /src\/new\.js/, 'untracked files are in the diff')
  assert.ok(prompt.indexOf('# Dossier') > prompt.indexOf('Everything below is the dossier'), 'the dossier comes last')

  assert.deepEqual(workspaceSnapshot.filter((entry) => !/^(?:tmp|cache)/.test(entry)).sort(), ['.', 'README.md', 'src', 'src/a.js', 'src/new.js'].filter((entry) => entry !== '.'), 'the copy holds tracked and untracked files')
  assert.equal(readFileSync(join(spec.cwd, 'src/a.js'), 'utf8'), 'export const a = 2\nexport const b = 3\n', 'the copy has the uncommitted edit')

  // the creation hook fenced the reviewer in
  assert.equal(child.calls.restrict.length, 1)
  const { allow } = child.calls.restrict[0]
  assert.deepEqual([...allow].sort(), ['glob', 'grep', 'read', 'read_image'])
  assert.equal(child.calls.definitionsScope, child, 'the reviewer\'s own scoped view is read, not the global one')
  for (const forbidden of ['bash', 'write', 'edit', 'subagent', 'subagent_fork', 'send_message', 'web_fetch']) assert.ok(!allow.includes(forbidden), `${forbidden} must not be allowed`)
  assert.deepEqual(child.calls.register.map((definition) => definition.name), ['review_exec'])
  assert.equal(child.calls.guard.length, 1)
  assert.match(child.calls.guard[0]({ name: 'bash', arguments: {} }), /not available in a review/)
  assert.equal(child.calls.guard[0]({ name: 'review_exec', arguments: {} }), undefined)
  assert.equal(child.calls.guard[0]({ name: 'structured_output', arguments: {} }), undefined)
  assert.equal(child.calls.guard[0]({ name: 'read', arguments: {} }), undefined)
  assert.equal(child.calls.section.length, 1)
  assert.equal(child.calls.section[0].name, 'review:reviewer')
  assert.equal(child.calls.section[0].order, 20)
  assert.equal(child.calls.section[0].interpolate, false)
  assert.deepEqual(h.sandboxModes.map((entry) => entry.mode), ['read-only'])
  assert.equal(h.sandboxModes[0].session, child.session)
})

test('the finished report reaches the author as a notice-style message carrying the verdict and the triage instructions', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  await h.run('')
  await finishWith(h, ok(GOOD_REVIEW))
  await h.until(() => h.delivered.length === 1, 'the delivery')

  const message = h.delivered[0]
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'dsh-review')
  assert.equal(message.source.form, 'notice')
  assert.match(message.source.summary, /^Review: changes requested — 1 high · 1 nit$/)
  assert.ok(message.source.summary.length <= 120)
  assert.equal(message.source.review.verdict, 'changes-requested')
  assert.equal(message.source.review.counts.high, 1)
  const body = message.content[0].text
  assert.match(body, /\[Independent review of your recent work\. Advisory\.\]/)
  assert.match(body, /Reviewer: prov\/big-model \(high\)/)
  assert.doesNotMatch(body, /Containment|sandbox/i, 'a sandbox that held is not worth a line in the report')
  assert.match(body, /a and b disagree/)
  assert.match(body, /For you, the author/)
  assert.match(body, /Do not edit anything until the user says which findings to fix/)
  // Cleanup follows delivery, and the directory disappears (on a worker thread) a moment before the bookkeeping does.
  await h.until(() => h.leftoverWorkspaces().length === 0 && h.reviews.runs.size === 0 && h.reviews.pending.size === 0, 'the run to be cleaned up')
  assert.equal(h.started[0].activation.disposed, 1, 'the reviewer is released')
})

test('there are no flags: whatever follows /review is what to look at, dashes and all', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  const result = await h.run('--fix --deep --turns 9 look at the retry loop')
  assert.equal(result.kind, 'success')
  assert.match(result.text.split('\n')[2], /^Focus: --fix --deep --turns 9 look at the retry loop$/)
  assert.equal(h.started.length, 1, '--deep does not start more reviewers')
  assert.match(h.started[0].spec.prompt[0].text, /particular attention to: --fix --deep --turns 9 look at the retry loop/)
  await finishWith(h, ok(GOOD_REVIEW))
  await h.until(() => h.delivered.length === 1)
  const body = h.delivered[0].content[0].text
  assert.match(body, /Do not edit anything until the user says which findings to fix/, 'the author always waits for the user before editing')
  assert.doesNotMatch(body, /--fix/)
  assert.equal(h.delivered[0].source.review.deep, undefined)
})

test('after a review ends, help reports it and a new review can start', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  await h.run('')
  const during = await h.run('status')
  assert.equal(during.kind, 'success')
  assert.match(during.text, /A review is running/)
  assert.match(during.text, /^\/review \[focus\]/, 'the usage comes first')
  assert.equal(h.started.length, 1, 'asking never starts a review')
  await finishWith(h, ok(GOOD_REVIEW))
  await h.until(() => h.delivered.length === 1)
  await h.until(() => h.reviews.runs.size === 0)
  const after = await h.run('help')
  assert.match(after.text, /No review is running\./)
  assert.match(after.text, /Last review .*Review: changes requested/)
  const again = await h.run('')
  assert.equal(again.kind, 'success')
  assert.equal(h.started.length, 2)
  assert.equal(h.started[1].spec.name, 'review-2', 'the runtime never frees a name, so the second review counts up')
})

test('a second review while one runs is refused, and stop cancels without delivering anything', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  await h.run('')
  const second = await h.run('')
  assert.equal(second.kind, 'error')
  assert.match(second.text, /already running/)
  const stopped = await h.run('stop')
  assert.equal(stopped.kind, 'success')
  assert.match(stopped.text, /stopped/i)
  assert.equal(h.started[0].activation.disposed >= 1, true)
  await h.until(() => h.leftoverWorkspaces().length === 0, 'the workspace to be removed')
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(h.delivered.length, 0, 'a stopped review delivers nothing')
  assert.equal(h.reviews.runs.size, 0)
  const none = await h.run('stop')
  assert.match(none.text, /No review is running/)
  const restarted = await h.run('')
  assert.equal(restarted.kind, 'success')
})

test('stop and help answer in the language the user writes in', async (t) => {
  const h = makeHarness({ messages: [user('请帮我加一个 b 常量'), assistant(say('好了'))] })
  t.after(() => h.close())
  const none = await h.run('status')
  assert.match(none.text, /^\/review \[重点\]/)
  assert.match(none.text, /当前没有正在进行的审查/)
  const started = await h.run('')
  const lines = started.text.split('\n')
  assert.equal(lines[0], '审查在后台进行 · 报告会回到这里 · /review stop 取消')
  assert.equal(lines[1], '范围：1 个回合 · 没有编辑和命令')
  assert.equal(lines.length, 2)
  assert.equal(h.started[0].spec.label, '审查', 'the row in the subagent list is named in the user\'s language')
  const stopped = await h.run('stop')
  assert.match(stopped.text, /审查已停止/)
  assert.match((await h.run('stop')).text, /当前没有正在进行的审查/)
})

test('what the user types after /review decides the language first, then their earlier requests', async (t) => {
  const english = makeHarness()
  t.after(() => english.close())
  const zh = await english.run('重点看有没有漏掉错误处理')
  assert.match(zh.text.split('\n')[0], /^审查在后台进行/)
  assert.match(zh.text, /重点：重点看有没有漏掉错误处理/)
  assert.match(english.started[0].child.calls.section[0].text, /Write every prose field .* in Simplified Chinese/)
  await finishWith(english, ok(GOOD_REVIEW))
  await english.until(() => english.delivered.length === 1)
  const body = english.delivered[0].content[0].text
  assert.match(body, /^\[独立审查报告 · 仅供参考\]/)
  assert.match(body, /## 结论：需要修改/)
  assert.match(body, /## 给你（作者）的说明/)
  assert.match(english.delivered[0].source.summary, /^审查：需要修改 — 1 个高危 · 1 个细节$/)

  const chinese = makeHarness({ messages: [user('请帮我加一个 b 常量'), assistant(say('好了'))] })
  t.after(() => chinese.close())
  const en = await chinese.run('look at error handling')
  assert.match(en.text.split('\n')[0], /^Review running in the background/, 'a focus in English wins over earlier requests in Chinese')
  assert.equal(chinese.started[0].spec.label, 'Review')
})

test('a session whose user messages were compacted away is still answered in the language the assistant has been speaking', async (t) => {
  const h = makeHarness({ messages: [
    checkpoint('Primary Request and Intent: add a b constant to src/a.js. The user writes Chinese.'),
    assistant(say('好的，我来加上 b 常量，并保持和 a 同步。'), call('c1', 'edit', { file_path: 'src/a.js', old_string: '1', new_string: '2' })),
    toolResult('c1', 'edited'),
    assistant(say('已完成：加了 b 常量，npm test 通过。')),
  ] })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'success', result.text)
  assert.match(result.text.split('\n')[0], /^审查在后台进行/)
})

test('without a usable sandbox the reviewer falls back to the command filter and the report says so', async (t) => {
  const noSandbox = {
    stdout: { text: 'workspace-writable\n', truncated: false }, stderr: { text: '', truncated: false },
    exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 20000, // no `sandbox` facts: the shell did not confine anything
  }
  const h = makeHarness({ shell: () => noSandbox })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /^Sandbox: none usable, command filter only$/m)
  const exec = h.started[0].child.calls.register[0]
  // in filter mode the tool refuses mutating commands before the shell is reached
  await assert.rejects(exec.execute({ command: 'git commit -am x' }, { signal: new AbortController().signal }), /refused: this review is read-only/)
  await finishWith(h, ok(GOOD_REVIEW))
  await h.until(() => h.delivered.length === 1)
  const body = h.delivered[0].content[0].text
  assert.doesNotMatch(body, /Containment:/, 'the report no longer carries a containment line; the warning says it')
  assert.match(body, /No usable operating-system sandbox/)
})

test('a write that reaches the project disk during the probe means the sandbox is not trusted', async (t) => {
  const removed = []
  const h = makeHarness({ fsApi: { exists: async () => true, remove: async (path) => { removed.push(path) } } })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /^Sandbox: none usable, command filter only$/m)
  assert.equal(removed.length, 2, 'the file the probe put in the project and the one it put in the shared temp directory')
  for (const path of removed) assert.match(path, /\.dsh-review-probe-[0-9a-f]+$/, 'the probe files are cleaned up')
  assert.ok(removed.some((path) => path.startsWith('/tmp/')))
})

test('requireSandbox refuses to review when the sandbox cannot be verified, and leaves nothing behind', async (t) => {
  const h = makeHandler()
  function makeHandler() {
    return makeHarness({ config: { requireSandbox: true }, shell: () => ({ stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false }, exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 1 }) })
  }
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'error')
  assert.match(result.text, /needs an operating-system sandbox/)
  assert.equal(h.started.length, 0)
  assert.equal(h.reviews.runs.size, 0)
})

test('a review requested mid-turn waits for the turn to end, then runs', async (t) => {
  const h = makeHarness({ status: 'running' })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /current turn is still running/)
  assert.equal(h.started.length, 0, 'nothing starts while the author is working')
  assert.match((await h.run('status')).text, /waiting for the current turn to end/)
  assert.equal((await h.run('')).kind, 'error', 'a queued review also blocks a second one')
  h.author.status = 'idle'
  h.idle.resolve()
  await h.until(() => h.started.length === 1, 'the queued review to start')
  await finishWith(h, ok(GOOD_REVIEW))
  await h.until(() => h.delivered.length === 1)
})

test('stopping a queued review prevents it from ever starting', async (t) => {
  const h = makeHarness({ status: 'running' })
  t.after(() => h.close())
  await h.run('')
  assert.match((await h.run('stop')).text, /stopped/i)
  h.author.status = 'idle'
  h.idle.resolve()
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(h.started.length, 0)
  assert.equal(h.delivered.length, 0)
})

test('a queued review that cannot start tells the author, since there is no command left to report to', async (t) => {
  const h = makeHarness({ status: 'running', startActivation: async () => { throw new Error('no capacity for another subagent') } })
  t.after(() => h.close())
  await h.run('')
  h.author.status = 'idle'
  h.idle.resolve()
  await h.until(() => h.delivered.length === 1, 'the failure notice')
  const body = h.delivered[0].content[0].text
  assert.match(body, /\[Independent review failed\]/)
  assert.match(body, /no capacity for another subagent/)
  assert.equal(h.reviews.runs.size, 0)
})

test('problems that stop a review before it starts come back as the command\'s own error', async (t) => {
  const none = makeHarness({ messages: [], project: makeProject({ clean: true }) })
  t.after(() => none.close())
  const nothing = await none.run('')
  assert.equal(nothing.kind, 'error')
  assert.equal(nothing.text, 'The review could not start: Nothing to review yet: no conversation so far, and no uncommitted changes in the work tree.')
  assert.equal(none.started.length, 0)
  assert.equal(none.leftoverWorkspaces().length, 0)

  const nada = makeHarness({ messages: [], project: makeProject({ clean: true }) })
  t.after(() => nada.close())
  assert.equal((await nada.run('请看一下')).text, '无法启动审查：还没有可审查的内容：没有对话记录，工作区里也没有未提交的改动。')

  const sub = makeHarness({ origin: 'subagent' })
  t.after(() => sub.close())
  const refused = await sub.run('')
  assert.equal(refused.kind, 'error')
  assert.match(refused.text, /subagent cannot start a review/)

  const bad = makeHarness()
  t.after(() => bad.close())
  const help = await bad.run('help')
  assert.equal(help.kind, 'success')
  assert.match(help.text, /\/review/)
  assert.equal(bad.started.length, 0)

  const failing = makeHarness({ startActivation: async () => { throw Object.assign(new Error('too many subagents are active'), { code: 'ACTIVE_LIMIT' }) } })
  t.after(() => failing.close())
  const result = await failing.run('')
  assert.equal(result.kind, 'error')
  assert.match(result.text, /too many subagents are active/)
  assert.equal(failing.reviews.runs.size, 0)
  assert.equal(failing.reviews.pending.size, 0, 'the creation hook entry is dropped')
  assert.equal(failing.delivered.length, 0, 'an immediate failure is the command\'s error, not a follow-up')
})

test('if the creation hook cannot fence the reviewer in, the review fails closed', async (t) => {
  const h = makeHarness({ restrictThrows: true })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'error')
  assert.match(result.text, /restrict failed/)
  assert.equal(h.started.length, 0, 'a reviewer that could not be contained never runs')
  assert.equal(h.reviews.pending.size, 0)
})

test('the creation hook ignores agents that are not reviewers', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  const other = { id: 'someone-else', ctx: { tools: { restrict: () => assert.fail('must not touch other agents') } }, session: {} }
  for (const hook of h.hooks.filter((entry) => entry.name === 'agent/created')) await hook.fn({ agent: other })
})

test('a name already taken by an earlier reviewer is counted up, not reported as an error', async (t) => {
  const attempts = []
  const h = makeHarness()
  const real = h.started
  let first = true
  const base = h.reviews
  void base; void real
  const retry = makeHarness({
    startActivation: async (spec) => {
      attempts.push(spec.name)
      if (first) { first = false; throw Object.assign(new Error('name taken'), { code: 'DUPLICATE_AGENT_NAME' }) }
      return { childId: spec.childId, name: spec.name, result: new Promise(() => {}), dispose: async () => {} }
    },
  })
  t.after(() => retry.close())
  t.after(() => h.close())
  const result = await retry.run('')
  assert.equal(result.kind, 'success')
  assert.deepEqual(attempts, ['review', 'review-2'])
})

test('a reviewer that errors out produces a failure report instead of silence', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  await h.run('')
  await finishWith(h, { output: [{ type: 'text', text: 'provider exploded' }], stopReason: 'error' })
  await h.until(() => h.delivered.length === 1)
  const body = h.delivered[0].content[0].text
  assert.match(body, /\[Independent review failed\]/)
  assert.match(body, /provider exploded/)
  assert.equal(h.delivered[0].source.summary, 'Review failed')
})

test('a reviewer that answers in prose instead of through the schema is still delivered', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  await h.run('')
  await finishWith(h, { output: [{ type: 'text', text: 'Looks fine to me, ship it.' }], stopReason: 'completed' })
  await h.until(() => h.delivered.length === 1)
  const body = h.delivered[0].content[0].text
  assert.match(body, /did not return a structured report/)
  assert.match(body, /Looks fine to me, ship it\./)
  assert.match(h.delivered[0].source.summary, /unstructured report/)
})

test('findings from a work tree that changed under the reviewer carry a staleness warning', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  await h.run('')
  writeFileSync(join(h.project.dir, 'src', 'a.js'), 'export const a = 99\n')
  await finishWith(h, ok(GOOD_REVIEW))
  await h.until(() => h.delivered.length === 1)
  assert.match(h.delivered[0].content[0].text, /Warning: The work tree changed while the review ran/)
})

test('the configured model reaches the reviewer and is checked against the model service first', async (t) => {
  const checked = []
  const h = makeHarness({ config: { model: 'other/small' }, services: { llm: { resolveCallConfig: async (config) => { checked.push(config); return config } } } })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'success')
  assert.deepEqual(h.started[0].spec.agentOptions, { provider: 'other', model: 'small' })
  assert.deepEqual(checked, [{ provider: 'other', model: 'small' }], 'the author\'s reasoning effort does not follow it to another model')
  await finishWith(h, ok(GOOD_REVIEW))
  await h.until(() => h.delivered.length === 1)
  assert.match(h.delivered[0].content[0].text, /Reviewer: other\/small · Scope/)
})

test('a model the service rejects stops the review before anything is created', async (t) => {
  const h = makeHarness({ config: { model: 'prov/nope' }, services: { llm: { resolveCallConfig: async () => { throw new Error('unknown model "nope"') } } } })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'error')
  assert.match(result.text, /prov\/nope is not usable: unknown model "nope"/)
  assert.equal(h.started.length, 0)
  assert.equal(h.leftoverWorkspaces().length, 0)
  const zh = makeHarness({ config: { model: 'prov/nope' }, services: { llm: { resolveCallConfig: async () => { throw new Error('unknown model "nope"') } } } })
  t.after(() => zh.close())
  assert.match((await zh.run('请审查')).text, /审查用的模型 prov\/nope 用不了：unknown model "nope"/)
})

test('a model in the typed focus is only words: nothing but the settings choose the reviewer\'s model', async (t) => {
  const h = makeHarness({ config: { model: 'cfg/fast' } })
  t.after(() => h.close())
  await h.run('')
  assert.deepEqual(h.started[0].spec.agentOptions, { provider: 'cfg', model: 'fast' })
  await h.run('stop')
  await h.run('--model flag/slow')
  assert.deepEqual(h.started[1].spec.agentOptions, { provider: 'cfg', model: 'fast' })
  assert.match(h.started[1].spec.prompt[0].text, /particular attention to: --model flag\/slow/)
})

test('extra instructions and extra tools from the configuration reach the reviewer', async (t) => {
  const h = makeHarness({ config: { extraInstructions: 'Always check the CHANGELOG.', extraTools: ['web_fetch', 'not_a_tool'] } })
  t.after(() => h.close())
  await h.run('')
  const { child } = h.started[0]
  assert.match(child.calls.section[0].text, /Always check the CHANGELOG\./)
  assert.ok(child.calls.restrict[0].allow.includes('web_fetch'))
  assert.ok(!child.calls.restrict[0].allow.includes('not_a_tool'), 'unknown extras are dropped, not fatal')
  assert.ok(h.warnings.some((line) => /not_a_tool/.test(line)))
})

test('a project that is not a git repository still gets a review, from the ledger alone', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const plain = mkdtempSync(join(tmpdir(), 'review-test-plain-'))
  t.after(() => rmSync(plain, { recursive: true, force: true }))
  const h = makeHarness({ project: { dir: plain, cleanup: () => {} }, messages: [user('tidy up'), assistant(call('c1', 'bash', { command: 'ls' })), toolResult('c1', 'x'), assistant(say('Tidied.'))] })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'success')
  const prompt = h.started[0].spec.prompt[0].text
  assert.match(prompt, /not a git repository/)
  assert.match(h.started[0].child.calls.section[0].text, /no list of files to copy/)
})

test('disposing the plugin stops running reviews and removes their workspaces', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  await h.run('')
  assert.equal(h.leftoverWorkspaces().length, 1)
  await h.reviews.dispose()
  assert.equal(h.started[0].activation.disposed >= 1, true)
  await h.until(() => h.leftoverWorkspaces().length === 0, 'cleanup after dispose')
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(h.delivered.length, 1, 'the author was told a report would come, so it is told that none will')
  const [notice] = h.delivered
  assert.match(notice.content[0].text, /\[Independent review failed\]/)
  assert.match(notice.content[0].text, /the review plugin was reloaded or shut down before the review finished/)
  assert.match(notice.content[0].text, /they can run \/review again/)
  assert.equal(notice.source.summary, 'Review failed')
})

test('aborting the command while the review is being prepared cancels it cleanly', async (t) => {
  const gate = deferred()
  const h = makeHarness({ shell: async () => { await gate.promise; return { stdout: { text: 'workspace-writable', truncated: false }, stderr: { text: '', truncated: false }, exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 1, sandbox: { mode: 'workspace-write', denied: false, enforcement: 'full' } } } })
  t.after(() => h.close())
  const { promise, controller } = h.invoke('')
  await new Promise((resolve) => setTimeout(resolve, 60))
  controller.abort(new DOMException('cancelled', 'AbortError'))
  gate.resolve()
  const result = await promise
  assert.equal(result.kind, 'error')
  assert.match(result.text, /cancelled before it started/)
  await h.until(() => h.reviews.runs.size === 0, 'the run to be dropped')
  assert.equal(h.started.length, 0)
  await h.until(() => h.leftoverWorkspaces().length === 0, 'workspace cleanup')
})

test('the dossier a reviewer is given reflects every ledger warning the author earned', async (t) => {
  const messages = [
    user('Fix the parser'),
    assistant(call('c1', 'edit', { file_path: '/nowhere/x.js', old_string: 'a', new_string: 'b' })),
    toolResult('c1', 'edited'),
    assistant(call('c2', 'bash', { command: 'npm test' })),
    toolResult('c2', 'not ok 1\n[exit code: 1]'),
    assistant(say('Fixed. All tests pass.')),
  ]
  const h = makeHarness({ messages })
  t.after(() => h.close())
  await h.run('')
  const prompt = h.started[0].spec.prompt[0].text
  assert.match(prompt, /claims something passes, but the last verification command exited 1/)
  assert.match(prompt, /This command was still failing/)
})

test('a wanted tool that restrict() cannot hide is left out of the restriction instead of failing the review', async (t) => {
  const h = makeHarness({ config: { extraTools: ['web_fetch'] }, restrictRejects: ['web_fetch'] })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'success')
  const { child } = h.started[0]
  assert.deepEqual([...child.calls.restrict[0].allow].sort(), ['glob', 'grep', 'read', 'read_image'])
  assert.equal(child.calls.guard[0]({ name: 'web_fetch', arguments: {} }), undefined, 'a tool the user asked for stays allowed even though it cannot be hidden')
  assert.match(child.calls.guard[0]({ name: 'bash', arguments: {} }), /not available in a review/)
})

test('a deployment with none of the read tools still gets a contained reviewer with its own shell', async (t) => {
  const h = makeHarness({ tools: ['bash', 'write', 'subagent'] })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'success')
  const { child } = h.started[0]
  assert.deepEqual(child.calls.restrict[0].allow, [], 'every inherited tool is hidden')
  assert.deepEqual(child.calls.register.map((definition) => definition.name), ['review_exec'])
})

test('closing the author\'s session stops its review, removes the workspace and delivers nothing', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  await h.run('')
  assert.equal(h.leftoverWorkspaces().length, 1)
  const other = { id: 'unrelated', session: {}, ctx: {} }
  for (const hook of h.hooks.filter((entry) => entry.name === 'agent/disposed')) await hook.fn({ agent: other })
  assert.equal(h.reviews.runs.size, 1, 'an unrelated agent being disposed changes nothing')
  for (const hook of h.hooks.filter((entry) => entry.name === 'agent/disposed')) await hook.fn({ agent: h.author })
  await h.until(() => h.reviews.runs.size === 0, 'the run to be dropped')
  await h.until(() => h.leftoverWorkspaces().length === 0, 'workspace cleanup')
  assert.ok(h.started[0].activation.disposed >= 1)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(h.delivered.length, 0)
})

test('the creation hook fences a reviewer once, even if the event fires again for the same agent, and again for a new agent under the same id', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  await h.run('')
  const { child } = h.started[0]
  const before = child.calls.register.length
  assert.equal(before, 1)
  const created = h.hooks.filter((entry) => entry.name === 'agent/created')
  for (const hook of created) await hook.fn({ agent: child })
  assert.equal(child.calls.register.length, before, 'a second event for the same agent object changes nothing')
  const replacement = h.makeChild(child.id)
  for (const hook of created) await hook.fn({ agent: replacement })
  assert.equal(replacement.calls.register.length, 1, 'a new agent with the same id is fenced afresh')
})

// ------------------------------------------------------------------ bugs only the real runtime's rules reveal

const numbered = (count) => ['review', ...Array.from({ length: count - 1 }, (_, index) => `review-${index + 2}`)]

test('the runtime never frees a reviewer name, yet a long-lived session keeps getting reviews: review-31 after thirty, a fresh name after a hundred', async (t) => {
  const thirty = makeHarness({ usedNames: numbered(30) })
  t.after(() => thirty.close())
  const first = await thirty.run('')
  assert.equal(first.kind, 'success', first.text)
  assert.equal(thirty.started[0].spec.name, 'review-31')
  await finishWith(thirty, ok(GOOD_REVIEW))
  await thirty.until(() => thirty.delivered.length === 1)

  const hundred = makeHarness({ usedNames: numbered(100) })
  t.after(() => hundred.close())
  const last = await hundred.run('')
  assert.equal(last.kind, 'success', last.text)
  assert.match(hundred.started[0].spec.name, /^review-[0-9a-f]{8}$/, 'past the numbered names, one no earlier review can have')
  await finishWith(hundred, ok(GOOD_REVIEW))
  await hundred.until(() => hundred.delivered.length === 1)
})

test('forty reviews in one author session all start and deliver, every reviewer with its own name', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  for (let round = 0; round < 40; round += 1) {
    const result = await h.run('')
    assert.equal(result.kind, 'success', `review ${round + 1}: ${result.text}`)
    await finishWith(h, ok(GOOD_REVIEW), round)
    await h.until(() => h.delivered.length === round + 1, `review ${round + 1} to be delivered`)
    await h.until(() => h.reviews.runs.size === 0, `review ${round + 1} to be dropped`)
  }
  const names = h.started.map((entry) => entry.spec.name)
  assert.equal(new Set(names).size, 40)
  assert.equal(names[0], 'review')
  assert.equal(names[39], 'review-40')
})

test('a stopped or failed review also keeps its name, and the next one still starts', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  await h.run('')
  await h.run('stop')
  await h.until(() => h.reviews.runs.size === 0)
  const again = await h.run('')
  assert.equal(again.kind, 'success', again.text)
  assert.equal(h.started[1].spec.name, 'review-2')
  h.started[1].fail(new Error('provider exploded'))
  await h.until(() => h.delivered.length === 1)
  await h.until(() => h.reviews.runs.size === 0)
  const third = await h.run('')
  assert.equal(third.kind, 'success', third.text)
  assert.equal(h.started[2].spec.name, 'review-3')
})

test('a name error other than "taken" is not retried: it is reported', async (t) => {
  const h = makeHarness({
    startActivation: async () => { throw Object.assign(new Error('the manager is shutting down'), { code: 'SHUTTING_DOWN' }) },
  })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'error')
  assert.match(result.text, /the manager is shutting down/)
})

/** A stand-in for the git fingerprint that parks until the test lets it go, to hold a review between "reviewer done" and "report sent". */
function gatedFingerprint() {
  let open
  let enter
  const opened = new Promise((resolve) => { open = resolve })
  const entered = new Promise((resolve) => { enter = resolve })
  return { entered, open, fn: async () => { enter(); await opened; return 'a-different-fingerprint' } }
}

const settleDelay = () => new Promise((resolve) => setTimeout(resolve, 80))

test('a stop that lands while the work tree is being fingerprinted wins: nothing is delivered after "Nothing will be delivered"', async (t) => {
  const gate = gatedFingerprint()
  const h = makeHarness({ deps: { fingerprint: gate.fn } })
  t.after(() => h.close())
  await h.run('')
  await finishWith(h, ok(GOOD_REVIEW))
  await gate.entered
  const stopped = await h.run('stop')
  assert.match(stopped.text, /Review stopped\. Nothing will be delivered\./)
  gate.open()
  await settleDelay()
  assert.equal(h.delivered.length, 0, 'the report is not delivered after the user was told it would not be')
  const status = await h.run('status')
  assert.doesNotMatch(status.text, /Last review/, 'a cancelled review is not recorded as the last one')
  assert.deepEqual(h.leftoverWorkspaces(), [])
})

test('closing the author\'s session while the work tree is being fingerprinted delivers nothing to the closed session', async (t) => {
  const gate = gatedFingerprint()
  const h = makeHarness({ deps: { fingerprint: gate.fn } })
  t.after(() => h.close())
  await h.run('')
  await finishWith(h, ok(GOOD_REVIEW))
  await gate.entered
  for (const hook of h.hooks.filter((entry) => entry.name === 'agent/disposed')) await hook.fn({ agent: h.author })
  gate.open()
  await settleDelay()
  assert.equal(h.delivered.length, 0)
  assert.deepEqual(h.leftoverWorkspaces(), [])
})

test('disposing the plugin while the work tree is being fingerprinted delivers the cancellation notice and not the report', async (t) => {
  const gate = gatedFingerprint()
  const h = makeHarness({ deps: { fingerprint: gate.fn } })
  t.after(() => h.close())
  await h.run('')
  await finishWith(h, ok(GOOD_REVIEW))
  await gate.entered
  await h.reviews.dispose()
  gate.open()
  await settleDelay()
  assert.equal(h.delivered.length, 1, 'one message: the cancellation notice')
  assert.match(h.delivered[0].content[0].text, /reloaded or shut down/)
  assert.doesNotMatch(h.delivered[0].content[0].text, /Verdict/, 'and not the report that was ready but is dropped')
})

test('without a stop, the same gated review is delivered once the fingerprint is back, with the changed-tree warning', async (t) => {
  const gate = gatedFingerprint()
  const h = makeHarness({ deps: { fingerprint: gate.fn } })
  t.after(() => h.close())
  await h.run('')
  await finishWith(h, ok(GOOD_REVIEW))
  await gate.entered
  assert.equal(h.delivered.length, 0, 'held while git is read')
  gate.open()
  await h.until(() => h.delivered.length === 1)
  assert.match(h.delivered[0].content[0].text, /The work tree changed while the review ran/)
})

// What the real harness hands over for a reviewer that never calls structured_output: stopReason 'error', never 'completed'.
const PROSE = [
  'I read the diff and ran the suite. One real problem: slugify() does not trim, so "  a  " becomes "-a-".',
  'Evidence: running slugify("  a  ") printed -a-. The claim that leading and trailing dashes are trimmed is contradicted.',
  'The rest of the change is fine; the tests added cover only the happy path.',
].join('\n')

test('a reviewer that answers in prose reaches the author as the harness reports it (an error), and all of its text is delivered', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  await h.run('')
  await finishWith(h, { output: [{ type: 'text', text: PROSE }], stopReason: 'error' })
  await h.until(() => h.delivered.length === 1)
  const body = h.delivered[0].content[0].text
  assert.match(body, /^\[Independent review of your recent work\. Advisory\.\]/, 'a review, not a failure notice')
  assert.match(body, /Warning: The reviewer ended without submitting a structured report/)
  for (const line of PROSE.split('\n')) assert.ok(body.includes(line), `delivered: ${line.slice(0, 40)}`)
  assert.match(h.delivered[0].source.summary, /unstructured report/)
})

test('a reviewer that crashed after one short remark is a failure notice that quotes the remark', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  await h.run('')
  await finishWith(h, { output: [{ type: 'text', text: 'Let me run the tests.' }], stopReason: 'error' })
  await h.until(() => h.delivered.length === 1)
  const body = h.delivered[0].content[0].text
  assert.match(body, /\[Independent review failed\]/)
  assert.match(body, /the reviewer failed with an error\. Its last words: Let me run the tests\./)
  assert.equal(h.delivered[0].source.summary, 'Review failed')
})

test('a report that was submitted before the run ended in an error is delivered as the review', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  await h.run('')
  await finishWith(h, { output: [], stopReason: 'error', structured: GOOD_REVIEW })
  await h.until(() => h.delivered.length === 1)
  assert.match(h.delivered[0].content[0].text, /^\[Independent review of your recent work\. Advisory\.\]/)
  assert.match(h.delivered[0].source.summary, /changes requested/)
})


// ------------------------------------------------------------------ how much a sandbox really enforces

const sandboxRun = (stdout, sandbox) => ({ ...SANDBOX_OK, stdout: { text: stdout, truncated: false }, sandbox })
const REPORTS_PARTIAL = { mode: 'workspace-write', denied: false, enforcement: 'partial' }
const REPORTS_FULL = { mode: 'workspace-write', denied: false, enforcement: 'full' }
// The probe's witness in the shared temp directory is a direct child of /tmp; the project (a temp dir too, in these tests) is deeper.
const sharedTmpOpen = { exists: async (path) => /^\/tmp\/[^/]+$/.test(path), remove: async () => {} }
const signalOf = () => ({ signal: new AbortController().signal })

test('a sandbox that reports partial enforcement is used with the command filter beside it, and the reviewer, the author and the user are all told', async (t) => {
  const h = makeHarness({ shell: () => sandboxRun('workspace-writable\n', REPORTS_PARTIAL) })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'success', result.text)
  assert.match(result.text, /^Sandbox: enforces only in part, command filter beside it$/m)
  const { child } = h.started[0]
  const exec = child.calls.register[0]
  assert.match(exec.description, /enforces file writes only in part/)
  assert.match(child.calls.section[0].text, /only in part here \(sandbox enforcement: partial\)/)
  // The shared temp directories are the very thing such a sandbox does not protect, so the filter does not allow them either.
  await assert.rejects(exec.execute({ command: 'touch /tmp/somewhere-else' }, signalOf()), /refused: this review is read-only \(touch would change files outside the scratch area\)/)
  await assert.rejects(exec.execute({ command: 'echo tampered > /tmp/dsh-review-ffffffff/work/victim.txt' }, signalOf()), /outside the scratch area/)
  await assert.rejects(exec.execute({ command: 'git commit -am x' }, signalOf()), /git commit/)
  await assert.rejects(exec.execute({ command: 'docker ps' }, signalOf()), /hands the work to another process or machine/)
  const ran = await exec.execute({ command: 'echo hi > out.txt' }, signalOf())
  assert.match(ran.text, /\[exit code|workspace-writable|\(no output\)|^/, 'a write into the workspace goes through to the shell')
  await finishWith(h, ok(GOOD_REVIEW))
  await h.until(() => h.delivered.length === 1)
  const body = h.delivered[0].content[0].text
  assert.doesNotMatch(body, /Containment:/)
  assert.match(body, /Warning: The operating-system sandbox enforced file writes only in part here \(the sandbox reports that it enforces file effects only in part\)/)
  assert.equal(h.delivered[0].source.review.enforcement, 'partial')
})

test('in a fully enforcing sandbox the filter only refuses commands that hand the work to someone else, and the reviewer is told exactly that', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  await h.run('')
  const { child } = h.started[0]
  const exec = child.calls.register[0]
  assert.match(exec.description, /File writes succeed only inside .*they fail at the operating-system level\. That covers files only, not the network or other services/)
  assert.match(child.calls.section[0].text, /The operating system enforces that for files/)
  await assert.rejects(exec.execute({ command: 'systemd-run --user --wait touch /home/x/project/file' }, signalOf()), /hands the work to another process or machine/)
  await assert.rejects(exec.execute({ command: 'ssh host rm -rf x' }, signalOf()), /hands the work to another process or machine/)
  await exec.execute({ command: 'git commit -am x' }, signalOf()) // a file effect: the operating system's business, not the filter's
  await exec.execute({ command: 'touch /tmp/anything' }, signalOf())
})

test('every reviewer command gets an environment with no runtime directory, session bus or agent socket to reach a user service with', async (t) => {
  const specs = []
  const h = makeHarness({ shell: (spec) => { specs.push(spec); return SANDBOX_OK } })
  t.after(() => h.close())
  await h.run('')
  const exec = h.started[0].child.calls.register[0]
  await exec.execute({ command: 'echo hi' }, signalOf())
  const env = specs.at(-1).env
  assert.equal(env.DBUS_SESSION_BUS_ADDRESS, 'disabled:')
  assert.equal(env.SSH_AUTH_SOCK, '')
  assert.match(env.XDG_RUNTIME_DIR, /\/dsh-review-[0-9a-f]{8}\/tmp$/)
})

test('a sandbox the runtime calls full is partial all the same when the shared temp directory is open to it: the probe finds out from the disk', async (t) => {
  const h = makeHarness({ shell: () => sandboxRun('workspace-writable\n', REPORTS_FULL), fsApi: sharedTmpOpen })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'success', result.text)
  assert.match(result.text, /enforces only in part/)
  await finishWith(h, ok(GOOD_REVIEW))
  await h.until(() => h.delivered.length === 1)
  assert.match(h.delivered[0].content[0].text, /Warning: .*the shared temp directory is writable from inside it/)
})

test('the same goes for a permission change the sandbox let through', async (t) => {
  const h = makeHarness({ shell: () => sandboxRun('workspace-writable\nmetadata-writable\n', REPORTS_FULL) })
  t.after(() => h.close())
  const result = await h.run('')
  assert.match(result.text, /enforces only in part/)
  await finishWith(h, ok(GOOD_REVIEW))
  await h.until(() => h.delivered.length === 1)
  assert.match(h.delivered[0].content[0].text, /Warning: .*permissions and timestamps of files outside the workspace can still be changed/)
})

test('a partial sandbox with a changed work tree gets the cautious staleness warning, and a full one the plain one', async (t) => {
  let fingerprints = 0
  const deps = { fingerprint: async () => `state-${(fingerprints += 1)}` }
  const partial = makeHarness({ shell: () => sandboxRun('workspace-writable\n', REPORTS_PARTIAL), deps })
  t.after(() => partial.close())
  await partial.run('')
  await finishWith(partial, ok(GOOD_REVIEW))
  await partial.until(() => partial.delivered.length === 1)
  assert.match(partial.delivered[0].content[0].text, /Nothing here fully enforced that the reviewer stayed read-only/)

  const full = makeHarness({ deps: { fingerprint: async () => `other-${(fingerprints += 1)}` } })
  t.after(() => full.close())
  await full.run('')
  await finishWith(full, ok(GOOD_REVIEW))
  await full.until(() => full.delivered.length === 1)
  assert.match(full.delivered[0].content[0].text, /you or the user kept working/)
})

test('requireSandbox treats a sandbox that enforces only in part as unavailable, names the gaps, and leaves nothing behind', async (t) => {
  const h = makeHarness({ config: { requireSandbox: true }, shell: () => sandboxRun('workspace-writable\nmetadata-writable\n', REPORTS_PARTIAL), fsApi: sharedTmpOpen })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'error')
  assert.match(result.text, /needs an operating-system sandbox that confines every file write, and the one here falls short:/)
  assert.match(result.text, /the sandbox reports that it enforces file effects only in part; the shared temp directory is writable from inside it .*; permissions and timestamps/)
  assert.equal(h.started.length, 0)
  await h.until(() => h.reviews.runs.size === 0)
  await h.until(() => h.leftoverWorkspaces().length === 0, 'the workspace to be removed')
})

test('requireSandbox lets a fully enforcing sandbox through', async (t) => {
  const h = makeHarness({ config: { requireSandbox: true } })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'success', result.text)
  assert.equal(h.started.length, 1)
})

// ------------------------------------------------------------------ a reviewer that comes back, and tools it must not have

test('every reviewer gets a session id that carries the reviewer marker and is still shaped like a v4 UUID', async (t) => {
  const h = makeHarness({ usedNames: [] })
  t.after(() => h.close())
  await h.run('')
  await h.run('stop')
  await h.run('')
  assert.equal(h.started.length, 2)
  for (const { spec } of h.started) {
    assert.ok(isReviewerId(spec.childId), spec.childId)
    assert.match(spec.childId, /^5e11e000-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  }
  assert.equal(new Set(h.started.map((entry) => entry.spec.childId)).size, 2)
  assert.equal(isReviewerId('11111111-2222-4333-8444-555555555555'), false)
  assert.equal(isReviewerId(undefined), false)
  assert.equal(isReviewerId('5e11e000'), false, 'the marker is a whole first group')
})

test('a reviewer whose review has ended gets nothing to work with if the runtime brings it back, and that is fenced once', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  await h.run('')
  const id = h.started[0].spec.childId
  await finishWith(h, ok(GOOD_REVIEW))
  await h.until(() => h.delivered.length === 1)
  await h.until(() => h.reviews.pending.size === 0, 'the setup of the finished review to be forgotten')
  const modesBefore = h.sandboxModes.length
  const back = h.makeChild(id) // a new agent object under the same id, the way a resumed agent appears
  const created = h.hooks.filter((entry) => entry.name === 'agent/created')
  for (const hook of created) await hook.fn({ agent: back, source: 'resume' })
  assert.deepEqual(back.calls.restrict, [{ allow: [] }], 'every inherited tool is hidden')
  assert.equal(back.calls.register.length, 0, 'no review_exec either')
  assert.equal(back.calls.guard.length, 1)
  for (const name of ['bash', 'review_exec', 'structured_output', 'read', 'web_fetch', 'mcp__github__create_pull_request']) {
    assert.match(back.calls.guard[0]({ name }), new RegExp(`\`${name}\` is not available: this review has ended`), name)
  }
  assert.equal(back.calls.section.length, 1)
  assert.equal(back.calls.section[0].name, 'review:ended')
  assert.match(back.calls.section[0].text, /This review has ended/)
  assert.equal(h.sandboxModes.length, modesBefore + 1)
  assert.equal(h.sandboxModes.at(-1).mode, 'read-only')
  assert.match(h.warnings.join('\n'), new RegExp(`reviewer ${id} has no review to run`))
  for (const hook of created) await hook.fn({ agent: back, source: 'resume' })
  assert.equal(back.calls.restrict.length, 1, 'the same agent is not fenced twice')
})

test('an agent whose id merely looks like a UUID is left alone by the creation hook', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  const other = { id: '11111111-2222-4333-8444-555555555555', ctx: { tools: { restrict: () => assert.fail('must not touch other agents') } }, session: {} }
  for (const hook of h.hooks.filter((entry) => entry.name === 'agent/created')) await hook.fn({ agent: other })
})

test('extra tools that a reviewer must never have are left out of the allow-list, and the log says which', async (t) => {
  const h = makeHarness({ config: { extraTools: ['subagent', 'web_fetch', 'bash', 'send_message'] } })
  t.after(() => h.close())
  await h.run('')
  const { allow } = h.started[0].child.calls.restrict[0]
  assert.ok(allow.includes('web_fetch'))
  for (const name of ['subagent', 'bash', 'send_message', 'write', 'edit']) assert.equal(allow.includes(name), false, name)
  assert.match(h.warnings.join('\n'), /are never given to a reviewer .*: subagent, bash, send_message/)
})

// ------------------------------------------------------------------ a plugin that goes away mid-review, and a blank setting

test('disposing the plugin after the report was delivered sends no cancellation notice', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  await h.run('')
  await finishWith(h, ok(GOOD_REVIEW))
  await h.until(() => h.delivered.length === 1)
  await h.reviews.dispose()
  await settleDelay()
  assert.equal(h.delivered.length, 1)
  assert.match(h.delivered[0].content[0].text, /Independent review of your recent work/)
})

test('a review the user stopped, or whose session closed, needs no cancellation notice when the plugin goes away later', async (t) => {
  const stopped = makeHarness()
  t.after(() => stopped.close())
  await stopped.run('')
  await stopped.run('stop')
  await stopped.reviews.dispose()
  assert.equal(stopped.delivered.length, 0)

  const closed = makeHarness()
  t.after(() => closed.close())
  await closed.run('')
  for (const hook of closed.hooks.filter((entry) => entry.name === 'agent/disposed')) await hook.fn({ agent: closed.author })
  await closed.reviews.dispose()
  assert.equal(closed.delivered.length, 0)
})

test('the cancellation notice does not hold the shutdown up when the author cannot take it, or fails to', async (t) => {
  const hanging = makeHarness()
  t.after(() => hanging.close())
  hanging.author.followup = () => new Promise(() => {})
  await hanging.run('')
  const begun = Date.now()
  await hanging.reviews.dispose()
  assert.ok(Date.now() - begun < 4000, 'bounded by a short wait')
  await hanging.until(() => hanging.leftoverWorkspaces().length === 0, 'the workspace to be removed all the same')

  const throwing = makeHarness()
  t.after(() => throwing.close())
  throwing.author.followup = () => { throw new Error('the session is closed') }
  await throwing.run('')
  await throwing.reviews.dispose()
  assert.match(throwing.warnings.join('\n'), /could not deliver the report to the author: the session is closed/)
  await throwing.until(() => throwing.leftoverWorkspaces().length === 0, 'the workspace to be removed')
})

test('a configured reviewer model that names no provider or no model is ignored with a warning', async (t) => {
  for (const model of ['anthropic/', '/claude', '/']) {
    const h = makeHarness({ config: { model } })
    t.after(() => h.close())
    const result = await h.run('')
    assert.equal(result.kind, 'success', `${model}: ${result.text}`)
    assert.equal(h.started[0].spec.agentOptions, undefined, `${model}: the reviewer keeps the author's model`)
    assert.match(h.warnings.join('\n'), new RegExp(`the configured reviewer model "${model.replace('/', '\\/')}" is neither provider/model nor a model name`), model)
  }
  const fine = makeHarness({ config: { model: ' acme/reviewer-1 ' } })
  t.after(() => fine.close())
  await fine.run('')
  assert.deepEqual(fine.started[0].spec.agentOptions, { provider: 'acme', model: 'reviewer-1' })
  assert.doesNotMatch(fine.warnings.join('\n'), /neither provider\/model/)
})

// ================================================================== a compacted session, and reviewing again and again

/** What deriveMessages() gave for the session that was reported to fail: a checkpoint, then work, and no message from the user. */
const compactedHistory = (dir) => [
  checkpoint('Primary Request and Intent: add a b constant to src/a.js and keep it in sync with a.\nThe user writes English.'),
  assistant(say('Adding the constant.'), call('c1', 'edit', { file_path: `${dir}/src/a.js`, old_string: '1', new_string: '2' })),
  toolResult('c1', 'edited'),
  assistant(call('c2', 'bash', { command: 'npm test' })),
  toolResult('c2', 'ok 1 - a\n'),
  assistant(say('Done: b added, tests pass.')),
]

test('a session whose requests were compacted away is reviewed, not refused for having no user requests', async (t) => {
  const project = makeProject()
  const h = makeHarness({ project, messages: compactedHistory(project.dir) })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'success', result.text)
  assert.doesNotMatch(result.text, /no user requests|Nothing to review/)
  assert.match(result.text.split('\n')[1], /^Scope: 1 round · 1 edit in 1 file · 1 command · session was compacted$/)
  const prompt = h.started[0].spec.prompt[0].text
  assert.match(prompt, /## Round 1 of 1: work continuing a request that was compacted away/)
  assert.match(prompt, /add a b constant to src\/a\.js and keep it in sync with a/, 'the summary is shown as the author\'s account of the request')
  assert.match(prompt, /Done: b added, tests pass\./, 'and the closing claim is there to be checked')
  assert.match(prompt, /npm test/, 'with the ledger')
  assert.match(prompt, /src\/new\.js/, 'and the diff')
  await finishWith(h, ok(GOOD_REVIEW))
  await h.until(() => h.delivered.length === 1)
  assert.match(h.delivered[0].content[0].text, /Scope: 1 round · 1 edit in 1 file · 1 command · session was compacted/)
})

test('a compacted session with nothing after the checkpoint is reviewed from its summary and the work tree', async (t) => {
  const h = makeHarness({ messages: [checkpoint('Primary Request and Intent: add a b constant.')] })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'success', result.text)
  assert.match(result.text.split('\n')[1], /^Scope: (0 rounds|the work tree as it stands)/)
  const prompt = h.started[0].spec.prompt[0].text
  assert.match(prompt, /The session was compacted/)
  assert.match(prompt, /add a b constant/)
  assert.match(prompt, /src\/new\.js/)
})

test('an empty session with uncommitted changes is reviewed from the work tree alone', async (t) => {
  const h = makeHarness({ messages: [] })
  t.after(() => h.close())
  const result = await h.run('')
  assert.equal(result.kind, 'success', result.text)
  assert.match(result.text.split('\n')[1], /^Scope: the work tree as it stands/)
  assert.match(h.started[0].spec.prompt[0].text, /this review covers the work tree as it stands/)
})

test('reviews can be run again and again; each one looks at the findings of the one before and at what the author did about them', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())

  // First review.
  assert.equal((await h.run('')).kind, 'success')
  await finishWith(h, ok(GOOD_REVIEW), 0)
  await h.until(() => h.delivered.length === 1 && h.reviews.runs.size === 0, 'the first report')
  assert.doesNotMatch(h.started[0].spec.prompt[0].text, /Previous review in this session/)

  // The runtime puts the delivered notice into the history, and the author answers it by working.
  h.messages.push(h.delivered[0], assistant(say('Checking the findings.'), call('c3', 'edit', { file_path: `${h.project.dir}/src/a.js`, old_string: '2', new_string: '3' })), toolResult('c3', 'edited'), assistant(say('Fixed: b now derives from a.')))

  // Second review.
  assert.equal((await h.run('check the fix')).kind, 'success')
  assert.equal(h.started[1].spec.name, 'review-2')
  const second = h.started[1].spec.prompt[0].text
  assert.match(second, /## Previous review in this session\nIt ended: Review: changes requested — 1 high · 1 nit/)
  assert.match(second, /- \[high\] a and b disagree — src\/a\.js:2/, 'the findings to be re-checked')
  assert.match(second, /## Round 2 of 2: the author responding to a previous review/)
  assert.match(second, /Fixed: b now derives from a\./)
  assert.match(second, /particular attention to: check the fix/)
  await finishWith(h, ok({ ...GOOD_REVIEW, verdict: 'approve-with-nits', findings: [GOOD_REVIEW.findings[1]], summary: 'The fix works.' }), 1)
  await h.until(() => h.delivered.length === 2 && h.reviews.runs.size === 0, 'the second report')
  assert.match(h.delivered[1].source.summary, /^Review: approved with nits — 1 nit$/)

  // Third review, right away, with the second one's findings in front of it.
  h.messages.push(h.delivered[1], assistant(say('Noted; leaving the nit.')))
  assert.equal((await h.run('')).kind, 'success')
  assert.equal(h.started[2].spec.name, 'review-3')
  const third = h.started[2].spec.prompt[0].text
  assert.match(third, /It ended: Review: approved with nits — 1 nit/, 'the latest review is the previous one')
  assert.match(third, /- \[nit\] No trailing newline — src\/new\.js:1/)
  assert.doesNotMatch(third, /\[high\] a and b disagree/, 'the findings of the first are not carried further')
  await finishWith(h, ok(GOOD_REVIEW), 2)
  await h.until(() => h.delivered.length === 3 && h.reviews.runs.size === 0, 'the third report')
  assert.equal(h.leftoverWorkspaces().length, 0)
})

test('a review right after another one, without the author having said anything, still starts', async (t) => {
  const h = makeHarness()
  t.after(() => h.close())
  await h.run('')
  await finishWith(h, ok(GOOD_REVIEW), 0)
  await h.until(() => h.delivered.length === 1 && h.reviews.runs.size === 0)
  h.messages.push(h.delivered[0])
  const again = await h.run('')
  assert.equal(again.kind, 'success', again.text)
  assert.match(h.started[1].spec.prompt[0].text, /## Round 2 of 2: the author responding to a previous review/)
})

test('after a compaction, reviews go on: the checkpoint replaces the notice and the new review starts without a previous one', async (t) => {
  const project = makeProject()
  const h = makeHarness({ project })
  t.after(() => h.close())
  await h.run('')
  await finishWith(h, ok(GOOD_REVIEW), 0)
  await h.until(() => h.delivered.length === 1 && h.reviews.runs.size === 0)
  // The compaction folds everything so far, the notice included, into the checkpoint; the author carries on.
  h.messages.splice(0, h.messages.length, ...compactedHistory(project.dir))
  const result = await h.run('')
  assert.equal(result.kind, 'success', result.text)
  assert.equal(h.started[1].spec.name, 'review-2')
  const prompt = h.started[1].spec.prompt[0].text
  assert.match(prompt, /work continuing a request that was compacted away/)
  assert.doesNotMatch(prompt, /Previous review in this session/)
})

// ================================================================== the step budget (no clock)

const WRAP_UP = /step 6 of 8/
const textOf = (message) => message.content.map((block) => block.text).join('\n')

/** Run the reviewer's own pre-step listener `times` times, the way the loop would, and return its decisions. */
async function stepsOf(h, times, index = 0, enter = async () => ({ kind: 'enter', messages: [] })) {
  const { child } = h.started[index]
  const listener = child.calls.on.find((entry) => entry.name === 'agent/pre-step')
  assert.ok(listener, 'the reviewer is counted by a listener on its own scope')
  const decisions = []
  for (let i = 0; i < times; i += 1) decisions.push(await listener.fn({ agent: child, messages: [], turn: 1, step: i + 1 }, enter))
  return decisions
}

test('a review has no clock: the reviewer is counted in steps, asked to wrap up at three quarters and held to its report after the last', async (t) => {
  const h = makeHarness({ config: { maxSteps: 8 } })
  t.after(() => h.close())
  await h.run('')
  const guard = h.started[0].child.calls.guard[0]
  const attempt = (name) => guard({ name, arguments: {} })

  const decisions = await stepsOf(h, 8)
  assert.deepEqual(decisions.map((decision) => decision.kind), Array(8).fill('enter'))
  assert.deepEqual(decisions.map((decision) => decision.messages.length), [0, 0, 0, 0, 0, 1, 0, 0], 'asked once, at step 6 of 8')
  assert.match(textOf(decisions[5].messages[0]), WRAP_UP)
  assert.equal(decisions[5].messages[0].role, 'user')
  assert.equal(decisions[5].messages[0].source.kind, 'dsh-review')
  assert.equal(decisions[5].messages[0].source.form, 'notice')
  assert.equal(attempt('review_exec'), undefined, 'step 8 of 8 may still use tools')

  const over = await stepsOf(h, 4)
  assert.deepEqual(over.map((decision) => decision.kind), ['enter', 'enter', 'enter', 'reject'], 'three steps of grace, then the turn is ended')
  assert.match(textOf(over[0].messages[0]), /This review's 8 steps are used up.*every tool except `structured_output` is refused/s)
  assert.equal(over[1].messages.length + over[2].messages.length, 0, 'told once, not at every step')
  assert.match(attempt('review_exec'), /8 steps are used up.*Call `structured_output` now/s)
  assert.match(attempt('read'), /structured_output/)
  assert.equal(attempt('structured_output'), undefined, 'the report is never refused')
  assert.match(attempt('bash'), /not available in a review/, 'a tool it never had is still refused for that reason')
})

test('the wrap-up and the refusal come in Chinese when the user writes Chinese', async (t) => {
  const h = makeHarness({ messages: [user('请帮我加一个 b 常量'), assistant(say('好了'))], config: { maxSteps: 8 } })
  t.after(() => h.close())
  await h.run('')
  const decisions = await stepsOf(h, 9)
  assert.match(textOf(decisions[5].messages[0]), /你已走到第 6 步（共 8 步）/)
  assert.match(textOf(decisions[8].messages[0]), /这次审查的 8 步已用完/)
  assert.match(h.started[0].child.calls.guard[0]({ name: 'read', arguments: {} }), /除 `structured_output` 外的工具都会被拒绝/)
})

test('a step the loop did not enter is not counted, and another agent\'s steps are not the reviewer\'s', async (t) => {
  const h = makeHarness({ config: { maxSteps: 8 } })
  t.after(() => h.close())
  await h.run('')
  const { child } = h.started[0]
  const listener = child.calls.on.find((entry) => entry.name === 'agent/pre-step')
  for (let i = 0; i < 10; i += 1) {
    assert.deepEqual(await listener.fn({ agent: child, messages: [] }, async () => ({ kind: 'reject' })), { kind: 'reject' })
    const stranger = { id: 'someone-else' }
    assert.deepEqual(await listener.fn({ agent: stranger, messages: [] }, async () => ({ kind: 'enter', messages: [] })), { kind: 'enter', messages: [] })
  }
  const decisions = await stepsOf(h, 6)
  assert.match(textOf(decisions[5].messages[0]), WRAP_UP, 'ten rejected steps and ten strangers\' steps later the reviewer is still at step 6')
})

test('the wrap-up joins the messages the loop already meant to enter, in front of none of them', async (t) => {
  const h = makeHarness({ config: { maxSteps: 8 } })
  t.after(() => h.close())
  await h.run('')
  const queued = { id: 'q1', role: 'user', content: [{ type: 'text', text: 'queued' }], source: { kind: 'user' } }
  const decisions = await stepsOf(h, 6, 0, async () => ({ kind: 'enter', messages: [queued], startsRequestSeries: true }))
  assert.deepEqual(decisions[5].messages[0], queued)
  assert.match(textOf(decisions[5].messages[1]), WRAP_UP)
  assert.equal(decisions[5].startsRequestSeries, true, 'the rest of the decision is passed on')
})

test('a reviewer that ignored every warning is reported as failed, with the number of steps and what it said last', async (t) => {
  const h = makeHarness({ config: { maxSteps: 8 } })
  t.after(() => h.close())
  await h.run('')
  await stepsOf(h, 12)
  // the loop names a turn it ended because a listener rejected the next step a refusal
  h.started[0].finish({ output: [{ type: 'text', text: 'I was still reading the tests.' }], stopReason: 'refusal' })
  await h.until(() => h.delivered.length === 1, 'the failure notice')
  const body = h.delivered[0].content[0].text
  assert.match(body, /^\[Independent review failed\]/)
  assert.match(body, /The reviewer did not finish: the reviewer used all 8 steps without handing in a report\. Its last words: I was still reading the tests\./)
  assert.doesNotMatch(body, /minutes/, 'no clock is involved')
})

test('a reviewer stopped by its budget whose last message reads like a review keeps it as a partial report', async (t) => {
  const h = makeHarness({ config: { maxSteps: 8 } })
  t.after(() => h.close())
  await h.run('')
  await stepsOf(h, 12)
  const findings = `Findings so far: src/a.js changes a but not b, so the requested constant is missing. ${'The tests I ran pass but never touch b. '.repeat(8)}`
  h.started[0].finish({ output: [{ type: 'text', text: findings }], stopReason: 'refusal' })
  await h.until(() => h.delivered.length === 1, 'the delivery')
  const body = h.delivered[0].content[0].text
  assert.match(body, /^\[Independent review of your recent work\./)
  assert.match(body, /Findings so far: src\/a\.js changes a but not b/)
  assert.match(body, /ended without submitting a structured report \(it used up its steps\)/)
})

test('the same reviewer that ended with an error without exhausting its steps keeps the generic reason', async (t) => {
  const h = makeHarness({ config: { maxSteps: 8 } })
  t.after(() => h.close())
  await h.run('')
  await stepsOf(h, 3)
  h.started[0].finish({ output: [], stopReason: 'error' })
  await h.until(() => h.delivered.length === 1, 'the failure notice')
  const body = h.delivered[0].content[0].text
  assert.match(body, /the reviewer failed with an error/)
  assert.doesNotMatch(body, /steps without handing in a report/)
})

test('the budget in the reviewer\'s instructions is the configured number, and a nonsense setting is the default', async (t) => {
  const named = makeHarness({ config: { maxSteps: 12 } })
  t.after(() => named.close())
  await named.run('')
  assert.match(named.started[0].child.calls.section[0].text, /- You have 12 steps\./)
  const nonsense = makeHarness({ config: { maxSteps: 'lots' } })
  t.after(() => nonsense.close())
  await nonsense.run('')
  assert.match(nonsense.started[0].child.calls.section[0].text, new RegExp(`- You have ${DEFAULT_STEPS} steps\\.`))
  assert.ok(nonsense.started[0].child.calls.on.some((entry) => entry.name === 'agent/pre-step'), 'and it is counted all the same')
})

test('/review status says how far the running review has got, in steps', async (t) => {
  const h = makeHarness({ config: { maxSteps: 8 } })
  t.after(() => h.close())
  await h.run('')
  assert.doesNotMatch((await h.run('status')).text, /step \d/, 'before its first step there is nothing to count')
  await stepsOf(h, 3)
  assert.match((await h.run('status')).text, /A review is running \(\d+s · step 3 of 8\)/)
  await stepsOf(h, 7)
  assert.match((await h.run('status')).text, /· step 8 of 8\)/, 'never beyond the budget')
  const zh = makeHarness({ messages: [user('请帮我加一个 b 常量'), assistant(say('好了'))], config: { maxSteps: 8 } })
  t.after(() => zh.close())
  await zh.run('')
  await stepsOf(zh, 3)
  assert.match((await zh.run('status')).text, /审查进行中（已 \d+s · 第 3\/8 步）/)
})

// ================================================================== the settings that are read when a review starts

test('the configured effort goes to the reviewer with the configured model, and by itself it replaces the author\'s', async (t) => {
  const checked = []
  const services = { llm: { resolveCallConfig: async (config) => { checked.push(config); return config } } }
  const both = makeHarness({ config: { model: 'other/small', reasoningEffort: 'low' }, services })
  t.after(() => both.close())
  await both.run('')
  assert.deepEqual(both.started[0].spec.agentOptions, { provider: 'other', model: 'small', reasoningEffort: 'low' })
  assert.deepEqual(checked.at(-1), { provider: 'other', model: 'small', reasoningEffort: 'low' })
  await finishWith(both, ok(GOOD_REVIEW))
  await both.until(() => both.delivered.length === 1)
  assert.match(both.delivered[0].content[0].text, /Reviewer: other\/small \(low\) · Scope/)

  const alone = makeHarness({ config: { reasoningEffort: 'low' }, services })
  t.after(() => alone.close())
  await alone.run('')
  assert.deepEqual(alone.started[0].spec.agentOptions, { reasoningEffort: 'low' }, 'the author\'s model, the reviewer\'s own effort')
  assert.deepEqual(checked.at(-1), { provider: 'prov', model: 'big-model', reasoningEffort: 'low' })
  await finishWith(alone, ok(GOOD_REVIEW))
  await alone.until(() => alone.delivered.length === 1)
  assert.match(alone.delivered[0].content[0].text, /Reviewer: prov\/big-model \(low\) · Scope/)

  const blank = makeHarness({ config: { model: '', reasoningEffort: '  ' } })
  t.after(() => blank.close())
  await blank.run('')
  assert.equal(blank.started[0].spec.agentOptions, undefined, 'blank settings change nothing')
})

test('live settings (read with .get()) are read when a review starts, so a change applies to the next review without a restart', async (t) => {
  let model = ''
  let effort = ''
  let steps = 8
  const h = makeHarness({ config: { model: { get: () => model }, reasoningEffort: { get: () => effort }, maxSteps: { get: () => steps } } })
  t.after(() => h.close())
  await h.run('')
  assert.equal(h.started[0].spec.agentOptions, undefined)
  assert.match(h.started[0].child.calls.section[0].text, /- You have 8 steps\./)
  await finishWith(h, ok(GOOD_REVIEW))
  await h.until(() => h.delivered.length === 1 && h.reviews.runs.size === 0, 'the first review to be over')

  model = 'other/small'
  effort = 'high'
  steps = 20
  await h.run('')
  assert.deepEqual(h.started[1].spec.agentOptions, { provider: 'other', model: 'small', reasoningEffort: 'high' })
  assert.match(h.started[1].child.calls.section[0].text, /- You have 20 steps\./)
  const decisions = await stepsOf(h, 15, 1)
  assert.match(textOf(decisions[14].messages[0]), /step 15 of 20/, 'the new budget counts for the new reviewer')
})
