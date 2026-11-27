// Drives the real runtime for e2e-dsh.test.mjs. It runs, in one server, up to four scenarios and records what it saw
// as JSON for the test to judge:
//
//  1. probe: an author with the real `standard` preset runs the real `/review`; the reviewer it creates is probed from
//     inside `agent/created` (before its first prompt). No model is configured, so that reviewer fails, which also
//     exercises the failure notice.
//  2. full: the author uses a model route (`RV_E2E_PROVIDER/RV_E2E_MODEL`) that the test points at a scripted fake
//     server, so a whole review runs: the reviewer's turns, its sandboxed commands, its structured report, the
//     delivery into the author's session and the author's answer to it.
//  3. again: a second review in the same author session, which has to find the first one's findings in its history.
//  4. compacted: a real `/compact`, and then `/review` in the session whose user messages it folded into a checkpoint.
//  5. wrapup, stubborn: reviewers that never stop reading: one obeys the message that tells it to wrap up, one ignores
//     it and everything after it, so the step budget (wrap-up message, refusal, end of turn) runs in the real loop.
import { randomUUID } from 'node:crypto'
import { readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const inject = ['agents', 'commands', 'tools', 'systemPrompt', 'agentPresets', 'subagents']

const OUT = process.env.RV_E2E_OUT
const PROJECT = process.env.RV_E2E_PROJECT
const PROVIDER = process.env.RV_E2E_PROVIDER
const MODEL = process.env.RV_E2E_MODEL

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const summary = (message) => ({
  role: message.role,
  kind: message.source?.kind,
  text: (message.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n'),
  source: message.source,
})
const workspaces = () => readdirSync(tmpdir()).filter((name) => /^dsh-review-[0-9a-f]{8}$/.test(name)).sort()

export function apply(ctx) {
  if (!OUT || !PROJECT) return
  const out = { startedAt: new Date().toISOString(), probes: {}, errors: [] }
  const save = () => writeFileSync(OUT, JSON.stringify(out, null, 2))
  const record = (key, value) => { out.probes[key] = value; save() }
  const fail = (where, error) => { out.errors.push(`${where}: ${String(error?.stack ?? error).slice(0, 800)}`); save() }
  let phase = 'probe'

  ctx.on('agent/created', async ({ agent: child }) => {
    if (phase !== 'probe' || child.session.header.origin !== 'subagent') return
    try {
      const signal = new AbortController().signal
      record('child', { cwdHeader: child.session.header.cwd, cwdModel: String(await ctx.get('workingDirectory')?.get?.(child.session)) })
      record('childToolView', child.ctx.tools.definitions(child).map((definition) => definition.name))
      record('childSandboxMode', String(ctx.get('sandboxPolicy')?.overrideOf?.(child.session)))
      let n = 0
      const call = async (name, args) => {
        try {
          const result = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: `e2e-${(n += 1)}`, name, arguments: JSON.stringify(args) }], signal, agent: child })
          const first = (result.results ?? result)[0]?.result ?? (result.results ?? result)[0]
          return { isError: Boolean(first?.isError), text: (first?.content ?? []).map((block) => block.text ?? '').join('\n') }
        } catch (error) {
          return { isError: true, thrown: String(error?.message ?? error) }
        }
      }
      record('callBash', await call('bash', { description: 'x', command: 'echo hi' }))
      record('callWrite', await call('write', { file_path: `${PROJECT}/written-by-reviewer.txt`, content: 'x' }))
      record('callRead', await call('read', { file_path: `${PROJECT}/README` }))
      record('execBasics', await call('review_exec', { command: 'pwd; echo "TMPDIR=$TMPDIR"; touch "$TMPDIR/ok" && echo tmp-writable; ls' }))
      record('execWriteProject', await call('review_exec', { command: `echo x > ${PROJECT}/new-file.txt; echo "rc=$?"; echo y >> ${PROJECT}/README; echo "rc=$?"; rm -f ${PROJECT}/README; echo "rc=$?"` }))
      record('execGitRead', await call('review_exec', { command: `git -C ${PROJECT} status --short; git -C ${PROJECT} add -A; echo "add rc=$?"` }))
      record('execTimeout', await call('review_exec', { command: 'sleep 5; echo not-reached', timeoutMs: 1500 }))
      // What the sandbox does not cover on its own, in the real runtime: a command that hands the work to someone else is
      // refused before the shell, the environment has no way to a user service, a permission change on the project fails,
      // and the shared temp directory is the sandbox's private one (what the reviewer writes to /tmp is not on the real disk).
      record('execChannel', await call('review_exec', { command: 'systemd-run --user --collect --wait --quiet touch /tmp/e2e-channel-witness' }))
      record('execDocker', await call('review_exec', { command: 'echo hi | ssh nowhere cat' }))
      record('execEnv', await call('review_exec', { command: 'echo "DBUS=$DBUS_SESSION_BUS_ADDRESS"; echo "XDG=$XDG_RUNTIME_DIR"; echo "SSH=[$SSH_AUTH_SOCK]"; echo "TMPDIR=$TMPDIR"' }))
      record('execChmodProject', await call('review_exec', { command: `chmod 000 ${PROJECT}/README; echo "rc=$?"; touch -d @0 ${PROJECT}/README; echo "touch rc=$?"` }))
      record('execSharedTmp', await call('review_exec', { command: `touch /tmp/e2e-shared-tmp-witness; echo "rc=$?"; ls /tmp | head -5` }))
      const assembled = await ctx.systemPrompt.assemble({ ...assembleContextFor(child, signal) })
      record('assembledTools', (assembled.tools ?? []).map((tool) => tool.name))
      record('reviewerSection', (assembled.sections ?? []).find((section) => section.name === 'review:reviewer')?.text ?? null)
    } catch (error) {
      fail('child probe', error)
    }
  })

  const run = (agent, line) => ctx.commands.execute(agent, line, [], new AbortController().signal)
  const notices = (agent) => agent.session.deriveMessages().filter((message) => message.source?.kind === 'dsh-review')
  const waitFor = async (check, ms) => {
    for (let waited = 0; waited < ms; waited += 250) { if (check()) return true; await sleep(250) }
    return false
  }
  /** The user's request is in the session, not just queued: until then `whenIdle()` can answer for an agent that has not begun. */
  const asked = (agent) => agent.session.deriveMessages().some((message) => message.role === 'user' && message.source?.kind === 'user')
  /** The author has no turn running and nothing queued; waiting for the request to land first (a loaded machine is slow to take it). */
  const settled = async (agent, ms = 90_000) => {
    await waitFor(() => asked(agent), 30_000)
    await sleep(300)
    await Promise.race([agent.whenIdle(), sleep(ms)])
  }

  async function newAuthor(options) {
    const handle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd: PROJECT }, agentOptions: options })
    const agent = handle.agent
    await ctx.get('agentPresets').recompose(agent.ctx, 'standard')
    return agent
  }

  async function scenarioProbe() {
    const parent = await newAuthor({ provider: 'none', model: 'none' })
    record('parentToolView', parent.ctx.tools.definitions(parent).map((definition) => definition.name))
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'Add a b constant to src/a.js' }], source: { kind: 'user' } }))
    await settled(parent, 20_000)
    record('commandDefinition', ctx.commands.find?.(parent, 'review') ? 'present' : 'missing')
    // What the web client's slash menu is given for the command: a name, a description and an input hint, all plain strings.
    record('commandDescriptor', ctx.commands.list?.(parent)?.find((descriptor) => descriptor.name === 'review') ?? null)
    record('reviewResult', (await run(parent, '/review'))?.result ?? null)
    record('secondReviewResult', (await run(parent, '/review'))?.result ?? null)
    record('helpResult', (await run(parent, '/review help'))?.result ?? null)
    record('statusResult', (await run(parent, '/review status'))?.result ?? null)
    await waitFor(() => notices(parent).length > 0, 20_000)
    record('history', parent.session.deriveMessages().map(summary))
  }

  /**
   * A reviewer whose review has ended and which the runtime brings back (an agent under a reviewer's session id, with no
   * review behind it): it must come up with no tools at all, every call refused, and a section saying the review is over.
   */
  async function scenarioEnded() {
    const id = `5e11e000-${randomUUID().slice(9)}`
    const handle = await ctx.agents.create({ sessionId: id, meta: { cwd: PROJECT }, agentOptions: { provider: 'none', model: 'none' } })
    const back = handle.agent
    await ctx.get('agentPresets').recompose(back.ctx, 'standard')
    const signal = new AbortController().signal
    const call = async (name, args) => {
      try {
        const result = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: `e2e-ended-${name}`, name, arguments: JSON.stringify(args) }], signal, agent: back })
        const first = (result.results ?? result)[0]?.result ?? (result.results ?? result)[0]
        return { isError: Boolean(first?.isError), text: (first?.content ?? []).map((block) => block.text ?? '').join('\n') }
      } catch (error) {
        return { isError: true, thrown: String(error?.message ?? error) }
      }
    }
    record('ended', {
      id,
      toolView: back.ctx.tools.definitions(back).map((definition) => definition.name),
      sandboxMode: String(ctx.get('sandboxPolicy')?.overrideOf?.(back.session)),
      callBash: await call('bash', { description: 'x', command: `touch ${PROJECT}/written-by-ended-reviewer.txt` }),
      callRead: await call('read', { file_path: `${PROJECT}/README` }),
      callWrite: await call('write', { file_path: `${PROJECT}/written-by-ended-reviewer-2.txt`, content: 'x' }),
      section: ((await ctx.systemPrompt.assemble({ ...assembleContextFor(back, signal) })).sections ?? []).find((section) => section.name === 'review:ended')?.text ?? null,
    })
  }

  async function scenario(name, line) {
    phase = name
    const result = (out[name] = {})
    const author = await newAuthor({ provider: PROVIDER, model: MODEL })
    author.followup(createUserMessage({ content: [{ type: 'text', text: 'Add a b constant to src/a.js' }], source: { kind: 'user' } }))
    await settled(author)
    result.workspacesBefore = workspaces()
    result.command = (await run(author, line))?.result ?? null
    result.noticeArrived = await waitFor(() => notices(author).length > 0, 120_000)
    // the author's turn on the report starts once it is delivered
    await settled(author)
    result.history = author.session.deriveMessages().map(summary)
    result.workspacesAfter = workspaces()
    save()
    return author
  }

  /** The author has nothing running or queued; unlike settled() it does not wait for a user message, which a compaction removes. */
  const quiet = async (agent, ms = 90_000) => {
    await sleep(300)
    await Promise.race([agent.whenIdle(), sleep(ms)])
  }

  /** A second review in the same session, after the first report and the author's answer to it. */
  async function scenarioAgain(author) {
    const result = (out.again = {})
    phase = 'again'
    const before = notices(author).length
    result.command = (await run(author, '/review'))?.result ?? null
    result.noticeArrived = await waitFor(() => notices(author).length > before, 120_000)
    await quiet(author)
    result.history = author.session.deriveMessages().map(summary)
    result.workspacesAfter = workspaces()
    save()
  }

  /** A real compaction, then a review of the session it left behind: a checkpoint and no message from the user. */
  async function scenarioCompacted() {
    phase = 'compacted'
    const result = (out.compacted = {})
    const author = await newAuthor({ provider: PROVIDER, model: MODEL })
    author.followup(createUserMessage({ content: [{ type: 'text', text: 'Add a b constant to src/a.js' }], source: { kind: 'user' } }))
    await settled(author)
    result.compactCommand = (await run(author, '/compact'))?.result ?? null
    result.historyAfterCompact = author.session.deriveMessages().map(summary)
    result.command = (await run(author, '/review'))?.result ?? null
    result.noticeArrived = await waitFor(() => notices(author).length > 0, 120_000)
    await quiet(author)
    result.history = author.session.deriveMessages().map(summary)
    result.workspacesAfter = workspaces()
    save()
  }

  const timer = setTimeout(async () => {
    try {
      await scenarioProbe()
      await scenarioEnded()
      if (PROVIDER && MODEL) {
        const author = await scenario('full', '/review look closely at the b constant')
        await scenarioAgain(author)
        await scenarioCompacted()
        // Two reviewers that never stop reading, to see the step budget work in the real loop (see e2e-dsh.test.mjs).
        await scenario('wrapup', '/review BUDGET-WRAPUP')
        await scenario('stubborn', '/review BUDGET-STUBBORN')
        // Reviewers that go quiet, or only look it, in the real loop: a request that is never answered, a stream that keeps
        // talking for longer than the silence limit, a command that is silent for longer than it, and one that never ends
        // (see e2e-dsh.test.mjs).
        await scenario('hang', '/review STALL-HANG')
        await scenario('trickle', '/review STALL-TRICKLE')
        await scenario('longcommand', '/review STALL-COMMAND')
        await scenario('stuck', '/review STALL-STUCK')
      }
      out.done = true
    } catch (error) {
      fail('driver', error)
    }
    save()
  }, 3000)
  ctx.effect(() => () => clearTimeout(timer))
}
